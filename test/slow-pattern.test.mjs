import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../scripts/slow-pattern.mjs';

const reports = (regex) => {
  const found = [];
  plugin.rules['slow-pattern'].create({ report: ({ message }) => found.push(message) }).Literal({ regex });
  return found;
};

test('the lint rule reports a pattern that a line of spaces slows down, and nothing else', () => {
  // The first took 5 seconds on 60,000 spaces: `\s*` and `.` both match a space.
  assert.match(reports({ pattern: String.raw`:\s*((?:(?!"\s*:).)+)$`, flags: '' })[0], /the same run of " "/);
  assert.deepEqual(reports({ pattern: String.raw`:\s*((?!"\s*:)\S(?:(?!"\s*:).)*)$`, flags: '' }), []);
  assert.deepEqual(reports(undefined), []);
});
