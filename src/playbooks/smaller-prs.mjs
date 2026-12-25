import { copiedScript, firstMissing } from '../facts.mjs';
import { example } from '../examples.mjs';
import { block, code, indent, shell } from '../markdown.mjs';
import { changedLines, defaultSizeLimit } from '../lanes.mjs';

const minimumPullRequests = 30;
const minimumShare = 0.3;
const scriptFile = 'size-check.mjs';
const workflowFile = '.github/workflows/size-check.yml';
const label = 'size-ok';
const job = 'size-check';
// A check that already looks at the size of a pull request: a known action, a label scheme, or a script that counts what Git or the API reports.
const sizeCheck = String.raw`(?i)\bpr[-_ ]?size|pull[-_ ]?request[-_ ]?size|size[-_]label|size/(?:xs|xl)\b|--numstat|--shortstat|(?:\bpr|pull_request)\.(?:additions|deletions)`;
const searched = ['.github', 'dangerfile*', '**/dangerfile*', 'scripts', 'tools'];

const percent = (part, whole) => Math.round((part * 100) / whole);
const asFiles = (files) => files.map(({ path, additions, deletions }) => ({ filename: path, additions, deletions }));

// What each pull request is worth for the size limit. A pull request with more than 100 files lists only the first 100, so its size is at least what was counted.
function sized(pullRequests, limit) {
  return pullRequests.map((pr) => {
    const lines = changedLines(asFiles(pr.files));
    const moved = changedLines(asFiles(pr.files.filter(({ changeType }) => changeType === 'RENAMED' || changeType === 'COPIED')));
    return { number: pr.number, lines, over: lines > limit, undecided: pr.truncated && lines <= limit, mostlyMoved: lines > 0 && moved * 2 >= lines };
  });
}

// Whether the repository already has a limit: one set in teralyst.json, one of the checks above, or the script this playbook ships when something runs it.
function existing(facts) {
  const { files, read } = facts.source;
  let copy;
  try {
    copy = copiedScript(facts.source, scriptFile);
  } catch {
    return { unknown: `the repository could not be searched for what runs ${code(scriptFile)}` };
  }
  if (copy?.usedBy) return { because: `${code(copy.path)} is already in the repository, and ${code(copy.usedBy)} uses it` };
  if (files.includes('teralyst.json')) {
    let rules;
    try {
      rules = JSON.parse(read('teralyst.json'));
    } catch {
      return { unknown: 'teralyst.json cannot be read, so it is not known whether it sets a size limit' };
    }
    if (rules?.sizeLimit !== undefined) return { because: `${code('teralyst.json')} already sets ${code(`"sizeLimit": ${JSON.stringify(rules.sizeLimit)}`)}` };
  }
  let hits;
  try {
    hits = facts.source.grep(sizeCheck, ...searched);
  } catch {
    return { unknown: 'the workflows and scripts could not be searched for a check of the size of a pull request' };
  }
  const hit = hits.find(({ path }) => !path.endsWith(`/${scriptFile}`));
  return hit ? { because: `${code(hit.path)} line ${hit.line} already looks at the size of a pull request: ${code(hit.text.trim().slice(0, 80))}` } : { unused: copy?.path };
}

export default {
  name: 'smaller-prs',
  title: 'Keep changes small enough to judge',
  cost: 'Two hours. A rigid limit produces silly splits, so a person can approve a change that is over it.',
  after: [],

  detect(facts) {
    const merged = facts.pullRequestSizes();
    if (firstMissing(merged)) return { unknown: `the merged pull requests could not be read: ${merged.missing}` };
    if (merged.length < minimumPullRequests) return { applies: false, because: `only ${merged.length} pull requests by people were merged in the last 90 days, and ${minimumPullRequests} are needed` };

    const found = sized(merged, defaultSizeLimit);
    const certain = found.filter(({ over }) => over).length;
    const possible = certain + found.filter(({ undecided }) => undecided).length;
    if (possible < minimumShare * merged.length) {
      return { applies: false, because: `${certain} of the last ${merged.length} merged pull requests changed more than ${defaultSizeLimit} lines (${percent(certain, merged.length)}%), and ${percent(minimumShare * merged.length, merged.length)}% are needed` };
    }
    if (certain < minimumShare * merged.length) {
      return { unknown: `${certain} of the last ${merged.length} merged pull requests changed more than ${defaultSizeLimit} lines, and ${possible - certain} more have over 100 files, so their size cannot be counted fully. ${minimumShare * 100}% are needed` };
    }

    const check = existing(facts);
    if (check.unknown) return { unknown: check.unknown };
    if (check.because) return { applies: false, because: check.because };
    const large = found.filter(({ over }) => over);
    const moves = large.filter(({ mostlyMoved }) => mostlyMoved).length;
    if (moves * 2 > large.length) return { applies: false, because: `${moves} of the ${large.length} large pull requests are mostly renames and moves (more than half of their lines are in renamed files), which are easy to judge` };

    const { files } = facts.source;
    const folder = files.map((path) => /^(?:scripts?|tools)(?=\/)/.exec(path)?.[0]).find(Boolean) ?? 'scripts';
    return {
      applies: true,
      why: [
        `${certain} of the last ${merged.length} merged pull requests (${percent(certain, merged.length)}%) changed more than ${defaultSizeLimit} lines, not counting lock files and generated files.`,
        'This counts the size, not whether a large change went wrong. The reasoning is that a change this large is hard to judge in one read, and that agents write more per change. Teralyst has not measured a link between size and failures in this repository.',
        ...(check.unused ? [`${code(check.unused)} is in the repository, but no workflow or script that was found runs it.`] : []),
      ],
      key: 'smaller-prs',
      fill: {
        script: check.unused ?? `${folder}/${scriptFile}`,
        lanes: files.includes('teralyst.json'),
        limit: defaultSizeLimit,
        large: { count: certain, total: merged.length },
        instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
      },
    };
  },

  steps({ script, lanes, limit, large, instructions }) {
    const job_ = `name: Size check
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited, labeled, unlabeled]
permissions:
  contents: read
  pull-requests: read
  issues: read
  actions: read
concurrency:
  group: size-check-\${{ github.event.pull_request.number }}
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
      - run: node ${script} "origin/$BASE" FETCH_HEAD --limit ${limit} --label ${label} --pr "$PULL"
        env:
          BASE: \${{ github.event.pull_request.base.ref }}
          PULL: \${{ github.event.pull_request.number }}
          GH_TOKEN: \${{ github.token }}`;
    return [
      `Copy ${example(scriptFile)} to ${code(script)}. It needs only Node and Git, and writes no files. It counts added and deleted lines without lock files and generated files, the way the size limit of ${code('teralyst check')} does. Run ${code(`node ${shell(script)} spread --limit ${limit}`)} (it needs ${code('gh')}, signed in) and show the person the result. It was ${large.count} of the last ${large.total} merged pull requests over ${limit} lines when this was written.`,
      `Pick the limit with the person, from that spread. The default is ${limit}, which ${code('teralyst check')} uses. A limit that most pull requests already pass changes nothing, and one that most fail will be ignored. Use the number you agree on below in place of ${limit}.`,
      lanes
        ? `${code('teralyst.json')} is in the repository, so the lane check is the size check: add ${code(`"sizeLimit": ${limit}`)} to it, with your number. A change over the limit goes to the ${code('person')} lane, and the pull request shows the reason ${code('size')}. Do not add the workflow of the next step: it would be a second check that answers differently.`
        : `Create the label a person adds to approve a change that is over the limit: ${code(`gh label create ${label} --description "A person has agreed that this change is too big to split"`)}. Then add ${code(workflowFile)}. It runs on ${code('pull_request_target')}, so that it runs the copy of the script on the default branch, which the pull request cannot edit. It fetches the pull request's commits and reads them as data. It never builds, installs or runs anything from them:\n${indent(block(job_, 'yaml'))}\n   Over the limit, it fails and names the largest files. It passes when someone with write access, who is not the author and not a bot, added the label ${code(label)} after the last push. Pushing again takes the approval away. The checkout keeps its default credentials, which the fetch needs in a private repository: the token can only read, and nothing from the pull request runs.`,
      `In ${code(instructions)}, add: keep a change under ${limit} lines, not counting lock files and generated files; put moves and renames in their own change, apart from changes; when work is bigger, split it in the order schema first, then server, then screen, so that each change can be judged alone; if a change cannot be split, say why in the pull request${lanes ? '' : ` and ask a person to add the label ${code(label)}, and never add it yourself`}.`,
      `For changes that depend on each other, a stack of pull requests is an option. GitHub documents it: ${code('gh extension install github/gh-stack')}, which needs ${code('gh')} 2.90.0 or later and Git 2.36 or later (https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands). A stack is one chain of branches in one repository, and cannot include forks (https://docs.github.com/en/pull-requests/tutorials/roll-out-stacked-prs). It was read in the documentation and not run here. If the team already uses another tool for stacks, such as Graphite, keep it.`,
      `Every pull request in a stack has to pass the checks alone, because it can merge before the ones above it. Do not move a fix for the lower one into a pull request above it.`,
      ...(lanes ? [] : [`If the default branch requires checks, add ${code(job)}; ${code('require-checks')} describes how. Do that last, so that the check has run on a few pull requests before it can block one.`]),
      `Write today's date and the numbers from step 1 into the description of this change. After 60 days run ${code(`node ${shell(script)} spread --limit ${limit}`)} again and compare the share of pull requests over the limit. As a rough count of rework, compare the pull requests whose title starts with fix or revert: ${code('gh pr list --state merged --limit 100 --json title,mergedAt --jq \'[.[] | select(.title | test("^(fix|revert)"; "i"))] | length\'')}. A fall in both is a sign, not proof: other changes happen in 60 days.`,
    ];
  },

  proof({ script, lanes, limit }) {
    const over = limit + 1;
    return `On a new branch with everything committed, run ${code(`seq 1 ${over} > size-proof.txt`)} and commit the file: one line over the limit, in a file that is not a lock file or a generated file. Run ${code(`node ${shell(script)} HEAD~1 --limit ${limit}`)}: expected ${code('NOT OK')}, ${code(`${over} lines changed, 1 over the limit of ${limit}`)}, and exit 1. Run ${code(`seq 1 ${limit} > size-proof.txt`)} and ${code('git commit -a --amend --no-edit')}, then the same command: expected ${code('OK')}, exit 0. ${lanes ? `Then open a draft pull request with ${over} lines, and run ${code('teralyst check --pr <number>')}: expected the ${code('person')} lane, with the reason ${code('size')}. (Use the number you chose in place of ${limit}.)` : `To test the workflow, push the ${over}-line commit on a branch and open a draft pull request: ${code(job)} must be red, and green after a person other than the author adds the label ${code(label)}.`} Close the pull request and delete the branch. If you chose another limit, use it in place of ${limit}.`;
  },

  undo({ script, lanes, instructions }) {
    return lanes
      ? `Remove ${code('sizeLimit')} from ${code('teralyst.json')}, which sets the limit back to ${defaultSizeLimit}. Delete ${code(script)}, and remove the lines added to ${code(instructions)}. Nothing else is left: the script writes no files.`
      : `If ${code(job)} was made a required check, remove it from the ruleset first, because a required check that never runs blocks every pull request. Then delete ${code(workflowFile)} and ${code(script)}, delete the label with ${code(`gh label delete ${label} --yes`)}, and remove the lines added to ${code(instructions)}. Nothing else is left: the script writes no files.`;
  },
};
