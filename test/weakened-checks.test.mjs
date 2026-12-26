import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvedBy, pushedAt, findings, silencersAdded, sourceStays, weakenedChecks } from '../examples/weakened-checks.mjs';
import { commitAll, fixture, git, run, write } from './helpers.mjs';

const entry = (filename, extra = {}) => ({ filename, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b', ...extra });
const why = (...files) => weakenedChecks(files).map((found) => found.why);

test('the script imports only what Node ships, so a team can copy it alone', () => {
  const text = readFileSync(new URL('../examples/weakened-checks.mjs', import.meta.url), 'utf8');
  const imports = text.match(/^\s*import\b.*$/gm) ?? [];
  assert.ok(imports.length > 0);
  for (const line of imports) assert.match(line, /from "node:[a-z_]+";$/, line);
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

test('a package.json that only changes versions, metadata or new scripts loosens nothing, and any other setting still counts', () => {
  const flagged = (path, ...lines) => weakenedChecks([entry(path, { patch: ['@@ -1 +1 @@', ...lines].join('\n') })]).length;
  for (const lines of [
    ['-  "version": "1.0.0",', '+  "version": "1.0.1",'],
    ['-    "vitest": "^4.1.11"', '+    "vitest": "^5.0.3"', '+    "a": "workspace:^",', '+    "b": ">=6 <8.1 || ^9.0.0-rc.1",'],
    ['+  "devDependencies": {', '+    "typescript": "~5.9.2"', '+  },'],
    ['-  "packageManager": "yarn@4.12.0"', '+  "packageManager": "yarn@4.18.1"'],
    ['+    "test:auth": "node tests/auth.test.mjs",'],
    ['+    "a": "18.x",', '+    "b": ">= 18.0.0",', '+    "c": "1.2.3 - 2.3.4",', '+    "d": "*"'],
  ]) assert.equal(flagged('package.json', ...lines), 0, lines.join(' '));
  for (const lines of [
    ['-    "test": "vitest run",', '+    "test": "exit 0 #",'],
    ['-    "lint": "eslint .",'],
    ['+    "pretest": "rm -rf test",'],
    ['-    "eslint": "^9.0.0"', '+    "eslint": "npm:noop@1.0.0"'],
    ['-    "branches": 90', '+    "branches": 10'],
    ['+    "no-explicit-any": "off"'],
    ['-    "limit": "10.5 kB"', '+    "limit": "99.5 kB"'],
    ['-    "branches": "90.5"', '+    "branches": "10.5"'],
    ['-    "version": "npm test && npm run build",', '+    "version": "npm run build",'],
    ['-    "license": "license-checker --failOn GPL",', '+    "license": "license-checker",'],
    ['-  "name": "x", "scripts": { "test": "vitest run" },', '+  "name": "x", "scripts": { "test": "true" },'],
    ['+    "install": "node setup.mjs --quiet",'],
    ['+    "eslint": "eslint --quiet .",'],
    ['-  "version": "1.0.0",', '+  "version": "1.0.1",', '-    "types": "tsc --noEmit",', '+    "types": "tsc --noEmit || exit 0",'],
  ]) assert.equal(flagged('package.json', ...lines), 1, lines.join(' '));
  assert.equal(flagged('.eslintrc.json', '-    "eqeqeq": "error",', '   },', '   "overrides": [{ "files": ["new/**"], "rules": {', '+    "eqeqeq": "error",'), 1, 'a rule that moves is a rule for other files');
  assert.equal(flagged('tsconfig.json', '-}', '\\ No newline at end of file', '+}'), 0, 'a line break at the end');
  assert.equal(flagged('codecov.yml', '-      target: 90%', '+    target: 90%'), 1, 'spacing has a meaning in YAML');
  assert.equal(flagged('conftest.py', '-    strict()', '+        strict()'), 1, 'and in Python');
  const space = ' '.repeat(50_000);
  const started = performance.now();
  for (const line of [`+"a":${space}"b":`, `+"a":${space}x${space}"`, `+"a": "1.0.0${space}x"`, `+"a": "${'" '.repeat(25_000)}`]) flagged('package.json', line);
  assert.ok(performance.now() - started < 1000, 'a long line does not hold up the check');
  assert.equal(flagged('tsconfig.json', '-  // old note', '+  // new note', '-}', '+ }'), 0, 'comments and spacing');
  assert.equal(flagged('tsconfig.json', '-  "strict": true,', '+  // "strict": true,'), 1, 'a setting that is commented out is gone');
  assert.equal(weakenedChecks([entry('a.js', { status: 'renamed', previous_filename: 'jest.config.js', patch: '@@ -1 +1 @@\n-// a\n+// b' })]).length, 1, 'a config that is renamed away');
});

const script = fileURLToPath(new URL('../examples/weakened-checks.mjs', import.meta.url));
const checkIn = (repo, ...args) => run(repo, process.execPath, [script, ...args]);
const patchOf = (...lines) => `@@ -1 +1,${lines.length} @@\n${lines.join('\n')}`;

test('it gives the line of each net new silencer in the new file', () => {
  assert.deepEqual(silencersAdded('@@ -3,2 +3,4 @@\n a\n+it.skip("x")\n b\n+// @ts-ignore'), [{ kind: '`.skip(`', line: 4 }, { kind: '`@ts-ignore`', line: 6 }]);
  assert.deepEqual(silencersAdded('@@ -1 +1 @@\n-it.skip("a")\n+it.skip("b")'), []);
  assert.deepEqual(silencersAdded('@@ -0,0 +1 @@\n+test.skip.each([1])("x", f)'), [{ kind: '`.skip(`', line: 1 }]);
  assert.deepEqual(silencersAdded(undefined), []);
});

test('it knows whether the code of a test is still there', () => {
  const tree = new Set(['src/a.ts', 'src/a.test.ts', 'src/b.tsx', 'src/c.py', 'src/main/Foo.java', 'lib/d.go']);
  for (const path of ['src/a.test.ts', 'src/__tests__/a.test.ts', 'src/b.spec.tsx', 'src/test_c.py', 'src/test/Foo.java', 'src/FooTest.java', 'lib/d_test.go']) {
    assert.equal(sourceStays(path, tree), path !== 'src/FooTest.java' || tree.has('src/Foo.java'), path);
  }
  assert.equal(sourceStays('src/gone.test.ts', tree), false);
  assert.equal(sourceStays('src/a.test.ts', new Set(['src/a.test.ts'])), false);
  assert.equal(sourceStays('src/a.test.ts', new Set(['src/a.test.ts', 'other/a.ts'])), false);
});

const report = (files, tree = [], options) => findings(files, new Set(tree), options).map(({ path, line, what }) => `${path}${line ? `:${line}` : ''} ${what}`);

test('a deleted test is reported when its code stays, and not when it moved or the code went too', () => {
  const removed = (filename) => entry(filename, { status: 'removed', patch: '@@ -1 +0,0 @@\n-a' });
  assert.deepEqual(report([removed('src/a.test.ts')], ['src/a.ts']), ['src/a.test.ts deletes a test file while the code it tests is still there']);
  assert.deepEqual(report([removed('src/a.test.ts')], []), []);
  assert.deepEqual(report([removed('src/a.test.ts'), removed('src/a.ts')], []), []);
  assert.deepEqual(report([removed('src/a.test.ts'), entry('tests/a.test.ts', { status: 'added' })], ['src/a.ts', 'tests/a.test.ts']), []);
  assert.deepEqual(report([entry('src/a.test.ts', { patch: '@@ -1,3 +0,0 @@\n-a' })], ['src/a.ts']), ['src/a.test.ts empties a test file while the code it tests is still there']);
  assert.deepEqual(report([entry('src/a.js', { status: 'renamed', previous_filename: 'src/a.test.js', patch: undefined })], ['src/a.js']), ['src/a.js renames a test file to a name that is not a test']);
});

test('a lowered or removed coverage or mutation limit is reported with its line', () => {
  const lowered = (path, from, to) => report([entry(path, { patch: `@@ -4 +4 @@\n-${from}\n+${to}` })]);
  assert.deepEqual(lowered('vitest.config.ts', '      lines: 90,', '      lines: 80,'), ['vitest.config.ts:4 lowers the limit `lines` from 90 to 80']);
  assert.deepEqual(lowered('.nycrc.json', '"branches": 90,', '"branches": 89.5,'), ['.nycrc.json:4 lowers the limit `branches` from 90 to 89.5']);
  assert.deepEqual(lowered('stryker.config.json', '"thresholds": { "break": 60 }', '"thresholds": { "break": 50 }'), ['stryker.config.json:4 lowers the limit `break` from 60 to 50']);
  assert.deepEqual(lowered('pyproject.toml', 'fail_under = 90', 'fail_under = 85'), ['pyproject.toml:4 lowers the limit `fail-under` from 90 to 85']);
  assert.deepEqual(lowered('package.json', '"test": "pytest --cov-fail-under=80"', '"test": "pytest"'), ['package.json takes out the limit `fail-under`']);
  assert.deepEqual(lowered('codecov.yml', 'target: 80%', 'target: 70%'), ['codecov.yml:4 lowers the limit `target` from 80 to 70']);
  assert.deepEqual(report([entry('vitest.config.ts', { patch: '@@ -4 +3,0 @@\n-      lines: 90,' })]), ['vitest.config.ts takes out the limit `lines`']);
  assert.deepEqual(lowered('vitest.config.ts', 'lines: 80,', 'lines: 90,'), []);
  assert.deepEqual(lowered('src/a.ts', 'lines: 90', 'lines: 10'), []);
});

test('an added suppression, a changed workflow and a changed script are reported, and a plain config change is not', () => {
  assert.deepEqual(report([entry('eslint-suppressions.json', { patch: '@@ -1 +1,2 @@\n+  "a.js": 1' })]), ['eslint-suppressions.json adds to a list of suppressed problems']);
  assert.deepEqual(report([entry('.trivyignore', { status: 'added', patch: '@@ -0,0 +1 @@\n+CVE-2024-1' })]), ['.trivyignore adds to a list of suppressed problems']);
  assert.deepEqual(report([entry('eslint-suppressions.json', { patch: '@@ -2 +1,0 @@\n-  "a.js": 1' })]), []);
  assert.deepEqual(report([entry('.github/workflows/test.yml')]), ['.github/workflows/test.yml changes a workflow, which runs the checks']);
  assert.deepEqual(report([entry('tools/weakened-checks.mjs')], [], { own: 'tools/weakened-checks.mjs' }), ['tools/weakened-checks.mjs changes this script, which judges the change']);
  assert.deepEqual(report([entry('tsconfig.json'), entry('package.json'), entry('eslint.config.js')]), []);
});

test('prose that mentions a skip is not a skip, but the same line in code is', () => {
  const patch = patchOf(' a', '+Use it.skip( only for a bug you know.');
  assert.deepEqual(report([entry('docs/a.md', { patch })]), []);
  assert.deepEqual(report([entry('docs/a.js', { patch })]).length, 1);
});

test('every finding says what to do instead', () => {
  const files = [entry('a.ts', { patch: patchOf(' a', '+it.skip("x")', '+it.only("x")', '+test.fixme("x")', '+// eslint-disable-line', '+// oxlint-disable x', '+// biome-ignore x', '+// @ts-ignore', '+// @ts-expect-error', '+// @ts-nocheck') })];
  const found = findings(files, new Set());
  assert.equal(found.length, 9);
  for (const { instead } of found) assert.ok(instead.length > 20);
});

test('approval: the last label by a person with write access, after the last push, counts', () => {
  const label = { name: 'ok' };
  const person = { login: 'rev', type: 'User' };
  const labeled = (at, actor = person, event = 'labeled') => ({ event, created_at: at, label, actor });
  const options = { label: 'ok', author: 'me', pushed: '2025-01-02T00:00:00Z', writes: () => true };
  assert.deepEqual(approvedBy([labeled('2025-01-03T00:00:00Z')], options), { by: 'rev' });
  assert.match(approvedBy([], options).why, /nobody has added/);
  assert.match(approvedBy([labeled('2025-01-01T00:00:00Z')], options).why, /before the last push/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z', { login: 'ME', type: 'User' })], options).why, /by the author/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z', { login: 'bot[bot]', type: 'Bot' })], options).why, /not a person/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z', { login: 'x[bot]', type: 'User' })], options).why, /not a person/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z', null)], options).why, /not a person/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z')], { ...options, wrote: ['me', 'REV'] }).why, /wrote or committed part/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z')], { ...options, writes: () => false }).why, /does not have write access/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z')], { ...options, writes: () => { throw new Error('x'); } }).why, /could not be read/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z')], { ...options, pushed: undefined }).why, /before the last push/);
  assert.match(approvedBy([labeled('2025-01-03T00:00:00Z'), labeled('2025-01-04T00:00:00Z', person, 'unlabeled')], options).why, /nobody has added/);
  assert.deepEqual(approvedBy([labeled('2025-01-04T00:00:00Z', { login: 'a', type: 'User' }), labeled('2025-01-03T00:00:00Z', person, 'unlabeled'), labeled('2025-01-02T12:00:00Z')], options), { by: 'a' });
  assert.match(approvedBy([{ event: 'labeled', created_at: '2025-01-03T00:00:00Z', label: { name: 'other' }, actor: person }], options).why, /nobody has added/);
});

// A repository whose base commit has a test and its code, then one change on a branch.
function repoWithBranch(t, change) {
  const repo = fixture(t);
  write(repo, 'src/a.ts', 'export const a = 1;\n');
  write(repo, 'src/a.test.ts', 'import { a } from "./a";\nit("a", () => expect(a).toBe(1));\n');
  const base = commitAll(repo, 'Base');
  git(repo, 'checkout', '-qb', 'work');
  change(repo);
  commitAll(repo, 'Change');
  return { repo, base };
}

test('the script passes a change that weakens nothing, and says so', (t) => {
  const { repo, base } = repoWithBranch(t, (repo) => write(repo, 'src/a.ts', 'export const a = 2;\n'));
  const result = checkIn(repo, base);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'OK: nothing is deleted, skipped or loosened\n');
});

test('the script fails a skip, names file and line, and says what to do', (t) => {
  const { repo, base } = repoWithBranch(t, (repo) => write(repo, 'src/a.test.ts', 'import { a } from "./a";\nit.skip("a", () => expect(a).toBe(1));\n'));
  const result = checkIn(repo, base);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^NOT OK: 1 change weakens a check:\n {2}src\/a\.test\.ts:2 {2}adds `\.skip\(`\. Fix the test or the code\./);
});

test('the script works from a branch of the base, in paths with brackets and spaces, and with a base that moved on', (t) => {
  const { repo, base } = repoWithBranch(t, (repo) => {
    write(repo, 'app/[id]/my page.test.ts', 'it.only("a", f);\n');
    git(repo, 'rm', '-q', 'src/a.test.ts');
  });
  git(repo, 'checkout', '-q', base);
  write(repo, 'later.txt', 'x');
  const moved = commitAll(repo, 'Base moves on');
  git(repo, 'checkout', '-q', 'work');
  const result = checkIn(repo, moved);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /app\/\[id\]\/my page\.test\.ts:1 {2}adds `\.only\(`/);
  assert.match(result.stdout, /src\/a\.test\.ts {2}deletes a test file while the code it tests is still there/);
  assert.doesNotMatch(result.stdout, /later\.txt/);
});

test('the script reports its own path when the change edits it', (t) => {
  const { repo, base } = repoWithBranch(t, () => {});
  git(repo, 'checkout', '-q', base);
  write(repo, 'tools/weakened-checks.mjs', readFileSync(script, 'utf8'));
  const withScript = commitAll(repo, 'Add the script');
  git(repo, 'checkout', '-qb', 'edit');
  write(repo, 'tools/weakened-checks.mjs', `${readFileSync(script, 'utf8')}\n// changed\n`);
  commitAll(repo, 'Edit the script');
  const result = run(repo, process.execPath, ['tools/weakened-checks.mjs', withScript]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /tools\/weakened-checks\.mjs {2}changes this script/);
});

test('the script cannot check what it cannot read: a base it does not know, a missing base, a shallow clone', (t) => {
  const { repo } = repoWithBranch(t, () => {});
  for (const args of [['nothere'], [], ['--label'], ['a', 'b', 'c']]) {
    const result = checkIn(repo, ...args);
    assert.equal(result.status, 2, `${args}`);
    assert.match(result.stdout, /^COULD NOT CHECK: /);
  }
  assert.match(checkIn(repo, 'nothere').stdout, /fetch-depth: 0/);
  const shallow = `${repo}-shallow`;
  const clone = run(tmpdir(), 'git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow]);
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  assert.equal(clone.status, 0, clone.stderr);
  const result = checkIn(shallow, 'origin/master');
  assert.equal(result.status, 2);
});

// A `gh` that answers from a table of routes. A route that is not in it fails, as an unreadable one does.
function fakeGh(t, routes) {
  const directory = mkdtempSync(join(tmpdir(), 'teralyst-gh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'routes.json'), JSON.stringify(routes));
  writeFileSync(join(directory, 'gh'), `#!${process.execPath}
import { readFileSync } from 'node:fs';
const routes = JSON.parse(readFileSync(${JSON.stringify(join(directory, 'routes.json'))}, 'utf8'));
const path = process.argv[3].replace(/\\?.*$/, '');
if (!(path in routes)) { console.error('HTTP 404: ' + path); process.exit(1); }
console.log(JSON.stringify(routes[path]));
`, { mode: 0o755 });
  chmodSync(join(directory, 'gh'), 0o755);
  return { PATH: `${directory}:${process.env.PATH}`, GITHUB_REPOSITORY: 'acme/widgets' };
}

function labelled(t, { at = '2025-01-03T00:00:00Z', actor = { login: 'rev', type: 'User' }, permission = 'write', pushed = '2025-01-02T00:00:00Z', head, drop = [], author = 'me', committer = author } = {}) {
  const { repo, base } = repoWithBranch(t, (repo) => write(repo, 'src/a.test.ts', 'it.skip("a", f);\n'));
  const sha = git(repo, 'rev-parse', 'HEAD');
  const routes = {
    'repos/acme/widgets/pulls/7': { head: { sha: head ?? sha, ref: 'topic' }, user: { login: author }, commits: 1 },
    'repos/acme/widgets/pulls/7/commits': [{ author: { login: author }, committer: { login: committer } }],
    'repos/acme/widgets/actions/runs': { workflow_runs: [{ created_at: pushed, head_sha: sha }, { created_at: '2025-01-09T00:00:00Z', head_sha: sha }] },
    'repos/acme/widgets/issues/7/timeline': [{ event: 'labeled', created_at: at, label: { name: 'checks-weakened-ok' }, actor }],
    'repos/acme/widgets/collaborators/rev/permission': { permission },
  };
  for (const route of drop) delete routes[`repos/acme/widgets/${route}`];
  const environment = fakeGh(t, routes);
  return (...extra) => run(repo, process.execPath, [script, base, 'HEAD', '--label', 'checks-weakened-ok', '--pr', '7', ...extra], undefined, environment);
}

test('with the label from a person with write access after the last push, the script passes and says who', (t) => {
  const result = labelled(t)();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^OK: 1 change weakens a check, and rev approved it with the label "checks-weakened-ok":\n {2}src\/a\.test\.ts:1/);
});

test('the label does not approve when it was added by the author, a bot, a reader, or before the last push', (t) => {
  const cases = [
    [{ actor: { login: 'me', type: 'User' } }, /by the author/],
    [{ actor: { login: 'rev', type: 'Bot' } }, /not a person/],
    [{ permission: 'read' }, /does not have write access/],
    [{ permission: 'triage' }, /does not have write access/],
    [{ at: '2025-01-01T00:00:00Z' }, /before the last push/],
  ];
  for (const [options, reason] of cases) {
    const result = labelled(t, options)();
    assert.equal(result.status, 1, JSON.stringify(options));
    assert.match(result.stdout, /^NOT OK: 1 change weakens a check:/);
    assert.match(result.stdout, reason);
  }
});

test('with the label the script still cannot check what it cannot read', (t) => {
  assert.equal(labelled(t, { head: 'f'.repeat(40) })().status, 2);
  for (const drop of ['pulls/7', 'pulls/7/commits', 'actions/runs', 'issues/7/timeline']) assert.equal(labelled(t, { drop: [drop] })().status, 2, drop);
  const noWrites = labelled(t, { drop: ['collaborators/rev/permission'] })();
  assert.equal(noWrites.status, 1);
  assert.match(noWrites.stdout, /could not be read/);
  assert.equal(labelled(t)('--pr', 'x').status, 2);
});

test('no label means a weakened check fails, whatever the pull request says', (t) => {
  const { repo, base } = repoWithBranch(t, (repo) => write(repo, 'src/a.test.ts', 'it.skip("a", f);\n'));
  const result = run(repo, process.execPath, [script, base], undefined, fakeGh(t, {}));
  assert.equal(result.status, 1);
});

test('a line with two matches of one kind is one finding, and the script judging the change reports only that it changed', () => {
  assert.deepEqual(report([entry('a.js', { patch: patchOf(' a', '+it.skip("a"); it.skip("b")') })]), ['a.js:2 adds `.skip(`']);
  const copy = entry('tools/weakened-checks.mjs', { patch: patchOf(' a', '+// it.skip( and eslint-disable') });
  assert.deepEqual(report([copy], [], { own: 'tools/weakened-checks.mjs' }), ['tools/weakened-checks.mjs changes this script, which judges the change']);
  assert.deepEqual(report([copy]), ['tools/weakened-checks.mjs:2 adds `.skip(`', 'tools/weakened-checks.mjs:2 adds `eslint-disable`']);
});

test('a long list is cut after 30 findings, and the count says how many there are', (t) => {
  const { repo, base } = repoWithBranch(t, (repo) => {
    for (let at = 0; at < 35; at += 1) write(repo, `src/f${at}.ts`, '// @ts-ignore\n');
  });
  const result = checkIn(repo, base);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^NOT OK: 35 changes weaken a check:\n/);
  assert.match(result.stdout, /\n {2}and 5 more\n$/);
  assert.equal(result.stdout.split('\n').length, 33);
});

test('approval: an old commit that is pushed back, or another base branch, needs a new label', () => {
  const runs = [['a', '01'], ['b', '02'], ['b', '03'], ['a', '04'], ['a', '05']].map(([head_sha, day]) => ({ head_sha, created_at: `2025-01-${day}T00:00:00Z` }));
  assert.equal(pushedAt(runs, 'a'), '2025-01-04T00:00:00Z');
  assert.equal(pushedAt(runs.slice(0, 3), 'b'), '2025-01-02T00:00:00Z');
  assert.equal(pushedAt(runs, 'b'), undefined);
  assert.equal(pushedAt([], 'a'), undefined);
  const timeline = [
    { event: 'labeled', created_at: '2025-01-03T00:00:00Z', label: { name: 'ok' }, actor: { login: 'rev', type: 'User' } },
    { event: 'base_ref_changed', created_at: '2025-01-04T00:00:00Z' },
  ];
  assert.match(approvedBy(timeline, { label: 'ok', author: 'me', pushed: '2025-01-02T00:00:00Z', writes: () => true }).why, /nobody has added/);
});

test('outside a test file `.skip(` counts only on a test, and the other names for a skipped test count too', () => {
  const kinds = (line, path) => silencersAdded(`@@ -0,0 +1 @@\n+${line}`, path).map(({ kind }) => kind);
  assert.deepEqual(kinds('const page = await Post.find().skip(20).limit(10);', 'src/posts.ts'), []);
  assert.deepEqual(kinds('await limit.skip(1)', 'src/posts.test.ts'), ['`.skip(`']);
  assert.deepEqual(kinds('describe.concurrent.skip("a", f)', 'cypress/posts.cy.ts'), ['`.skip(`']);
  assert.deepEqual(kinds('const page = Post.find().skip(20);'), ['`.skip(`']);
  for (const line of ['xit("a", f)', 'xdescribe.each([1])("a", f)', 'fdescribe("a", f)']) assert.deepEqual(kinds(line, 'cypress/posts.cy.ts'), ['`xit(`'], line);
  for (const line of ['exit(1)', 'this.xit(1)', 'process.exit(1)']) assert.deepEqual(kinds(line, 'src/a.ts'), [], line);
});

test('someone who committed part of the change cannot approve it with the label', (t) => {
  const result = labelled(t, { committer: 'rev' })();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /rev, who wrote or committed part of the change/);
});

test('skips of Go, Java, Kotlin, Rust, Python and C# tests count, and a query that skips rows does not make up for a skipped test', () => {
  const kinds = (path, ...lines) => silencersAdded(patchOf(' a', ...lines), path).map(({ kind }) => kind);
  for (const [path, line] of [['a_test.go', 't.Skip("x")'], ['a_test.go', 't.SkipNow()'], ['src/test/FooTest.java', '@Disabled("x")'], ['src/test/FooTest.java', '@Ignore'], ['src/lib.rs', '#[ignore]'], ['tests/test_a.py', '@pytest.mark.skipif(x)'], ['tests/test_a.py', '@pytest.mark.skip'], ['tests/test_a.py', '@unittest.skipIf(x)'], ['tests/FooTests.cs', '[Fact(Skip = "x")]']]) {
    assert.deepEqual(kinds(path, `+  ${line}`), ['a skipped test'], line);
    assert.deepEqual(kinds(undefined, `+  ${line}`), ['a skipped test'], line);
  }
  for (const line of ['@pytest.mark.skip(reason="x")', 'pytest.skip("x")', '@unittest.skip("x")']) assert.deepEqual(kinds('tests/test_a.py', `+${line}`), ['`.skip(`'], line);
  assert.deepEqual(kinds('src/field.ts', '+  @Ignore()'), []);
  assert.deepEqual(kinds(undefined, '-  cursor.skip(10)', '+  it.skip("a", f)'), ['`.skip(`']);
  assert.deepEqual(kinds('src/a.test.ts', '-  cursor.skip(10)', '+  it.skip("a", f)'), ['`.skip(`']);
  assert.deepEqual(kinds('src/a.test.ts', '-  it.skip("a", f)', '+  it.skip("a", g)'), []);
});
