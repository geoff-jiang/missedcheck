import assert from 'node:assert/strict';
import test from 'node:test';
import { differing, linesOf } from '../scripts/replay.mjs';

test('the replay shows what changed, also when only the order did', () => {
  const answer = (steps, first = 'a') => linesOf({ suggestion: { name: first }, notes: [], results: [{ name: 'a', status: 'applies', steps }, { name: 'b', status: 'unknown', reason: 'x' }] });
  assert.deepEqual(differing(answer(['one', 'two']), answer(['one', 'two'])), []);
  assert.deepEqual(differing(answer(['one', 'two']), answer(['one', 'three'])), ['- a, steps: two', '+ a, steps: three']);
  assert.deepEqual(differing(answer(['one', 'two']), answer(['two', 'one'])), ['- a, steps: one', '+ a, steps: one']);
  assert.deepEqual(differing(answer([]), answer([], 'b')), ['- first suggestion: a', '+ first suggestion: b']);
});
