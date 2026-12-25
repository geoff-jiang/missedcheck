import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvedBy, pushedAt, countLines, generated, lockfile, spreadOf } from '../examples/size-check.mjs';
import * as weakened from '../examples/weakened-checks.mjs';
import { changedLines, generated as laneGenerated, lockfile as laneLockfile, pickLane } from '../src/lanes.mjs';
import { commitAll, fixture, git, run, write } from './helpers.mjs';

const script = fileURLToPath(new URL('../examples/size-check.mjs', import.meta.url));
const checkIn = (repo, ...args) => run(repo, process.execPath, [script, ...args]);
const lines = (count) => `${Array.from({ length: count }, (_, at) => `line ${at}`).join('\n')}\n`;

test('the script imports only what Node ships, so a team can copy it alone', () => {
  const text = readFileSync(script, 'utf8');
  const imports = text.match(/^\s*import\b.*$/gm) ?? [];
  assert.ok(imports.length > 0);
  for (const line of imports) assert.match(line, /from "node:[a-z_]+";$/, line);
});

test('it counts the same lines as the lane check, in the same files', () => {
  assert.equal(lockfile.source, laneLockfile.source);
  assert.equal(generated.source, laneGenerated.source);
  const files = [
    { filename: 'src/a.ts', additions: 300, deletions: 50 },
    { filename: 'package-lock.json', additions: 9000, deletions: 9000 },
    { filename: 'a/b/pnpm-lock.yaml', additions: 5, deletions: 5 },
    { filename: 'src/generated/x.ts', additions: 100, deletions: 0 },
    { filename: 'api.pb.go', additions: 100, deletions: 0 },
    { filename: '__snapshots__/a.snap', additions: 100, deletions: 0 },
    { filename: 'dist/app.min.js', additions: 100, deletions: 0 },
    { filename: 'examples/demo.js', additions: 7, deletions: 0 },
    { filename: 'test/fixtures/a.json', additions: 11, deletions: 0 },
    { filename: 'img.png' },
  ];
  assert.equal(countLines(files), 350 + 100 + 7 + 11);
  assert.equal(countLines(files), changedLines(files));
  assert.equal(pickLane({ files, changedFiles: files.length, rules: { areas: [], sizeLimit: 1000, oneWayDoors: [] } }).lines, countLines(files));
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
  assert.match(approvedBy([{ event: 'labeled', created_at: '2025-01-03T00:00:00Z', label: { name: 'other' }, actor: person }], options).why, /nobody has added/);
});

test('the numbers of a spread: percentiles, bands, and how many are over', () => {
  const found = spreadOf([10, 20, 30, 40, 50, 60, 70, 80, 90, 1000], 400);
  assert.deepEqual([found.total, found.over, found.median, found.p75, found.p90, found.largest], [10, 1, 50, 80, 90, 1000]);
  assert.deepEqual(found.bands, [{ label: '0 to 100', count: 9 }, { label: '101 to 200', count: 0 }, { label: '201 to 400', count: 0 }, { label: 'over 400', count: 1 }]);
  assert.deepEqual(spreadOf([5, 150], 150).bands.map(({ label }) => label), ['0 to 100', '101 to 150', 'over 150']);
});

// A repository whose base commit is main, with one change on a branch.
function repoWithBranch(t, change) {
  const repo = fixture(t);
  write(repo, 'src/a.ts', lines(10));
  const base = commitAll(repo, 'Base');
  git(repo, 'checkout', '-qb', 'work');
  change(repo);
  commitAll(repo, 'Change');
  return { repo, base };
}

test('exactly the limit passes and one more fails, and it says how far over and which files are largest', (t) => {
  const exactly = repoWithBranch(t, (repo) => write(repo, 'big.txt', lines(400)));
  const ok = checkIn(exactly.repo, exactly.base);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'OK: 400 lines changed, and the limit is 400. Lock files and generated files are not counted\n');
  const over = repoWithBranch(t, (repo) => { write(repo, 'big.txt', lines(300)); write(repo, 'src/[id]/a b.ts', lines(101)); });
  const bad = checkIn(over.repo, over.base);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^NOT OK: 401 lines changed, 1 over the limit of 400\. Split it into changes/);
  assert.match(bad.stdout, /\n {2}big\.txt {2}300\n {2}src\/\[id\]\/a b\.ts {2}101\n$/);
  assert.equal(checkIn(over.repo, over.base, '--limit', '401').status, 0);
  assert.equal(checkIn(over.repo, over.base, 'HEAD', '--limit', '400').status, 1);
});

test('lock files and generated files are not counted, and a rename counts only the lines that changed', (t) => {
  const { repo, base } = repoWithBranch(t, (repo) => {
    write(repo, 'package-lock.json', lines(5000));
    write(repo, 'src/generated/x.ts', lines(5000));
    write(repo, 'src/b.ts', lines(10).replace('line 3', 'changed'));
    git(repo, 'rm', '-q', 'src/a.ts');
    write(repo, 'image.png', 'binary\0data');
  });
  const result = checkIn(repo, base);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^OK: 2 lines changed/);
});

test('the base can have moved on, and what cannot be read is never a pass', (t) => {
  const { repo, base } = repoWithBranch(t, (repo) => write(repo, 'big.txt', lines(500)));
  git(repo, 'checkout', '-q', base);
  write(repo, 'later.txt', lines(900));
  const moved = commitAll(repo, 'Base moves on');
  git(repo, 'checkout', '-q', 'work');
  assert.match(checkIn(repo, moved).stdout, /^NOT OK: 500 lines/);
  for (const args of [['nothere'], [], ['--label'], ['a', 'b', 'c'], [base, '--limit', 'x'], [base, '--limit', '0'], [base, '--label', 'x']]) {
    const result = checkIn(repo, ...args);
    assert.equal(result.status, 2, `${args}`);
    assert.match(result.stdout, /^COULD NOT CHECK: /);
  }
  assert.match(checkIn(repo, 'nothere').stdout, /fetch-depth: 0/);
});

// A `gh` that answers from a table of routes, with the arguments joined by a space. One that is not in it fails, as an unreadable one does.
function fakeGh(t, routes) {
  const directory = mkdtempSync(join(tmpdir(), 'teralyst-gh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'routes.json'), JSON.stringify(routes));
  writeFileSync(join(directory, 'gh'), `#!${process.execPath}
import { readFileSync } from 'node:fs';
const routes = JSON.parse(readFileSync(${JSON.stringify(join(directory, 'routes.json'))}, 'utf8'));
const key = process.argv[2] === 'api' ? process.argv[3].replace(/\\?.*$/, '') : process.argv.slice(2).join(' ');
if (!(key in routes)) { console.error('HTTP 404: ' + key); process.exit(1); }
console.log(JSON.stringify(routes[key]));
`, { mode: 0o755 });
  chmodSync(join(directory, 'gh'), 0o755);
  return { PATH: `${directory}:${process.env.PATH}`, GITHUB_REPOSITORY: 'acme/widgets' };
}

function labelled(t, { at = '2025-01-03T00:00:00Z', actor = { login: 'rev', type: 'User' }, permission = 'write', pushed = '2025-01-02T00:00:00Z', head, drop = [], author = 'me', committer = author, size = 500 } = {}) {
  const { repo, base } = repoWithBranch(t, (repo) => write(repo, 'big.txt', lines(size)));
  const sha = git(repo, 'rev-parse', 'HEAD');
  const routes = {
    'repos/acme/widgets/pulls/7': { head: { sha: head ?? sha, ref: 'topic' }, user: { login: author }, commits: 1 },
    'repos/acme/widgets/pulls/7/commits': [{ author: { login: author }, committer: { login: committer } }],
    'repos/acme/widgets/actions/runs': { workflow_runs: [{ created_at: pushed, head_sha: sha }, { created_at: '2025-01-09T00:00:00Z', head_sha: sha }] },
    'repos/acme/widgets/issues/7/timeline': [{ event: 'labeled', created_at: at, label: { name: 'size-ok' }, actor }],
    'repos/acme/widgets/collaborators/rev/permission': { permission },
  };
  for (const route of drop) delete routes[`repos/acme/widgets/${route}`];
  const environment = fakeGh(t, routes);
  return (...extra) => run(repo, process.execPath, [script, base, 'HEAD', '--label', 'size-ok', '--pr', '7', ...extra], undefined, environment);
}

test('over the limit with the label of a person with write access after the last push passes, and says who', (t) => {
  const result = labelled(t)();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'OK: 500 lines changed, over the limit of 400, and rev approved it with the label "size-ok"\n');
});

test('the label does not approve when it was added by the author, a bot, a reader, or before the last push', (t) => {
  const cases = [
    [{ actor: { login: 'me', type: 'User' } }, /by the author/],
    [{ actor: { login: 'rev', type: 'Bot' } }, /not a person/],
    [{ permission: 'read' }, /does not have write access/],
    [{ at: '2025-01-01T00:00:00Z' }, /before the last push/],
  ];
  for (const [options, reason] of cases) {
    const result = labelled(t, options)();
    assert.equal(result.status, 1, JSON.stringify(options));
    assert.match(result.stdout, /^NOT OK: 500 lines changed, 100 over the limit of 400\./);
    assert.match(result.stdout, reason);
  }
});

test('with the label the script still cannot check what it cannot read, and a small change needs no label', (t) => {
  assert.equal(labelled(t, { head: 'f'.repeat(40) })().status, 2);
  for (const drop of ['pulls/7', 'pulls/7/commits', 'actions/runs', 'issues/7/timeline']) assert.equal(labelled(t, { drop: [drop] })().status, 2, drop);
  assert.equal(labelled(t)('--pr', 'x').status, 2);
  const small = labelled(t, { size: 50, drop: ['pulls/7'] })();
  assert.equal(small.status, 0, small.stdout);
});

test('spread prints the numbers of the last merged pull requests by people, counted the same way, and says when a count is partial', (t) => {
  const recent = new Date(Date.now() - 86400000).toISOString();
  const old = new Date(Date.now() - 200 * 86400000).toISOString();
  const pr = (number, size, extra = {}) => ({ number, author: { is_bot: false }, mergedAt: recent, changedFiles: 2, files: [{ path: 'src/a.ts', additions: size, deletions: 0 }, { path: 'package-lock.json', additions: 9999, deletions: 0 }], ...extra });
  const routes = { 'pr list --state merged --limit 100 --json number,author,mergedAt,files,changedFiles': [pr(1, 50), pr(2, 150), pr(3, 450), pr(4, 100, { changedFiles: 300 }), pr(5, 9999, { author: { is_bot: true } }), pr(6, 9999, { mergedAt: old })] };
  const repo = fixture(t);
  const result = run(repo, process.execPath, [script, 'spread'], undefined, fakeGh(t, routes));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `The last 4 merged pull requests by people, in the last 90 days. Lines added and deleted, not counting lock files and generated files:
  median 100, 75th percentile 150, 90th percentile 450, largest 450
  0 to 100: 2
  101 to 200: 1
  201 to 400: 0
  over 400: 1 of 4 (25%). 1 of them have more than 100 files, and only the first 100 were counted, so the real count may be higher
`);
  const failing = run(repo, process.execPath, [script, 'spread'], undefined, fakeGh(t, {}));
  assert.equal(failing.status, 2);
  assert.match(failing.stdout, /^COULD NOT CHECK: the check itself failed/);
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

test('both scripts judge an approval with the same code, as each has to work alone', () => {
  for (const [name, own] of Object.entries({ approvedBy, pushedAt })) assert.equal(own.toString(), weakened[name].toString(), name);
});
