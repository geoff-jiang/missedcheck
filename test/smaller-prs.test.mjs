import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readFacts } from '../src/facts.mjs';
import { parseRules } from '../src/lanes.mjs';
import smaller from '../src/playbooks/smaller-prs.mjs';
import { choose, formatOnly, suggestOnly } from '../src/suggest.mjs';
import { addOrigin, changedFile, cli, cliWith, commitAll, fakeGh, fakeGitHub, fixture, git, rulesText, run, write } from './helpers.mjs';

const example = fileURLToPath(new URL('../examples/size-check.mjs', import.meta.url));
const recent = (days) => new Date(Date.now() - days * 86400000).toISOString();

// A pull request of one file with `size` added lines, merged `days` ago.
const pr = (number, size, extra = {}) => ({ number, mergedAt: recent(number % 80), author: 'dev', files: [{ path: 'src/a.ts', additions: size, deletions: 0, changeType: 'MODIFIED' }], ...extra });
// `total` pull requests of which `large` are over the limit by one line.
const crowd = (total, large, size = 401) => Array.from({ length: total }, (_, at) => pr(at + 1, at < large ? size : 20));

function repoWith(t, files = {}) {
  const repo = fixture(t);
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Setup');
  return repo;
}
const detect = (repo, pullRequests) => smaller.detect(readFacts(repo, { github: fakeGitHub({ pullRequests }) }));
const because = (repo, pullRequests) => detect(repo, pullRequests).because;
const printed = (steps, at) => parse(/```yaml\n([\s\S]*?)\n\s*```/.exec(steps[at])[1].replace(/^ {3}/gm, ''));

test('30 pull requests of which 30% are over 400 lines apply, and the reason says how many', (t) => {
  const outcome = detect(repoWith(t), crowd(30, 9));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'smaller-prs');
  assert.equal(outcome.why[0], '9 of the last 30 merged pull requests (30%) changed more than 400 lines, not counting lock files and generated files.');
  assert.match(outcome.why[1], /^This counts the size, not whether a large change went wrong\./);
  assert.deepEqual(outcome.fill.large, { count: 9, total: 30 });
  assert.equal(outcome.fill.script, 'scripts/size-check.mjs');
  assert.equal(outcome.fill.lanes, false);
});

test('29 pull requests, 8 of 30 large, and exactly 400 lines are each not enough', (t) => {
  const repo = repoWith(t);
  assert.match(because(repo, crowd(29, 29)), /^only 29 pull requests by people were merged in the last 90 days, and 30 are needed$/);
  assert.match(because(repo, crowd(30, 8)), /^8 of the last 30 merged pull requests changed more than 400 lines \(27%\), and 30% are needed$/);
  assert.match(because(repo, crowd(30, 30, 400)), /^0 of the last 30 /);
  assert.equal(detect(repo, crowd(30, 30, 401)).applies, true);
});

test('lock files and generated files are left out, and copies and fixtures are counted, as the lane check does', (t) => {
  const repo = repoWith(t);
  const heavy = (at) => pr(at, 0, { files: [{ path: 'package-lock.json', additions: 9000, deletions: 0 }, { path: 'src/generated/x.ts', additions: 9000, deletions: 0 }, { path: 'src/a.ts', additions: 300, deletions: 99 }] });
  assert.match(because(repo, Array.from({ length: 30 }, (_, at) => heavy(at + 1))), /^0 of the last 30 /);
  const copies = (at) => pr(at, 0, { files: [{ path: 'examples/demo.js', additions: 300, deletions: 0 }, { path: 'test/fixtures/a.json', additions: 101, deletions: 0 }] });
  assert.equal(detect(repo, Array.from({ length: 30 }, (_, at) => copies(at + 1))).applies, true);
});

test('bots, merges older than 90 days, and a lines count of additions plus deletions', (t) => {
  const repo = repoWith(t);
  const both = (at) => pr(at, 0, { files: [{ path: 'src/a.ts', additions: 200, deletions: 201 }] });
  assert.equal(detect(repo, Array.from({ length: 30 }, (_, at) => both(at + 1))).applies, true);
  const mixed = [...crowd(30, 30), ...crowd(30, 30).map((one) => ({ ...one, number: one.number + 100, bot: true })), ...crowd(30, 30).map((one) => ({ ...one, number: one.number + 200, mergedAt: recent(120) }))];
  assert.match(detect(repo, mixed).why[0], /^30 of the last 30 merged pull requests/);
});

test('a pull request with more than 100 files is partly counted: it can make the trigger unknown, never a yes', (t) => {
  const repo = repoWith(t);
  const cut = (at) => pr(at, 20, { filesTotal: 250 });
  // 8 certain, 2 that cannot be told: the trigger is 9.
  const list = [...crowd(28, 8), cut(101), cut(102)];
  assert.match(detect(repo, list).unknown, /^8 of the last 30 merged pull requests changed more than 400 lines, and 2 more have over 100 files, so their size cannot be counted fully\. 30% are needed$/);
  // 9 certain: the others do not change the answer.
  assert.equal(detect(repo, [...crowd(28, 9), cut(101), cut(102)]).applies, true);
  // Cut, but already over the limit by the files that were listed: that is certain.
  assert.equal(detect(repo, [...crowd(28, 8), pr(101, 500, { filesTotal: 250 }), cut(102)]).applies, true);
  // 7 certain and 1 undecided cannot reach 9.
  assert.match(because(repo, [...crowd(29, 7), cut(101)]), /^7 of the last 30 /);
});

test('GitHub that cannot be read is unknown, and so is a repository without a remote', (t) => {
  const repo = repoWith(t);
  assert.match(smaller.detect(readFacts(repo)).unknown, /^the merged pull requests could not be read: /);
  const refused = { ...fakeGitHub({}), graphql() { throw new Error('Resource not accessible (HTTP 403)'); } };
  assert.match(smaller.detect(readFacts(repo, { github: refused })).unknown, /could not be read/);
  const { results } = choose(readFacts(repo), [smaller], true);
  assert.equal(results[0].status, 'unknown');
  assert.equal(results[0].steps, undefined);
});

test('every way a team already limits the size means it does not apply', (t) => {
  const list = crowd(30, 20);
  assert.match(because(repoWith(t, { 'teralyst.json': '{ "sizeLimit": 600 }' }), list), /^`teralyst\.json` already sets `"sizeLimit": 600`$/);
  const workflow = (step) => `name: Size\non: pull_request\njobs:\n  size:\n    runs-on: ubuntu-latest\n    steps:\n      - ${step}\n`;
  assert.match(because(repoWith(t, { '.github/workflows/size.yml': workflow('uses: pascalgn/size-label-action@v0.5.0') }), list), /^`\.github\/workflows\/size\.yml` line 7 already looks at the size of a pull request: `- uses: pascalgn\/size-label-action@v0\.5\.0`$/);
  assert.match(because(repoWith(t, { '.github/workflows/size.yml': workflow('run: git diff --shortstat origin/main') }), list), /already looks at the size of a pull request/);
  assert.match(because(repoWith(t, { 'scripts/pr-lines.mjs': 'const stat = run("git diff --numstat");\n' }), list), /^`scripts\/pr-lines\.mjs` line 1 already looks/);
  assert.match(because(repoWith(t, { dangerfile: 'if (danger.github.pr.additions > 500) fail("big")\n' }), list), /^`dangerfile` line 1 already looks/);
  // A bundle size limit is not a limit on pull requests.
  assert.equal(detect(repoWith(t, { '.github/workflows/bundle.yml': workflow('run: npx size-limit') }), list).applies, true);
  assert.equal(detect(repoWith(t, { 'src/pr-size.mjs': 'x\n' }), list).applies, true);
  // A constant that happens to say max lines, or a name that ends in pr, is not a check of pull requests.
  assert.equal(detect(repoWith(t, { 'scripts/a.test.ts': 'import { LABEL_LIST_MAX_LINES } from "x";\nconst expr_size = 1;\n' }), list).applies, true);
});

test('a copy of the script counts only when something runs it', (t) => {
  const list = crowd(30, 20);
  const copy = { 'ci/size-check.mjs': '// size-check.mjs\n', 'AGENTS.md': 'Run size-check.mjs\n', 'test/size.test.mjs': 'import "../ci/size-check.mjs";\n' };
  const idle = detect(repoWith(t, copy), list);
  assert.equal(idle.applies, true);
  assert.equal(idle.fill.script, 'ci/size-check.mjs');
  assert.equal(idle.why.at(-1), '`ci/size-check.mjs` is in the repository, but no workflow or script that was found runs it.');
  const job = 'name: Size\non: pull_request\njobs:\n  size:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node ci/size-check.mjs origin/main HEAD\n';
  assert.equal(because(repoWith(t, { ...copy, '.github/workflows/size.yml': job }), list), '`ci/size-check.mjs` is already in the repository, and `.github/workflows/size.yml` uses it');
  // An example for other people is not a copy that this repository uses.
  const shipped = detect(repoWith(t, { 'examples/size-check.mjs': '' }), list);
  assert.equal(shipped.applies, true);
  assert.equal(shipped.fill.script, 'scripts/size-check.mjs');
});

test('a teralyst.json without a limit means the lane check is the check, and one that cannot be read is unknown', (t) => {
  const outcome = detect(repoWith(t, { 'teralyst.json': '{ "areas": [] }' }), crowd(30, 15));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.fill.lanes, true);
  assert.match(detect(repoWith(t, { 'teralyst.json': '{ not json' }), crowd(30, 15)).unknown, /^teralyst\.json cannot be read, so it is not known whether it sets a size limit$/);
});

test('large pull requests that are mostly renames and moves do not apply, and a few of them do', (t) => {
  const repo = repoWith(t);
  const moved = (at) => pr(at, 0, { files: [{ path: 'src/b.ts', additions: 300, deletions: 300, changeType: 'RENAMED' }, { path: 'src/c.ts', additions: 10, deletions: 0, changeType: 'MODIFIED' }] });
  assert.match(because(repo, Array.from({ length: 30 }, (_, at) => moved(at + 1))), /^30 of the 30 large pull requests are mostly renames and moves/);
  // 10 large moves and 9 large changes: moves are not more than half.
  assert.equal(detect(repo, [...Array.from({ length: 9 }, (_, at) => moved(at + 1)), ...Array.from({ length: 10 }, (_, at) => pr(at + 20, 600)), ...Array.from({ length: 11 }, (_, at) => pr(at + 40, 5))]).applies, true);
  assert.match(because(repo, [...Array.from({ length: 11 }, (_, at) => moved(at + 1)), ...Array.from({ length: 10 }, (_, at) => pr(at + 20, 600)), ...Array.from({ length: 11 }, (_, at) => pr(at + 40, 5))]), /^11 of the 21 large pull requests are mostly renames/);
});

test('the steps name the repository files, and the lane variant sets the limit where the lane check reads it', (t) => {
  const plain = detect(repoWith(t, { 'tools/x.js': '' }), crowd(30, 15));
  assert.equal(plain.fill.script, 'tools/size-check.mjs');
  const steps = smaller.steps(plain.fill);
  assert.match(steps[0], /^Copy https:\/\/raw\.githubusercontent\.com\/geoff-jiang\/teralyst\/main\/examples\/size-check\.mjs to `tools\/size-check\.mjs`\./);
  assert.match(steps[0], /Run `node tools\/size-check\.mjs spread --limit 400`/);
  assert.match(steps[0], /It was 15 of the last 30 merged pull requests over 400 lines when this was written\.$/);
  assert.match(steps[2], /^Create the label a person adds to approve a change that is over the limit: `gh label create size-ok /);
  assert.match(steps[3], /^In `AGENTS\.md`, add: keep a change under 400 lines/);
  assert.match(steps[3], /and ask a person to add the label `size-ok`, and never add it yourself\.$/);
  assert.match(steps[4], /`gh extension install github\/gh-stack`, which needs `gh` 2\.90\.0 or later and Git 2\.36 or later \(https:\/\/docs\.github\.com\/en\/pull-requests\/reference\/stacked-prs-cli-commands\)/);
  assert.match(steps[4], /one repository, and cannot include forks/);
  assert.match(steps.at(-2), /`require-checks` describes how/);

  const lanes = detect(repoWith(t, { 'teralyst.json': '{ "areas": [] }' }), crowd(30, 15));
  const laneSteps = smaller.steps(lanes.fill);
  assert.match(laneSteps[2], /^`teralyst\.json` is in the repository, so the lane check is the size check: add `"sizeLimit": 400` to it/);
  assert.doesNotMatch(laneSteps.join('\n'), /pull_request_target|gh label create|require-checks/);
  assert.equal(parseRules(JSON.stringify({ areas: [], sizeLimit: 400 })).sizeLimit, 400);
  assert.equal(steps.length, laneSteps.length + 1);
});

test('the printed workflow runs the base copy of the script, never PR code, and has no expression inside a command', (t) => {
  const steps = smaller.steps(detect(repoWith(t), crowd(30, 15)).fill);
  assert.match(steps[2], /Then add `\.github\/workflows\/size-check\.yml`\./);
  const workflow = printed(steps, 2);
  assert.deepEqual(workflow.on.pull_request_target.types, ['opened', 'synchronize', 'reopened', 'edited', 'labeled', 'unlabeled']);
  assert.deepEqual(workflow.permissions, { contents: 'read', 'pull-requests': 'read', issues: 'read', actions: 'read' });
  const [checkout, fetch, check] = workflow.jobs['size-check'].steps;
  assert.deepEqual(checkout.with, { 'fetch-depth': 0 });
  assert.equal(fetch.run, 'git fetch --no-tags origin "refs/pull/$PULL/head"');
  assert.equal(check.run, 'node scripts/size-check.mjs "origin/$BASE" FETCH_HEAD --limit 400 --label size-ok --pr "$PULL"');
  for (const { run: command } of [fetch, check]) assert.doesNotMatch(command, /\$\{\{/);
});

test('the printed proof runs against the shipped script: one line over fails, exactly the limit passes, and a gh that fails is no pass', (t) => {
  const repo = repoWith(t);
  const outcome = detect(repo, crowd(30, 15));
  const steps = smaller.steps(outcome.fill);
  const proof = smaller.proof(outcome.fill);
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  copyFileSync(example, join(repo, 'scripts/size-check.mjs'));
  commitAll(repo, 'Add the script');
  git(repo, 'switch', '-qc', 'planted');
  const [make, check, fix] = [/`(seq 1 401 > size-proof\.txt)`/, /`(node scripts\/size-check\.mjs HEAD~1 --limit 400)`: expected `NOT OK`/, /`(seq 1 400 > size-proof\.txt)`/].map((pattern) => pattern.exec(proof)[1]);
  assert.equal(run(repo, 'sh', ['-c', make]).status, 0);
  commitAll(repo, 'Plant');
  const red = run(repo, 'sh', ['-c', check]);
  assert.equal(red.status, 1);
  assert.match(red.stdout, /^NOT OK: 401 lines changed, 1 over the limit of 400\./);
  assert.match(proof, /`401 lines changed, 1 over the limit of 400`/);
  run(repo, 'sh', ['-c', fix]);
  assert.match(proof, /`git commit -a --amend --no-edit`/);
  git(repo, 'commit', '-qa', '--amend', '--no-edit');
  const green = run(repo, 'sh', ['-c', check]);
  assert.equal(green.status, 0, green.stdout);
  assert.match(green.stdout, /^OK: 400 lines changed/);
  assert.match(steps[0], /Run `node scripts\/size-check\.mjs spread --limit 400`/);
});

test('the proof and the undo name the repository files, and the undo leaves nothing behind', (t) => {
  const plain = detect(repoWith(t, { 'tools/x.js': '' }), crowd(30, 15));
  const undo = smaller.undo(plain.fill);
  for (const part of ['.github/workflows/size-check.yml', 'tools/size-check.mjs', '`gh label delete size-ok --yes`', '`AGENTS.md`', 'remove it from the ruleset first']) assert.ok(undo.includes(part), part);
  assert.match(undo, /^If `size-check` was made a required check/);
  const lanes = detect(repoWith(t, { 'teralyst.json': '{}' }), crowd(30, 15));
  assert.match(smaller.proof(lanes.fill), /`teralyst check --pr <number>`: expected the `person` lane, with the reason `size`/);
  assert.match(smaller.undo(lanes.fill), /^Remove `sizeLimit` from `teralyst\.json`, which sets the limit back to 400\. Delete `scripts\/size-check\.mjs`/);
});

test('the command line prints the steps when asked for this playbook alone', (t) => {
  const repo = repoWith(t);
  const result = cli(repo, 'suggest', '--only', 'smaller-prs');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /smaller-prs/);
  assert.ok(suggestOnly && formatOnly);
});

test('with lanes, the printed limit is the one the lane check reads: 400 lines pass and 401 go to a person with the reason size', (t) => {
  const repo = repoWith(t, { 'teralyst.json': '{ "areas": [] }' });
  addOrigin(repo);
  const outcome = detect(repo, crowd(30, 15));
  const limit = /add `"sizeLimit": (\d+)`/.exec(smaller.steps(outcome.fill)[2])[1];
  const rules = rulesText({ areas: [{ path: 'src', lane: 'checks' }], sizeLimit: Number(limit) });
  const check = (size) => JSON.parse(cliWith(repo, fakeGh(t, { rules, access: {}, files: [changedFile('src/a.ts', size)] }, 'fakePullRequest'), 'check', '--pr', '7', '--json').stdout);
  assert.equal(check(400).lane, 'checks');
  const over = check(401);
  assert.equal(over.lane, 'person');
  assert.ok(over.reasons.some(({ kind, lines, limit: shown }) => kind === 'size' && lines === 401 && shown === 400), JSON.stringify(over.reasons));
});
