import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commitAll, git, run, write } from './helpers.mjs';

const checker = fileURLToPath(new URL('../examples/regression-check.mjs', import.meta.url));
const old = 'export const add = (a, b) => a - b;\n';
const fixed = 'export const add = (a, b) => a + b;\nexport const twice = (a) => add(a, a);\n';
const asserts = (body, imports = '') => `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add${imports} } from './lib.mjs';\n${body}\n`;
const proves = asserts("test('adds', () => assert.equal(add(2, 3), 5));");

// A repository on branch `main` with the old code, and a commit on top that holds the fix and `files`. HEAD is on the fix.
function fixRepo(t, files = { 'lib.test.mjs': proves }, { before = {}, packageJson = { name: 'sample', type: 'module' }, oldCode = old, newCode = fixed } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'teralyst-regression-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'maintenance.auto', 'false');
  git(repo, 'config', 'user.name', 'Verification Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  write(repo, 'package.json', JSON.stringify(packageJson));
  write(repo, 'lib.mjs', oldCode);
  for (const [path, text] of Object.entries(before)) write(repo, path, text);
  commitAll(repo, 'Base');
  git(repo, 'switch', '-q', '-c', 'fix');
  write(repo, 'lib.mjs', newCode);
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'fix: add the amounts');
  return repo;
}

const check = (repo, environment = {}) => run(repo, process.execPath, [checker, 'main'], undefined, environment);
const verdict = ({ stdout }) => stdout.trim();
const clean = (repo) => assert.equal(git(repo, 'status', '--porcelain', '-uno'), '');
const read = (repo, path) => readFileSync(join(repo, path), 'utf8');

// Stands in for Vitest or Jest. Test files default-export { name: function }, and the report has the keys the real runners write
// (checked against Vitest 5.1.2 and Jest 30.5.2, whose reports were captured by running both on sample tests).
// STANDIN_HANG_FROM=n makes the nth run hang, and STANDIN_BAD=1 writes a report that is not JSON.
function standIn(repo, name) {
  const bin = name === 'vitest' ? 'vitest.mjs' : 'bin/jest.js';
  write(repo, `node_modules/${name}/package.json`, JSON.stringify({ name, version: '0.0.0', ...(name === 'vitest' ? { bin: { vitest: './vitest.mjs' } } : { bin: './bin/jest.js' }) }));
  write(repo, `node_modules/${name}/${bin}`, `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const args = process.argv.slice(2);
const logs = process.env.STANDIN_DIR;
appendFileSync(logs + '/calls.jsonl', JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
appendFileSync(logs + '/count', 'x');
const count = readFileSync(logs + '/count', 'utf8').length;
if (count >= Number(process.env.STANDIN_HANG_FROM ?? 1e9)) {
  writeFileSync(logs + '/hung', 'yes');
  setInterval(() => {}, 1000);
} else {
  const out = args.find((arg) => arg.startsWith('--outputFile=')).slice('--outputFile='.length);
  const files = args.filter((arg) => !arg.startsWith('-') && arg !== 'run');
  const jest = ${name === 'jest'};
  if (jest && !args.includes('--runTestsByPath')) process.exit(1);
  const now = Date.now();
  const testResults = [];
  for (const file of [...files, ...(process.env.STANDIN_EXTRA ? ['extra.test.mjs'] : [])]) {
    const result = { assertionResults: [], startTime: now, endTime: now, status: 'passed', message: '', name: resolve(file) };
    try {
      const tests = file === 'extra.test.mjs' ? { 'always fails': () => { throw new Error('nothing to do with the fix'); } } : (await import(pathToFileURL(resolve(file)))).default;
      for (const [title, fn] of Object.entries(tests)) {
        let failure;
        try { await fn(); } catch (error) { failure = error.stack; }
        result.assertionResults.push({ ancestorTitles: [], fullName: title, status: failure ? 'failed' : 'passed', title, ...(jest ? { failureDetails: [], numPassingAsserts: 0 } : { duration: 1, meta: {}, tags: [], benchmarks: [] }), failureMessages: failure ? [failure] : [] });
      }
      if (result.assertionResults.some((t) => t.status === 'failed')) result.status = 'failed';
    } catch (error) {
      Object.assign(result, { status: 'failed', message: (jest ? '  ● Test suite failed to run\\n\\n    ' : '') + error.message });
    }
    testResults.push(result);
  }
  writeFileSync(out, process.env.STANDIN_BAD ? '{ not json' : JSON.stringify({ numTotalTests: 0, success: true, testResults }));
}
`);
}

function runnerEnvironment(t) {
  const dir = mkdtempSync(join(tmpdir(), 'teralyst-standin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { STANDIN_DIR: dir };
}
const calls = (environment) => readFileSync(join(environment.STANDIN_DIR, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const unit = (body) => `import { add } from './lib.mjs';\nexport default {\n${body}\n};\n`;

test('a test that fails without the fix proves it, and the fix is back afterwards', (t) => {
  const repo = fixRepo(t);
  const result = check(repo);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(verdict(result), /^PROVEN: 1 test\(s\) fail without the fix, for example "lib\.test\.mjs > adds"/);
  assert.equal(read(repo, 'lib.mjs'), fixed);
  clean(repo);
});

test('a fix with no test is not proven', (t) => {
  const repo = fixRepo(t, {});
  const result = check(repo);
  assert.equal(result.status, 1);
  assert.equal(verdict(result), 'NOT PROVEN: this fix has no test. Add one that fails without the fix');
  assert.equal(read(repo, 'lib.mjs'), fixed);
});

test('a test that proves nothing is not proven', (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': asserts("test('is true', () => assert.ok(true));") });
  const result = check(repo);
  assert.equal(result.status, 1, result.stdout);
  assert.match(verdict(result), /^NOT PROVEN: every changed test also passes without the fix \(lib\.test\.mjs\)$/);
  clean(repo);
});

test('a change with no source file needs nothing', (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': proves }, { newCode: old });
  const result = check(repo);
  assert.equal([result.status, verdict(result)].join(' '), '0 NOT NEEDED: no source files changed');
});

test('a missing name is could-not-check: a function the fix added, or an export it added', (t) => {
  const calling = fixRepo(t, { 'lib.test.mjs': asserts("test('doubles', () => assert.equal(twice(4), 8));", ', twice').replace("import { add, twice }", "import * as lib from './lib.mjs';\nimport { add }").replace('twice(4)', 'lib.twice(4)') });
  const result = check(calling);
  assert.equal(result.status, 2, result.stdout);
  assert.match(verdict(result), /^COULD NOT CHECK: the test needs code the fix added, or timed out: lib\.test\.mjs > doubles: lib\.twice is not a function$/);
  clean(calling);

  const importing = fixRepo(t, { 'lib.test.mjs': asserts("test('doubles', () => assert.equal(twice(4), 8));", ', twice') });
  const second = check(importing);
  assert.equal(second.status, 2, second.stdout);
  assert.match(verdict(second), /^COULD NOT CHECK: the test needs code the fix added, or timed out: lib\.test\.mjs: .*twice/);
  clean(importing);
});

test('a crash without the fix counts as a failure', (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': proves }, { oldCode: 'export const add = (a, b) => a.value + b.value;\n' });
  const result = check(repo);
  assert.equal(result.status, 0, result.stdout);
  assert.match(verdict(result), /^PROVEN: .*lib\.test\.mjs > adds": /);
});

test('a test that times out without the fix is could-not-check, and so is a run that never ends', (t) => {
  const waiting = "const never = async () => { await new Promise(() => {}); };\ntest('adds', { timeout: 100 }, async () => { if (add(2, 3) !== 5) await never(); });";
  const repo = fixRepo(t, { 'lib.test.mjs': asserts(waiting) });
  const result = check(repo);
  assert.equal(result.status, 2, result.stdout);
  assert.match(verdict(result), /^COULD NOT CHECK: the test needs code the fix added, or timed out: lib\.test\.mjs > adds: test timed out after 100ms$/);

  const hanging = fixRepo(t, { 'lib.test.mjs': asserts("test('adds', async () => { if (add(2, 3) !== 5) await new Promise(() => {}); });") });
  const slow = check(hanging, { REGRESSION_TIMEOUT_MS: '2500' });
  assert.equal(slow.status, 2, slow.stdout);
  assert.match(verdict(slow), /^COULD NOT CHECK: tests did not start without the fix: timed out$/);
  assert.equal(read(hanging, 'lib.mjs'), fixed);
  clean(hanging);
});

test('a helper under tests/ stays as the fix has it, so the test can still use it', (t) => {
  const helper = asserts("import { five } from './tests/helper.mjs';\ntest('adds', () => assert.equal(add(2, 3), five));");
  const result = check(fixRepo(t, { 'lib.test.mjs': helper, 'tests/helper.mjs': 'export const five = 5;\n' }));
  assert.equal(result.status, 0, result.stdout);
});

test('data left by the first run that fails the second run is could-not-check, not a proof', (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': asserts(`import { existsSync, writeFileSync } from 'node:fs';
test('adds', () => {
  const first = !existsSync('leftover.txt');
  writeFileSync('leftover.txt', 'x');
  assert.ok(first, 'leftover data');
  assert.equal(add(2, 3), 5);
});`) });
  const result = check(repo);
  assert.equal(result.status, 2, result.stdout);
  assert.match(verdict(result), /^COULD NOT CHECK: this test also fails when rerun with the fix, so it is flaky or depends on leftover data: lib\.test\.mjs > adds$/);
  clean(repo);
});

test('it refuses a checkout with uncommitted changes and leaves them alone', (t) => {
  const repo = fixRepo(t);
  write(repo, 'lib.mjs', `${fixed}// my work in progress\n`);
  const result = check(repo);
  assert.equal(result.status, 2);
  assert.equal(verdict(result), 'COULD NOT CHECK: the working tree has uncommitted changes');
  assert.equal(read(repo, 'lib.mjs'), `${fixed}// my work in progress\n`);
  git(repo, 'checkout', '--', 'lib.mjs');
  write(repo, 'staged.txt', 'staged');
  git(repo, 'add', 'staged.txt');
  assert.equal(check(repo).status, 2);
  assert.equal(git(repo, 'status', '--porcelain'), 'A  staged.txt');
});

test('an untracked file is never lost, not even one where a deleted source file would come back', (t) => {
  const repo = fixRepo(t);
  write(repo, 'notes.txt', 'my notes\n');
  write(repo, 'scratch/data.json', '{}\n');
  const result = check(repo);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(read(repo, 'notes.txt'), 'my notes\n');
  assert.equal(read(repo, 'scratch/data.json'), '{}\n');

  const deleting = fixRepo(t, { 'lib.test.mjs': proves }, { before: { 'legacy.mjs': 'export const legacy = 1;\n' } });
  git(deleting, 'rm', '-q', 'legacy.mjs');
  commitAll(deleting, 'Delete the legacy file');
  write(deleting, 'legacy.mjs', 'not in git, and mine\n');
  const refused = check(deleting);
  assert.equal(refused.status, 2, refused.stdout);
  assert.match(verdict(refused), /^COULD NOT CHECK: legacy\.mjs exists but is not in Git/);
  assert.equal(read(deleting, 'legacy.mjs'), 'not in git, and mine\n');
});

test('a source file the fix deleted comes back for the second run, and a file it added goes away', (t) => {
  const repo = fixRepo(t, {
    'lib.test.mjs': asserts("import { existsSync } from 'node:fs';\ntest('the helper is gone', () => assert.ok(!existsSync('helper.mjs') && add(2, 3) === 5));"),
  }, { before: { 'helper.mjs': 'export const x = 1;\n' } });
  git(repo, 'rm', '-q', 'helper.mjs');
  write(repo, 'extra.mjs', 'export const y = 2;\n');
  commitAll(repo, 'Swap helper for extra');
  const result = check(repo);
  assert.equal(result.status, 0, result.stdout);
  clean(repo);
  assert.ok(!existsSync(join(repo, 'helper.mjs')));
  assert.equal(read(repo, 'extra.mjs'), 'export const y = 2;\n');
});

test('the runner failing, or the report being unreadable, still puts the fix back', (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': unit("  adds: () => { if (add(2, 3) !== 5) throw new Error('nope'); },") }, { packageJson: { name: 'sample', type: 'module', devDependencies: { vitest: '*' } } });
  standIn(repo, 'vitest');
  git(repo, 'checkout', '-q', 'fix');
  const environment = { ...runnerEnvironment(t), STANDIN_BAD: '1' };
  const result = check(repo, environment);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(verdict(result), /^COULD NOT CHECK: the check itself failed: /);
  assert.equal(read(repo, 'lib.mjs'), fixed);
  clean(repo);
});

test('Ctrl-C in the middle of the run puts the fix back, keeps untracked files and stops the runner', async (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': unit("  adds: () => { if (add(2, 3) !== 5) throw new Error('nope'); },") }, { packageJson: { name: 'sample', type: 'module', devDependencies: { vitest: '*' } } });
  standIn(repo, 'vitest');
  write(repo, 'notes.txt', 'mine\n');
  const environment = { ...runnerEnvironment(t), STANDIN_HANG_FROM: '2' };
  const { NODE_TEST_CONTEXT, ...base } = process.env;
  const child = spawn(process.execPath, [checker, 'main'], { cwd: repo, env: { ...base, ...environment } });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  for (let waited = 0; !existsSync(join(environment.STANDIN_DIR, 'hung')); waited += 50) {
    assert.ok(waited < 20_000, 'the runner never reached the second run');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // In the middle of the second run the old code is in place.
  assert.equal(read(repo, 'lib.mjs'), old);
  child.kill('SIGINT');
  assert.equal(await exited, 2);
  assert.match(output, /^COULD NOT CHECK: stopped by SIGINT\. The checkout is as it was\.$/m);
  assert.equal(read(repo, 'lib.mjs'), fixed);
  assert.equal(read(repo, 'notes.txt'), 'mine\n');
  clean(repo);
});

test('"Regression check: none, because" sends a pull request to a person, and a proof still counts', (t) => {
  const none = fixRepo(t, {});
  const body = 'Fixes the sum.\n\nRegression check: none, because the old code gave the right answer, only slowly\n';
  const waived = check(none, { PR_BODY: body });
  assert.equal(waived.status, 2);
  assert.equal(verdict(waived), 'COULD NOT CHECK: the pull request says "Regression check: none, because the old code gave the right answer, only slowly". A person should read it. Without that line: this fix has no test. Add one that fails without the fix');
  for (const incomplete of ['Regression check: none', 'Regression check: none, because', 'Regression check: ok', 'Skip the regression check, because it is slow']) {
    assert.equal(check(none, { PR_BODY: incomplete }).status, 1, incomplete);
  }

  const proven = fixRepo(t);
  assert.equal(check(proven, { PR_BODY: body }).status, 0);
});

test('a runner is chosen for each test: Vitest or Jest from where the nearest package.json lists it, else node --test in its own package', (t) => {
  const passing = (name) => unit(`  '${name}': () => { if (add(2, 3) !== 5) throw new Error('nope'); },`);
  const repo = fixRepo(t, {
    'packages/web/package.json': JSON.stringify({ name: 'web', type: 'module', devDependencies: { vitest: '*' } }),
    'packages/web/src/web.test.mjs': passing('web adds').replace("'./lib.mjs'", "'../../../lib.mjs'"),
    'packages/api/package.json': JSON.stringify({ name: 'api', type: 'module', dependencies: { jest: '*' } }),
    'packages/api/test/deep/api.test.mjs': passing('api adds').replace("'./lib.mjs'", "'../../../../lib.mjs'"),
    'packages/tools/package.json': JSON.stringify({ name: 'tools', type: 'module' }),
    'packages/tools/tool.test.mjs': asserts("test('tool adds', () => assert.equal(add(2, 3), 5));").replace("'./lib.mjs'", "'../../lib.mjs'"),
  }, { packageJson: { name: 'mono', type: 'module', workspaces: ['packages/*'] } });
  standIn(repo, 'vitest');
  standIn(repo, 'jest');
  const environment = runnerEnvironment(t);
  const result = check(repo, environment);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [api, web] = calls(environment);
  const without = (call) => call.args.filter((arg) => !/^--(?:maxWorkers|outputFile)/.test(arg));
  assert.equal(web.cwd, realpathSync(join(repo, 'packages/web')));
  assert.deepEqual(without(web), ['run', 'src/web.test.mjs', '--reporter=json']);
  assert.ok(web.args.includes('--maxWorkers=3'));
  assert.equal(api.cwd, realpathSync(join(repo, 'packages/api')));
  assert.deepEqual(without(api), ['--runTestsByPath', 'test/deep/api.test.mjs', '--json']);
  // node --test has no stand-in: it ran for real, and its test is the third one that failed without the fix.
  assert.equal(calls(environment).length, 6, 'web and api each run with the fix, without it, and with it again');
  assert.match(verdict(result), /^PROVEN: 3 test\(s\) fail without the fix/);
  clean(repo);
});

test('results of files nobody changed are ignored', (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': unit("  'is true': () => {},") }, { packageJson: { name: 'sample', type: 'module', devDependencies: { vitest: '*' } } });
  standIn(repo, 'vitest');
  git(repo, 'checkout', '-q', 'fix');
  const result = check(repo, { ...runnerEnvironment(t), STANDIN_EXTRA: '1' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(verdict(result), /^NOT PROVEN: every changed test also passes/);
});

test('tests that fail even with the fix, a runner that is not installed, and no test that ran are could-not-check', (t) => {
  const red = fixRepo(t, { 'lib.test.mjs': asserts("test('adds', () => assert.equal(add(2, 3), 6));") });
  assert.match(verdict(check(red)), /^COULD NOT CHECK: tests fail even with the fix: lib\.test\.mjs > adds: /);
  const missing = fixRepo(t, { 'lib.test.mjs': proves }, { packageJson: { name: 'sample', type: 'module', devDependencies: { jest: '*' } } });
  const result = check(missing);
  assert.equal(result.status, 2);
  assert.match(verdict(result), /^COULD NOT CHECK: tests do not run with the fix: could not find jest from \./);
  clean(missing);
  const skipped = fixRepo(t, { 'lib.test.mjs': asserts("test('adds', { skip: true }, () => assert.equal(add(2, 3), 5));") });
  assert.equal(verdict(check(skipped)), 'COULD NOT CHECK: no test ran with the fix');
});

test('a crash before any test ran is could-not-check, never not-proven', (t) => {
  const repo = fixRepo(t, { 'lib.test.mjs': proves, 'pkg/package.json': '{ not json', 'pkg/a.test.mjs': proves });
  const result = check(repo);
  assert.equal(result.status, 2, result.stdout);
  assert.match(verdict(result), /^COULD NOT CHECK: the check itself failed: /);
  assert.equal(check(repo, { PR_BODY: '' }).status, 2);
  const unknownBase = run(repo, process.execPath, [checker, 'no-such-branch']);
  assert.equal(unknownBase.status, 2);
  clean(repo);
});

test('the script keeps itself to one readable file that does not end in -test.mjs', () => {
  assert.doesNotMatch(checker, /-test\.mjs$/);
  const text = readFileSync(checker, 'utf8');
  assert.ok(text.split('\n').length < 220, 'one script an agent can copy');
  assert.doesNotMatch(text, /from "\.\.?\//, 'it imports nothing from this package');
});

test('a test in a folder that does not load without the fix is could-not-check, also with node --test', (t) => {
  const repo = fixRepo(t, { 'src/lib.test.mjs': asserts("test('doubles', () => assert.equal(twice(4), 8));", ', twice').replace("'./lib.mjs'", "'../lib.mjs'") });
  const result = check(repo);
  assert.equal(result.status, 2, result.stdout);
  assert.match(verdict(result), /^COULD NOT CHECK: .*src\/lib\.test\.mjs: .*twice/);
  clean(repo);
});
