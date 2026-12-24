import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatStatus, readStatus, realSecrets } from '../src/status.mjs';
import { cli, fixture, git, testWorkflow, workflow, write } from './helpers.mjs';

const passing = { required: { branch: 'main', names: ['test'] }, lastMerged: { number: 7, state: 'SUCCESS' } };
const commit = (repo) => {
  git(repo, 'add', '--all');
  git(repo, 'commit', '-qm', 'Change');
};
const read = (repo, github = passing) => readStatus(repo, 'HEAD', () => github);
const item = (status, name) => [...status.sections.safety, ...status.sections.agents].find((entry) => entry.name === name);
const onPullRequests = testWorkflow.replace('push:', 'pull_request:');

function protectedRepo(t) {
  const repo = fixture(t);
  write(repo, workflow, onPullRequests);
  write(repo, '.nvmrc', '24\n');
  write(repo, '.claude/hooks/missedcheck.mjs', '');
  write(repo, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/missedcheck.mjs finish' }] }] } }));
  commit(repo);
  return repo;
}

test('a repository is protected only when every safety item passes', (t) => {
  const repo = protectedRepo(t);
  const status = read(repo);
  assert.equal(status.protected, true, formatStatus(status));
  assert.match(formatStatus(status), /SAFETY: protected\n/);
  assert.match(formatStatus(status), /NEXT: test your riskiest code[\s\S]*handoff risks/);
  assert.match(formatStatus({ ...status, areas: 2 }), /NEXT: nothing to fix\. 2 risky areas are recorded/);

  for (const [github, expected] of [
    [{ ...passing, required: { missing: 'gh is not signed in' } }, 'unknown'],
    [{ ...passing, required: { branch: 'main', names: [] } }, 'FAIL'],
    [{ ...passing, required: { branch: 'main', names: ['deploy preview'] } }, 'unknown'],
    [{ ...passing, required: { unavailable: true, branch: 'main' } }, 'FAIL'],
  ]) {
    const changed = read(repo, github);
    assert.equal(item(changed, 'A failing check blocks merging').status, expected);
    assert.equal(changed.protected, false);
    assert.match(formatStatus(changed), /not protected yet/);
  }
  assert.equal(item(read(repo, { ...passing, lastMerged: { number: 7, state: 'FAILURE' } }), 'The checks pass on a fresh clone').status, 'FAIL');
  assert.equal(item(read(repo, { ...passing, lastMerged: { missing: 'none merged' } }), 'The checks pass on a fresh clone').status, 'unknown');
});

test('a required check counts when it is the test job, a matrix of it, or a job that waits for it', (t) => {
  const repo = protectedRepo(t);
  const blocks = (name) => item(read(repo, { ...passing, required: { branch: 'main', names: [name] } }), 'A failing check blocks merging').status;
  assert.equal(blocks('test (22)'), 'pass');
  write(repo, workflow, `${onPullRequests}  done:\n    name: All green\n    needs: [test]\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo done\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo lint\n`);
  commit(repo);
  assert.equal(blocks('All green'), 'pass');
  assert.equal(blocks('lint'), 'unknown');
});

test('a repository with nothing gets one next step that comes before the others', (t) => {
  const repo = fixture(t);
  git(repo, 'rm', '-rq', '.');
  write(repo, 'package.json', '{"name":"empty"}');
  commit(repo);
  const status = cli(repo, 'status');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /FAIL +One command runs every check: no check command was found/);
  assert.match(status.stdout, /NEXT: One command runs every check\n {2}Add a "verify" script/);
  assert.equal(status.stdout.match(/^NEXT/gm).length, 1);
  assert.equal(JSON.parse(cli(repo, 'status', '--json').stdout).protected, false);
});

test('pull request tests behind a filter this tool cannot judge are unknown', (t) => {
  const repo = protectedRepo(t);
  const tests = (trigger) => {
    write(repo, workflow, testWorkflow.replace('push:', trigger));
    commit(repo);
    return item(read(repo), 'Pull requests run your tests').status;
  };
  assert.equal(tests('pull_request:\n    branches: [main]'), 'pass');
  assert.equal(tests('pull_request:\n    paths: [src/**]'), 'unknown');
  assert.equal(tests('push:'), 'FAIL');
});

test('an AGENTS.md that a CLAUDE.md hides from Claude is found', (t) => {
  const repo = fixture(t);
  const hidden = () => item(read(repo), 'Claude loads every AGENTS.md');
  write(repo, 'billing/AGENTS.md', 'Round per line.\n');
  write(repo, 'templates/app/AGENTS.md', 'A template.\n');
  commit(repo);
  assert.equal(hidden().status, 'pass');

  write(repo, 'CLAUDE.md', 'Mentions `@AGENTS.md` only as code.\n');
  commit(repo);
  assert.match(hidden().reason, /AGENTS\.md, billing\/AGENTS\.md$/);

  write(repo, 'CLAUDE.md', '@AGENTS.md\n');
  commit(repo);
  assert.match(hidden().reason, /loading billing\/AGENTS\.md$/);

  symlinkSync('AGENTS.md', join(repo, 'billing/CLAUDE.md'));
  commit(repo);
  assert.equal(hidden().status, 'pass');
});

test('long instructions and missing scripts are reported, counting imported files', (t) => {
  const repo = fixture(t);
  write(repo, 'CLAUDE.md', '@AGENTS.md\n');
  write(repo, 'AGENTS.md', `Run npm run gone.\n${'word '.repeat(1100)}`);
  commit(repo);
  const status = read(repo);
  assert.match(item(status, 'Instructions are short').reason, /1,105 words from CLAUDE\.md \+ AGENTS\.md/);
  assert.match(item(status, 'Instructions match the repo').reason, /gone/);
  assert.equal(status.sections.safety.some(({ name }) => /Instructions/.test(name)), false);
});

test('one command must cover every check the repository has', (t) => {
  const repo = fixture(t);
  const check = (scripts) => {
    write(repo, 'package.json', JSON.stringify({ name: 'app', scripts }));
    commit(repo);
    return item(read(repo), 'One command runs every check');
  };
  assert.equal(check({ test: 'node --test', lint: 'eslint .', verify: 'npm run lint && npm test' }).status, 'pass');
  assert.match(check({ test: 'node --test', lint: 'eslint .', typecheck: 'tsc', verify: 'npm run lint && npm test' }).reason, /leaves out typecheck/);
  assert.match(check({ test: 'node --test', lint: 'eslint .' }).reason, /separate/);
});

test('committed secrets come first, are never printed, and placeholders are ignored', (t) => {
  const repo = fixture(t);
  write(repo, '.env', 'STRIPE_SECRET_KEY=sk_live_abc123def456\n');
  commit(repo);
  const { stdout } = cli(repo, 'status');
  assert.match(stdout, /NEXT: Secrets stay out of Git/);
  assert.doesNotMatch(stdout, /sk_live/);
  assert.deepEqual(realSecrets('API_KEY=your-api-key-here\nNEXT_PUBLIC_KEY_TOKEN=abcdef1234567890\nDB_PASSWORD=${FROM_VAULT}\nTOKEN=\n'), []);
});

test('an app must list the keys it reads, and a published library need not', (t) => {
  const repo = fixture(t);
  const name = 'Keys and service addresses are listed';
  const manifest = { name: 'app', private: true, main: 'pay.js', scripts: { test: 'node --test' } };
  write(repo, 'pay.js', "pay(process.env.STRIPE_SECRET_KEY, process.env['DATABASE_URL'], process.env.VERBOSE);\n");
  write(repo, 'package.json', JSON.stringify(manifest));
  commit(repo);
  assert.match(item(read(repo), name).reason, /DATABASE_URL, STRIPE_SECRET_KEY,/);
  write(repo, '.env.example', 'STRIPE_SECRET_KEY=\nDATABASE_URL=\n');
  commit(repo);
  assert.equal(item(read(repo), name).status, 'pass');
  git(repo, 'rm', '-q', '.env.example');
  write(repo, 'package.json', JSON.stringify({ ...manifest, private: false }));
  commit(repo);
  assert.equal(item(read(repo), name), undefined);
});
