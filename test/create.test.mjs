import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { missingBuild, outsideChecks, publishesWorkflows, testWorkflow } from '../src/create.mjs';
import { cli, fixture, git, run, workflow, write } from './helpers.mjs';

const source = (files) => ({ files: Object.keys(files), read: (path) => files[path] });
const steps = (files, manifest = {}) => parse(testWorkflow(source(files), manifest)).jobs.test.steps.map(({ run: command, uses }) => command ?? uses);

test('--create writes a workflow the audit then sees, and refuses to guess', (t) => {
  const repo = fixture(t);
  assert.match(cli(repo, 'patch', '--create').stderr, /Extend it instead/);

  git(repo, 'rm', '-q', workflow);
  git(repo, 'commit', '-qm', 'Remove CI');
  const undecided = cli(repo, 'patch', '--create');
  assert.equal(undecided.status, 2);
  assert.equal(undecided.stdout, '');
  assert.match(undecided.stderr, /no origin remote.*--no-other-tests/);

  const patch = cli(repo, 'patch', '--create', '--no-other-tests');
  assert.equal(patch.status, 0, patch.stderr);
  assert.equal(run(repo, 'git', ['apply', '--index', '-'], patch.stdout).status, 0);
  git(repo, 'commit', '-qm', 'Add tests');
  assert.equal(JSON.parse(cli(repo, 'audit', '--json').stdout).workflows[0].status, 'present');
  assert.equal(cli(repo, 'patch', '--create', '--no-other-tests').stdout, '');

  git(repo, 'rm', '-qr', '.github');
  write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'jest --watch' } }));
  git(repo, 'commit', '-qam', 'Watch');
  assert.match(cli(repo, 'patch', '--create', '--no-other-tests').stderr, /never finish/);
});

test('the new workflow installs with the package manager the repository uses', () => {
  assert.deepEqual(steps({ 'package-lock.json': '' }), ['actions/checkout@v7', 'actions/setup-node@v7', 'npm ci', 'npm run test']);
  assert.deepEqual(steps({ 'pnpm-lock.yaml': '' }, { packageManager: 'pnpm@11.0.0' }).slice(1, 4), ['pnpm/action-setup@v6', 'actions/setup-node@v7', 'pnpm install --frozen-lockfile']);
  assert.deepEqual(steps({ 'yarn.lock': '# yarn lockfile v1' }).slice(2), ['yarn install --frozen-lockfile', 'yarn run test']);
  assert.deepEqual(steps({ 'yarn.lock': '__metadata:' }).slice(2), ['corepack enable', 'yarn install --immutable', 'yarn run test']);
  assert.deepEqual(steps({ 'bun.lock': '' }).slice(1), ['oven-sh/setup-bun@v2', 'actions/setup-node@v7', 'bun install --frozen-lockfile', 'bun run test']);
  assert.match(testWorkflow(source({ 'package-lock.json': '', '.nvmrc': '24' }), {}), /node-version-file: \.nvmrc/);
  const before = ['npm run build: all', 'echo "$HOME"'];
  assert.deepEqual(parse(testWorkflow(source({ 'package-lock.json': '' }), {}, before)).jobs.test.steps.slice(3).map((step) => step.run), [...before, 'npm run test']);
  assert.throws(() => steps({ 'pnpm-lock.yaml': '' }), /pnpm version/);
  assert.throws(() => steps({}, { devDependencies: { mocha: '12' } }), /lockfile/);
  assert.deepEqual(steps({}).slice(1), ['actions/setup-node@v7', 'npm run test'], 'nothing to install');
});

test('the new workflow reuses the commits a repository already pins actions to', () => {
  const pin = `actions/checkout@${'a'.repeat(40)} # v7.0.1`;
  const text = testWorkflow(source({ 'package-lock.json': '', '.github/workflows/release.yml': `steps:\n  - uses: actions/checkout@v4\n  - uses: ${pin}\n  - uses: actions/setup-node@v4\n` }), {});
  assert.ok(text.includes(`uses: ${pin}\n`));
  assert.ok(text.includes('uses: actions/setup-node@v7\n'));
});

test('build output the tests may need is pointed out', () => {
  const files = { files: ['package.json', 'src/index.js'] };
  const scripts = { test: 'mocha', build: 'rollup -c' };
  assert.equal(missingBuild(files, { main: './dist/index.js', scripts }), 'dist/index.js');
  assert.equal(missingBuild(files, { main: 'src/index', scripts }), undefined);
  assert.equal(missingBuild(files, { bin: { x: 'dist/x.js' }, scripts: { ...scripts, pretest: 'npm run build' } }), undefined);
});

test('a workflow that npm would publish is pointed out', () => {
  assert.equal(publishesWorkflows(source({ '.npmignore': 'src\n' }), {}), true);
  assert.equal(publishesWorkflows(source({ '.npmignore': 'src\n.github/\n' }), {}), false);
  assert.equal(publishesWorkflows(source({ '.npmignore': 'src\n' }), { files: ['dist'] }), false);
});

test('checks from other services are reported, and GitHub Actions runs are not', () => {
  const pull = (...nodes) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] } });
  assert.deepEqual(outsideChecks([
    pull({ context: 'ci/circleci: test' }, { name: 'build', checkSuite: { app: { name: 'GitHub Actions' }, workflowRun: { id: '1' } } }),
    pull({ name: 'unit', checkSuite: { app: { name: 'Buildkite' }, workflowRun: null } }),
    { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } },
  ]), ['Buildkite: unit', 'ci/circleci: test']);
});

test('checks that no pull request runs are listed, and --run adds them', (t) => {
  const repo = fixture(t);
  const scripts = { test: 'node --test', lint: 'eslint .', typecheck: 'tsc --noEmit', 'format:check': 'prettier --check .' };
  const skipped = (run, extra = scripts, files = {}) => {
    write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: extra }));
    write(repo, workflow, `on: pull_request\njobs:\n  a:\n    steps:\n${run.map((line) => `      - ${line}\n`).join('')}`);
    for (const [path, text] of Object.entries(files)) write(repo, path, text);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'Change', '--allow-empty');
    return JSON.parse(cli(repo, 'audit', '--json').stdout).skippedChecks;
  };
  assert.deepEqual(skipped(['run: npm test']), ['lint', 'typecheck', 'format:check']);
  const patch = cli(repo, 'patch', '--create', '--run', 'lint', '--run', 'typecheck');
  assert.equal(patch.status, 0, patch.stderr);
  assert.match(patch.stdout, /pull-request-checks\.yml[\s\S]*npm run lint\n\+ +- run: npm run typecheck/);
  assert.equal(cli(repo, 'patch', '--create', '--run', 'nope').status, 1);

  assert.deepEqual(skipped(['run: npm run lint', 'run: npx tsc -p .']), []);
  assert.deepEqual(skipped(['run: npm run build'], { ...scripts, build: 'tsc && vite build' }), ['lint', 'format:check']);
  assert.deepEqual(skipped(['run: npm test'], { lint: 'eslint --fix .' }), [], 'a script that rewrites files is not a check');
  assert.deepEqual(skipped(['run: npx turbo run ci']), [], 'a command it cannot read means it stays silent');
  assert.deepEqual(skipped(['uses: ./.github/actions/verify']), []);
  assert.deepEqual(skipped(['run: npm test'], { ...scripts, pretest: 'npm run lint' }), ['typecheck'], 'npm runs pretest before test');
  assert.deepEqual(skipped(['run: pnpm verify'], { ...scripts, verify: 'run-s lint typecheck' }), []);
  write(repo, '.github/workflows/target.yml', 'on: pull_request_target\njobs:\n  a:\n    steps:\n      - run: npm run lint\n');
  assert.deepEqual(skipped(['run: npm test']), ['typecheck']);
  write(repo, '.github/workflows/target.yml', 'on: pull_request_target\njobs:\n  cla:\n    uses: org/cla/.github/workflows/cla.yml@v1\n');
  assert.deepEqual(skipped(['run: npm test']), ['lint', 'typecheck', 'format:check']);
  assert.deepEqual(skipped(['run: npm test'], scripts, { '.circleci/config.yml': 'version: 2' }), []);
});
