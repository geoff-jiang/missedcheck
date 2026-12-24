import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const binary = fileURLToPath(new URL('../bin/missedcheck.mjs', import.meta.url));
export const workflow = '.github/workflows/check.yml';
export const testWorkflow = `name: Check
on:
  push:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm test
`;

// Without this, a nested `node --test` skips its files and always passes.
const { NODE_TEST_CONTEXT, ...environment } = process.env;

export function run(cwd, command, args, input) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...environment, CI: 'true' },
    input,
  });
  if (result.error) throw result.error;
  return result;
}

export function git(repo, ...args) {
  const result = run(repo, 'git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args]);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function write(repo, path, text) {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

export function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), 'missedcheck-fixture-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Verification Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  write(repo, 'AGENTS.md', '# Instructions\n\nRun npm test before you finish.\n');
  write(repo, 'package.json', JSON.stringify({
    name: 'verification-fixture',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --experimental-strip-types --test total.test.mjs' },
  }));
  write(repo, 'package-lock.json', JSON.stringify({
    name: 'verification-fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: { '': { name: 'verification-fixture', version: '1.0.0' } },
  }));
  write(repo, 'tsconfig.json', '{}\n');
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a + b;\n');
  write(repo, 'total.test.mjs', `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { total } from './total.ts';
test('adds the two amounts', () => assert.equal(total(2, 3), 5));
`);
  write(repo, workflow, testWorkflow);
  write(repo, '.github/workflows/size.yml', `name: Size
on: pull_request
jobs:
  size:
    runs-on: ubuntu-latest
    steps:
      - run: echo size
`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Fixture baseline');
  return repo;
}

export function cli(repo, ...args) {
  return run(repo, process.execPath, [binary, ...args]);
}
