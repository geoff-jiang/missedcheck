import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFacts, unseen } from '../src/facts.mjs';
import playbook from '../src/playbooks/tests-on-pull-requests.mjs';
import { suggest } from '../src/suggest.mjs';
import { commitAll, fakeGitHub, fixture, git, pullRequestFixture, testWorkflow, workflow, write, writeWorkflow } from './helpers.mjs';

const mergedAt = new Date().toISOString();
const quiet = fakeGitHub({ pullRequests: [{ number: 1, mergedAt }] });
const detect = (repo, github = quiet) => playbook.detect(readFacts(repo, { github }));
function without(t, files = {}) {
  const repo = fixture(t);
  git(repo, 'rm', '-q', workflow);
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'No pull request tests');
  return repo;
}

test('tests that no pull request runs are the first suggestion, with the command that adds them', (t) => {
  const { suggestion } = suggest(without(t), { github: quiet });
  assert.equal(suggestion.name, 'tests-on-pull-requests');
  assert.match(suggestion.why[0], /has the script `test`, and no pull request runs it/);
  assert.match(suggestion.steps[0], /`teralyst patch --create \| git apply`/);
  assert.match(suggestion.cost, /free for public repositories/);
  const merged = without(t, { [workflow]: testWorkflow.replace('push:', 'push:\n    branches: [main]') });
  const outcome = detect(merged);
  assert.match(outcome.why[1], /`\.github\/workflows\/check\.yml` runs the tests, but only after/);
  assert.match(playbook.steps(outcome.fill)[0], /`teralyst patch \| git apply`.*adds `pull_request` to `\.github\/workflows\/check\.yml`/);
});

test('a workflow that also releases is never the one to extend', (t) => {
  const release = testWorkflow.replace('push:', 'push:\n    branches: [main]').replace('jobs:', 'permissions:\n  contents: write\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - run: gh release create v1');
  const repo = without(t, { [workflow]: release });
  const { why, fill } = detect(repo);
  assert.match(why[1], /`\.github\/workflows\/check\.yml` runs the tests, but only after/);
  assert.match(playbook.steps(fill)[0], /`teralyst patch --create \| git apply`.*Do not add `pull_request` to `\.github\/workflows\/check\.yml`: it is a release workflow\./);
  assert.match(playbook.undo(fill), /^Delete the workflow/);
  write(repo, '.github/workflows/tests.yml', testWorkflow.replace('push:', 'push:\n    branches: [main]'));
  commitAll(repo, 'A second workflow that only tests');
  assert.match(playbook.steps(detect(repo).fill)[0], /adds `pull_request` to `\.github\/workflows\/tests\.yml`/);
});

test('it does not apply when pull requests or every push run the tests, or when there is no test script', (t) => {
  assert.match(detect(pullRequestFixture(t)).because, /`\.github\/workflows\/ci\.yml` runs the tests on pull requests/);
  assert.match(detect(fixture(t)).because, /on every push.*A pull request from a fork is not/);
  assert.match(detect(without(t, { 'package.json': '{"scripts":{"test":"vitest --watch"}}' })).because, /no test script that runs once/);
});

test('another CI system is asked about, and a config that nothing uses any more is said', (t) => {
  const repo = without(t, { '.travis.yml': 'language: node_js\n' });
  const github = (outside) => fakeGitHub({ pullRequests: [{ number: 1, mergedAt, checks: 'SUCCESS', outside }] });
  assert.match(detect(repo, github(['ci/circleci: test'])).unknown, /checks from outside GitHub Actions ran on recent ones and may: `ci\/circleci: test`/);
  assert.match(detect(repo, github([])).why[1], /`\.travis\.yml` is there, but no check from another CI system ran on the last 1 merged/);
  assert.match(detect(repo, fakeGitHub()).unknown, /`\.travis\.yml` sets up another CI system/);
  assert.match(playbook.detect(readFacts(repo)).unknown, /could not be read: .*no origin remote/);
});

test('a command or action nobody here knows makes the answer unknown, as in Python projects that run tox', (t) => {
  const reasons = (jobs) => unseen(readFacts(pullRequestFixture(t, jobs)).workflows);
  for (const command of ['uv run --locked tox run', 'pre-commit run --all-files', 'mise //pkgs/core:test/node', 'make ci', './ci.sh', 'cat list | xargs node run.mjs']) {
    const repo = pullRequestFixture(t, { check: command });
    assert.match(detect(repo).unknown, /`check`: it runs `.*`, which this tool does not know/, command);
  }
  assert.deepEqual(reasons({ setup: 'npm ci\nif [ -n "$X" ]; then\n  echo "running the tests"\nfi\nFOO=$(git rev-parse HEAD)\ncurl -s x | jq .y\nyarn --immutable' }), []);
  assert.deepEqual(reasons({ test: 'npm test' }), []);
  assert.deepEqual(readFacts(pullRequestFixture(t, { a: 'echo "npm test"' })).workflows.find(({ path }) => /ci\.yml/.test(path)).jobs[0].runs, [], 'printing a command does not run it');
});

test('an action of this repository is read, and one that cannot be read or is named after a check is unknown', (t) => {
  const uses = (action, files = {}) => {
    const repo = without(t, files);
    writeWorkflow(repo, 'ci.yml', { on: 'pull_request', jobs: { a: { 'runs-on': 'x', steps: [{ uses: 'actions/checkout@v7' }, { uses: action }] } } });
    commitAll(repo, 'Action');
    return detect(repo);
  };
  const composite = (run) => ({ '.github/actions/x/action.yml': `runs:\n  using: composite\n  steps:\n    - run: ${run}\n      shell: bash\n` });
  assert.match(uses('./.github/actions/x', composite('npm test')).because, /runs the tests on pull requests/);
  assert.equal(uses('./.github/actions/x', composite('npm ci')).applies, true);
  assert.match(uses('./.github/actions/x').unknown, /uses the action `\.\/\.github\/actions\/x`/);
  assert.match(uses('cypress-io/github-action@v6').unknown, /uses the action `cypress-io\/github-action`/);
  assert.equal(uses('actions/labeler@v5').applies, true);
});
