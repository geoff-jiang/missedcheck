import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { weakenedChecks } from '../examples/weakened-checks.mjs';

const entry = (filename, extra = {}) => ({ filename, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b', ...extra });
const why = (...files) => weakenedChecks(files).map((found) => found.why);

test('the script imports nothing, so a playbook can ship it alone', () => {
  const text = readFileSync(new URL('../examples/weakened-checks.mjs', import.meta.url), 'utf8');
  assert.deepEqual(text.match(/^\s*import\b.*$/gm) ?? [], []);
  assert.doesNotMatch(text, /\bfrom\s+['"]\.\.?\/|\brequire\(/);
});

test('it names the file and says what is weakened, and leaves other files out', () => {
  assert.deepEqual(weakenedChecks([entry('src/a.ts'), entry('src/a.test.ts', { status: 'removed', patch: '@@ -1 +0,0 @@\n-a' })]), [{ path: 'src/a.test.ts', why: ['deletes a test file'] }]);
  assert.deepEqual(weakenedChecks([]), []);
});

test('it finds deleted, emptied and renamed tests, in the usual names of tests', () => {
  for (const path of ['a.test.ts', 'a.spec.js', 'src/__tests__/a.js', 'tests/a.py', 'test/a.rb', 'test_a.py', 'a_test.go', 'FooTest.java', 'e2e/a.ts', 'spec/a_spec.rb']) {
    assert.deepEqual(why(entry(path, { status: 'removed' })), [['deletes a test file']], path);
  }
  assert.deepEqual(why(entry('src/latest.ts', { status: 'removed' })), []);
  assert.deepEqual(why(entry('a.test.ts', { patch: '@@ -1,3 +0,0 @@\n-a\n-b\n-c' })), [['empties a test file']]);
  assert.deepEqual(why(entry('a.test.ts', { patch: '@@ -1,3 +1 @@\n-a\n-b\n c' })), []);
  assert.deepEqual(why(entry('a.ts', { status: 'renamed', previous_filename: 'a.test.ts', patch: undefined })), [['renames a test file to a name that is not a test']]);
  assert.deepEqual(why(entry('b.test.ts', { status: 'renamed', previous_filename: 'a.test.ts', patch: undefined })), []);
});

test('it finds a net new skip or silencer, and nothing for text that was already there', () => {
  const adds = (text) => why(entry('src/a.ts', { patch: `@@ -1 +1,2 @@\n a\n+${text}` }));
  assert.deepEqual(adds('it.skip("a", f)'), [['adds `.skip(`']]);
  assert.deepEqual(adds('describe.only ("a", f)'), [['adds `.only(`']]);
  assert.deepEqual(adds('test.fixme("a")'), [['adds `.fixme(`']]);
  assert.deepEqual(adds('x // eslint-disable-line'), [['adds `eslint-disable`']]);
  assert.deepEqual(adds('x // @ts-expect-error because'), [['adds `@ts-expect-error`']]);
  assert.deepEqual(adds('// oxlint-disable a // biome-ignore b'), [['adds `oxlint-disable`', 'adds `biome-ignore`']]);
  assert.deepEqual(adds('plain text'), []);
  assert.deepEqual(why(entry('src/a.ts', { patch: '@@ -1 +1 @@\n-// @ts-ignore\n+// @ts-ignore again' })), []);
  assert.deepEqual(why(entry('src/a.ts', { patch: '@@ -1 +1 @@\n-// @ts-ignore\n+nothing' })), []);
  assert.deepEqual(why(entry('src/a.ts', { patch: '@@ -1 +1,2 @@\n-// @ts-ignore\n+// @ts-ignore\n+// @ts-ignore' })), [['adds `@ts-ignore`']]);
  assert.deepEqual(why(entry('src/a.ts', { patch: undefined })), []);
});

test('it finds package.json and the settings of tools that check the code', () => {
  for (const path of ['package.json', 'apps/web/package.json', 'vitest.config.ts', 'jest.config.cjs', 'playwright.config.ts', '.eslintrc.json', 'eslint.config.js', '.oxlintrc.json', 'biome.json', 'tsconfig.json', 'tsconfig.build.json', '.prettierrc', 'prettier.config.js', 'turbo.json', 'Makefile', 'lefthook.yml', '.husky/pre-commit', 'pytest.ini', '.eslintignore', 'eslint-suppressions.json', '.github/../Justfile']) {
    assert.equal(weakenedChecks([entry(path)]).length, 1, path);
  }
  for (const path of ['src/index.ts', 'README.md', 'docs/config.md', 'src/package.jsonl']) assert.deepEqual(weakenedChecks([entry(path)]), [], path);
  assert.equal(weakenedChecks([entry('a.js', { status: 'renamed', previous_filename: 'jest.config.js', patch: undefined })]).length, 1);
});
