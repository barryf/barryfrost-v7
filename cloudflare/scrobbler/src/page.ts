import type { Track } from './history.ts';
import type { Scrobble } from './rocksky.ts';

export interface LogEntry {
  at: number; // wall-clock ms
  message: string;
}

export interface PageData {
  lastPollAt: number | undefined;
  lastSuccessAt: number | undefined;
  appleTokenExpiresAt: number | undefined;
  userTokenRenewBy: number | undefined;
  problems: string[];
  live: boolean;
  canSend: boolean;
  queued: number;
  log: LogEntry[];
  tracks: Track[];
}

const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function formatTime(ms: number | undefined): string {
  return ms ? timeFormat.format(ms) : 'unknown';
}

export function describeScrobble(s: Scrobble): string {
  const extras = [
    s.albumArtist !== s.artist && `album artist ${s.albumArtist}`,
    s.isrc ? `ISRC ${s.isrc}` : 'no ISRC',
    !s.albumArt && 'no artwork',
  ].filter(Boolean);
  return `${s.artist} – ${s.title} (${s.album}), started ${formatTime(s.timestamp * 1000)} [${extras.join(', ')}]`;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function renderPage(d: PageData): string {
  const rows: Array<[string, string]> = [
    ['Last checked', formatTime(d.lastPollAt)],
    ['Last success', formatTime(d.lastSuccessAt)],
    ['Apple token expires', `${formatTime(d.appleTokenExpiresAt)} (renews itself)`],
    ['Media user token', `renew by about ${formatTime(d.userTokenRenewBy)}`],
    ['Problem', d.problems.join('; ') || 'none'],
    ['Sending', d.live ? `on, ${d.queued} waiting` : 'dry run, nothing is sent'],
  ];
  const tokenForm = (action: string, label: string) => `
<form method="post" action="${action}">
  <label>${label}<br><input type="password" name="token" autocomplete="off" required></label>
  <button>Save</button>
</form>`;

  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex">
<title>Scrobbler</title>
<style>
  :root { color-scheme: light dark; font: 16px/1.5 system-ui; }
  body { max-width: 60rem; margin: 2rem auto; padding: 0 1rem; }
  th { text-align: left; padding-right: 1.5rem; vertical-align: top; }
  input, button { font: inherit; }
  input { width: min(30rem, 100%); }
  form { margin: 1rem 0; }
  li { margin: .25rem 0; }
  time { opacity: .7; }
</style>
<h1>Scrobbler</h1>
<table>${rows.map(([k, v]) => `<tr><th>${k}<td>${escapeHtml(v)}`).join('')}</table>
<form method="post" action="/sending">
  <input type="hidden" name="live" value="${!d.live}">
  <button${d.live || d.canSend ? '' : ' disabled'}>${d.live ? 'Go back to dry run' : 'Start sending to Rocksky'}</button>
  ${d.live || d.canSend ? '' : 'Needs the ROCKSKY_TOKEN secret first.'}
</form>
<h2>Log</h2>
<ul>${d.log.map((e) => `<li><time>${formatTime(e.at)}</time> ${escapeHtml(e.message)}`).join('')}</ul>
<h2>Apple's current list</h2>
<ol>${d.tracks.map((t) => `<li>${escapeHtml(`${t.artist} – ${t.title}${t.album ? ` (${t.album})` : ''}`)}`).join('')}</ol>
<h2>Renew tokens</h2>
<p>Sign in at <a href="https://music.apple.com" rel="noreferrer">music.apple.com</a> in Chrome and copy the value of the <code>media-user-token</code> cookie.</p>
${tokenForm('/user-token', 'Media user token')}
<p>Only if the Apple token can't renew itself: the <code>Authorization</code> header of a request to <code>amp-api.music.apple.com</code>, without <code>Bearer</code>.</p>
${tokenForm('/apple-token', 'Apple token')}
</html>`;
}
