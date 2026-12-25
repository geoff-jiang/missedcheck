import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import { approvalTime, areaStats, changesOf, eligibility, laneMap, laneMoves, mergedChanges, offers, parsePatch, stillInPlace, suggestions } from '../src/measures.mjs';
import banPattern from '../src/playbooks/ban-pattern.mjs';
import protectTheTests from '../src/playbooks/protect-the-tests.mjs';
import stopHiddenFlakes from '../src/playbooks/stop-hidden-flakes.mjs';
import { at, base, commitAll, fakeGitHub, fixture, git, mergeBranch, pullRequestFixture, run, squash, write } from './helpers.mjs';

const open = (repo, github = fakeGitHub(), options = {}) => [readFacts(repo, { github }), { now: base, ...options }];
const json = (value) => JSON.stringify(value);
const ciRun = 'https://github.com/acme/widgets/actions/runs/123';

const lanesOf = (merged) => Object.fromEntries(Object.entries(merged.lanes).filter(([, { code, docs }]) => code + docs).map(([name, { code, docs }]) => [name, { code, docs }]));

test('a merged change is judged by the rules just before it, for a squash merge and for a merge commit', (t) => {
  const repo = fixture(t);
  squash(repo, 'Add the lane map (#1)', { 'teralyst.json': json({ areas: [{ path: 'docs', lane: 'checks' }, { path: 'src', lane: 'proof' }] }) }, 30);
  squash(repo, 'Explain it (#2)', { 'docs/guide.md': '# Guide\n' }, 25);
  squash(repo, 'Add the code (#3)', { 'src/app.mjs': 'export const a = 1;\n' }, 20);
  mergeBranch(repo, 4, 'Describe the flags', [{ files: { 'docs/flags.md': 'flags\n' } }], 15);
  squash(repo, 'Tighten docs (#5)', { 'teralyst.json': json({ areas: [{ path: 'docs', lane: 'person' }, { path: 'src', lane: 'proof' }] }) }, 10);
  squash(repo, 'Explain it again (#6)', { 'docs/guide.md': '# Guide\n\nMore.\n' }, 5);
  const merged = mergedChanges(...open(repo));
  // Today docs is person, but #2 and #4 were merged while it was checks.
  assert.deepEqual(lanesOf(merged), {
    person: { code: 1, docs: 1 },
    proof: { code: 1, docs: 0 },
    checks: { code: 0, docs: 2 },
    norules: { code: 1, docs: 0 },
  });
  assert.equal(merged.total, 6);
  assert.equal(merged.direct, 1);
  assert.deepEqual(merged.stopped, []);
});

test('rules that were invalid or in the old format then are unknown rules, not a crash', (t) => {
  const repo = fixture(t);
  squash(repo, 'Old format (#1)', { 'teralyst.json': json({ level: 2, areas: [{ path: 'src', risk: 'high' }] }) }, 30);
  squash(repo, 'Judged by the old format (#2)', { 'src/a.mjs': 'a\n' }, 28);
  squash(repo, 'Broken (#3)', { 'teralyst.json': '{ not json' }, 26);
  squash(repo, 'Judged by the broken one (#4)', { 'src/b.mjs': 'b\n' }, 24);
  squash(repo, 'Fixed (#5)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'checks' }] }) }, 22);
  squash(repo, 'Judged by the fixed one (#6)', { 'src/c.mjs': 'c\n' }, 20);
  const [facts, options] = open(repo);
  assert.deepEqual(lanesOf(mergedChanges(facts, options)), { checks: { code: 1, docs: 0 }, norules: { code: 1, docs: 0 }, unknown: { code: 4, docs: 0 } });
  assert.equal(laneMap(facts, options).rules.areas[0].lane, 'checks');
});

test('a renamed file counts under both of its names', (t) => {
  const repo = fixture(t);
  squash(repo, 'Add the lane map (#1)', { 'teralyst.json': json({ areas: [{ path: 'docs', lane: 'checks' }, { path: 'src', lane: 'proof' }] }), 'src/a.mjs': 'export const a = 1;\nexport const b = 2;\n', 'docs/index.md': '# Docs\n' }, 30);
  git(repo, 'mv', 'src/a.mjs', 'docs/a.mjs');
  commitAll(repo, 'Move it out of the strict area (#2)', at(20));
  const [facts, options] = open(repo);
  const [moved] = changesOf(facts, options).commits;
  assert.deepEqual(moved.files, [{ path: 'docs/a.mjs', was: 'src/a.mjs', lines: 0 }]);
  assert.equal(moved.lane, 'proof');
  assert.deepEqual(areaStats(facts, options).areas.map(({ path, merged }) => [path, merged]), [['docs', 2], ['src', 2]]);
});

test('git diff is read as the files of a pull request', (t) => {
  const repo = fixture(t);
  write(repo, 'old name.txt', 'one\ntwo\nthree\nfour\n');
  write(repo, 'gone.txt', 'x\n');
  write(repo, 'image.bin', 'a\0b');
  commitAll(repo, 'Before');
  git(repo, 'mv', 'old name.txt', 'new name.txt');
  git(repo, 'rm', '-q', 'gone.txt');
  write(repo, 'image.bin', 'a\0c');
  write(repo, 'fresh.txt', 'hello\n');
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a - b;\n');
  commitAll(repo, 'After');
  const files = parsePatch(run(repo, 'git', ['diff', '-p', '-U0', '-M', 'HEAD~1', 'HEAD']).stdout);
  const byName = Object.fromEntries(files.map((file) => [file.filename, file]));
  assert.deepEqual(Object.keys(byName).sort(), ['fresh.txt', 'gone.txt', 'image.bin', 'new name.txt', 'total.ts']);
  assert.equal(byName['new name.txt'].previous_filename, 'old name.txt');
  assert.equal(byName['new name.txt'].status, 'renamed');
  assert.equal(byName['gone.txt'].status, 'removed');
  assert.equal(byName['fresh.txt'].status, 'added');
  assert.deepEqual([byName['image.bin'].additions, byName['image.bin'].patch], [0, '']);
  assert.deepEqual([byName['total.ts'].additions, byName['total.ts'].deletions], [1, 1]);
  assert.match(byName['total.ts'].patch, /^@@ -1 \+1 @@\n-export.*\n\+export/);
});

// Each area is one folder. A fix on day 10 replaces lines that were written 13, 14 and 15 days before it.
test('rework: a fix that changes lines written at most 14 days earlier, and what is left out', (t) => {
  const repo = fixture(t);
  const lines = 'one\ntwo\nthree\n';
  squash(repo, 'Add the first area (#1)', { 'a15/f.txt': lines }, 45);
  squash(repo, 'Add the second area (#2)', { 'fmt/f.txt': lines, 'pr/f.txt': lines }, 41);
  squash(repo, 'Add the third area (#3)', { 'a15/g.txt': lines }, 25);
  squash(repo, 'Add the fourth area (#4)', { 'a14/f.txt': lines }, 24);
  squash(repo, 'Add the fifth area (#5)', { 'a13/f.txt': lines }, 23);
  squash(repo, 'Add the lockfile (#6)', { 'lock/package-lock.json': '{"a":1}\n{"b":1}\n', 'ws/f.txt': lines, 'rev/f.txt': lines }, 12);
  squash(repo, 'fix: wrong totals (#7)', { 'a13/f.txt': 'one\nTWO\nthree\n', 'a14/f.txt': 'one\nTWO\nthree\n', 'a15/g.txt': 'one\nTWO\nthree\n', 'lock/package-lock.json': '{"a":2}\n{"b":2}\n' }, 10);
  squash(repo, 'Revert "Add rev" (#8)', { 'rev/f.txt': '' }, 9);
  // Only the spacing changes, so this is not a change of the lines.
  squash(repo, 'style: indent (#9)', { 'fmt/f.txt': '  one\n  two\n  three\n' }, 8);
  squash(repo, 'fix: indent again (#10)', { 'ws/f.txt': '  one\n  two\n  three\n' }, 7);
  squash(repo, 'fix: handle empty input (#11)', { 'fmt/f.txt': '  one\n  TWO\n  three\n' }, 3);
  mergeBranch(repo, 12, 'Fix the parser', [{ files: { 'pr/f.txt': 'one\nfirst try\nthree\n' } }, { files: { 'pr/f.txt': 'one\nsecond try\nthree\n' } }], 2);
  const [facts, options] = open(repo);
  const { areas, unread, stopped } = areaStats(facts, options);
  const area = (path) => areas.find((each) => each.path === path);
  assert.deepEqual(['a13', 'a14', 'a15'].map((path) => area(path).reworked), [1, 1, 0], '13 and 14 days are rework, 15 is not');
  assert.deepEqual(['a13', 'a15'].map((path) => area(path).fixes), [1, 1]);
  assert.equal(area('rev').reverts, 1);
  assert.equal(area('rev').reworked, 1, 'a revert deletes lines written 3 days before it');
  assert.equal(area('lock').reworked, 0, 'a lockfile is left out');
  assert.equal(area('ws').fixes, 1);
  assert.equal(area('ws').reworked, 0, 'a change of spacing is not read');
  assert.equal(area('fmt').fixes, 1);
  assert.equal(area('fmt').reworked, 0, 'the lines were written 41 days ago, and only indented since');
  assert.equal(area('pr').fixes, 1);
  assert.equal(area('pr').reworked, 0, 'the second commit of a pull request does not rework the first');
  assert.equal(unread, 0);
  assert.deepEqual(stopped, []);
});

test('a fix by a bot is an update, not a fix', (t) => {
  const repo = fixture(t);
  squash(repo, 'Add (#1)', { 'a/f.txt': 'one\n', 'b/f.txt': 'one\n' }, 12);
  write(repo, 'a/f.txt', 'two\n');
  git(repo, 'add', '-A');
  const date = at(5);
  const committed = run(repo, 'git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fix(deps): update a (#2)'], undefined, { GIT_AUTHOR_NAME: 'renovate[bot]', GIT_AUTHOR_EMAIL: 'bot@example.invalid', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  assert.equal(committed.status, 0, committed.stderr);
  squash(repo, 'fix: b (#3)', { 'b/f.txt': 'two\n' }, 4);
  const { areas } = areaStats(...open(repo));
  assert.deepEqual(areas.filter(({ path }) => ['a', 'b'].includes(path)).map(({ path, merged, fixes, reworked }) => [path, merged, fixes, reworked]), [['a', 2, 0, 0], ['b', 2, 1, 1]]);
});

test('rework stops early on a bound and says how much it read', (t) => {
  const repo = fixture(t);
  squash(repo, 'Add (#1)', { 'a/f.txt': 'one\ntwo\n', 'b/f.txt': 'one\ntwo\n' }, 12);
  squash(repo, 'fix: a (#2)', { 'a/f.txt': 'one\nTWO\n' }, 5);
  squash(repo, 'fix: b (#3)', { 'b/f.txt': 'one\nTWO\n' }, 4);
  const [facts, options] = open(repo, fakeGitHub(), { limits: { blames: 1 } });
  const stats = areaStats(facts, options);
  assert.equal(stats.unread, 1);
  assert.match(stats.stopped[0], /blamed 1 files of 1 of the 2 fixes and reverts, the newest first/);
  assert.equal(stats.areas.find(({ path }) => path === 'b').reworked, 1, 'the newest fix was read');
  assert.equal(stats.areas.find(({ path }) => path === 'a').reworked, 0);
  const [slowFacts, slowOptions] = open(repo, fakeGitHub(), { limits: { chunk: 1, seconds: 0 } });
  assert.match(changesOf(slowFacts, slowOptions).stopped[0], /^read the newest 1 of 4 commits, because reading them took over 0 seconds$/);
});

test('folders are ranked when there is no teralyst.json, and a monorepo is split by its projects', (t) => {
  const repo = fixture(t);
  squash(repo, 'Web (#1)', { 'apps/web/index.ts': 'a\n', 'packages/ui/button.ts': 'b\n' }, 20);
  squash(repo, 'Web again (#2)', { 'apps/web/page.ts': 'a\n' }, 15);
  squash(repo, 'Docs (#3)', { 'docs/intro.md': 'a\n' }, 10);
  const [facts, options] = open(repo);
  const { areas, outside } = areaStats(facts, options);
  assert.deepEqual(areas.filter(({ path }) => path !== '.github').map(({ path, merged, docs }) => [path, merged, docs]), [['apps/web', 2, 0], ['packages/ui', 1, 0], ['docs', 0, 1]]);
  assert.deepEqual(outside, { merged: 0, docs: 0 });
  assert.equal(areaStats(facts, { paths: ['apps'] }).areas[0].merged, 2);
});

test('lane moves are read from the history of teralyst.json, in both directions', (t) => {
  const repo = fixture(t);
  const adopted = { playbook: 'require-checks', area: 'src', provenBy: 'x' };
  squash(repo, 'One (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }] }) }, 50);
  squash(repo, 'Two (#2)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }, { path: 'docs', lane: 'checks' }], adopted: [adopted] }) }, 40);
  squash(repo, 'Three (#3)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'checks' }, { path: 'docs', lane: 'checks' }], adopted: [adopted] }) }, 30);
  squash(repo, 'Four (#4)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'person' }], adopted: [adopted] }) }, 20);
  const [facts, options] = open(repo);
  const { moves, since, addedAt } = laneMoves(facts, options);
  assert.deepEqual(moves.map(({ path, from, to, direction, at: when }) => [path, from, to, direction, Math.round((base - when) / 864e5)]), [
    ['src', 'checks', 'person', 'stricter', 20],
    ['docs', 'checks', 'person', 'stricter', 20],
    ['src', 'proof', 'checks', 'looser', 30],
    ['docs', 'person', 'checks', 'looser', 40],
    ['src', 'person', 'proof', 'looser', 50],
  ]);
  assert.deepEqual(Object.fromEntries(Object.entries(since).map(([path, when]) => [path, Math.round((base - when) / 864e5)])), { src: 20, docs: 20 });
  assert.equal(Math.round((base - addedAt['require-checks src']) / 864e5), 40);
});

test('shallow clones, no GitHub and missing permission make unknown only what they affect', (t) => {
  const repo = fixture(t);
  squash(repo, 'Add the lane map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }] }) }, 10);
  squash(repo, 'Change (#2)', { 'src/a.mjs': 'a\n' }, 5);
  const issues = [{ playbook: 'require-checks', key: 'k', state: 'closed', reason: 'completed' }];

  const shallow = mkdtempSync(join(tmpdir(), 'teralyst-shallow-'));
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  git(repo, 'clone', '-q', '--depth', '1', `file://${repo}`, join(shallow, 'clone'));
  const [facts, options] = open(join(shallow, 'clone'), fakeGitHub({ required: { classic: ['teralyst/lane'] }, issues }));
  assert.match(mergedChanges(facts, options).missing, /shallow clone/);
  assert.match(laneMoves(facts, options).missing, /shallow clone/);
  assert.match(areaStats(facts, options).missing, /shallow clone/);
  assert.equal(laneMap(facts, options).enforced, true);
  assert.equal(laneMap(facts, options).rules.areas[0].lane, 'proof');
  assert.deepEqual(suggestions(facts, options), { accepted: 1, declined: 0, open: 0 });

  const [offline, offlineOptions] = open(repo, undefined);
  const noGitHub = readFacts(repo);
  assert.ok(!mergedChanges(offline, offlineOptions).missing);
  assert.match(laneMap(noGitHub, { now: base }).enforced.missing, /no origin remote/);
  assert.match(suggestions(noGitHub, { now: base }).missing, /no origin remote/);
  assert.match(approvalTime(noGitHub, { now: base }).missing, /no origin remote/);
  assert.equal(mergedChanges(noGitHub, { now: base }).total, 2);

  const [refused, refusedOptions] = open(repo, fakeGitHub({ required: 'refused', issues }));
  assert.match(laneMap(refused, refusedOptions).enforced.missing, /403/);
  assert.equal(suggestions(refused, refusedOptions).accepted, 1);
  assert.equal(mergedChanges(refused, refusedOptions).total, 2);
});

test('enforced means teralyst/lane is a required check', (t) => {
  const repo = fixture(t);
  squash(repo, 'Add the lane map (#1)', { 'teralyst.json': '{}' }, 5);
  const enforced = (github) => laneMap(...open(repo, github));
  assert.equal(enforced(fakeGitHub({ required: { classic: ['test'] } })).enforced, false);
  assert.equal(enforced(fakeGitHub({ required: { classic: ['test', 'teralyst/lane'] } })).enforced, true);
  assert.equal(enforced(fakeGitHub({ required: { rules: ['teralyst/lane'] } })).enforced, true);
  const plan = enforced(fakeGitHub({ required: 'not offered' }));
  assert.equal(plan.enforced, false);
  assert.match(plan.advisory, /no required checks/);
});

test('suggestions are counted as accepted, declined and open', (t) => {
  const repo = fixture(t);
  const github = fakeGitHub({ issues: [
    { playbook: 'require-checks', key: 'a', state: 'closed', reason: 'completed' },
    { playbook: 'quiet-check', key: 'b', state: 'closed', reason: 'not_planned' },
    { playbook: 'ban-pattern', key: 'c', state: 'closed', reason: 'not_planned' },
    { playbook: 'smaller-prs', key: 'd', state: 'open' },
  ] });
  assert.deepEqual(suggestions(...open(repo, github)), { accepted: 1, declined: 2, open: 1 });
});

test('offers count the issues for each playbook name found in them', (t) => {
  const repo = fixture(t);
  const github = fakeGitHub({ issues: [
    { playbook: 'require-checks', key: 'a', state: 'closed', reason: 'completed' },
    { playbook: 'require-checks', key: 'b', state: 'closed', reason: 'not_planned' },
    { playbook: 'require-checks', key: 'c', state: 'open' },
    { playbook: 'a name nobody knows', key: 'd', state: 'closed', reason: 'completed' },
  ] });
  assert.deepEqual(offers(...open(repo, github)), [
    { playbook: 'require-checks', offered: 3, accepted: 1, declined: 1 },
    { playbook: 'a name nobody knows', offered: 1, accepted: 1, declined: 0 },
  ]);
  assert.match(offers(readFacts(repo), { now: base }).missing, /no origin remote/);
});

test('the median time to approval skips the author, bots and pull requests nobody approved', (t) => {
  const repo = fixture(t);
  const created = new Date(Date.now() - 5 * 864e5);
  const hoursLater = (hours) => new Date(created.getTime() + hours * 36e5).toISOString();
  const approval = (login, hours, extra = {}) => ({ state: 'APPROVED', submittedAt: hoursLater(hours), author: { login, __typename: 'User' }, ...extra });
  const pull = (number, reviewNodes) => ({ number, author: 'alice', createdAt: created.toISOString(), mergedAt: new Date(Date.now() - 864e5).toISOString(), reviewNodes });
  const github = fakeGitHub({ pullRequests: [
    pull(1, [approval('bob', 2)]),
    pull(2, [approval('alice', 1), approval('bob', 4), approval('carol', 9)]),
    pull(3, [approval('robot[bot]', 1, { author: { login: 'robot[bot]', __typename: 'Bot' } })]),
    pull(4, [{ state: 'COMMENTED', submittedAt: hoursLater(1), author: { login: 'bob', __typename: 'User' } }]),
  ] });
  assert.deepEqual(approvalTime(...open(repo, github)), { median: 3 * 36e5, count: 2, of: 4 });
});

test('adopted playbooks are checked again after 30 days, and shown as CI-proven or shown by the team', (t) => {
  const repo = pullRequestFixture(t, { test: 'npm test', lint: 'npm run lint' });
  // A playbook whose check cannot decide, whatever the repository holds.
  const detect = banPattern.detect;
  banPattern.detect = () => ({ unknown: 'it cannot be decided' });
  t.after(() => { banPattern.detect = detect; });
  const entry = (playbook, provenBy) => ({ playbook, area: 'src', provenBy });
  squash(repo, 'Adopt (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'person' }], adopted: [entry('require-checks', ciRun), entry('ban-pattern', 'we watched it fail')] }) }, 40);
  squash(repo, 'Adopt more (#2)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'person' }], adopted: [entry('require-checks', ciRun), entry('ban-pattern', 'we watched it fail'), entry('quiet-check', ciRun), entry('made-up', 'x')] }) }, 10);
  const status = (github) => Object.fromEntries(stillInPlace(...open(repo, github)).entries.map(({ playbook, status: result, proven }) => [playbook, `${result} ${proven}`]));
  // The check of require-checks finds nothing to do when both jobs are required, and finds the gap again when they are not.
  assert.deepEqual(status(fakeGitHub({ required: { classic: ['test', 'lint'] } })), {
    'require-checks': 'in-place ci', 'ban-pattern': 'unknown team', 'quiet-check': 'not-due ci', 'made-up': 'not-due team',
  });
  assert.equal(status(fakeGitHub()) ['require-checks'], 'applies-again ci');
  const [facts, options] = open(repo, fakeGitHub());
  assert.equal(stillInPlace(facts, options).entries.find(({ playbook }) => playbook === 'ban-pattern').reason, 'it cannot be decided');
  assert.equal(Math.round((base - stillInPlace(facts, options).entries[0].addedAt) / 864e5), 40);
});

test('what an area still needs before a person may move it', (t) => {
  const repo = fixture(t);
  const adopted = (provenBy) => [{ playbook: 'show-your-work', area: 'src', provenBy }];
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'person' }, { path: 'docs', lane: 'checks' }], adopted: adopted(ciRun) }) }, 40);
  const required = { required: { classic: ['test'] } };
  const proof = { name: 'teralyst-proof-src', expired: false, size_in_bytes: 900, expires_at: '2099-01-01T00:00:00Z' };
  const bar = (github) => eligibility(...open(repo, github)).find(({ path }) => path === 'src');
  assert.deepEqual(bar(fakeGitHub({ ...required, artifacts: [proof] })), {
    path: 'src', lane: 'person', to: 'proof', eligible: true,
    met: ['the default branch requires checks', 'a playbook adopted here links to an Actions run that failed', 'an unexpired proof artifact exists'], unmet: [], unknown: [],
  });
  assert.deepEqual(bar(fakeGitHub({ ...required, artifacts: [{ ...proof, expired: true }] })).unmet, ['an unexpired proof artifact exists']);
  assert.deepEqual(bar(fakeGitHub({ ...required, artifacts: [{ ...proof, size_in_bytes: 0 }] })).unmet, ['an unexpired proof artifact exists']);
  assert.deepEqual(bar(fakeGitHub({ artifacts: [proof] })).unmet, ['the default branch requires checks']);
  assert.deepEqual(bar(fakeGitHub({ ...required, artifacts: [proof], run: 'success' })).unmet, ['a playbook adopted here links to an Actions run that failed'], 'a run that passed proves nothing');
  const deleted = bar(fakeGitHub({ ...required, artifacts: [proof], run: null }));
  assert.deepEqual([deleted.eligible, deleted.unmet], [undefined, []]);
  assert.match(deleted.unknown[0], /^whether the Actions run that a playbook links to failed could not be read: Not Found/);
  assert.equal(bar(fakeGitHub({ required: 'not offered', artifacts: [proof] })).eligible, false);
  const refused = bar(fakeGitHub({ required: 'refused', artifacts: [proof] }));
  assert.equal(refused.eligible, undefined, 'not knowing is not a no, and not a yes');
  assert.match(refused.unknown[0], /whether the default branch requires checks could not be read/);
  assert.equal(eligibility(...open(repo, fakeGitHub())).find(({ path }) => path === 'docs').to, null);
});

test('proof to checks needs the two playbooks in place, ten settled changes, no revert, one fix at most, and an enforced lane check', (t) => {
  const stubs = [protectTheTests, stopHiddenFlakes].map((playbook) => [playbook, playbook.detect]);
  t.after(() => stubs.forEach(([playbook, detect]) => { playbook.detect = detect; }));
  for (const [playbook] of stubs) playbook.detect = () => ({ applies: false, because: 'it is in place' });
  const repo = fixture(t);
  const adopted = ['stop-hidden-flakes', 'protect-the-tests'].map((playbook) => ({ playbook, area: 'src', provenBy: ciRun }));
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }], adopted }) }, 60);
  for (let number = 2; number < 12; number += 1) squash(repo, `Change ${number} (#${number})`, { 'src/f.txt': `${number}\n` }, 60 - number * 3);
  squash(repo, 'Too new to count (#12)', { 'src/f.txt': 'new\n' }, 2);
  const enforced = { required: { classic: ['teralyst/lane'] } };
  const bar = (github = fakeGitHub(enforced)) => eligibility(...open(repo, github))[0];
  assert.deepEqual([bar().eligible, bar().unmet], [true, []]);
  assert.deepEqual(bar().met.slice(2), ['merged changes at least 14 days old since the last move: 10 (it needs 10)', 'reverts since the last move: 0 (it needs none)', 'follow-up fixes since the last move: 0 (at most one)', '`teralyst/lane` is a required check']);
  assert.deepEqual(bar(fakeGitHub({ required: { classic: ['test'] } })).unmet, ['`teralyst/lane` is a required check'], 'checks is never offered where the check is not enforced');

  squash(repo, 'fix: a slip (#13)', { 'src/f.txt': 'fixed\n' }, 1.5);
  assert.equal(bar().eligible, true, 'one follow-up fix is allowed');
  squash(repo, 'fix: another slip (#14)', { 'src/f.txt': 'fixed again\n' }, 1);
  assert.deepEqual(bar().unmet, ['follow-up fixes since the last move: 2 (at most one)']);
  squash(repo, 'Revert "Change 3" (#15)', { 'src/f.txt': 'back\n' }, 0.5);
  assert.deepEqual(bar().unmet, ['reverts since the last move: 1 (it needs none)', 'follow-up fixes since the last move: 2 (at most one)']);
});

test('proof to checks is not eligible with too few settled changes or a playbook that is not adopted', (t) => {
  const repo = fixture(t);
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }], adopted: [{ playbook: 'stop-hidden-flakes', area: 'src', provenBy: 'x' }] }) }, 60);
  for (let number = 2; number < 5; number += 1) squash(repo, `Change ${number} (#${number})`, { 'src/f.txt': `${number}\n` }, 50 - number);
  const [bar] = eligibility(...open(repo, fakeGitHub({ required: { classic: ['teralyst/lane'] } })));
  assert.equal(bar.eligible, false);
  assert.ok(bar.unmet.includes('`protect-the-tests` is adopted here'));
  assert.ok(bar.unmet.includes('merged changes at least 14 days old since the last move: 3 (it needs 10)'));
});
