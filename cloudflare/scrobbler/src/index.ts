import { diffHistory, type Change, type Track } from './history.ts';

// Stage one: observe only. Records what Apple Music reports as recently played, so we can see
// whether plays from every device turn up, and how promptly. Sends nothing anywhere.

interface Env {
  SCROBBLER: DurableObjectNamespace;
  // Both copied from a signed-in music.apple.com session; see PLAN.md.
  APPLE_TOKEN: string;
  APPLE_MEDIA_USER_TOKEN: string;
  // Password for the log page (any username).
  LOG_PASSWORD: string;
}

const RECENT_TRACKS_PATH = '/v1/me/recent/played/tracks?types=songs,library-songs&limit=30';

// Lookups per poll, well inside the free plan's 50 subrequests. The rest wait a minute.
const MAX_LOOKUPS = 10;

const MAX_LOG_ENTRIES = 500;

interface LogEntry {
  at: number; // wall-clock ms of the poll that saw it
  message?: string;
  change?: Change;
}

interface AppleTrack {
  id: string;
  type: string;
  attributes?: {
    name?: string;
    artistName?: string;
    albumName?: string;
    durationInMillis?: number;
    isrc?: string;
    playParams?: { catalogId?: string };
  };
}

export class Scrobbler implements DurableObject {
  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === '/poll') {
      // Serialised, so a slow poll can't overlap the next and log the same change twice.
      await this.state.blockConcurrencyWhile(() => this.poll());
      return new Response(null, { status: 204 });
    }
    return new Response(await this.render(), {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  private async poll(): Promise<void> {
    const now = Date.now();
    await this.state.storage.put('lastPollAt', now);

    let tracks: Track[];
    try {
      tracks = await this.addMissingIsrcs(await this.fetchTracks());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Log a failure once, not every minute it lasts.
      if (message !== (await this.state.storage.get<string>('lastError'))) {
        await this.log([{ at: now, message: `Error: ${message}` }]);
        await this.state.storage.put('lastError', message);
      }
      return;
    }
    if (await this.state.storage.delete('lastError')) await this.log([{ at: now, message: 'Recovered' }]);
    await this.state.storage.put('lastSuccessAt', now);

    const previous = await this.state.storage.get<Track[]>('tracks');
    await this.state.storage.put('tracks', tracks);
    if (!previous) {
      await this.log([{ at: now, message: `Started, with ${tracks.length} tracks already listed` }]);
      return;
    }

    const { changes, overlap } = diffHistory(previous, tracks);
    const entries: LogEntry[] = changes.map((change) => ({ at: now, change }));
    if (!overlap) entries.push({ at: now, message: 'Nothing in common with the previous list' });
    if (entries.length > 0) await this.log(entries);
  }

  private async apple<T>(path: string): Promise<{ data?: T[] | undefined; results?: { songs?: { data?: T[] } } }> {
    const res = await fetch(`https://api.music.apple.com${path}`, {
      headers: {
        Authorization: `Bearer ${this.env.APPLE_TOKEN}`,
        'Music-User-Token': this.env.APPLE_MEDIA_USER_TOKEN,
        // A token issued to the web player is only accepted from its own origin.
        Origin: 'https://music.apple.com',
      },
      // A poll makes at most three calls in sequence and must finish within the 30 seconds
      // blockConcurrencyWhile allows.
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status === 401) throw new Error('Apple returned 401: APPLE_TOKEN is invalid or has expired');
    if (res.status === 403) throw new Error('Apple returned 403: APPLE_MEDIA_USER_TOKEN is invalid or has expired');
    if (!res.ok) throw new Error(`Apple returned ${res.status}`);
    return res.json();
  }

  // Songs played from the library come without an ISRC, which Rocksky needs, so look for the
  // same song in Apple's catalogue. Results, including misses, are kept for good.
  private async addMissingIsrcs(tracks: Track[]): Promise<Track[]> {
    let lookups = 0;
    let storefront: Promise<string> | undefined;
    return Promise.all(
      tracks.map(async (track) => {
        if (track.isrc) return track;
        const key = `isrc:${track.id}`;
        const known = await this.state.storage.get<Pick<Track, 'isrc' | 'match'>>(key);
        if (known) return { ...track, ...known };
        if (++lookups > MAX_LOOKUPS) return track;
        try {
          storefront ??= this.fetchStorefront();
          const found = await this.findIsrc(track, await storefront);
          await this.state.storage.put(key, found);
          return { ...track, ...found };
        } catch (err) {
          console.log(`ISRC lookup failed for ${track.title}, will retry next poll`, err);
          return track;
        }
      }),
    );
  }

  private async fetchStorefront(): Promise<string> {
    const cached = await this.state.storage.get<string>('storefront');
    if (cached) return cached;
    const { data } = await this.apple<{ id: string }>('/v1/me/storefront');
    if (!data?.length) throw new Error('Apple returned no storefront');
    await this.state.storage.put('storefront', data[0].id);
    return data[0].id;
  }

  private async findIsrc(track: Track, storefront: string): Promise<Pick<Track, 'isrc' | 'match'>> {
    if (track.catalogId) {
      const { data } = await this.apple<AppleTrack>(`/v1/catalog/${storefront}/songs?ids=${track.catalogId}`);
      const isrc = data?.[0]?.attributes?.isrc;
      return isrc ? { isrc, match: 'catalogue id' } : { match: 'none' };
    }
    const query = new URLSearchParams({ types: 'songs', limit: '10', term: `${track.artist} ${track.title}` });
    const { results } = await this.apple<AppleTrack>(`/v1/catalog/${storefront}/search?${query}`);
    const isrc = pickSong(track, results?.songs?.data ?? [])?.attributes?.isrc;
    return isrc ? { isrc, match: 'search' } : { match: 'none' };
  }

  private async fetchTracks(): Promise<Track[]> {
    const { data } = await this.apple<AppleTrack>(RECENT_TRACKS_PATH);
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

  // Newest first.
  private async log(entries: LogEntry[]): Promise<void> {
    for (const entry of entries) console.log(describe(entry));
    const log = (await this.state.storage.get<LogEntry[]>('log')) ?? [];
    await this.state.storage.put('log', [...entries, ...log].slice(0, MAX_LOG_ENTRIES));
  }

  private async render(): Promise<string> {
    const [lastPollAt, lastSuccessAt, lastError, log, tracks] = await Promise.all([
      this.state.storage.get<number>('lastPollAt'),
      this.state.storage.get<number>('lastSuccessAt'),
      this.state.storage.get<string>('lastError'),
      this.state.storage.get<LogEntry[]>('log'),
      this.state.storage.get<Track[]>('tracks'),
    ]);
    return [
      `Last checked:         ${formatTime(lastPollAt)}`,
      `Last success:         ${formatTime(lastSuccessAt)}`,
      `Apple token expires:  ${formatTime(tokenExpiry(this.env.APPLE_TOKEN))}`,
      `Problem:              ${lastError ?? 'none'}`,
      '',
      'CHANGES (newest first)',
      ...(log ?? []).map(describe),
      '',
      "APPLE'S CURRENT LIST (newest first)",
      ...(tracks ?? []).map((t, i) => `${String(i + 1).padStart(2)}. ${describeTrack(t)}`),
      '',
    ].join('\n');
  }
}

// Only an exact title and artist will do: a wrong match is worse than none. Prefers the same album.
function pickSong(track: Track, songs: AppleTrack[]): AppleTrack | undefined {
  const same = (a: string | undefined, b: string | undefined) =>
    a?.trim().toLowerCase() === b?.trim().toLowerCase();
  const matches = songs.filter(
    ({ attributes: a }) => a?.isrc && same(a.name, track.title) && same(a.artistName, track.artist),
  );
  return matches.find(({ attributes: a }) => same(a?.albumName, track.album)) ?? matches[0];
}

function describeTrack(t: Track): string {
  const source = t.type === 'library-songs' ? 'library' : 'catalogue';
  const isrc = t.isrc ? (t.match ? `, ISRC by ${t.match}` : '') : ', no ISRC';
  return `${t.artist} – ${t.title}${t.album ? ` (${t.album})` : ''} [${source}${isrc}]`;
}

function describe({ at, message, change }: LogEntry): string {
  if (!change) return `${formatTime(at)}  ${message}`;
  const late = change.late ? ', late' : '';
  return `${formatTime(at)}  ${change.kind.padEnd(8)}  #${change.position + 1}${late}  ${describeTrack(change.track)}`;
}

const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  dateStyle: 'medium',
  timeStyle: 'short',
});

function formatTime(ms: number | undefined): string {
  return ms ? timeFormat.format(ms) : 'unknown';
}

// The token is a JWT, so its expiry can be read without verifying it.
function tokenExpiry(token: string | undefined): number | undefined {
  try {
    const payload = token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return (JSON.parse(atob(payload)) as { exp: number }).exp * 1000;
  } catch {
    return undefined;
  }
}

function isAuthorised(req: Request, env: Env): boolean {
  if (!env.LOG_PASSWORD) return false;
  const [scheme, encoded] = (req.headers.get('Authorization') ?? '').split(' ');
  if (scheme !== 'Basic' || !encoded) return false;
  try {
    const credentials = atob(encoded);
    return credentials.slice(credentials.indexOf(':') + 1) === env.LOG_PASSWORD;
  } catch {
    return false;
  }
}

function stub(env: Env): DurableObjectStub {
  return env.SCROBBLER.get(env.SCROBBLER.idFromName('singleton'));
}

export default {
  // The only public route is the log page; polling is driven by the cron alone.
  async fetch(req: Request, env: Env): Promise<Response> {
    if (new URL(req.url).pathname !== '/') return new Response(null, { status: 404 });
    if (!isAuthorised(req, env)) {
      return new Response('Password required', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="scrobbler"' },
      });
    }
    return stub(env).fetch('https://do/log');
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    await stub(env).fetch('https://do/poll');
  },
};
