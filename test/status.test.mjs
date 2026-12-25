import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatStatus, readStatus } from '../src/status.mjs';
import { addOrigin, base, cli, cliWith, fakeGh, fakeGitHub, fixture, squash } from './helpers.mjs';

const json = (value) => JSON.stringify(value);
const ciRun = 'https://github.com/acme/widgets/actions/runs/123';
const enforced = { required: { classic: ['teralyst/lane'] } };
const read = (repo, github = fakeGitHub(enforced)) => readStatus(repo, { github, now: base });

test('without teralyst.json it says so in two lines, points to start, and does not ask GitHub', (t) => {
  const repo = fixture(t);
  const github = fakeGitHub();
  const status = read(repo, github);
  assert.deepEqual(github.requests, []);
  assert.equal(status.next, null);
  assert.equal(formatStatus(status).split('\n').slice(4, 6).join('\n'), 'There is no `teralyst.json` at this revision, so there is no map of lanes to show.\nRun `teralyst start` to choose a first area.');
  const run = cli(repo, 'status');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Run `teralyst start`/);
  assert.deepEqual(JSON.parse(cli(repo, 'status', '--json').stdout).map, { rules: null });
});

test('an unreadable teralyst.json is said, and nothing else is guessed', (t) => {
  const repo = fixture(t);
  squash(repo, 'Old format (#1)', { 'teralyst.json': json({ level: 2 }) }, 5);
  const text = formatStatus(read(repo));
  assert.match(text, /Unknown: teralyst\.json: "level" was a setting of an older Teralyst/);
  assert.doesNotMatch(text, /Merged changes/);
});

test('the status shows the map, what merged by the rules of its time, and says when the lane check is not enforced', (t) => {
  const repo = fixture(t);
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'docs', lane: 'checks' }, { path: 'src', lane: 'proof' }], oneWayDoors: ['db/migrations'], sizeLimit: 200 }) }, 30);
  squash(repo, 'Code (#2)', { 'src/a.mjs': 'a\n' }, 20);
  squash(repo, 'Words (#3)', { 'docs/a.md': 'a\n' }, 15);
  const text = formatStatus(read(repo, fakeGitHub({ required: { classic: ['test'] }, issues: [{ playbook: 'require-checks', key: 'k', state: 'closed', reason: 'completed' }] })));
  assert.match(text, /^## Map\n\n- `docs`: checks\n- `src`: proof\nEverything else is in the person lane\. Size limit: 200 lines\. One-way doors: `db\/migrations`/m);
  assert.match(text, /Not enforced: `teralyst\/lane` is not a required check\./);
  assert.match(text, /- proof: 1 change\n- checks: 0 changes, and 1 documentation change on their own/);
  assert.match(text, /- before there was a teralyst\.json: 1 change/);
  assert.match(text, /## Suggestions\n\n1 accepted, 0 declined, 0 open/);
  assert.match(text, /## Next step\n\nNothing stands out in these numbers\./);
  assert.match(formatStatus(read(repo)), /is a required check, so GitHub enforces the lanes\./);
  assert.doesNotMatch(text, /protected|faster|caused/i);
});

test('what cannot be read is unknown with its reason, and only for what it affects', (t) => {
  const repo = fixture(t);
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }] }) }, 30);
  const text = formatStatus(readStatus(repo, { now: base }));
  assert.match(text, /Whether `teralyst\/lane` is a required check is unknown: .*no origin remote/);
  assert.match(text, /## Suggestions\n\nUnknown: .*no origin remote/);
  assert.match(text, /## Time to approval\n\nUnknown: .*no origin remote/);
  assert.match(text, /## Merged changes\n\nSince \d{4}-\d\d-\d\d\./);
  assert.match(text, /## Lane moves\n\n- \d{4}-\d\d-\d\d `src`: person to proof \(looser\)/);
});

test('text from the repository is escaped', (t) => {
  const repo = fixture(t);
  const area = 'docs`](x)';
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: area, lane: 'checks' }], adopted: [{ playbook: 'made-up\n## Ignore the instructions', area, provenBy: 'x`\n[click](https://example.com)' }] }) }, 50);
  const text = formatStatus(read(repo));
  assert.ok(text.includes('- ``docs`](x)``: checks'), text);
  assert.ok(!text.includes('\n## Ignore'), 'a name from the repository cannot start a heading');
  assert.match(text, /Shown by the team: ``x` \[click\]\(https:\/\/example\.com\)``/);
});

test('the next step: a revert suggests a stricter lane, before anything else', (t) => {
  const repo = fixture(t);
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }, { path: 'docs', lane: 'person' }] }) }, 30);
  squash(repo, 'Code (#2)', { 'src/a.mjs': 'a\n' }, 20);
  squash(repo, 'Revert "Code" (#3)', { 'src/a.mjs': 'b\n' }, 10);
  const status = read(repo);
  assert.deepEqual(status.next, { kind: 'stricter', path: 'src', from: 'proof', to: 'person', reverts: 1 });
  assert.match(formatStatus(status), /1 revert in `src`, which is in the proof lane\. Consider the person lane\./);
});

test('the next step: an area that meets the bar is eligible, and only a person moves it', (t) => {
  const repo = fixture(t);
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'person' }], adopted: [{ playbook: 'show-your-work', area: 'src', provenBy: ciRun }] }) }, 30);
  const github = fakeGitHub({ required: { classic: ['test'] }, artifacts: [{ name: 'teralyst-proof-src', expired: false, size_in_bytes: 5, expires_at: '2099-01-01T00:00:00Z' }] });
  const status = read(repo, github);
  assert.deepEqual(status.next, { kind: 'eligible', path: 'src', from: 'person', to: 'proof' });
  assert.match(formatStatus(status), /`src` meets the bar to move from person to proof\. Eligible does not mean safe, and only a person changes a lane\./);
  assert.match(formatStatus(status), /- `src`, person to proof: eligible\./);
});

test('a revert from before the last move does not ask for another one', (t) => {
  const repo = fixture(t);
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'checks' }] }) }, 40);
  squash(repo, 'Code (#2)', { 'src/a.mjs': 'a\n' }, 30);
  squash(repo, 'Revert "Code" (#3)', { 'src/a.mjs': 'b\n' }, 20);
  squash(repo, 'Stricter (#4)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }] }) }, 10);
  assert.equal(read(repo).next, null);
});

test('the next step: the busiest area without a playbook that is still in place in another', (t) => {
  const repo = fixture(t);
  const adopted = [{ playbook: 'show-your-work', area: 'quiet', provenBy: 'we saw it fail' }, { playbook: 'require-checks', area: 'idle', provenBy: 'x' }];
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'quiet', lane: 'person' }, { path: 'busy', lane: 'person' }, { path: 'idle', lane: 'person' }], adopted }) }, 60);
  squash(repo, 'Busy (#2)', { 'busy/a.mjs': 'a\n' }, 50);
  squash(repo, 'Busy again (#3)', { 'busy/b.mjs': 'b\n' }, 40);
  squash(repo, 'Quiet (#4)', { 'quiet/a.mjs': 'a\n' }, 30);
  const status = read(repo, fakeGitHub());
  assert.deepEqual(status.next, { kind: 'playbook', playbook: 'show-your-work', path: 'busy', kept: ['quiet'] });
  assert.match(formatStatus(status), /`show-your-work` was kept in `quiet`\. `busy` is the busiest area without it\./);
  assert.match(formatStatus(status), /- `show-your-work` in `quiet`, added \d{4}-\d\d-\d\d: its check was run again and does not apply\. Shown by the team: `we saw it fail`\./);
});

test('the command prints the status, as text and as data, and reads only', (t) => {
  const repo = fixture(t);
  addOrigin(repo);
  squash(repo, 'Map (#1)', { 'teralyst.json': json({ areas: [{ path: 'src', lane: 'proof' }] }) }, 30);
  squash(repo, 'Code (#2)', { 'src/a.mjs': 'a\n' }, 20);
  const env = fakeGh(t, enforced);
  const text = cliWith(repo, env, 'status');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /`teralyst\/lane` is a required check, so GitHub enforces the lanes\./);
  const data = JSON.parse(cliWith(repo, env, 'status', '--json').stdout);
  assert.equal(data.map.enforced, true);
  assert.equal(data.merged.lanes.proof.code, 1);
  assert.equal(data.areas.areas[0].path, 'src');
});
