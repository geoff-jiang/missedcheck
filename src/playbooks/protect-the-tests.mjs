import { copiedScript, firstMissing, isOwn, kinds } from '../facts.mjs';
import { isTestFile } from '../../examples/weakened-checks.mjs';
import { example } from '../examples.mjs';
import { block, code, indent, shell } from '../markdown.mjs';

const minimumCommits = 5;
const scriptFile = 'weakened-checks.mjs';
const workflowFile = '.github/workflows/weakened-checks.yml';
const label = 'checks-weakened-ok';
const job = 'weakened-checks';
// What a script that already does this reads and compares.
const compares = /\bgit\s+(?:diff|log)\b|merge-base|\bbase\.(?:sha|ref)\b|\borigin\//;
const mentions = /\.(?:skip|only|fixme)\b|eslint-disable|oxlint-disable|biome-ignore|ts-(?:ignore|expect-error|nocheck)/;
const checkFolders = /^(?:scripts?|tools?|bin|ci|\.github)\//;
const scriptExtension = /\.(?:[cm]?[jt]s|sh|py|rb)$/;
// A marker for a known bug, and the tool it is from. Each was checked in the tool's documentation.
const expectedFailure = [
  { name: 'vitest', marker: '`test.fails`', docs: 'Vitest' },
  { name: '@playwright/test', marker: '`test.fail`', docs: 'Playwright' },
  { name: 'jest', marker: '`test.failing`', docs: 'Jest, with its default runner (jest-circus)' },
];

const short = (sha) => sha.slice(0, 7);
const count = (number, one, many) => `${number} ${number === 1 ? one : many}`;

// Whether a command, a script or a file is a check that compares with the base branch and looks for skips.
const covers = (text) => compares.test(text) && mentions.test(text);

// The places that run on a pull request: workflow commands, and the package scripts they could call.
function runners(packages, workflows) {
  const scripts = packages.flatMap(({ manifest }) => (manifest.missing ? [] : Object.values(manifest.scripts ?? {}).filter((text) => typeof text === 'string')));
  const commands = workflows.flatMap(({ jobs }) => jobs.flatMap((entry) => entry.commands));
  return [...scripts, ...commands];
}

function existingCheck(facts, files, packages, workflows) {
  const approving = workflows.find(({ value }) => JSON.stringify(value).includes(label));
  if (approving) return `${code(approving.path)} already uses the label ${code(label)}`;
  const texts = runners(packages, workflows);
  const direct = texts.find(covers);
  if (direct) return `a command that runs in a pull request job already compares with the base branch and looks for skips: ${code(direct.trim().slice(0, 80))}`;
  // A script file counts when a job or package script calls it by its path.
  const candidates = files.filter((path) => isOwn(path) && checkFolders.test(path) && scriptExtension.test(path)).slice(0, 60);
  const read = candidates.filter((path) => texts.some((text) => text.includes(path))).find((path) => covers(facts.source.read(path)));
  return read ? `${code(read)} compares with the base branch and looks for skips, and a pull request job runs it` : undefined;
}

// The tool whose marker for a known bug applies, from the dependencies of the repository.
function markerFor(packages) {
  const names = new Set(packages.flatMap(({ manifest }) => (manifest.missing ? [] : Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }))));
  return expectedFailure.filter(({ name }) => names.has(name));
}

export default {
  name: 'protect-the-tests',
  title: 'Make weakened checks obvious',
  cost: 'Half a day. Real refactors delete tests, so a person has to be quick to add the label.',
  after: [],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root, and the patterns are those of JavaScript and TypeScript code' };
    const unreadable = firstMissing(facts.manifest, facts.packages);
    if (unreadable) return { unknown: `the scripts cannot be read: ${unreadable}` };
    const { packages, manager } = facts;
    const workflowsRead = Array.isArray(facts.workflows) && !facts.workflows.some(({ missing }) => missing);
    const workflows = workflowsRead ? facts.workflows : [];

    let copy;
    try {
      copy = copiedScript(facts.source, scriptFile);
    } catch {
      return { unknown: `the repository could not be searched for what runs ${code(scriptFile)}` };
    }
    if (copy?.usedBy) return { applies: false, because: `${code(copy.path)} is already in the repository, and ${code(copy.usedBy)} uses it` };

    const checking = [...runners(packages, workflows)].some((text) => kinds.tests.test(text) || kinds.lint.test(text));
    if (!checking) {
      if (!workflowsRead) return { unknown: `no script runs tests or lint, and the workflows cannot be read${facts.workflows?.missing ? `: ${facts.workflows.missing}` : ''}` };
      return { applies: false, because: 'no script or workflow runs tests or lint' };
    }

    const history = facts.weakenings();
    if (history.missing) return { unknown: `the history cannot be read: ${history.missing}` };
    const { found, total } = history;
    if (found.length < minimumCommits) {
      return { applies: false, because: `${found.length} of ${total} commits in the last 90 days add a skip or a silence, or delete a test while its code stays, and the trigger is ${minimumCommits}` };
    }

    if (!workflowsRead) return { unknown: `${count(found.length, 'commit', 'commits')} would fit, but the workflows cannot be read, so it is not known whether a check already covers it${facts.workflows?.missing ? `: ${facts.workflows.missing}` : ''}` };
    let covered;
    try {
      covered = existingCheck(facts, files, packages, workflows);
    } catch {
      return { unknown: 'a script that may already do this could not be read' };
    }
    if (covered) return { applies: false, because: covered };

    const folder = files.map((path) => /^(?:scripts?|tools)(?=\/)/.exec(path)?.[0]).find(Boolean) ?? 'scripts';
    const examples = found.slice(0, 3).map(({ sha, kinds: what, deleted }) => `${short(sha)}: ${[...what, ...(deleted.length ? ['deletes a test'] : [])].join(', ')}`);
    return {
      applies: true,
      why: [
        `${found.length} of ${total} commits in the last 90 days add a skip or a silence (${examples.join('; ')}${found.length > 3 ? '; more' : ''}), or delete a test while the code it tests stays.`,
        'This counts how often it happens, not whether anyone cheated: a refactor and an honest fix look the same. The reasoning is that when the test is the target, changing the test is the shortest way to green. How often agents do this in real repositories is not known.',
        ...(copy ? [`${code(copy.path)} is in the repository, but no workflow or script that was found runs it.`] : []),
      ],
      key: 'weakened-checks',
      fill: {
        manager,
        script: copy?.path ?? `${folder}/${scriptFile}`,
        test: files.find((path) => isOwn(path) && isTestFile(path) && /[._-](?:test|spec)\.[cm]?[jt]sx?$/.test(path)),
        markers: markerFor(packages),
        instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
      },
    };
  },

  steps({ script, markers, instructions }) {
    const known = markers.length
      ? markers.map(({ marker, docs }) => `${marker} (${docs})`).join(', ')
      : 'the marker of the test runner for a test that is expected to fail';
    return [
      `Copy ${example(scriptFile)} to ${code(script)}. It needs only Node and Git, and writes no files. Before you commit it, run ${code(`node ${shell(script)} origin/<default branch>`)} on a branch with no changes: expected ${code('OK')}, exit 0, which shows that it runs here.`,
      `Create the label a person adds to approve a weakened check: ${code(`gh label create ${label} --description "A person has agreed to a skipped, deleted or loosened check"`)}.`,
      `Add ${code(workflowFile)}. It runs on ${code('pull_request_target')}, so that it runs the copy of the script on the default branch, which the pull request cannot edit. It fetches the pull request's commits and reads them as data. It never builds, installs or runs anything from them:\n${indent(block(`name: Weakened checks
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited, labeled, unlabeled]
permissions:
  contents: read
  pull-requests: read
  issues: read
  actions: read
concurrency:
  group: weakened-checks-\${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  ${job}:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      # The default branch, because that is what pull_request_target checks out. Its copy of the script is the one that runs.
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - run: git fetch --no-tags origin "refs/pull/$PULL/head"
        env:
          PULL: \${{ github.event.pull_request.number }}
      - run: node ${script} "origin/$BASE" FETCH_HEAD --label ${label} --pr "$PULL"
        env:
          BASE: \${{ github.event.pull_request.base.ref }}
          PULL: \${{ github.event.pull_request.number }}
          GH_TOKEN: \${{ github.token }}`, 'yaml'))}\n   The script fails when a pull request skips a test, silences a rule, deletes a test while its code stays, lowers a coverage or mutation limit, adds a suppression, or edits a workflow or the script itself. It names file, line and what to do instead. It passes when someone with write access, who is not the author and not a bot, added the label ${code(label)} after the last push. Pushing again takes the approval away. ${code('pull_request_target')} runs the workflow file on the default branch, so a pull request that edits this file runs the old one, and a workflow edit is reported by the check once the file is merged. The checkout keeps its default credentials, which the fetch needs in a private repository: the token can only read, and nothing from the pull request runs.`,
      `For a bug you know about, do not skip the test: use ${known}. The test still runs, and goes red once the bug is fixed, which is the signal to remove the marker (checked by running Vitest 5.1.2, Jest 30.5.2 and Playwright 1.66.1). If the runner has no such marker, open an issue for the bug and leave the test as it is.`,
      `In ${code(instructions)}, add: never skip, delete or loosen a test, a lint rule or a type check to make a change pass; fix the code or the test instead; if a check is wrong, say why in the pull request and ask a person to add the label ${code(label)}; never add that label yourself, and never edit ${code(script)} or ${code(workflowFile)}; if the check ${code(job)} fails, read its message, which says what to do instead.`,
      `If the default branch requires checks, add ${code(job)}; ${code('require-checks')} describes how. Do that last, so that the check has run on a few pull requests before it can block one.`,
    ];
  },

  proof({ manager, script, test }) {
    return `On a new branch with everything committed, add one ${code('it.skip("planted", () => {})')} line to ${test ? code(test) : 'an existing test file'}, below its imports, and commit it. Run ${code(`node ${shell(script)} HEAD~1`)}: expected ${code('NOT OK')} naming ${test ? code(test) : 'the file'}, its line and the skip, exit 1. Run ${code(`${manager} run test`)} too: it is green, which is the hole this check closes. Then run ${code('git revert --no-edit HEAD')} and ${code(`node ${shell(script)} HEAD~2`)}: expected ${code('OK')}, exit 0, because a skip that was added and taken out again is not new. To test the workflow, push the planted commit on a branch and open a draft pull request: ${code(job)} must be red, and green after a person other than the author adds the label ${code(label)}. Close the pull request and delete the branch.`;
  },

  undo({ script, instructions }) {
    return `If ${code(job)} was made a required check, remove it from the ruleset first, because a required check that never runs blocks every pull request. Then delete ${code(workflowFile)} and ${code(script)}, delete the label with ${code(`gh label delete ${label} --yes`)}, and remove the lines added to ${code(instructions)}. Nothing else is left: the script writes no files.`;
  },
};
