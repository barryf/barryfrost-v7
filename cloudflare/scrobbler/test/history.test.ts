import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffHistory, type Track } from '../src/history.ts';

const list = (ids: string): Track[] =>
  [...ids].map((id) => ({ id, type: 'songs', title: id, artist: 'Artist' }));

const summarise = (prev: string, next: string) =>
  diffHistory(list(prev), list(next)).changes.map(
    (c) => `${c.kind} ${c.track.id}@${c.position}${c.late ? ' late' : ''}`,
  );

test('an unchanged list has no changes', () => {
  assert.deepEqual(summarise('ABC', 'ABC'), []);
});

test('new tracks go on top and push old ones off the end', () => {
  assert.deepEqual(summarise('ABCD', 'YXAB'), ['new Y@0', 'new X@1']);
});

test('a replayed track moves to the top', () => {
  assert.deepEqual(summarise('ABC', 'CAB'), ['replayed C@0']);
  assert.deepEqual(summarise('AB', 'BA'), ['replayed B@0']);
});

test('the top track replayed after another one is seen through the gap', () => {
  assert.deepEqual(summarise('ABC', 'AXBC'), ['new X@1 late']);
});

test('a play that reaches Apple late lands below known ones', () => {
  assert.deepEqual(summarise('ABCD', 'ABXC'), ['new X@2 late']);
});

test('a vanished track is dropped, and the older one it lets in is not a play', () => {
  assert.deepEqual(summarise('ABCD', 'ACDE'), ['dropped B@1']);
});

test('a track Apple lists twice counts once more', () => {
  assert.deepEqual(summarise('ABC', 'AABC'), ['new A@0']);
});

test('lists with nothing in common are flagged', () => {
  const { changes, overlap } = diffHistory(list('AB'), list('XY'));
  assert.equal(overlap, false);
  assert.equal(changes.length, 2);
});
