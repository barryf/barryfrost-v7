import type { CatalogueDetails } from './apple.ts';
import type { Play } from './plays.ts';

// Scrobbles go through Rocksky's API rather than straight to the PDS because Rocksky only
// creates the matching Teal.fm record for plays submitted to it.
const CREATE_SCROBBLE_URL = 'https://api.rocksky.app/xrpc/app.rocksky.scrobble.createScrobble';

export interface Scrobble {
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  duration: number; // ms
  timestamp: number; // seconds
  isrc?: string | undefined;
  albumArt?: string | undefined;
  appleMusicLink?: string | undefined;
}

// Undefined when there is no album, which Rocksky insists on.
export function toScrobble({ track, startedAt }: Play, details: CatalogueDetails): Scrobble | undefined {
  // Apple adds these to the names of EPs and singles.
  const album = track.album?.replace(/ - (EP|Single)$/, '');
  if (!album) return undefined;
  return {
    title: track.title,
    artist: track.artist,
    album,
    albumArtist: details.albumArtist ?? track.artist,
    duration: track.durationMs ?? 0,
    timestamp: Math.floor(startedAt / 1000),
    isrc: track.isrc ?? details.isrc,
    albumArt: details.artworkUrl,
    appleMusicLink: details.url,
  };
}

export class RockskyError extends Error {
  // The scrobble itself was refused, so sending it again won't help.
  permanent: boolean;
  constructor(status: number, detail: string) {
    super(`Rocksky returned ${status}: ${detail.slice(0, 200)}`);
    this.permanent = status === 400;
  }
}

export async function sendScrobble(scrobble: Scrobble, token: string, idempotencyKey: string): Promise<void> {
  const res = await fetch(CREATE_SCROBBLE_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      // Makes a retry safe when the first attempt got through but its reply didn't.
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(scrobble),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new RockskyError(res.status, await res.text());
}
