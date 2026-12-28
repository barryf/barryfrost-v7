import type { Track } from './history.ts';

const API = 'https://api.music.apple.com';
const WEB_PLAYER = 'https://music.apple.com';
const RECENT_TRACKS_PATH = '/v1/me/recent/played/tracks?types=songs,library-songs&limit=30';

export interface AppleTokens {
  apple: string; // identifies the web player
  user: string; // identifies the listener
}

export class AppleError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface AppleSong {
  id: string;
  type: string;
  attributes?: {
    name?: string;
    artistName?: string;
    albumName?: string;
    durationInMillis?: number;
    isrc?: string;
    url?: string;
    artwork?: { url?: string };
    playParams?: { catalogId?: string };
  };
  relationships?: { albums?: { data?: Array<{ attributes?: { artistName?: string } }> } };
}

interface AppleResponse<T> {
  data?: T[];
  results?: { songs?: { data?: T[] } };
}

// What a scrobble needs beyond Apple's recently played list.
export interface CatalogueDetails {
  isrc?: string | undefined;
  albumArtist?: string | undefined;
  artworkUrl?: string | undefined;
  url?: string | undefined;
}

async function get<T>(path: string, tokens: AppleTokens): Promise<AppleResponse<T>> {
  const res = await fetch(API + path, {
    headers: {
      Authorization: `Bearer ${tokens.apple}`,
      'Music-User-Token': tokens.user,
      // A token issued to the web player is only accepted from its own origin.
      Origin: WEB_PLAYER,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401) throw new AppleError(401, 'Apple rejected the Apple token (401)');
  if (res.status === 403) throw new AppleError(403, 'Apple rejected the media user token (403)');
  if (!res.ok) throw new AppleError(res.status, `Apple returned ${res.status}`);
  return res.json();
}

export async function fetchRecentTracks(tokens: AppleTokens): Promise<Track[]> {
  const { data } = await get<AppleSong>(RECENT_TRACKS_PATH, tokens);
  // Treated as a fault so that it doesn't replace the list we compare against.
  if (!data?.length) throw new Error('Apple returned an empty list');
  return data.map(({ id, type, attributes: a }) => ({
    id,
    type,
    title: a?.name ?? '(untitled)',
    artist: a?.artistName ?? '(unknown artist)',
    album: a?.albumName,
    durationMs: a?.durationInMillis,
    isrc: a?.isrc,
    catalogId: a?.playParams?.catalogId,
  }));
}

export async function fetchStorefront(tokens: AppleTokens): Promise<string> {
  const { data } = await get<{ id: string }>('/v1/me/storefront', tokens);
  if (!data?.length) throw new Error('Apple returned no storefront');
  return data[0].id;
}

// Library songs come without an ISRC, and no track in the list names its album's artist.
// Returns nothing for a song Apple's catalogue doesn't have, such as an upload.
export async function fetchCatalogueDetails(
  track: Track,
  storefront: string,
  tokens: AppleTokens,
): Promise<CatalogueDetails> {
  const id = track.catalogId ?? (track.type === 'songs' ? track.id : await searchCatalogue(track, storefront, tokens));
  if (!id) return {};
  let song: AppleSong | undefined;
  try {
    song = (await get<AppleSong>(`/v1/catalog/${storefront}/songs?ids=${id}&include=albums`, tokens)).data?.[0];
  } catch (err) {
    // Withdrawn from the catalogue. Not worth holding the play back for.
    if (!(err instanceof AppleError && err.status === 404)) throw err;
  }
  return {
    isrc: song?.attributes?.isrc,
    albumArtist: song?.relationships?.albums?.data?.[0]?.attributes?.artistName,
    artworkUrl: song?.attributes?.artwork?.url?.replace('{w}', '600').replace('{h}', '600'),
    url: song?.attributes?.url,
  };
}

// Only an exact title and artist will do: a wrong match is worse than none. Prefers the same album.
async function searchCatalogue(track: Track, storefront: string, tokens: AppleTokens): Promise<string | undefined> {
  const query = new URLSearchParams({ types: 'songs', limit: '10', term: `${track.artist} ${track.title}` });
  const { results } = await get<AppleSong>(`/v1/catalog/${storefront}/search?${query}`, tokens);
  const same = (a: string | undefined, b: string | undefined) => a?.trim().toLowerCase() === b?.trim().toLowerCase();
  const matches = (results?.songs?.data ?? []).filter(
    ({ attributes: a }) => same(a?.name, track.title) && same(a?.artistName, track.artist),
  );
  return (matches.find(({ attributes: a }) => same(a?.albumName, track.album)) ?? matches[0])?.id;
}

// Apple's web player carries its own API token in its JavaScript. Unsupported by Apple, so this
// can break whenever they change the player; the log page takes a pasted token as a fallback.
export async function fetchWebPlayerToken(now: number): Promise<string> {
  const html = await getText(`${WEB_PLAYER}/`);
  const scripts = new Set([...html.matchAll(/["'](\/assets\/[^"']+\.js)["']/g)].map((m) => m[1]));
  // The main bundle has held the token so far, so try it first.
  const ordered = [...scripts].sort((a, b) => Number(b.includes('index')) - Number(a.includes('index')));
  for (const path of ordered.slice(0, 5)) {
    const token = findToken(await getText(WEB_PLAYER + path), now);
    if (token) return token;
  }
  throw new Error("No usable token in Apple's web player");
}

async function getText(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.text();
}

// The longest-lived unexpired JWT in a script.
export function findToken(script: string, now: number): string | undefined {
  const tokens = script.match(/eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}/g) ?? [];
  return tokens
    .filter((token) => (tokenExpiry(token) ?? 0) > now)
    .sort((a, b) => tokenExpiry(b)! - tokenExpiry(a)!)[0];
}

// The token is a JWT, so its expiry can be read without verifying it.
export function tokenExpiry(token: string | undefined): number | undefined {
  try {
    const payload = token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const { exp } = JSON.parse(atob(payload)) as { exp?: number };
    return exp && exp * 1000;
  } catch {
    return undefined;
  }
}
