import type { Change, Track } from './history.ts';

// Decides which changes in Apple's list were plays worth scrobbling. Apple adds a track as soon
// as it starts and never says how long it ran, so that is judged by what came next, and when.

export interface Play {
  track: Track;
  startedAt: number; // wall-clock ms
}

export interface Current extends Play {
  counted: boolean;
}

export interface PlayState {
  current?: Current | undefined;
  // Tracks that vanished from the list, by id, with the time they went.
  dropped: Record<string, number>;
}

export interface Detected {
  state: PlayState;
  plays: Play[]; // oldest first
  notes: string[]; // newest first
}

const FOUR_MINUTES = 4 * 60_000;
const DROPPED_FOR = 24 * 60 * 60_000;

// The usual scrobbling rule: half the track, or four minutes if that is sooner.
function threshold(track: Track): number {
  return Math.min((track.durationMs || FOUR_MINUTES) / 2, FOUR_MINUTES);
}

export function detectPlays(state: PlayState, changes: Change[], now: number, lastSeenAt: number): Detected {
  const dropped = Object.fromEntries(Object.entries(state.dropped).filter(([, at]) => now - at < DROPPED_FOR));
  const notes: string[] = [];
  const started: Track[] = []; // newest first

  for (const { kind, track, late } of changes) {
    if (kind === 'dropped') {
      dropped[track.id] = now;
      notes.push(`Dropped from Apple's list: ${name(track)}`);
    } else if (kind === 'new' && track.id in dropped) {
      // Apple's list sometimes loses a track and then finds it again.
      delete dropped[track.id];
      notes.push(`Back in Apple's list, not a new play: ${name(track)}`);
    } else if (late) {
      // Either skipped within a minute or a play that reached Apple late; there's no telling.
      notes.push(`Appeared below newer plays, not counted: ${name(track)}`);
    } else started.push(track);
  }

  let { current } = state;
  const plays: Play[] = [];
  let nextStart = now;

  if (started.length > 0) {
    const [latest, ...earlier] = started;
    notes.push(`Playing: ${name(latest)}`);
    // Several at once: after a gap in polling, assume they played back to back up to now and
    // count those that fit. In an ordinary minute none do, so they were skipped.
    for (const track of earlier) {
      const startedAt = nextStart - (track.durationMs || FOUR_MINUTES);
      if (startedAt >= lastSeenAt) {
        plays.unshift({ track, startedAt });
        nextStart = startedAt;
      } else notes.push(`Skipped: ${name(track)}`);
    }
  }

  if (current && !current.counted) {
    if (nextStart - current.startedAt >= threshold(current.track)) {
      plays.unshift({ track: current.track, startedAt: current.startedAt });
      current = { ...current, counted: true };
    } else if (started.length > 0) notes.push(`Skipped: ${name(current.track)}`);
  }
  if (started.length > 0) current = { track: started[0], startedAt: now, counted: false };

  return { state: { current, dropped }, plays, notes };
}

export function name(track: Track): string {
  return `${track.artist} – ${track.title}`;
}
