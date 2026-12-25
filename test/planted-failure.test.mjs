import assert from 'node:assert/strict';
import { test } from 'node:test';

test('planted failure: proves that a failing test blocks merging', () => assert.equal(1, 2));
