import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import runOneTest from '../src/playbooks/run-one-test.mjs';
import { commitAll, fakeGitHub, fixture, pullRequestJobs, write, writeWorkflow } from './helpers.mjs';

// GitHub with one passed pull request run for each number of seconds.
function timed(seconds, name = 'Run npm test') {
  const github = fakeGitHub({});
  return { ...github, rest(path) {
    if (/\/workflows\/ci\.yml\/runs\?/.test(path)) return { workflow_runs: seconds.map((_, id) => ({ id })) };
    const id = /\/runs\/(\d+)\/jobs/.exec(path)?.[1];
    if (!id) return github.rest(path);
    const step = (stepName, took) => ({ name: stepName, conclusion: 'success', started_at: new Date(0).toISOString(), completed_at: new Date(took * 1000).toISOString() });
    return { jobs: [{ steps: [step('Run npm ci', 900), step(name, seconds[Number(id)])] }] };
  } };
}

function repoWith(t, { scripts = { test: 'vitest run' }, count = 20, files = {}, dir = 'test' } = {}) {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'x', type: 'module', scripts }));
  writeWorkflow(repo, 'ci.yml', pullRequestJobs({ test: 'npm test' }));
  for (let index = 0; index < count; index += 1) write(repo, `${dir}/part${index}.test.js`, '');
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}
const detect = (repo, github = timed([70, 80, 90])) => runOneTest.detect(readFacts(repo, { github }));

test('slow tests and no command for one file: it applies with the median, without the install step', (t) => {
  const outcome = detect(repoWith(t));
  assert.equal(outcome.applies, true);
  assert.match(outcome.why[0], /^The longest test step found took 80 seconds on GitHub \(median of the last 3 pull request runs of `\.github\/workflows\/ci\.yml` that passed\)/);
  assert.equal(outcome.fill.found.command, 'npx vitest run test/part0.test.js');
  assert.match(runOneTest.steps(outcome.fill)[2], /npx vitest run <path to the test file>/);
  assert.equal(detect(repoWith(t, { files: { '.github/workflows/ci.yml': 'on: pull_request\njobs: { a: { steps: [{ name: Run npm test, run: "cd app\\nnpm test" }] } }\n' } })).applies, true, 'cd before the tests');
});

test('the command keeps the flags of the script and drops its files', (t) => {
  const command = (script) => detect(repoWith(t, { scripts: { test: script } })).fill.found.command;
  assert.equal(command('node --import ./setup.mjs --test "test/*.test.js"'), 'node --import ./setup.mjs --test test/part0.test.js');
  assert.equal(command('jest --config jest.ci.js src'), 'npx jest --config jest.ci.js test/part0.test.js');
  assert.equal(command('vitest --coverage'), 'npx vitest run test/part0.test.js');
  assert.equal(command('TZ=UTC vitest run src'), 'TZ=UTC npx vitest run test/part0.test.js');
  assert.equal(detect(repoWith(t, { scripts: { test: './run-tests.sh' } })).fill.found, undefined);
});

test('a script or a file that reaches real services is never the one it names', (t) => {
  const scripts = { 'test:live': 'LIVE=1 vitest run tests/live', 'test:e2e': 'vitest run e2e', 'test:unit': 'vitest run' };
  const { found } = detect(repoWith(t, { scripts, files: { 'test/live/a.test.js': '', 'e2e/a.test.js': '' } })).fill;
  assert.deepEqual([found.script, found.command], ['test:unit', 'npx vitest run test/part0.test.js']);
  assert.equal(detect(repoWith(t, { scripts: { test: './all.sh', 'test:live': 'vitest run tests/live' } })).fill.found, undefined);
});

test('fast tests, few test files and no instruction file do not apply', (t) => {
  assert.match(detect(repoWith(t), timed([59])).because, /^the tests take 59 seconds on GitHub \(median of 1 runs\), and the trigger is 60$/);
  assert.match(detect(repoWith(t, { count: 18 })).because, /test files, and the trigger is 20$/);
});

test('an instruction file that already names a command for one file does not apply', (t) => {
  for (const line of ['npx vitest run test/part1.test.js', 'npm test -- <file>', 'npx jest -t "name"', 'npm run test:unit -- src/a.spec.ts', 'node --test test/<name>.test.mjs']) {
    assert.match(detect(repoWith(t, { files: { 'AGENTS.md': `# Tests\n\nRun \`${line}\` while editing.\n` } })).because, /already names a command that runs a part/, line);
  }
  // The full command, and the path of a test file without a command.
  for (const line of ['npm test', 'test/package/package-test.ts']) assert.equal(detect(repoWith(t, { files: { 'AGENTS.md': `# Tests\n\nSee \`${line}\`.\n` } })).applies, true, line);
});

test('no GitHub, no finished run and no step with a known name are unknown', (t) => {
  const repo = repoWith(t);
  assert.match(runOneTest.detect(readFacts(repo)).unknown, /^how long the tests take on GitHub cannot be read/);
  assert.match(detect(repo, timed([])).unknown, /^no pull request run with a test step that passed was found/);
  assert.match(detect(repo, timed([90], 'Something else')).unknown, /^no pull request run/);
});
