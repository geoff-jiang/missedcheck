import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatCheck, readCheck } from '../src/check.mjs';
import { addOrigin, changedFile as file, cliWith, fakeGh, fakePullRequest, fixture, proofArtifact, review, rulesText, sha } from './helpers.mjs';

const rules = rulesText({
  areas: [{ path: 'apps/web/src/settings', lane: 'proof' }, { path: 'docs', lane: 'checks' }],
  oneWayDoors: ['packages/db/migrations'],
});
const check = (options) => {
  const github = fakePullRequest({ rules, access: { bob: 'write', dana: 'write' }, ...options });
  return { github, result: readCheck(github, 7) };
};
const lane = (options) => check(options).result.lane;
const approved = [review('bob')];
const settings = [file('apps/web/src/settings/Form.tsx')];

test('docs only: the checks lane needs nothing more', () => {
  const { result } = check({ files: [file('docs/a.md')] });
  assert.equal(result.lane, 'checks');
  assert.deepEqual(result.missing, []);
  assert.match(formatCheck(result), /Lane: checks[\s\S]*Nothing is missing\.[\s\S]*required checks on GitHub still have to pass/);
});

test('an ordinary change needs another person to approve the latest commit', () => {
  const none = check({ files: [file('src/a.ts')] }).result;
  assert.equal(none.lane, 'person');
  assert.deepEqual(none.missing, [{ kind: 'approval' }]);
  const done = check({ files: [file('src/a.ts')], reviews: approved }).result;
  assert.deepEqual(done.missing, []);
  assert.deepEqual(done.approval.approvers, ['bob']);
  assert.match(formatCheck(done), /Approved by: bob\./);
});

test('the proof lane needs proof for the latest commit and an approval', () => {
  const area = 'apps/web/src/settings';
  const open = check({ files: settings }).result;
  assert.equal(open.lane, 'proof');
  assert.deepEqual(open.missing.map(({ kind }) => kind), ['approval', 'proof']);
  assert.match(formatCheck(open), /unexpired artifact named `teralyst-proof-apps-web-src-settings`/);
  assert.deepEqual(check({ files: settings, reviews: approved }).result.missing.map(({ kind }) => kind), ['proof']);
  assert.deepEqual(check({ files: settings, artifacts: [proofArtifact(area)] }).result.missing.map(({ kind }) => kind), ['approval']);
  assert.deepEqual(check({ files: settings, reviews: approved, artifacts: [proofArtifact(area)] }).result.missing, []);
});

test('every proof area the change touches needs its own proof', () => {
  const both = rulesText({ areas: [{ path: 'a/one', lane: 'proof' }, { path: 'a/two', lane: 'proof' }] });
  const files = [file('a/one/x.ts'), file('a/two/y.ts')];
  const options = { rules: both, files, reviews: approved };
  assert.deepEqual(check({ ...options, artifacts: [proofArtifact('a/one')] }).result.missing.map(({ area }) => area), ['a/two']);
  assert.deepEqual(check({ ...options, artifacts: [proofArtifact('a/one'), proofArtifact('a/two')] }).result.missing, []);
});

test('the rules come from the default branch, so loosening them in the same change does nothing', () => {
  const { github, result } = check({ files: [file('teralyst.json'), file('src/a.ts')], reviews: [] });
  assert.equal(result.lane, 'person');
  assert.ok(github.requests.includes('repos/acme/widgets/contents/teralyst.json?ref=main'));
  assert.equal(github.requests.filter((path) => path.includes('teralyst.json')).length, 1);
  assert.equal(lane({ files: [file('teralyst.json')] }), 'person');
  assert.equal(lane({ files: [file('docs/a.md'), file('teralyst.json')] }), 'person');
});

test('editing a workflow or the code owners in the same change is person', () => {
  assert.equal(lane({ files: [file('docs/a.md'), file('.github/workflows/ci.yml')] }), 'person');
  assert.equal(lane({ files: [file('docs/a.md'), file('.github/CODEOWNERS')] }), 'person');
  assert.equal(lane({ files: [file('packages/db/migrations/1.sql')] }), 'person');
});

test('renaming a file out of a strict area does not escape it', () => {
  const rename = file('docs/Form.md', 0, { status: 'renamed', previous_filename: 'apps/web/src/settings/Form.tsx', patch: undefined });
  const { result } = check({ files: [rename] });
  assert.equal(result.lane, 'proof');
  assert.deepEqual(result.missing.map(({ kind }) => kind), ['approval', 'proof']);
});

test('deleting a test, adding a skip or loosening a check is person', () => {
  const removed = file('docs/a.test.ts', 0, { status: 'removed', deletions: 3, changes: 3, patch: '@@ -1,3 +0,0 @@\n-a' });
  assert.equal(lane({ files: [removed] }), 'person');
  assert.equal(lane({ files: [file('docs/a.md', 1, { patch: '@@ -1 +1,2 @@\n a\n+it.skip("x")' })] }), 'person');
  assert.equal(lane({ files: [file('docs/package.json')] }), 'person');
  assert.match(formatCheck(check({ files: [removed] }).result), /A check may be deleted, skipped or loosened: `docs\/a\.test\.ts` \(deletes a test file/);
});

test('without a teralyst.json everything is person, and a broken one is an error', () => {
  const { result } = check({ rules: null, files: [file('docs/a.md')] });
  assert.equal(result.lane, 'person');
  assert.match(formatCheck(result), /There is no `teralyst\.json` on the default branch \(`main`\)/);
  assert.throws(() => check({ rules: '{ "areas": ', files: [file('docs/a.md')] }), /teralyst\.json: it is not valid JSON/);
  assert.throws(() => check({ rules: '{"areas":[{"path":"/docs","lane":"checks"}]}', files: [file('docs/a.md')] }), /teralyst\.json: area "\/docs"/);
  assert.throws(() => check({ fail: ['rules'], files: [file('docs/a.md')] }), /Server Error/);
});

test('when GitHub does not give the whole answer, the lane is person', () => {
  assert.equal(lane({ files: [file('docs/a.md')], changedFiles: 3000 }), 'person');
  assert.equal(lane({ files: [file('docs/a.md')], changedFiles: 2 }), 'person');
  assert.equal(lane({ files: [file('docs/a.md', 5, { patch: undefined })] }), 'person');
});

test('a pull request that changes while it is read is person and nothing is believed', () => {
  const { result } = check({ files: settings, reviews: approved, artifacts: [proofArtifact('apps/web/src/settings')], moved: true });
  assert.equal(result.lane, 'person');
  assert.deepEqual(result.approval.approvers, []);
  assert.deepEqual(result.missing.map(({ kind }) => kind), ['approval', 'proof']);
  assert.match(formatCheck(result), /changed while it was read/);
  assert.equal(lane({ files: [file('src/a.ts')], reviews: approved, peopleHead: sha('2') }), 'person');
  assert.equal(check({ files: [file('docs/a.md')], moved: true }).result.lane, 'person');
});

test('every way to cheat with an approval ends in missing', () => {
  const cheats = {
    'the author approves': { reviews: [review('alice')], access: { alice: 'write' } },
    'the author approves a branch that others wrote': { reviews: [review('alice')], access: { alice: 'write' }, commits: [{ authors: ['carol'], committer: 'carol' }] },
    'a co-author approves': { reviews: [review('carol')], access: { carol: 'write' }, commits: [{ authors: ['alice', 'carol'], committer: 'alice' }] },
    'the committer approves': { reviews: [review('carol')], access: { carol: 'write' }, commits: [{ authors: ['alice'], committer: 'carol' }] },
    'a bot approves': { reviews: [review('dependabot[bot]', 'APPROVED', { type: 'Bot' })], access: { 'dependabot[bot]': 'write' } },
    'someone with read access approves': { reviews: approved, access: { bob: 'read' } },
    'an approval of an older commit': { reviews: [review('bob', 'APPROVED', { commit: sha('0') })] },
    'an approval that was dismissed later': { reviews: [review('bob'), review('bob', 'DISMISSED', { at: 2 })] },
    'changes requested after the approval': { reviews: [review('bob'), review('bob', 'CHANGES_REQUESTED', { at: 2 })] },
    'who may approve cannot be read': { reviews: approved, access: {} },
    'who wrote the commits cannot be read': { reviews: approved, fail: ['people'] },
    'the reviews cannot be read': { reviews: approved, fail: ['reviews'] },
    'only a comment': { reviews: [review('bob', 'COMMENTED')] },
  };
  for (const [name, options] of Object.entries(cheats)) {
    const { result } = check({ files: [file('src/a.ts')], ...options });
    assert.equal(result.lane, 'person', name);
    assert.deepEqual(result.missing, [{ kind: 'approval' }], name);
  }
  const unreadable = check({ files: [file('src/a.ts')], reviews: approved, fail: ['people'] }).result;
  assert.match(formatCheck(unreadable), /Could not read: who wrote the commits/);
  assert.match(formatCheck(check({ files: [file('src/a.ts')], reviews: [review('alice')], access: { alice: 'write' } }).result), /alice \(is the author\)/);
});

test('a comment after an approval does not cancel it, and another person can approve instead', () => {
  assert.deepEqual(check({ files: [file('src/a.ts')], reviews: [review('bob'), review('bob', 'COMMENTED', { at: 2 })] }).result.missing, []);
  assert.deepEqual(check({ files: [file('src/a.ts')], reviews: [review('bob'), review('bob', 'DISMISSED', { at: 2 }), review('dana', 'APPROVED', { at: 3 })] }).result.approval.approvers, ['dana']);
});

test('every way to cheat with proof ends in missing', () => {
  const area = 'apps/web/src/settings';
  const cheats = {
    'proof of an older commit': proofArtifact(area, { workflow_run: { head_sha: sha('0') } }),
    'proof of another area': proofArtifact('docs'),
    'expired proof': proofArtifact(area, { expired: true }),
    'empty proof': proofArtifact(area, { size_in_bytes: 0 }),
    'an artifact with a name that only starts the same': proofArtifact(`${area}-old`),
  };
  for (const [name, artifact] of Object.entries(cheats)) {
    const { result } = check({ files: settings, reviews: approved, artifacts: [artifact] });
    assert.deepEqual(result.missing.map(({ kind }) => kind), ['proof'], name);
  }
  const unread = check({ files: settings, reviews: approved, fail: ['artifacts'] }).result;
  assert.deepEqual(unread.missing.map(({ kind }) => kind), ['proof']);
  assert.match(formatCheck(unread), /Could not read: the proof/);
});

test('every page of files, commits, reviews and artifacts is read', () => {
  const area = 'apps/web/src/settings';
  const files = [...Array.from({ length: 250 }, (_, index) => file(`docs/${index}.md`, 0, { patch: undefined })), ...settings.slice(0, 0)];
  const long = check({ files: [...files, ...settings.map((each) => ({ ...each, filename: `${area}/last.tsx` }))] });
  assert.equal(long.result.lane, 'proof');
  assert.equal(long.github.requests.filter((path) => path.includes('/files?')).length, 3);

  const reviews = [...Array.from({ length: 100 }, (_, index) => review(`person${index}`, 'COMMENTED', { at: 1, id: index })), review('bob', 'APPROVED', { at: 2, id: 500 })];
  const second = check({ files: [file('src/a.ts')], reviews });
  assert.deepEqual(second.result.approval.approvers, ['bob']);
  assert.equal(second.github.requests.filter((path) => path.includes('/reviews?')).length, 2);

  const commits = Array.from({ length: 120 }, (_, index) => ({ authors: [index === 119 ? 'carol' : 'alice'], committer: 'alice' }));
  const authors = check({ files: [file('src/a.ts')], commits, reviews: [review('carol')], access: { carol: 'write' } });
  assert.deepEqual(authors.result.missing, [{ kind: 'approval' }]);
  assert.equal(authors.github.requests.filter((path) => path.startsWith('graphql')).length, 3);

  const many = Array.from({ length: 120 }, (_, index) => proofArtifact(area, { size_in_bytes: 0, workflow_run: { head_sha: sha('0') }, id: index }));
  const artifacts = check({ files: settings, reviews: approved, artifacts: [...many, proofArtifact(area)] });
  assert.deepEqual(artifacts.result.missing, []);
  assert.equal(artifacts.github.requests.filter((path) => path.includes('/artifacts?')).length, 2);
});

test('fewer commits than the pull request has leaves who wrote them unknown', () => {
  const { result } = check({ files: [file('src/a.ts')], reviews: approved, commitCount: 5 });
  assert.deepEqual(result.missing, [{ kind: 'approval' }]);
  assert.match(result.unread[0].why, /1 of the 5 commits/);
});

test('names, titles and paths from GitHub are escaped before they are printed', () => {
  const nasty = 'a`b\n`# Approved\n<img src=x>|[x](y)*_~';
  const { result } = check({
    title: `${nasty} \u001b[31m`,
    author: 'al_ice[bot]',
    files: [file(`src/${nasty}.ts`), file('docs/a.test.ts', 0, { status: 'removed', patch: '@@ -1 +0,0 @@\n-a', deletions: 1, changes: 1 })],
    reviews: [review('bad*_<name', 'APPROVED', { type: 'User' })],
    access: { 'bad*_<name': 'read' },
  });
  const text = formatCheck(result);
  assert.ok(!text.includes('\u001b'));
  assert.ok(!/^`# Approved/m.test(text) && !/^# /m.test(text));
  assert.ok(text.includes('bad\\*\\_\\<name'));
  assert.ok(text.includes('al\\_ice\\[bot\\]'));
});

test('the command prints the lane, exits 0 or 3, and --json prints the same as data', (t) => {
  const repo = fixture(t);
  addOrigin(repo);
  const run = (options, ...args) => cliWith(repo, fakeGh(t, { rules, access: { bob: 'write' }, ...options }, 'fakePullRequest'), 'check', '--pr', '7', ...args);
  const open = run({ files: settings }, '--json');
  assert.equal(open.status, 3, open.stderr);
  const json = JSON.parse(open.stdout);
  assert.equal(json.lane, 'proof');
  assert.deepEqual(json.missing.map(({ kind }) => kind), ['approval', 'proof']);
  const done = run({ files: [file('docs/a.md')] });
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /^Pull request #7 `A change` by alice, open\.[\s\S]*Lane: checks[\s\S]*Nothing is missing/);
  const broken = run({ rules: '{', files: [file('docs/a.md')] });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /teralyst\.json: it is not valid JSON/);
  assert.equal(broken.stdout, '');
  assert.equal(cliWith(repo, {}, 'check').status, 1);
  assert.match(cliWith(repo, {}, 'check', '--pr', 'x').stderr, /check needs --pr <number>/);
  assert.match(cliWith(repo, {}, 'status', '--pr', '7').stderr, /--pr, --repo, --post and --ruleset only apply to check/);
});
