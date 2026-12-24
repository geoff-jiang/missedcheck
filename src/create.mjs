import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { audit, NeedsChoice, openRevision, packageManagerOf, readPackage } from './audit.mjs';
import { openGitHub } from './history.mjs';
import { neverPasses } from './workflow.mjs';

const path = '.github/workflows/pull-request-tests.yml';
const lockfile = { npm: /^(?:package-lock|npm-shrinkwrap)\.json$/, pnpm: /^pnpm-lock\.yaml$/, yarn: /^yarn\.lock$/, bun: /^bun\.lockb?$/ };

const checksQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(last: 15, states: MERGED) { nodes { commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      ... on StatusContext { context }
      ... on CheckRun { name checkSuite { app { name } workflowRun { id } } }
    } } } } } } } }
  }
}`;

// Checks on merged pull requests that no workflow file explains, such as CircleCI.
export function outsideChecks(pullRequests) {
  const checks = pullRequests.flatMap(({ commits }) => commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []);
  return [...new Set(checks.filter(({ checkSuite }) => !checkSuite?.workflowRun)
    .map(({ context, name, checkSuite }) => context ?? `${checkSuite?.app?.name ?? 'unknown app'}: ${name}`))].sort();
}

function requireNoOtherTests(root) {
  const confirm = 'If nothing else tests pull requests, add --no-other-tests.';
  let pullRequests;
  try {
    pullRequests = openGitHub(root)(checksQuery).pullRequests.nodes;
  } catch (error) {
    throw new NeedsChoice(`Could not see which checks run on pull requests, because ${error.message}. ${confirm}`);
  }
  if (!pullRequests.length) throw new NeedsChoice(`There are no merged pull requests to learn from. ${confirm}`);
  const outside = outsideChecks(pullRequests);
  if (outside.length) {
    throw new NeedsChoice(`These checks from outside GitHub Actions ran on recent pull requests:\n${outside.map((name) => `  ${name}`).join('\n')}\n${confirm}`);
  }
}

// A repository that pins actions to commits expects new workflows to do the same.
function pinActions(text, { files, read }) {
  const workflows = files.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)).map(read).join('\n');
  return text.replace(/uses: ([\w./-]+)@\S+/g, (tagged, action) =>
    workflows.match(new RegExp(`uses: ${action}@[0-9a-f]{40}(?: +#.*)?`))?.[0] ?? tagged);
}

export function testWorkflow(source, manifest, before = []) {
  const { files, read } = source;
  const manager = packageManagerOf({ files }, manifest);
  if (!files.some((file) => lockfile[manager].test(file))) {
    throw new NeedsChoice(`Commit a ${manager} lockfile first, so every run installs the same versions.`);
  }
  if (manager === 'pnpm' && !manifest.packageManager && !manifest.devEngines?.packageManager) {
    throw new NeedsChoice('Add the pnpm version to "packageManager" in package.json first, so CI uses the same one.');
  }
  const berry = manager === 'yarn' && read('yarn.lock').includes('__metadata:');
  const versionFile = ['.nvmrc', '.node-version'].find((file) => files.includes(file));
  const node = `      - uses: actions/setup-node@v7
        with:
          ${versionFile ? `node-version-file: ${versionFile}` : 'node-version: lts/*'}
`;
  const setup = {
    npm: `${node}          cache: npm\n      - run: npm ci\n`,
    pnpm: `      - uses: pnpm/action-setup@v6\n${node}          cache: pnpm\n      - run: pnpm install --frozen-lockfile\n`,
    // Corepack supplies the declared Yarn version, and must run after Node is installed.
    yarn: berry ? `${node}      - run: corepack enable\n      - run: yarn install --immutable\n`
      : `${node}          cache: yarn\n      - run: yarn install --frozen-lockfile\n`,
    bun: `      - uses: oven-sh/setup-bun@v2\n${node}      - run: bun install --frozen-lockfile\n`,
  }[manager];
  return pinActions(`name: Pull request tests

on: pull_request

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
${setup}${before.map((command) => `      - run: ${JSON.stringify(command)}\n`).join('')}      - run: ${manager} run test
`, source);
}

export function createWorkflowPatch(directory, { ref = 'HEAD', noOtherTests = false, before } = {}) {
  const { revision, workflows } = audit(directory, ref);
  const source = openRevision(directory, revision);
  const manifest = readPackage(source);

  if (workflows.some(({ status }) => status === 'present')) return '';
  const existing = workflows.filter(({ status }) => status === 'candidate' || status === 'unclear');
  if (existing.length) {
    throw new NeedsChoice(`A workflow already runs tests after a push. Extend it instead with "patch --workflow <path>":\n${existing.map((workflow) => `  ${workflow.path}`).join('\n')}`);
  }
  if (source.files.includes(path)) throw new Error(`${path} already exists`);
  const { test } = manifest.scripts;
  if (!test || test.includes('no test specified')) throw new NeedsChoice('package.json has no "test" script for a workflow to run.');
  if (neverPasses.test(test)) throw new NeedsChoice('The "test" script keeps watching files, so it would never finish in CI. Change it first.');

  if (!noOtherTests) {
    const unread = workflows.filter(({ status, events }) => status === 'unknown' && events.includes('pull_request'));
    if (unread.length) {
      throw new NeedsChoice(`This tool cannot tell whether these workflows already run tests:\n${unread.map((workflow) => `  ${workflow.path}`).join('\n')}\nIf they do not, add --no-other-tests.`);
    }
    requireNoOtherTests(source.root);
  }
  return createTwoFilesPatch('/dev/null', `b/${path}`, '', testWorkflow(source, manifest, before), '', '', { headerOptions: FILE_HEADERS_ONLY });
}
