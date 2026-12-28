import {
  AppleError,
  fetchCatalogueDetails,
  fetchRecentTracks,
  fetchStorefront,
  fetchWebPlayerToken,
  tokenExpiry,
  type AppleTokens,
} from './apple.ts';
import { diffHistory, type Track } from './history.ts';
import { describeScrobble, renderPage, type LogEntry } from './page.ts';
import { detectPlays, name, type Play, type PlayState } from './plays.ts';
import { RockskyError, sendScrobble, toScrobble } from './rocksky.ts';

interface Env {
  SCROBBLER: DurableObjectNamespace;
  // Password for the page (any username).
  LOG_PASSWORD: string;
  // Starting values: tokens fetched or pasted later are kept in the Durable Object and win.
  APPLE_TOKEN?: string;
  APPLE_MEDIA_USER_TOKEN?: string;
  // Personal access token from rocksky.app/access-tokens. Only needed to leave dry run.
  ROCKSKY_TOKEN?: string;
  // Alerts are skipped when these are unset.
  PUSHOVER_TOKEN?: string;
  PUSHOVER_USER?: string;
}

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

const MAX_LOG_ENTRIES = 500;
// Per poll, to stay inside the free plan's 50 subrequests.
const MAX_SENDS = 10;
// Fetch a new Apple token once the old one has less than this left.
const APPLE_TOKEN_MARGIN = 7 * DAY;
// Apple doesn't state a lifetime. 180 days is what its cookie says.
const USER_TOKEN_LIFETIME = 180 * DAY;
const USER_TOKEN_NOTICE = 7 * DAY;

// One alert is sent per kind until it clears.
type AlertKind = 'apple' | 'rocksky' | 'renewal';

export class Scrobbler implements DurableObject {
  private polling = false;
  private storage: DurableObjectStorage;

  constructor(
    state: DurableObjectState,
    private env: Env,
  ) {
    this.storage = state.storage;
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === '/poll') {
      await this.poll();
      return new Response(null, { status: 204 });
    }
    if (req.method === 'POST') return this.update(pathname, await req.formData());
    return new Response(await this.render(), {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      },
    });
  }

  private async update(pathname: string, form: FormData): Promise<Response> {
    if (pathname === '/sending') {
      const live = form.get('live') === 'true';
      if (live && !this.env.ROCKSKY_TOKEN) return new Response('ROCKSKY_TOKEN is not set', { status: 400 });
      await this.storage.put('live', live);
      await this.log(live ? 'Sending switched on' : 'Back to dry run');
    } else {
      const token = String(form.get('token') ?? '').trim();
      if (!/^[\x21-\x7e]+$/.test(token)) return new Response('That is not a token', { status: 400 });
      if (pathname === '/user-token') {
        await this.storage.put({ userToken: token, userTokenSince: Date.now() });
        await this.clearAlert('renewal');
        await this.log('New media user token saved');
      } else {
        await this.storage.put('appleToken', token);
        await this.log('New Apple token saved');
      }
      // Try it straight away, so the page shows whether it works.
      await this.poll();
    }
    return new Response(null, { status: 303, headers: { Location: '/' } });
  }

  private async poll(): Promise<void> {
    // A slow poll must not overlap the next and count the same change twice.
    if (this.polling) return;
    this.polling = true;
    try {
      await this.checkApple();
      await this.processQueue();
      await this.remindToRenew();
    } finally {
      this.polling = false;
    }
  }

  private async checkApple(): Promise<void> {
    const now = Date.now();
    await this.storage.put('lastPollAt', now);

    let tracks: Track[];
    try {
      tracks = await this.withTokens(fetchRecentTracks);
    } catch (err) {
      const message = errorMessage(err);
      const failingSince = (await this.storage.get<number>('failingSince')) ?? now;
      await this.storage.put('failingSince', failingSince);
      // Log a failure once, not every minute it lasts.
      if (message !== (await this.storage.get<string>('lastError'))) {
        await this.storage.put('lastError', message);
        await this.log(`Error: ${message}`);
      }
      // A rejected token needs a person. Anything else gets an hour to sort itself out.
      const rejected = err instanceof AppleError && (err.status === 401 || err.status === 403);
      if (rejected || now - failingSince >= HOUR) await this.alert('apple', message);
      return;
    }

    if (await this.storage.delete('lastError')) await this.log('Recovered');
    await this.storage.delete('failingSince');
    await this.clearAlert('apple');

    const [previous, lastSeenAt, playState, queue] = await Promise.all([
      this.storage.get<Track[]>('tracks'),
      this.storage.get<number>('lastSuccessAt'),
      this.storage.get<PlayState>('playState'),
      this.storage.get<Play[]>('queue'),
    ]);
    if (!previous || !lastSeenAt) {
      await this.storage.put({ tracks, lastSuccessAt: now });
      await this.log(`Started, with ${tracks.length} tracks already listed`);
      return;
    }

    const { changes, overlap } = diffHistory(previous, tracks);
    const { state, plays, notes } = detectPlays(playState ?? { dropped: {} }, changes, now, lastSeenAt);
    // One write, so a play can be neither lost nor counted twice if the object restarts.
    await this.storage.put({
      tracks,
      lastSuccessAt: now,
      playState: state,
      queue: [...(queue ?? []), ...plays],
    });
    if (!overlap) notes.push("Nothing in common with Apple's previous list, so some plays may be missing");
    await this.log(...notes);
  }

  // Looks up and sends what is waiting, oldest first. Stops at the first failure and leaves the
  // rest for the next poll. A dry run does everything but the sending.
  private async processQueue(): Promise<void> {
    for (let i = 0; i < MAX_SENDS; i++) {
      const [play] = (await this.storage.get<Play[]>('queue')) ?? [];
      if (!play) return;

      let outcome: string;
      try {
        const details = await this.withTokens(async (tokens) =>
          fetchCatalogueDetails(play.track, await this.storefront(tokens), tokens),
        );
        const scrobble = toScrobble(play, details);
        if (!scrobble) outcome = `Can't send without an album: ${name(play.track)}`;
        else if (!(await this.storage.get<boolean>('live'))) outcome = `Would send: ${describeScrobble(scrobble)}`;
        else {
          await sendScrobble(scrobble, this.env.ROCKSKY_TOKEN ?? '', `${play.track.id}:${play.startedAt}`);
          outcome = `Sent: ${describeScrobble(scrobble)}`;
        }
        await this.storage.delete('sendError');
        await this.clearAlert('rocksky');
      } catch (err) {
        const message = errorMessage(err);
        if (err instanceof RockskyError && err.permanent) {
          outcome = `Refused, won't retry: ${name(play.track)}. ${message}`;
        } else {
          if (message !== (await this.storage.get<string>('sendError'))) {
            await this.storage.put('sendError', message);
            await this.log(`Will retry ${name(play.track)}. ${message}`);
          }
          if (Date.now() - play.startedAt >= HOUR) {
            await this.alert('rocksky', `Scrobbles have been waiting over an hour. ${message}`);
          }
          return;
        }
      }
      // Polls don't overlap and nothing else touches the queue, so this is still the same play.
      const queue = (await this.storage.get<Play[]>('queue')) ?? [];
      await this.storage.put('queue', queue.slice(1));
      await this.log(outcome);
    }
  }

  // Runs a request with the current tokens. If Apple rejects its own token, fetches a new one
  // and tries once more.
  private async withTokens<T>(request: (tokens: AppleTokens) => Promise<T>): Promise<T> {
    const user = await this.userToken();
    const apple = await this.appleToken();
    try {
      return await request({ apple, user });
    } catch (err) {
      if (!(err instanceof AppleError) || err.status !== 401) throw err;
      const fresh = await this.renewAppleToken();
      if (!fresh || fresh === apple) throw err;
      return request({ apple: fresh, user });
    }
  }

  private async userToken(): Promise<string> {
    const token = (await this.storage.get<string>('userToken')) ?? this.env.APPLE_MEDIA_USER_TOKEN;
    if (!token) throw new AppleError(403, 'No media user token yet');
    if (!(await this.storage.get<number>('userTokenSince'))) await this.storage.put('userTokenSince', Date.now());
    return token;
  }

  private async appleToken(): Promise<string> {
    const stored = await this.storage.get<string>('appleToken');
    if (stored && (tokenExpiry(stored) ?? 0) - Date.now() > APPLE_TOKEN_MARGIN) return stored;
    const usable = (await this.renewAppleToken()) ?? stored ?? this.env.APPLE_TOKEN;
    if (!usable) throw new AppleError(401, "No Apple token, and none could be fetched from Apple's web player");
    return usable;
  }

  // At most hourly, so a change to Apple's web player doesn't have us download it every minute.
  private async renewAppleToken(): Promise<string | undefined> {
    const now = Date.now();
    if (now - ((await this.storage.get<number>('tokenFetchAt')) ?? 0) < HOUR) return undefined;
    await this.storage.put('tokenFetchAt', now);
    try {
      const token = await fetchWebPlayerToken(now);
      // Try it before letting it replace one that may still work.
      await fetchStorefront({ apple: token, user: await this.userToken() });
      await this.storage.delete('tokenError');
      if (token !== (await this.storage.get<string>('appleToken'))) {
        await this.storage.put('appleToken', token);
        await this.log('Fetched a new Apple token');
      }
      return token;
    } catch (err) {
      const message = errorMessage(err);
      if (message !== (await this.storage.get<string>('tokenError'))) {
        await this.storage.put('tokenError', message);
        await this.log(`Couldn't fetch an Apple token: ${message}`);
      }
      return undefined;
    }
  }

  private async storefront(tokens: AppleTokens): Promise<string> {
    const cached = await this.storage.get<string>('storefront');
    if (cached) return cached;
    const storefront = await fetchStorefront(tokens);
    await this.storage.put('storefront', storefront);
    return storefront;
  }

  private async remindToRenew(): Promise<void> {
    const since = await this.storage.get<number>('userTokenSince');
    if (since && Date.now() > since + USER_TOKEN_LIFETIME - USER_TOKEN_NOTICE) {
      await this.alert('renewal', 'The media user token is about to expire. Paste a new one into the scrobbler page.');
    }
  }

  private async alert(kind: AlertKind, message: string): Promise<void> {
    if (await this.storage.get<boolean>(`alerted:${kind}`)) return;
    const { PUSHOVER_TOKEN: token, PUSHOVER_USER: user } = this.env;
    if (!token || !user) return;
    try {
      const res = await fetch('https://api.pushover.net/1/messages.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, user, title: 'Scrobbler', message }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Pushover returned ${res.status}`);
      await this.storage.put(`alerted:${kind}`, true);
    } catch (err) {
      console.log('alert failed, will retry next poll', err);
    }
  }

  private async clearAlert(kind: AlertKind): Promise<void> {
    await this.storage.delete(`alerted:${kind}`);
  }

  // Newest first.
  private async log(...messages: string[]): Promise<void> {
    if (messages.length === 0) return;
    for (const message of messages) console.log(message);
    const at = Date.now();
    const events = (await this.storage.get<LogEntry[]>('events')) ?? [];
    await this.storage.put(
      'events',
      [...messages.map((message) => ({ at, message })), ...events].slice(0, MAX_LOG_ENTRIES),
    );
  }

  private async render(): Promise<string> {
    const [lastPollAt, lastSuccessAt, lastError, sendError, appleToken, userTokenSince, live, queue, log, tracks] =
      await Promise.all([
        this.storage.get<number>('lastPollAt'),
        this.storage.get<number>('lastSuccessAt'),
        this.storage.get<string>('lastError'),
        this.storage.get<string>('sendError'),
        this.storage.get<string>('appleToken'),
        this.storage.get<number>('userTokenSince'),
        this.storage.get<boolean>('live'),
        this.storage.get<Play[]>('queue'),
        this.storage.get<LogEntry[]>('events'),
        this.storage.get<Track[]>('tracks'),
      ]);
    return renderPage({
      lastPollAt,
      lastSuccessAt,
      appleTokenExpiresAt: tokenExpiry(appleToken ?? this.env.APPLE_TOKEN),
      userTokenRenewBy: userTokenSince && userTokenSince + USER_TOKEN_LIFETIME,
      problems: [lastError, sendError].filter((e) => e !== undefined),
      live: live ?? false,
      canSend: Boolean(this.env.ROCKSKY_TOKEN),
      queued: queue?.length ?? 0,
      log: log ?? [],
      tracks: tracks ?? [],
    });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

const ROUTES = ['GET /', 'POST /user-token', 'POST /apple-token', 'POST /sending'];

export default {
  // Polling isn't reachable from here; the cron alone drives it.
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname, origin } = new URL(req.url);
    if (!ROUTES.includes(`${req.method} ${pathname}`)) return new Response(null, { status: 404 });
    if (!isAuthorised(req, env)) {
      return new Response('Password required', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="scrobbler"' },
      });
    }
    // Browsers attach the saved password to requests other sites make, so refuse their forms.
    if (req.method === 'POST' && req.headers.get('Origin') !== origin) return new Response(null, { status: 403 });
    return stub(env).fetch(req);
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    await stub(env).fetch('https://do/poll');
  },
};
