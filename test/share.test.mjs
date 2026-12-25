import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatShare, readShare } from '../src/share.mjs';
import { playbooks } from '../src/playbooks/index.mjs';
import { addOrigin, base, cli, commitAll, fakeGitHub, fixture, git, pullRequestFixture, squash, write } from './helpers.mjs';

const json = (value) => JSON.stringify(value);
const secret = 'SECRETWORD';
const lowerSecret = secret.toLowerCase();
const share = (repo, github = fakeGitHub()) => formatShare(readShare(repo, { github, now: base }));
const version = JSON.parse(await import('node:fs').then(({ readFileSync }) => readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;

// A repository with the secret word in every input that Teralyst reads.
function secretRepo(t) {
  const repo = pullRequestFixture(t);
  git(repo, 'checkout', '-q', '-b', `${lowerSecret}-branch`);
  git(repo, 'config', 'user.name', `${secret} person`);
  git(repo, 'config', 'user.email', `${lowerSecret}@example.invalid`);
  git(repo, 'remote', 'add', 'origin', `https://github.com/${lowerSecret}/${lowerSecret}-repo.git`);
  const adopted = [
    { playbook: 'show-your-work', area: `${lowerSecret}/area`, provenBy: `https://example.invalid/${lowerSecret}` },
    { playbook: `${lowerSecret}-playbook`, area: `${lowerSecret}/area`, provenBy: `${lowerSecret}` },
    { playbook: '__proto__', area: `${lowerSecret}/area`, provenBy: `${lowerSecret}` },
  ];
  squash(repo, `${secret} fix: repair ${lowerSecret} (#1)`, { [`${lowerSecret}/area/${lowerSecret}.ts`]: `// ${secret}\nexport const a = 1;\n` }, 60);
  squash(repo, `Fix ${secret} (#2)`, { [`${lowerSecret}/area/${lowerSecret}.ts`]: `// ${secret}\nexport const a = 2;\n` }, 50);
  squash(repo, `Map (#3)`, { 'teralyst.json': json({ areas: [{ path: `${lowerSecret}/area`, lane: 'person' }, { path: `${lowerSecret}/other`, lane: 'proof' }], oneWayDoors: [`${lowerSecret}/doors`], adopted: [] }) }, 45);
  squash(repo, `Adopt (#4)`, { 'teralyst.json': json({ areas: [{ path: `${lowerSecret}/area`, lane: 'person' }, { path: `${lowerSecret}/other`, lane: 'proof' }], oneWayDoors: [`${lowerSecret}/doors`], adopted }) }, 40);
  return repo;
}

const issues = [
  { playbook: 'guard-one-way-doors', key: `${lowerSecret} key`, state: 'closed', reason: 'completed' },
  { playbook: 'guard-one-way-doors', key: 'again', state: 'closed', reason: 'not_planned' },
  { playbook: `${lowerSecret}-playbook`, key: secret, state: 'closed', reason: 'completed' },
  { playbook: secret, key: secret, state: 'open' },
];

test('no secret word reaches the output, from the repository, teralyst.json, GitHub, the issues or the person', (t) => {
  const repo = secretRepo(t);
  const github = fakeGitHub({ required: { classic: [`${lowerSecret}/lane`] }, issues, pullRequests: [{ number: 1, title: secret, body: secret, author: secret, mergedAt: new Date(base).toISOString(), files: [{ path: `${lowerSecret}/area/${lowerSecret}.ts`, additions: 1, deletions: 0 }] }] });
  const text = share(repo, github);
  assert.doesNotMatch(text, new RegExp(lowerSecret, 'i'));
  assert.doesNotMatch(text, /acme|widgets|__proto__|https?:|[0-9a-f]{7,}/);
  assert.match(text, /^# Teralyst status, to share/);
  assert.match(text, /confidential, not anonymous/);
  assert.match(text, /- `guard-one-way-doors`: offered 2 to 4, accepted 1, declined 1, adopted 0, still in place 0/);
  assert.match(text, /- `show-your-work`: offered 0, accepted 0, declined 0, adopted 1, still in place/);
  assert.match(text, /- Areas in the person lane: 1\n- Areas in the proof lane: 1\n- Areas in the checks lane: 0/);
  assert.match(text, /Teralyst version: \d+\.\d+\.\d+/);
});

test('the same holds when GitHub or teralyst.json cannot be read, and the output says unknown', (t) => {
  const repo = secretRepo(t);
  write(repo, 'teralyst.json', `{ "areas": [{ "path": "${lowerSecret}", "risk": "${secret}" }], "level": "${secret}" `);
  commitAll(repo, `Broken ${secret}`);
  const text = share(repo, fakeGitHub({ required: 'refused' }));
  assert.doesNotMatch(text, new RegExp(lowerSecret, 'i'));
  assert.match(text, /- Areas in the person lane: unknown/);
  assert.match(text, /- Fixes in those areas, in the last 90 days: unknown/);
  // Without an origin there is no GitHub to ask, and nothing leaves the machine.
  git(repo, 'remote', 'remove', 'origin');
  const noGitHub = formatShare(readShare(repo, { now: base }));
  assert.doesNotMatch(noGitHub, new RegExp(lowerSecret, 'i'));
  assert.match(noGitHub, /- `show-your-work`: offered unknown, accepted unknown, declined unknown/);
});

test('playbook names that Teralyst does not know are left out, whether they come from an issue or from teralyst.json', (t) => {
  const repo = secretRepo(t);
  const { playbooks: rows } = readShare(repo, { github: fakeGitHub({ issues }), now: base });
  const known = new Set(playbooks.map(({ name }) => name));
  assert.ok(rows.length > 0);
  for (const { name } of rows) assert.ok(known.has(name), name);
  assert.deepEqual(rows.map(({ name }) => name).filter((name) => /secret|proto/i.test(name)), []);
});

test('every line is one of the fixed labels, with only playbook names, ranges and the version filled in', (t) => {
  const repo = secretRepo(t);
  const text = share(repo, fakeGitHub({ issues }));
  const names = playbooks.map(({ name }) => name).join('|');
  const range = '(?:0|1|2 to 4|5 to 9|10 or more|unknown)';
  const allowed = [
    /^# Teralyst status, to share$/, /^## (?:Playbooks|Areas)$/, /^$/,
    /^This is confidential, not anonymous: if you send it to us, we know who sent it\. Teralyst sends nothing\. You read it, and you choose whether to send it\.$/,
    /^It holds only the names of Teralyst playbooks, fixed labels, ranges and the version\. It holds no repository, people, file, area or branch names, no code, paths, commands or issue text, and no links, commit IDs or hashes of any of these\.$/,
    new RegExp(`^Teralyst version: ${version.replaceAll('.', '\\.')}$`),
    new RegExp(`^- \`(?:${names})\`: offered ${range}, accepted ${range}, declined ${range}, adopted ${range}, still in place ${range}$`),
    /^None was offered, accepted, declined or adopted\.$/,
    /^Offered, accepted and declined count the issues Teralyst opened\. Still in place counts improvements that were added more than 30 days ago and still pass their playbook's check\.$/,
    new RegExp(`^- Areas in the (?:person|proof|checks) lane: ${range}$`),
    new RegExp(`^- Fixes in those areas, in the last 90 days: ${range}$`),
    new RegExp(`^- Fixes that changed lines written at most 14 days earlier: ${range}$`),
    /^Counts are in ranges\. "unknown" means that it could not be read\.$/,
  ];
  for (const line of text.trimEnd().split('\n')) assert.ok(allowed.some((pattern) => pattern.test(line)), `not allowed: ${line}`);
});

test('a repository without teralyst.json lists no area and no playbook', (t) => {
  const repo = fixture(t);
  addOrigin(repo);
  const text = share(repo, fakeGitHub());
  assert.match(text, /None was offered, accepted, declined or adopted\./);
  assert.match(text, /- Areas in the person lane: 0/);
});

test('the command prints it, says nothing was sent, and refuses --json', (t) => {
  const repo = secretRepo(t);
  git(repo, 'remote', 'remove', 'origin');
  const run = cli(repo, 'status', '--share');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^# Teralyst status, to share/);
  assert.doesNotMatch(run.stdout, new RegExp(lowerSecret, 'i'));
  assert.equal(git(repo, 'status', '--porcelain'), '');
  const json = cli(repo, 'status', '--share', '--json');
  assert.notEqual(json.status, 0);
  assert.match(json.stderr, /--share only applies to status, and not with --json/);
  assert.notEqual(cli(repo, 'suggest', '--share').status, 0);
});
