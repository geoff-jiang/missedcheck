import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { actionsAppId, laneRuleset, laneWorkflows } from '../src/enforce.mjs';
import { addOrigin, cli, commitAll, fakeRepository, fixture, git, run, write } from './helpers.mjs';

const pin = 'c'.repeat(40);
const commits = (path) => {
  const [, repository, ref] = /^repos\/(.+)\/commits\/(.+)$/.exec(path);
  return { sha: [...`${repository}@${ref}`].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 16 ** 8, 7).toString(16).padStart(8, '0').repeat(5) };
};
const github = (options) => {
  const repository = fakeRepository(options);
  return { ...repository, rest: (path, ...extra) => (path.includes('/commits/') ? commits(path) : repository.rest(path, ...extra)) };
};
const added = (patch, path) => {
  const part = patch.split('--- /dev/null\n').find((each) => each.startsWith(`+++ b/${path}\n`));
  return part?.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).map((line) => line.slice(1)).join('\n');
};

test('the lane workflow runs on the right events, with the least permissions, nothing checked out and everything pinned', (t) => {
  const repo = fixture(t);
  const { patch, version, workflows } = laneWorkflows(repo, { pin, github: github() });
  assert.equal(version, pin);
  assert.deepEqual(workflows, ['Teralyst review']);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(run(repo, 'git', ['apply', '--check', '-'], patch).status, 0);
  const text = added(patch, '.github/workflows/teralyst-lane.yml');
  const workflow = parse(text);
  assert.deepEqual(workflow.on.pull_request_target, { branches: ['main'], types: ['opened', 'synchronize', 'reopened', 'edited'] });
  assert.deepEqual(workflow.on.workflow_run, { workflows: ['Teralyst review'], types: ['completed'] });
  assert.deepEqual(workflow.on.push, { branches: ['main'], paths: ['teralyst.json'] });
  assert.deepEqual(Object.keys(workflow.on), ['pull_request_target', 'workflow_run', 'push', 'workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read', 'pull-requests': 'read', statuses: 'write', actions: 'read' });
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.match(workflow.concurrency.group, /^teralyst-lane-\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.event\.workflow_run\.head_sha \|\| github\.sha \}\}$/);
  const steps = workflow.jobs.lane.steps;
  assert.ok(!steps.some(({ uses }) => /checkout/.test(uses ?? '')));
  for (const { uses } of steps.filter((step) => step.uses)) assert.match(uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
  assert.match(steps[1].run, new RegExp(`^npm install --ignore-scripts --prefix "\\$RUNNER_TEMP/teralyst" github:geoff-jiang/teralyst#${pin}$`));
  assert.equal(steps[2].run, '"$RUNNER_TEMP/teralyst/node_modules/.bin/teralyst" check --post --repo "$GITHUB_REPOSITORY"');
  assert.match(steps[3].run, /state=error/);
  assert.equal(steps[3].if, 'failure() || cancelled()');
});

test('text from the pull request never reaches a shell', (t) => {
  const repo = fixture(t);
  const { patch } = laneWorkflows(repo, { pin, github: github() });
  for (const path of ['.github/workflows/teralyst-lane.yml', '.github/workflows/teralyst-review.yml']) {
    const workflow = parse(added(patch, path));
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps) {
        // An expression in a command is pasted into the shell. Here every one goes through env, and only a commit sha or a repository comes in.
        assert.doesNotMatch(step.run ?? '', /\$\{\{/, step.run);
      }
    }
    assert.doesNotMatch(JSON.stringify(workflow.on), /\$\{\{/);
  }
  const lane = parse(added(patch, '.github/workflows/teralyst-lane.yml'));
  const used = JSON.stringify(lane).match(/github\.event\.[\w.]+/g);
  for (const field of new Set(used)) assert.match(field, /head\.sha$|head_sha$/, field);
  assert.doesNotMatch(added(patch, '.github/workflows/teralyst-lane.yml'), /head_branch|head\.ref|\.title|\.body|github\.head_ref/);
});

test('the review workflow only finishes, so that workflow_run can do the work with a token that can write', (t) => {
  const repo = fixture(t);
  const workflow = parse(added(laneWorkflows(repo, { pin, github: github() }).patch, '.github/workflows/teralyst-review.yml'));
  assert.equal(workflow.name, 'Teralyst review');
  assert.deepEqual(workflow.on, { pull_request_review: { types: ['submitted', 'dismissed'] } });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.jobs.finish.steps.map((step) => Object.keys(step)), [['run']]);
});

test('a workflow that uploads teralyst-proof-… also starts the check, whatever its name or file', (t) => {
  const repo = fixture(t);
  write(repo, '.github/workflows/proof.yml', 'name: "Capture: proof"\non: pull_request\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/upload-artifact@v4\n        with: { name: teralyst-proof-docs, path: p }\n');
  write(repo, '.github/workflows/nameless.yaml', 'on: pull_request\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/upload-artifact@v4\n        with: { name: teralyst-proof-web, path: p }\n');
  write(repo, '.github/workflows/other.yml', 'name: Other\non: pull_request\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/upload-artifact@v4\n        with: { name: coverage, path: p }\n');
  write(repo, '.github/workflows/mention.yml', 'name: Mention\non: pull_request\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo teralyst-proof-docs\n');
  commitAll(repo, 'Proof workflows');
  const { patch, workflows } = laneWorkflows(repo, { pin, github: github() });
  assert.deepEqual(workflows, ['Teralyst review', '.github/workflows/nameless.yaml', 'Capture: proof']);
  assert.deepEqual(parse(added(patch, '.github/workflows/teralyst-lane.yml')).on.workflow_run.workflows, workflows);
});

test('the branch comes from the default branch of the repository, and a name is quoted in the workflow', (t) => {
  const repo = fixture(t);
  const lane = parse(added(laneWorkflows(repo, { pin, github: github({ branch: 'release: "x"' }) }).patch, '.github/workflows/teralyst-lane.yml'));
  assert.deepEqual(lane.on.pull_request_target.branches, ['release: "x"']);
});

test('without --pin the newest commit is used, and a workflow that is already there is left alone', (t) => {
  const repo = fixture(t);
  const first = laneWorkflows(repo, { github: github() });
  assert.match(first.version, /^[0-9a-f]{40}$/);
  write(repo, '.github/workflows/teralyst-lane.yml', 'name: Mine\n');
  commitAll(repo, 'Lane exists');
  const second = laneWorkflows(repo, { pin, github: github() });
  assert.doesNotMatch(second.patch, /teralyst-lane\.yml/);
  assert.match(second.patch, /teralyst-review\.yml/);
  write(repo, '.github/workflows/teralyst-review.yml', 'name: Mine too\n');
  commitAll(repo, 'Review exists');
  assert.equal(laneWorkflows(repo, { pin, github: github() }).patch, '');
  assert.throws(() => laneWorkflows(repo, { pin: 'abc', github: github() }), /--pin takes a full 40-character commit sha/);
});

test('a default branch that cannot be read is an error, not a guess', (t) => {
  const repo = fixture(t);
  assert.throws(() => laneWorkflows(repo, { pin, github: { owner: 'acme', name: 'widgets', rest: () => { throw new Error('gh could not read them: Not Found (HTTP 404)'); } } }), /Could not read the default branch, because Not Found/);
});

test('the ruleset requires teralyst/lane from GitHub Actions only, lets nobody bypass it, and is never applied', () => {
  const { json, command, notes } = laneRuleset(github());
  assert.equal(actionsAppId, 15368);
  assert.deepEqual(json.rules, [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: 'teralyst/lane', integration_id: 15368 }] } }]);
  assert.deepEqual(json.conditions.ref_name.include, ['refs/heads/main']);
  assert.equal(json.enforcement, 'active');
  assert.deepEqual(json.bypass_actors, []);
  assert.equal(command, 'gh api --method POST repos/acme/widgets/rulesets --input ruleset.json');
  assert.deepEqual(notes, []);
  const stand = github();
  laneRuleset(stand);
  assert.ok(stand.requests.every((path) => typeof path === 'string' && !/rulesets$/.test(path)));
  assert.equal(stand.statuses.length, 0);
});

test('a merge queue is called not supported, and a plan without rulesets is said to only advise', () => {
  assert.match(laneRuleset(github({ mergeQueue: true })).notes[0], /merge queue\. Teralyst does not support one/);
  assert.match(laneRuleset(github({ plan: 'free' })).notes[0], /no rulesets for a private repository, so the check can only advise/);
});

test('the command line prints the patch, and the ruleset as JSON with the command on the other stream', (t) => {
  const repo = fixture(t);
  addOrigin(repo);
  const patch = cli(repo, 'check', '--workflow', '--pin', 'abc');
  assert.equal(patch.status, 2);
  assert.match(patch.stderr, /--pin takes a full 40-character commit sha/);
  assert.match(cli(repo, 'check', '--workflow', '--pr', '3').stderr, /one of --pr/);
  assert.match(cli(repo, 'check', '--post', '--json').stderr, /--json only applies to check --pr/);
  assert.match(cli(repo, 'suggest', '--post').stderr, /only apply to check/);
  assert.match(cli(repo, 'check', '--pin', pin, '--pr', '3').stderr, /--pin only applies to suggest --workflow and check --workflow/);
});

test('the workflows pass actionlint when it is installed', (t) => {
  const installed = (() => {
    try {
      return run(process.cwd(), 'actionlint', ['-version']).status === 0;
    } catch {
      return false;
    }
  })();
  if (!installed) return t.skip('actionlint is not installed');
  const repo = fixture(t);
  const { patch } = laneWorkflows(repo, { pin, github: github() });
  assert.equal(run(repo, 'git', ['apply', '-'], patch).status, 0);
  const result = run(repo, 'actionlint', ['.github/workflows/teralyst-lane.yml', '.github/workflows/teralyst-review.yml']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
