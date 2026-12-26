import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPullRequestTrigger, inspectWorkflow } from '../src/workflow.mjs';

const scripts = { test: 'vitest', check: 'eslint . && npm test', 'test:unit': 'vitest unit' };
const workflow = ({ on = 'push', top = '', job = '', step = '', run = 'npm test' } = {}) => `on: ${on}
${top}
jobs:
  test:
    runs-on: ubuntu-latest
    ${job}
    steps:
      - run: ${run}
        ${step}
`;
const status = (options) => inspectWorkflow(workflow(options), scripts).status;

test('each trigger layout gains only a pull_request trigger', () => {
  const jobs = 'jobs: {}\n';
  const cases = [
    [`on: push\n${jobs}`, `on: [push, pull_request]\n${jobs}`],
    [`on: [push]\n${jobs}`, `on: [push, pull_request]\n${jobs}`],
    [`on:\n  - push\n${jobs}`, `on:\n  - pull_request\n  - push\n${jobs}`],
    [`on: {push: {branches: [main]}}\n${jobs}`, `on: {pull_request: null, push: {branches: [main]}}\n${jobs}`],
    [`on:\n  push:\n${jobs}`, `on:\n  push:\n  pull_request:\n${jobs}`],
    [`on:\n  push: # all branches\n  schedule:\n    - cron: '0 0 * * *'\n${jobs}`, `on:\n  push: # all branches\n  pull_request:\n  schedule:\n    - cron: '0 0 * * *'\n${jobs}`],
    [`'on':\n    push:\n        branches:\n            - main # default\n\n${jobs}`, `'on':\n    push:\n        branches:\n            - main # default\n    pull_request:\n\n${jobs}`],
    [`on:\r\n  push:\r\n    branches: [main]\r\n${jobs}`, `on:\r\n  push:\r\n    branches: [main]\r\n  pull_request:\r\n${jobs}`],
  ];
  for (const [before, after] of cases) assert.equal(addPullRequestTrigger(before), after);
});

test('a layout that cannot be edited safely is refused', () => {
  assert.throws(() => addPullRequestTrigger('x: &events\n  push:\non: *events\njobs: {}\n'), /cannot be edited safely/);
  assert.throws(() => addPullRequestTrigger('jobs: {}\non:\n  push:'), /cannot be edited safely/);
});

test('plain push tests are candidates, including tests reached through another script', () => {
  assert.equal(status(), 'candidate');
  assert.equal(status({ run: 'npm run check' }), 'candidate');
  assert.equal(status({ run: 'pnpm run test:unit' }), 'candidate');
  assert.equal(status({ run: 'npm run lint' }), 'no-tests');
  assert.equal(status({ run: '"# npm test"' }), 'no-tests');
  assert.equal(inspectWorkflow('on: [', scripts).status, 'unsupported');
});

test('push coverage separates every branch from filtered pushes', () => {
  const everyBranch = (on) => inspectWorkflow(workflow({ on }), scripts).testsEveryBranch;
  assert.equal(everyBranch('push'), true);
  assert.equal(everyBranch('{ push: {} }'), true);
  assert.equal(everyBranch('{ push: { branches: ["**"], tags-ignore: ["**"] } }'), true);
  assert.equal(everyBranch('{ push: { branches: ["**", "!wip"] } }'), false);
  assert.equal(everyBranch('{ push: { branches: [main] } }'), false);
  assert.equal(everyBranch('{ push: { paths: [src] } }'), false);
});

test('tests are found however a workflow calls them', () => {
  const all = { ...scripts, 'test:lint': 'eslint .', parallel: 'run-p test:*' };
  const tests = (run) => inspectWorkflow(workflow({ run }), all).tests.flatMap((entry) => entry.scripts);
  assert.deepEqual(tests('npx vitest run'), ['test', 'test:unit']);
  assert.deepEqual(tests('npx jest'), ['jest']);
  assert.deepEqual(tests('nyc --include=src npm test'), ['test']);
  assert.deepEqual(tests('npm run test:${{ matrix.script }}'), ['test:unit', 'test:lint']);
  assert.deepEqual(tests('npm run parallel'), ['test:unit', 'test:lint']);
  assert.deepEqual(tests('pnpm run /^test:.*/'), ['test:unit', 'test:lint']);
  assert.deepEqual(tests('pnpm add -D vitest'), []);
  const matrix = 'on: pull_request\njobs:\n  a:\n    strategy: { matrix: { task: [lint, test:unit] } }\n    steps:\n      - run: npm run ${{ matrix.task }}\n';
  assert.deepEqual(inspectWorkflow(matrix, all).tests, [{ job: 'a', scripts: ['test:unit'] }]);
  assert.equal(status({ run: "grep -R 'test' dist" }), 'no-tests');
  assert.equal(status({ run: './scripts/test --all' }), 'unknown');
  assert.deepEqual(inspectWorkflow(workflow({ run: 'node test.mjs --token=hunter2' }), all).unreadCommands, ['node test.mjs --token']);
  assert.equal(status({ run: 'mise //pkgs/core:test' }), 'unknown');
  assert.equal(inspectWorkflow('on: pull_request\njobs:\n  a:\n    uses: ./.github/workflows/b.yml\n', all).status, 'unknown');
});

test('release workflows and default pull request types raise no question', () => {
  assert.equal(status({ top: 'permissions: write-all', run: 'npm test && npm publish' }), 'unsupported');
  assert.equal(status({ top: 'permissions: write-all', run: 'npm test && docker push acme/app' }), 'unsupported', 'pushing an image is a release');
  const after = (step, job = 'env: { T: "${{ secrets.T }}" }') => inspectWorkflow(`${workflow({ job })}      - ${step}\n`, scripts).status;
  for (const step of ['{ uses: docker/build-push-action@v6, with: { push: true } }', 'run: docker buildx build --push .', 'uses: cloudflare/wrangler-action@v3', 'run: vercel --prod', 'run: twine upload dist/*', 'uses: changesets/action@v1', 'uses: peaceiris/actions-gh-pages@v4']) assert.equal(after(step), 'unsupported', step);
  assert.equal(after('run: docker login ghcr.io -p ${{ secrets.GITHUB_TOKEN }}', ''), 'unsupported', 'the token may be allowed to write');
  for (const [step, job] of [['{ uses: docker/build-push-action@v6, with: { push: false } }'], ['run: docker login ghcr.io -p ${{ secrets.GITHUB_TOKEN }}', 'permissions: { packages: read }']]) assert.equal(after(step, job), 'unclear', step);
  const typed = inspectWorkflow(workflow({ on: '{ pull_request: { types: [opened, synchronize] } }' }), scripts);
  assert.deepEqual(typed.reasons, []);
  assert.equal(typed.uncertain, false);
});

test('unclear purpose, permissions, or coverage is left to the maintainer', () => {
  for (const options of [
    { top: 'permissions: write-all' },
    { job: 'permissions: { id-token: write }' },
    { job: 'environment: production' },
    { job: "if: github.ref == 'refs/heads/main'" },
    { job: 'continue-on-error: true' },
    { step: 'continue-on-error: true' },
    { step: 'working-directory: sub' },
    { step: 'env: { TOKEN: "${{ secrets.TOKEN }}" }' },
    { run: 'npm test || true' },
    { run: 'npm test && npm publish' },
    { on: '[push, workflow_call]' },
    { on: '[push, pull_request_target]' },
  ]) assert.equal(status(options), 'unclear', JSON.stringify(options));
  assert.equal(status({ on: '{ push: { tags: [v1] } }' }), 'unsupported');
  assert.equal(status({ on: 'schedule' }), 'unsupported');
  const filtered = inspectWorkflow(workflow({ on: '{ pull_request: { paths: [src] } }' }), scripts);
  assert.equal(filtered.status, 'present');
  assert.match(filtered.reasons.join(), /limited by paths/);
});
