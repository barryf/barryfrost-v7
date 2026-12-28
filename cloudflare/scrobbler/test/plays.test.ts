import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffHistory, type Track } from '../src/history.ts';
import { detectPlays, type PlayState } from '../src/plays.ts';

const MINUTE = 60_000;
const START = 1_800_000_000_000;

// Every track lasts three minutes, so it counts after a minute and a half.
const list = (ids: string): Track[] =>
  [...ids].map((id) => ({ id, type: 'songs', title: id, artist: 'Artist', durationMs: 3 * MINUTE }));

// Feeds in the list as seen at each minute, and returns the plays as "track@minute started".
function run(polls: Array<[minute: number, ids: string]>): string[] {
  let state: PlayState = { dropped: {} };
  const plays: string[] = [];
  polls.forEach(([minute, ids], i) => {
    if (i === 0) return;
    const [lastMinute, lastIds] = polls[i - 1];
    const { changes } = diffHistory(list(lastIds), list(ids));
    const found = detectPlays(state, changes, START + minute * MINUTE, START + lastMinute * MINUTE);
    state = found.state;
    plays.push(...found.plays.map((p) => `${p.track.id}@${(p.startedAt - START) / MINUTE}`));
  });
  return plays;
}

test('a track counts once, after half of it has had time to play', () => {
  assert.deepEqual(run([[0, 'ABC'], [1, 'XABC'], [2, 'XABC']]), []);
  assert.deepEqual(run([[0, 'ABC'], [1, 'XABC'], [2, 'XABC'], [3, 'XABC'], [4, 'XABC'], [5, 'XABC']]), ['X@1']);
});

test('a track replaced too soon is a skip', () => {
  assert.deepEqual(run([[0, 'ABC'], [1, 'XABC'], [2, 'YXAB'], [3, 'YXAB'], [4, 'YXAB']]), ['Y@2']);
});

test('tracks skipped within one minute are not plays', () => {
  assert.deepEqual(run([[0, 'ABC'], [1, 'ZYXA'], [2, 'ZYXA'], [3, 'ZYXA']]), ['Z@1']);
});

test('a replayed track counts again', () => {
  assert.deepEqual(run([[0, 'ABC'], [1, 'XABC'], [4, 'YXAB'], [7, 'XYAB'], [10, 'XYAB']]), ['X@1', 'Y@4', 'X@7']);
});

test('after an outage, the tracks that fit are placed back to back', () => {
  assert.deepEqual(run([[0, 'ABC'], [20, 'ZYXA'], [22, 'ZYXA']]), ['X@14', 'Y@17', 'Z@20']);
});

test('a track that drops out of the list and returns is not a new play', () => {
  assert.deepEqual(
    run([[0, 'ABC'], [1, 'XABC'], [4, 'XABC'], [5, 'ABCD'], [6, 'XABC'], [9, 'XABC']]),
    ['X@1'],
  );
});
