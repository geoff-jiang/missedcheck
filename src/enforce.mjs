import { parse } from 'yaml';
import { NeedsChoice, openRevision } from './audit.mjs';
import { patchFor } from './create.mjs';
import { commit, home, pinned, sha } from './issues.mjs';
import { context } from './post.mjs';
import { ruleset } from './playbooks/require-checks.mjs';

// What a repository needs to run `teralyst check --post` on every pull request and to require its result.
//   laneWorkflows(directory, { ref, pin, github }) -> { patch, version, workflows }, a patch with the two workflows that are not there yet
//   laneRuleset(github) -> { json, command, notes }, for an administrator to read and apply. Nothing here applies it.

const laneFile = '.github/workflows/teralyst-lane.yml';
const reviewFile = '.github/workflows/teralyst-review.yml';
const reviewName = 'Teralyst review';
// The id of the GitHub Actions app, which `gh api apps/github-actions` also gives.
export const actionsAppId = 15368;

const quote = JSON.stringify;

// Workflows other than ours that upload an artifact named `teralyst-proof-…`. A run of one of them must start the check again.
function proofWorkflows({ files, read }) {
  return files.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file) && ![laneFile, reviewFile].includes(file)).flatMap((file) => {
    const text = read(file);
    if (!/teralyst-proof-/.test(text) || !/upload-artifact/.test(text)) return [];
    try {
      return [parse(text)?.name ?? file];
    } catch {
      return [file];
    }
  });
}

function laneWorkflow(branch, names, version) {
  return `name: Teralyst lane

# Posts ${context} on the latest commit of each pull request into ${branch}. It never checks out or runs the pull request's code.
# A workflow that makes proof (an artifact named teralyst-proof-<area>) must be listed under workflow_run, or its runs will not start this check.
on:
  pull_request_target:
    branches: [${quote(branch)}]
    types: [opened, synchronize, reopened, edited]
  workflow_run:
    workflows: [${names.map(quote).join(', ')}]
    types: [completed]
  push:
    branches: [${quote(branch)}]
    paths: [teralyst.json]
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: read
  statuses: write
  actions: read

# One run at a time for a commit, so an older answer is not posted after a newer one. A run for every pull request (push, workflow_dispatch)
# can still overlap one of these for the few seconds it spends on that pull request.
concurrency:
  group: teralyst-lane-\${{ github.event.pull_request.head.sha || github.event.workflow_run.head_sha || github.sha }}
  cancel-in-progress: false

jobs:
  lane:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/setup-node@v7
        with:
          node-version: lts/*
      # Installed outside any checkout, so the repository has no say in what runs.
      - run: npm install --ignore-scripts --prefix "$RUNNER_TEMP/teralyst" github:${home}#${version}
      - run: '"$RUNNER_TEMP/teralyst/node_modules/.bin/teralyst" check --post --repo "$GITHUB_REPOSITORY"'
        env:
          GH_TOKEN: \${{ github.token }}
      # If the check did not finish, the commit gets an error and not the success it had before.
      - if: failure() || cancelled()
        run: '[ -z "$HEAD" ] || gh api "repos/$GITHUB_REPOSITORY/statuses/$HEAD" -f state=error -f context=${context} -f description="The lane check did not finish" -f target_url="$RUN_URL"'
        env:
          GH_TOKEN: \${{ github.token }}
          HEAD: \${{ github.event.pull_request.head.sha || github.event.workflow_run.head_sha }}
          RUN_URL: \${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}
`;
}

// pull_request_review has no write access for a fork, so it only finishes, and the workflow_run of it does the work.
const reviewWorkflow = `name: ${reviewName}

on:
  pull_request_review:
    types: [submitted, dismissed]

permissions: {}

jobs:
  finish:
    runs-on: ubuntu-latest
    steps:
      - run: echo "Teralyst lane runs after this."
`;

export function laneWorkflows(directory, { ref = 'HEAD', pin, github }) {
  if (pin !== undefined && !sha.test(pin)) throw new NeedsChoice('--pin takes a full 40-character commit sha.');
  const source = openRevision(directory, ref);
  const { rest } = github;
  let branch;
  try {
    branch = rest(`repos/${github.owner}/${github.name}`).default_branch;
  } catch (error) {
    throw new Error(`Could not read the default branch, because ${error.message.replace(/^gh could not read them: /, '')}`);
  }
  const version = pin ?? commit(rest, home, 'HEAD');
  const names = [reviewName, ...proofWorkflows(source)];
  const wanted = [[laneFile, laneWorkflow(branch, names, version)], [reviewFile, reviewWorkflow]].filter(([path]) => !source.files.includes(path));
  return { patch: wanted.map(([path, text]) => patchFor(path, pinned(text, source, rest))).join(''), version, workflows: names };
}

export function laneRuleset(github) {
  const { owner, name, rest } = github;
  const repo = `repos/${owner}/${name}`;
  const branch = rest(repo).default_branch;
  const notes = [];
  try {
    if (rest(`${repo}/rules/branches/${encodeURIComponent(branch)}`).some(({ type }) => type === 'merge_queue')) {
      notes.push(`${branch} uses a merge queue. Teralyst does not support one: a queue never gets ${context} for its own commits, so requiring it would stall the queue.`);
    }
  } catch (error) {
    if (/upgrade to github/i.test(error.message)) notes.push('This plan has no rulesets for a private repository, so the check can only advise.');
    else throw error;
  }
  return {
    json: ruleset(branch, [context], { name: 'Require the lane check', integrationId: actionsAppId }),
    command: `gh api --method POST ${repo}/rulesets --input ruleset.json`,
    notes,
  };
}
