// Works out how Apple's recently played list changed between two polls.
//
// The list is newest first and carries no timestamps or play ids, so position is the only
// evidence. A replayed track is moved to the top rather than listed twice.

export interface Track {
  id: string;
  type: string; // "songs" (catalogue) or "library-songs"
  title: string;
  artist: string;
  album?: string | undefined;
  durationMs?: number | undefined;
  isrc?: string | undefined;
  catalogId?: string | undefined;
  // How the ISRC was found, when Apple's list left it out.
  match?: 'catalogue id' | 'search' | 'none' | undefined;
}

// new      — a track that wasn't in the previous list
// replayed — a track that was, and has moved up
// dropped  — a track that vanished although older ones are still listed
export type ChangeKind = 'new' | 'replayed' | 'dropped';

export interface Change {
  kind: ChangeKind;
  track: Track;
  // Position in the current list (0 is newest), or in the previous list for "dropped".
  position: number;
  // True when a "new" or "replayed" track sits below one already known, i.e. it reached
  // Apple after a play that came later.
  late: boolean;
}

export interface Diff {
  changes: Change[]; // newest first
  // False when the lists share nothing, so plays in between may have been missed.
  overlap: boolean;
}

export function diffHistory(prev: Track[], next: Track[]): Diff {
  // Longest common subsequence: the tracks that kept their relative order.
  const len = Array.from({ length: next.length + 1 }, () => new Array<number>(prev.length + 1).fill(0));
  for (let n = next.length - 1; n >= 0; n--) {
    for (let p = prev.length - 1; p >= 0; p--) {
      len[n][p] =
        next[n].id === prev[p].id ? len[n + 1][p + 1] + 1 : Math.max(len[n + 1][p], len[n][p + 1]);
    }
  }

  const keptNext = new Set<number>();
  const keptPrev = new Set<number>();
  for (let n = 0, p = 0; n < next.length && p < prev.length; ) {
    // On a tie leave the newer entry unmatched: [A, B] → [B, A] means B was replayed,
    // not that A slipped down.
    if (len[n + 1][p] === len[n][p]) n++;
    else if (next[n].id === prev[p].id) {
      keptNext.add(n++);
      keptPrev.add(p++);
    } else p++;
  }

  const firstKept = Math.min(...keptNext);
  const lastKeptNext = Math.max(...keptNext);
  const lastKeptPrev = Math.max(...keptPrev);
  const overlap = keptNext.size > 0;

  const moved = prev.map((track, position) => ({ track, position })).filter(({ position }) => !keptPrev.has(position));
  const changes: Change[] = [];

  next.forEach((track, position) => {
    if (keptNext.has(position)) return;
    const from = moved.findIndex((m) => m.track.id === track.id);
    if (from !== -1) moved.splice(from, 1);
    // Below everything we recognise: an older track that surfaced because another one left
    // the list, not a play.
    else if (overlap && position > lastKeptNext) return;
    changes.push({ kind: from === -1 ? 'new' : 'replayed', track, position, late: overlap && position > firstKept });
  });

  for (const { track, position } of moved) {
    // Tracks past the last one kept simply fell off the end.
    if (overlap && position < lastKeptPrev) changes.push({ kind: 'dropped', track, position, late: false });
  }

  return { changes, overlap };
}
