import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readFacts } from '../src/facts.mjs';
import protect from '../src/playbooks/protect-the-tests.mjs';
import { choose, formatOnly, suggestOnly } from '../src/suggest.mjs';
import { cli, commitAll, fixture, git, run, write } from './helpers.mjs';

const example = fileURLToPath(new URL('../examples/weakened-checks.mjs', import.meta.url));
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();

// The fixture with `count` commits that each skip a test in a file of their own.
function repoWith(t, { count = 5, extra = {}, files = {}, scripts, date } = {}) {
  const repo = fixture(t);
  if (scripts || Object.keys(extra).length) write(repo, 'package.json', JSON.stringify({ name: 'x', type: 'module', scripts: scripts ?? { test: 'vitest run' }, ...extra }));
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Setup');
  for (let at = 1; at <= count; at += 1) {
    write(repo, `src/s${at}.test.js`, `it.skip("a${at}", () => {});\n`);
    commitAll(repo, `Skip ${at}`, date);
  }
  return repo;
}
const detect = (repo) => protect.detect(readFacts(repo));
const because = (repo) => detect(repo).because;
const printed = (steps, at) => parse(/```yaml\n([\s\S]*?)\n\s*```/.exec(steps[at])[1].replace(/^ {3}/gm, ''));

test('5 commits in 90 days that add a skip apply, and the reason says how many, which, and that it does not show cheating', (t) => {
  const outcome = detect(repoWith(t));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'weakened-checks');
  assert.match(outcome.why[0], /^5 of 7 commits in the last 90 days add a skip or a silence \([0-9a-f]{7}: `\.skip\(`; [0-9a-f]{7}: `\.skip\(`; [0-9a-f]{7}: `\.skip\(`; more\)/);
  assert.match(outcome.why[1], /^This counts how often it happens, not whether anyone cheated/);
  assert.equal(outcome.fill.script, 'scripts/weakened-checks.mjs');
  assert.equal(outcome.fill.test, 'src/s1.test.js');
});

test('4 commits are too few, and commits older than 90 days do not count', (t) => {
  assert.match(because(repoWith(t, { count: 4 })), /^4 of 6 commits in the last 90 days add a skip or a silence, or delete a test while its code stays, and the trigger is 5$/);
  const old = repoWith(t, { count: 6, date: daysAgo(100) });
  commitAll(old, 'Recent');
  assert.match(because(old), /^0 of 1 commits in the last 90 days/);
  assert.match(because(repoWith(t, { count: 1 })), /^1 of 3 commits /);
});

test('each skip and silence counts once per commit, and only when it is net new', (t) => {
  const lines = ['it.skip("a", f)', 'describe.only("a", f)', 'test.fixme("a")', '// eslint-disable-next-line x', '// oxlint-disable x', '// biome-ignore lint: x', '// @ts-ignore', '// @ts-expect-error x', '// @ts-nocheck'];
  const repo = fixture(t);
  lines.forEach((line, at) => { write(repo, `src/f${at}.js`, `${line}\n`); commitAll(repo, `Add ${at}`); });
  const { found } = readFacts(repo).weakenings();
  assert.equal(found.length, 9);
  assert.deepEqual(found.map(({ kinds }) => kinds.length), Array(9).fill(1));
  // Reformatting a line that already had it adds nothing, and neither does prose, a fixture, a vendored file or a bot.
  write(repo, 'src/f0.js', 'it.skip("a", g)\n');
  commitAll(repo, 'Reformat');
  write(repo, 'docs/a.md', 'Use it.skip( for a known bug.\n');
  write(repo, 'test/fixtures/a.js', 'it.skip("x")\n');
  write(repo, 'vendor/a.js', 'it.skip("x")\n');
  commitAll(repo, 'Not code');
  write(repo, 'src/bot.js', 'it.skip("x")\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=renovate[bot]', '-c', 'user.email=bot@example.invalid', 'commit', '-qm', 'Bot');
  const after = readFacts(repo).weakenings();
  assert.equal(after.found.length, 9);
  assert.equal(after.total, 12);
});

test('a deleted test counts when its code stays, and not when it moved, or the code went with it, or it was not a test', (t) => {
  const repo = fixture(t);
  for (const name of ['a', 'b', 'c', 'd']) {
    write(repo, `src/${name}.js`, 'export {};\n');
    write(repo, `src/${name}.test.js`, 'x\n');
  }
  write(repo, 'src/notes.txt', 'x\n');
  commitAll(repo, 'Base');
  git(repo, 'rm', '-q', 'src/a.test.js');
  commitAll(repo, 'Delete a test');
  mkdirSync(join(repo, 'test'));
  git(repo, 'mv', 'src/b.test.js', 'test/b.test.js');
  commitAll(repo, 'Move a test');
  git(repo, 'rm', '-q', 'src/c.test.js', 'src/c.js');
  commitAll(repo, 'Delete both');
  git(repo, 'rm', '-q', 'src/notes.txt');
  commitAll(repo, 'Delete notes');
  const { found } = readFacts(repo).weakenings();
  assert.deepEqual(found.map(({ subject, deleted }) => [subject, deleted]), [['Delete a test', ['src/a.test.js']]]);
});

test('a package.json is needed, and so is a script or job that runs tests or lint', (t) => {
  const repo = repoWith(t);
  git(repo, 'rm', '-q', 'package.json');
  commitAll(repo, 'Remove it');
  assert.match(because(repo), /^there is no package\.json at the root/);
  const quiet = repoWith(t, { scripts: { build: 'tsc -p .' }, files: { '.github/workflows/check.yml': 'name: Check\non: pull_request\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run build\n' } });
  assert.equal(because(quiet), 'no script or workflow runs tests or lint');
  assert.equal(detect(repoWith(t, { scripts: { build: 'tsc -p .', lint: 'eslint .' } })).applies, true);
});

test('every way a team already has this means it does not apply', (t) => {
  const idle = detect(repoWith(t, { files: { 'ci/weakened-checks.mjs': '' } }));
  assert.equal(idle.applies, true);
  assert.equal(idle.fill.script, 'ci/weakened-checks.mjs');
  assert.match(idle.why.at(-1), /^`ci\/weakened-checks\.mjs` is in the repository, but no workflow or script that was found runs it\.$/);
  assert.equal(because(repoWith(t, { files: { 'ci/weakened-checks.mjs': '', 'ci/all.sh': 'node ci/weakened-checks.mjs origin/main\n' } })), '`ci/weakened-checks.mjs` is already in the repository, and `ci/all.sh` uses it');
  const job = (run) => `name: Check\non: pull_request\njobs:\n  skips:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
  assert.match(because(repoWith(t, { files: { '.github/workflows/skips.yml': job('git diff origin/main... | grep -E "it\\.skip|eslint-disable"') } })), /^a command that runs in a pull request job already compares with the base branch and looks for skips: `git diff origin\/main/);
  assert.match(because(repoWith(t, { scripts: { test: 'vitest run', 'check:skips': 'git diff $(git merge-base origin/main HEAD) | grep @ts-ignore' } })), /already compares with the base branch/);
  assert.match(because(repoWith(t, { files: { '.github/workflows/label.yml': 'name: L\non: pull_request_target\njobs:\n  l:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo checks-weakened-ok\n' } })), /already uses the label `checks-weakened-ok`/);
  const script = 'import { execSync } from "node:child_process";\nconst diff = execSync(`git diff origin/main...HEAD`).toString();\nif (/\\.only\\(/.test(diff)) process.exit(1);\n';
  assert.match(because(repoWith(t, { files: { 'scripts/no-only.mjs': script, '.github/workflows/only.yml': job('node scripts/no-only.mjs') } })), /^`scripts\/no-only\.mjs` compares with the base branch and looks for skips, and a pull request job runs it$/);
  // A script nobody runs, and one that does not look at the base branch, are not a check.
  assert.equal(detect(repoWith(t, { files: { 'scripts/no-only.mjs': script } })).applies, true);
  assert.equal(detect(repoWith(t, { files: { 'scripts/lint-only.mjs': 'console.log(1)\n', '.github/workflows/only.yml': job('node scripts/lint-only.mjs') } })).applies, true);
});

test('what cannot be read is unknown, and never a yes', (t) => {
  const shallow = `${repoWith(t)}-clone`;
  const repo = repoWith(t);
  git(repo, 'clone', '-q', '--depth', '1', `file://${repo}`, shallow);
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  assert.match(detect(shallow).unknown, /^the history cannot be read: this is a shallow clone/);
  const broken = repoWith(t, { files: { '.github/workflows/broken.yml': 'a: [\n' } });
  assert.match(detect(broken).unknown, /^5 commits would fit, but the workflows cannot be read, so it is not known whether a check already covers it/);
  const manifest = repoWith(t, { files: { 'package.json': '{' } });
  assert.match(detect(manifest).unknown, /^the scripts cannot be read/);
  const noScripts = repoWith(t, { scripts: { build: 'tsc' }, files: { '.github/workflows/check.yml': 'a: [\n' } });
  assert.match(detect(noScripts).unknown, /^no script runs tests or lint, and the workflows cannot be read/);
  // A repository that is not one: facts that cannot be read give unknown, even for the steps with --only.
  const { results } = choose(readFacts(shallow), [protect], true);
  assert.equal(results[0].status, 'unknown');
  assert.equal(results[0].steps, undefined);
});

test('the test runner decides what to say about a known bug', (t) => {
  const steps = (extra) => protect.steps(detect(repoWith(t, { extra })).fill)[3];
  assert.match(steps({ devDependencies: { vitest: '^3.0.0' } }), /use `test\.fails` \(Vitest\)\. The test still runs/);
  assert.match(steps({ devDependencies: { '@playwright/test': '^1.50.0' } }), /use `test\.fail` \(Playwright\)/);
  assert.match(steps({ devDependencies: { jest: '^30.0.0' } }), /use `test\.failing` \(Jest, with its default runner \(jest-circus\)\)/);
  assert.match(steps({ devDependencies: { vitest: '^3.0.0', '@playwright/test': '^1.50.0' } }), /`test\.fails` \(Vitest\), `test\.fail` \(Playwright\)/);
  assert.match(steps({}), /use the marker of the test runner for a test that is expected to fail\. The test still runs.* If the runner has no such marker, open an issue/);
});

test('the printed workflow runs the base copy of the script, never PR code, and has no expression inside a command', (t) => {
  const outcome = detect(repoWith(t));
  const steps = protect.steps(outcome.fill);
  assert.match(steps[2], /^Add `\.github\/workflows\/weakened-checks\.yml`\./);
  const workflow = printed(steps, 2);
  assert.deepEqual(workflow.on.pull_request_target.types, ['opened', 'synchronize', 'reopened', 'edited', 'labeled', 'unlabeled']);
  assert.deepEqual(workflow.permissions, { contents: 'read', 'pull-requests': 'read', issues: 'read', actions: 'read' });
  const [checkout, fetch, check] = workflow.jobs['weakened-checks'].steps;
  assert.deepEqual(checkout.with, { 'fetch-depth': 0 });
  assert.equal(checkout.with.ref, undefined);
  assert.equal(fetch.run, 'git fetch --no-tags origin "refs/pull/$PULL/head"');
  assert.equal(check.run, 'node scripts/weakened-checks.mjs "origin/$BASE" FETCH_HEAD --label checks-weakened-ok --pr "$PULL"');
  assert.equal(check.env.GH_TOKEN, '${{ github.token }}');
  for (const { run: command } of [fetch, check]) assert.doesNotMatch(command, /\$\{\{/);
  assert.equal(JSON.stringify(workflow).match(/\bnpm|\bpnpm|\byarn|\bbun\b|setup-node/g), null);
});

test('the printed proof and workflow commands run against the shipped script: a planted skip fails, taking it out passes, and a gh that fails is no pass', (t) => {
  const repo = repoWith(t, { count: 5 });
  const outcome = detect(repo);
  const steps = protect.steps(outcome.fill);
  const proof = protect.proof(outcome.fill);
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  copyFileSync(example, join(repo, 'scripts/weakened-checks.mjs'));
  git(repo, 'branch', '-M', 'main');
  commitAll(repo, 'Add the script');
  const origin = `${repo}-origin`;
  git(repo, 'clone', '-q', '--bare', repo, origin);
  t.after(() => rmSync(origin, { recursive: true, force: true }));
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'fetch', '-q', 'origin');
  const base = (command) => command.replace('origin/<default branch>', 'origin/main');
  const dry = /`(node scripts\/weakened-checks\.mjs origin\/<default branch>)` on a branch with no changes/.exec(steps[0])[1];
  assert.equal(run(repo, 'sh', ['-c', base(dry)]).stdout, 'OK: nothing is deleted, skipped or loosened\n');

  git(repo, 'switch', '-qc', 'planted');
  const testFile = 'total.test.mjs';
  write(repo, testFile, `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { total } from './total.ts';\ntest.skip('planted', () => {});\ntest('adds the two amounts', () => assert.equal(total(2, 3), 5));\n`);
  commitAll(repo, 'Plant');
  const [red1, green1] = [/`(node scripts\/weakened-checks\.mjs HEAD~1)`: expected `NOT OK`/, /`(node scripts\/weakened-checks\.mjs HEAD~2)`: expected `OK`/].map((pattern) => pattern.exec(proof)[1]);
  const red = run(repo, 'sh', ['-c', red1]);
  assert.equal(red.status, 1);
  assert.match(red.stdout, /total\.test\.mjs:4 {2}adds `\.skip\(`/);
  assert.match(proof, /naming `src\/s1\.test\.js`, its line and the skip, exit 1/);

  git(repo, 'push', '-q', 'origin', 'planted:refs/pull/7/head');
  // The revert from the proof leaves a skip that was added and taken out, which is not new.
  git(repo, 'revert', '--no-edit', 'HEAD');
  assert.equal(run(repo, 'sh', ['-c', green1]).status, 0);
  git(repo, 'reset', '-q', '--hard', 'HEAD~2');

  // The workflow's commands: fetch the pull request by number, and diff it against the base. Without gh, a change that weakens a check cannot be approved.
  const workflow = printed(steps, 2).jobs['weakened-checks'].steps;
  const broken = mkdtempSync(join(tmpdir(), 'teralyst-gh-'));
  t.after(() => rmSync(broken, { recursive: true, force: true }));
  writeFileSync(join(broken, 'gh'), '#!/bin/sh\necho "HTTP 500" >&2\nexit 1\n');
  chmodSync(join(broken, 'gh'), 0o755);
  const env = { PULL: '7', BASE: 'main', GH_TOKEN: 'x', GITHUB_REPOSITORY: 'acme/widgets', PATH: `${broken}:${process.env.PATH}` };
  git(repo, 'switch', '-q', 'main');
  assert.equal(run(repo, 'sh', ['-c', workflow[1].run], undefined, env).status, 0);
  const result = run(repo, process.execPath, [join(repo, 'scripts/weakened-checks.mjs'), 'origin/main', 'FETCH_HEAD', '--label', 'checks-weakened-ok', '--pr', '7'], undefined, env);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stdout, /^COULD NOT CHECK: the check itself failed/);
});

test('the proof and the undo name the repository files, and the undo leaves nothing behind', (t) => {
  const outcome = detect(repoWith(t, { files: { 'tools/x.js': '', 'src/[id]/page.test.tsx': '' } }));
  assert.equal(outcome.fill.script, 'tools/weakened-checks.mjs');
  const proof = protect.proof(outcome.fill);
  assert.match(proof, /^On a new branch with everything committed, add one `it\.skip\("planted", \(\) => \{\}\)` line to `src\/\[id\]\/page\.test\.tsx`/);
  assert.match(proof, /`npm run test` too: it is green, which is the hole this check closes/);
  assert.match(proof, /`git revert --no-edit HEAD` and `node tools\/weakened-checks\.mjs HEAD~2`: expected `OK`/);
  const undo = protect.undo(outcome.fill);
  for (const part of ['.github/workflows/weakened-checks.yml', 'tools/weakened-checks.mjs', '`gh label delete checks-weakened-ok --yes`', '`AGENTS.md`', 'remove it from the ruleset first']) assert.ok(undo.includes(part), part);
  assert.match(undo, /^If `weakened-checks` was made a required check/);
});

test('the runner and the quoting follow the repository: pnpm, Yarn, bun and a test path with brackets', (t) => {
  for (const [lock, manager] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['package-lock.json', 'npm']]) {
    const repo = repoWith(t, { files: { [lock]: lock === 'pnpm-lock.yaml' ? 'lockfileVersion: 9\n' : '' } });
    if (lock !== 'package-lock.json') git(repo, 'rm', '-q', '-f', 'package-lock.json');
    commitAll(repo, 'Lock');
    const outcome = detect(repo);
    assert.match(protect.proof(outcome.fill), new RegExp(`\`${manager} run test\``), manager);
  }
  const files = { 'app/[locale]/a b.test.tsx': 'x\n' };
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ scripts: { test: 'vitest' } }));
  write(repo, 'app/[locale]/a b.test.tsx', 'x\n');
  commitAll(repo, 'Setup');
  const facts = readFacts(repo);
  const fill = { manager: 'npm', script: 'scripts/weakened-checks.mjs', test: 'app/[locale]/a b.test.tsx', markers: [], instructions: 'AGENTS.md' };
  assert.match(protect.proof(fill), /add one `it\.skip\("planted", \(\) => \{\}\)` line to `app\/\[locale\]\/a b\.test\.tsx`/);
  assert.match(protect.proof(fill), /naming `app\/\[locale\]\/a b\.test\.tsx`, its line and the skip/);
  assert.ok(facts && files);
});

test('text from the repository cannot break out of a code span in the printed steps', (t) => {
  const outcome = detect(repoWith(t, { files: { 'a`b.test.js': 'x\n' } }));
  assert.doesNotMatch(protect.proof(outcome.fill), /\n/);
  assert.match(protect.proof(outcome.fill), /``/);
});

test('the command line prints the steps when asked for this playbook alone', (t) => {
  const repo = repoWith(t);
  const result = cli(repo, 'suggest', '--only', 'protect-the-tests');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /protect-the-tests/);
  assert.match(result.stdout, /weakened-checks\.yml/);
  assert.ok(suggestOnly && formatOnly && tmpdir);
});
