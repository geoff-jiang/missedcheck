import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseDocument } from 'yaml';
import { audit } from '../src/audit.mjs';
import { cli, fixture, git, run, testWorkflow, workflow, write } from './helpers.mjs';

test('the report is repeatable and the patch makes the local PR test detect a regression', (t) => {
  const repo = fixture(t);
  const base = git(repo, 'rev-parse', 'HEAD');
  const report = audit(repo);
  assert.deepEqual(audit(repo), report);
  assert.equal(report.revision, base);
  assert.deepEqual(report.patchCandidates, [workflow]);
  assert.equal(report.workflows.find(({ path }) => path === workflow).status, 'candidate');
  assert.deepEqual(report.workflows.find(({ path }) => path.endsWith('/size.yml')).events, ['pull_request']);

  const patch = cli(repo, 'patch');
  assert.equal(patch.status, 0, patch.stderr);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.match(patch.stdout, /^\+  pull_request:/m);
  const check = run(repo, 'git', ['apply', '--check', '-'], patch.stdout);
  assert.equal(check.status, 0, check.stderr);
  const apply = run(repo, 'git', ['apply', '-'], patch.stdout);
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(git(repo, 'diff', '--name-only'), workflow);
  git(repo, 'add', workflow);
  git(repo, 'commit', '-qm', 'Exercise the patched workflow');

  const updated = audit(repo);
  assert.equal(updated.workflows.find(({ path }) => path === workflow).status, 'present');
  assert.deepEqual(updated.patchCandidates, []);
  assert.equal(cli(repo, 'patch').stdout, '');
  assert.equal(cli(repo, 'patch', '--ref', base).stdout, patch.stdout);

  const configured = parseDocument(readFileSync(join(repo, workflow), 'utf8')).toJS();
  assert.deepEqual(Object.keys(configured.on).sort(), ['pull_request', 'push']);
  const steps = configured.jobs.test.steps.flatMap((step) => step.run ? [step.run] : []);
  assert.deepEqual(steps, ['npm ci', 'npm test']);
  const install = run(repo, 'npm', ['ci']);
  assert.equal(install.status, 0, install.stderr);
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a - b;\n');
  const red = run(repo, 'npm', ['test']);
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stdout, /-1 !== 5/);
  git(repo, 'restore', 'total.ts');
  const green = run(repo, 'npm', ['test']);
  assert.equal(green.status, 0, green.stdout + green.stderr);
});

test('multiple candidate workflows need an explicit choice, and the message names them', (t) => {
  const repo = fixture(t);
  const other = '.github/workflows/other.yml';
  write(repo, other, testWorkflow);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Add another check');

  const patch = cli(repo, 'patch');
  assert.equal(patch.status, 2);
  assert.equal(patch.stdout, '');
  assert.match(patch.stderr, /--workflow/);
  assert.match(patch.stderr, /\.github\/workflows\/other\.yml/);
  const chosen = cli(repo, 'patch', '--workflow', other);
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.match(chosen.stdout, /^\+\+\+ b\/\.github\/workflows\/other\.yml$/m);
  assert.doesNotMatch(chosen.stdout, /workflows\/check\.yml/);
});

test('a test script no workflow runs needs an explicit choice, and the choice yields a patch', (t) => {
  const repo = fixture(t);
  const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  manifest.scripts['test:integration'] = 'node integration.mjs';
  write(repo, 'package.json', JSON.stringify(manifest));
  git(repo, 'commit', '-qam', 'Add an integration script');

  assert.equal(audit(repo).workflows.find(({ path }) => path === workflow).status, 'unclear');
  const undecided = cli(repo, 'patch');
  assert.equal(undecided.status, 2);
  assert.match(undecided.stderr, /test:integration/);
  const named = cli(repo, 'patch', '--workflow', workflow);
  assert.match(named.stdout, /^\+  pull_request:/m);
  assert.match(named.stderr, /^Before you merge it, read this workflow:\n {2}- package\.json has test scripts no workflow runs: test:integration$/m, 'naming the file does not hide the question');
});

test('a workflow with secrets is refused, also when it is named', (t) => {
  const repo = fixture(t);
  write(repo, workflow, `${testWorkflow}      - run: terraform apply\n        env: { KEY: "\${{ secrets.KEY }}" }\n`);
  git(repo, 'commit', '-qam', 'Apply the infrastructure');
  const named = cli(repo, 'patch', '--workflow', workflow);
  assert.deepEqual([named.status, named.stdout], [1, '']);
  assert.match(named.stderr, /cannot be patched: it uses repository secrets.*\n"patch --create" writes a separate workflow/);
  const plain = cli(repo, 'patch');
  assert.deepEqual([plain.status, plain.stdout], [2, '']);
  assert.match(plain.stderr, /run the tests, but cannot be extended:\n {2}\.github\/workflows\/check\.yml: it uses repository secrets.*\n.*"patch --create" writes a new workflow/);
  assert.match(cli(repo, 'patch', '--create', '--no-other-tests').stdout, /^\+on: pull_request$/m);
});

test('a workflow path with a space still yields a patch Git accepts', (t) => {
  const repo = fixture(t);
  const spaced = '.github/workflows/my check.yml';
  git(repo, 'mv', workflow, spaced);
  git(repo, 'commit', '-qm', 'Rename the workflow');
  const check = run(repo, 'git', ['apply', '--check', '-'], cli(repo, 'patch').stdout);
  assert.equal(check.status, 0, check.stderr);
});

test('errors exit 1 and never print a patch', (t) => {
  const repo = fixture(t);
  for (const args of [['patch', '--ref', '--output=x'], ['patch', '--workflow', 'missing.yml'], ['nonsense'], ['patch', tmpdir()]]) {
    const result = cli(repo, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.notEqual(result.stderr, '');
  }
});

test('a side workflow is not called the gap when a release workflow tests every push', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'jest', 'test:coverage': 'jest --coverage' }, devDependencies: { typescript: '1' } }));
  write(repo, workflow, testWorkflow.replace('push:', 'push:\n    branches: [main]').replace('npm test', 'npm run test:coverage'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Test coverage');
  assert.equal(audit(repo).workflows[0].status, 'candidate');

  write(repo, '.github/workflows/main.yml', testWorkflow.replace('jobs:', 'permissions: write-all\njobs:').replace('- run: npm test', '- run: npm test\n      - run: npm publish'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Add release');
  assert.match(audit(repo).workflows.find(({ path }) => path === workflow).reasons.join('\n'), /tests already run on every push in \.github\/workflows\/main\.yml/);
});
