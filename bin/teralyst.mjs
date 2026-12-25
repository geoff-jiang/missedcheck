#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { audit, createPatch, NeedsChoice } from '../src/audit.mjs';
import { createWorkflowPatch } from '../src/create.mjs';
import { formatCheck, parseRepository, readCheck } from '../src/check.mjs';
import { laneRuleset, laneWorkflows } from '../src/enforce.mjs';
import { connect, connectTo } from '../src/github.mjs';
import { formatHistory, readHistory } from '../src/history.mjs';
import { createHookPatch } from '../src/hook.mjs';
import { formatAdvice, formatAudit } from '../src/format.mjs';
import { formatHandoff, readGuide } from '../src/guide.mjs';
import { formatStart, readStart } from '../src/start.mjs';
import { postLane, readEvent } from '../src/post.mjs';
import { formatShare, readShare } from '../src/share.mjs';
import { formatStatus, readStatus } from '../src/status.mjs';
import { formatOpened, openSuggestion, weeklyWorkflow } from '../src/issues.mjs';
import { formatAll, formatOnly, formatSuggestion, suggest, suggestOnly } from '../src/suggest.mjs';

const usage = `Usage: teralyst <command> [checkout] [options]

Tell your coding agent: "Run teralyst start and walk me through it."

Commands:
  start    Print a guide for your coding agent to choose one area and improve it, made from this repository
  suggest  Print the first improvement that fits this repository, with steps for your coding agent
           (--open turns it into a GitHub issue, --workflow adds a weekly job that does so)
  status   Show which areas are in which lane, what happened there lately, and one next step (read-only)
           --share prints a short summary of ranges that you may choose to send to us. Nothing is sent
  handoff  Print a prompt for longer work: risks, failing, instructions, comments, problems, reviews
  audit    List the checks, hooks, and instructions in a revision (--json for data)
  patch    Print a patch that adds pull_request to an existing test workflow
  hook     Print a patch that makes Claude Code run your checks before it finishes
  check    Say which lane a pull request is in and what it still needs (--pr <number>, read-only)
           (--workflow adds the job that posts it on every pull request, --ruleset prints the rule that requires it)
  history  Print past review comments, fixes, and written rules for your agent to turn into checks
  advice   Print a summary of open questions to share with your coding agent

Options:
  --ref <commit>       Revision to read (default: HEAD; uncommitted changes are ignored)
  --workflow <path>    Workflow to patch when the audit needs your decision
                       With suggest: --workflow alone prints a patch that adds a weekly job
  --create             Write a new pull request test workflow when none exists
  --no-other-tests     With --create: you checked that no other service tests pull requests
  --run <script>       With --create: package script to run instead of "test" (repeatable)
  --before <command>   With --create: step to run between install and tests (repeatable)
  --finish <command>   Check that must pass before the agent finishes (repeatable)
  --edit <command>     Check to run on each edited file; the path is added at the end
  --keep-existing      Keep a finish hook the repository already has
  --all                With suggest: list every playbook as applies, does not apply or unknown
  --only <playbook>    With suggest: print one playbook, whether or not it comes first
  --open               With suggest: open the best suggestion as a GitHub issue, if the team has not answered it
  --pin <sha>          With suggest or check --workflow: the Teralyst commit to install (default: the newest)
  --pr <number>        With check: the pull request to read
  --post               With check, inside a workflow: check the pull requests the event is about and post teralyst/lane
  --repo <owner/name>  With check: read this repository instead of the origin remote, so no checkout is needed
  --json               Print the audit, status, suggestion or check as JSON
  --help               Show this help

Exit codes: 0 done, 1 error, 2 a maintainer decision is needed, 3 check found something missing
`;

function main() {
  const options = {
    ref: { type: 'string' },
    workflow: { type: 'string' },
    create: { type: 'boolean' },
    'no-other-tests': { type: 'boolean' },
    before: { type: 'string', multiple: true },
    run: { type: 'string', multiple: true },
    finish: { type: 'string', multiple: true },
    edit: { type: 'string' },
    'keep-existing': { type: 'boolean' },
    all: { type: 'boolean' },
    only: { type: 'string' },
    open: { type: 'boolean' },
    pin: { type: 'string' },
    pr: { type: 'string' },
    post: { type: 'boolean' },
    ruleset: { type: 'boolean' },
    repo: { type: 'string' },
    json: { type: 'boolean' },
    share: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  };
  // "suggest --workflow" is a switch, and "patch --workflow <path>" takes a path.
  const suggesting = ['suggest', 'check'].includes(parseArgs({ allowPositionals: true, strict: false, options }).positionals[0]);
  const { values, positionals } = parseArgs({ allowPositionals: true, options: suggesting ? { ...options, workflow: { type: 'boolean' } } : options });
  if (values.help) return process.stdout.write(usage);
  const [command, ...rest] = positionals;
  const handoff = command === 'handoff' ? rest.shift() ?? '' : undefined;
  const [directory = '.', ...extra] = rest;
  if (!['start', 'suggest', 'status', 'handoff', 'audit', 'patch', 'hook', 'history', 'advice', 'check'].includes(command) || extra.length) throw new Error(`Unknown command\n\n${usage}`);
  if (values.share && (command !== 'status' || values.json)) throw new Error('--share only applies to status, and not with --json');
  if (values.json && !['audit', 'status', 'suggest', 'check'].includes(command)) throw new Error('--json only applies to audit, status, suggest and check');
  if ((values.pr !== undefined || values.repo !== undefined || values.post || values.ruleset) && command !== 'check') throw new Error('--pr, --repo, --post and --ruleset only apply to check');
  if (values.all && command !== 'suggest') throw new Error('--all only applies to suggest');
  if (values.only !== undefined && (command !== 'suggest' || values.all || values.open || values.workflow)) throw new Error('--only applies to suggest, without --all, --open or --workflow');
  if (values.workflow !== undefined && !['patch', 'suggest', 'check'].includes(command)) throw new Error('--workflow only applies to patch, suggest and check');
  if (values.open && command !== 'suggest') throw new Error('--open only applies to suggest');
  if (values.pin !== undefined && !(values.workflow && ['suggest', 'check'].includes(command))) throw new Error('--pin only applies to suggest --workflow and check --workflow');
  if ((values.open || values.workflow) && (values.all || values.json)) throw new Error('--open and --workflow cannot be combined with --all or --json');
  if (values.open && values.workflow) throw new Error('Use either --open or --workflow, not both');
  if ((values.create || values['no-other-tests']) && command !== 'patch') throw new Error('--create and --no-other-tests only apply to patch');
  if ((values['no-other-tests'] || values.before || values.run) && !values.create) throw new Error('--no-other-tests, --before, and --run only apply to patch --create');
  if (values.create && values.workflow !== undefined) throw new Error('Use either --create or --workflow, not both');

  if (command !== 'hook' && (values.finish || values.edit !== undefined || values['keep-existing'])) {
    throw new Error('--finish, --edit, and --keep-existing only apply to hook');
  }

  if (command === 'hook') {
    const { patch, removed, format, ignored } = createHookPatch(directory, { ...values, keepExisting: values['keep-existing'] });
    process.stdout.write(patch);
    for (const duplicate of removed) process.stderr.write(`Removes a duplicate hook: ${duplicate}\n`);
    if (patch && ignored) process.stderr.write('Git ignores .claude in this repository, so commit the two files with "git add --force" to share them.\n');
    if (patch && format) process.stderr.write(`After applying it, match your code style so your own checks accept the new files:\n  ${format}\n`);
    if (!patch) process.stderr.write('These hooks are already installed. No patch needed.\n');
    return;
  }
  if (command === 'check') {
    if ([values.pr !== undefined, values.post, values.workflow, values.ruleset].filter(Boolean).length !== 1) throw new Error('check needs one of --pr <number>, --post, --workflow or --ruleset');
    if (values.json && values.pr === undefined) throw new Error('--json only applies to check --pr');
    const github = values.repo ? connectTo(parseRepository(values.repo)) : connect(directory);
    if (values.workflow) {
      const { patch, version, workflows } = laneWorkflows(directory, { ref: values.ref, pin: values.pin, github });
      process.stdout.write(patch);
      if (patch) process.stderr.write(`Installs Teralyst at commit ${version}. Read it before you merge, and rerun this to move to a newer one.\nA run of ${workflows.map((name) => `"${name}"`).join(', ')} starts the check again. To add a workflow that makes proof, list its name under workflow_run in .github/workflows/teralyst-lane.yml.\nNext: teralyst check --ruleset prints the rule that makes the result required. Merge queues are not supported.\n`);
      else process.stderr.write('Both workflows already exist. No patch needed.\n');
      return;
    }
    if (values.ruleset) {
      const { json, command: apply, notes } = laneRuleset(github);
      process.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
      process.stderr.write(`${notes.map((note) => `${note}\n`).join('')}Save the JSON as ruleset.json, read it, and have an administrator apply it: ${apply}\nOr use Settings, Rules, Rulesets, New ruleset, Import a ruleset. This command never applies it.\n`);
      return;
    }
    if (values.post) {
      const { posted, failed } = postLane(github, readEvent(process.env));
      for (const { number, state, description, skipped } of posted) process.stdout.write(`#${number} ${skipped ? `not posted: ${skipped}` : `${state}: ${description}`}\n`);
      for (const { number, why } of failed) process.stderr.write(`#${number} could not be checked: ${why}\n`);
      if (failed.length) process.exitCode = 1;
      return;
    }
    if (!/^[1-9]\d{0,8}$/.test(values.pr)) throw new Error('check needs --pr <number>');
    const result = readCheck(github, Number(values.pr));
    process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : formatCheck(result));
    if (result.missing.length) process.exitCode = 3;
    return;
  }
  if (command === 'start') {
    process.stderr.write('Reading the repository and running the check of every playbook. This can take a minute on a large repository.\n');
    return process.stdout.write(formatStart(readStart(directory, { ref: values.ref })));
  }
  if (command === 'suggest' && values.workflow) {
    const { patch, version } = weeklyWorkflow(directory, { ref: values.ref, pin: values.pin });
    process.stdout.write(patch);
    if (patch) process.stderr.write(`Installs Teralyst at commit ${version}. Read it before you merge, and rerun this to move to a newer one.\nThe job needs "issues: write" to open issues. Run it once from the Actions tab to try it.\n`);
    else process.stderr.write('.github/workflows/teralyst.yml already exists. No patch needed.\n');
    return;
  }
  if (command === 'suggest' && values.open) {
    const done = openSuggestion(directory, { ref: values.ref });
    process.stdout.write(formatOpened(done, done.result.suggestion ? undefined : formatSuggestion(done.result)));
    return;
  }
  if (command === 'suggest' && values.only !== undefined) {
    const result = suggestOnly(directory, values.only, { ref: values.ref });
    process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : formatOnly(result));
    return;
  }
  if (command === 'suggest') {
    const result = suggest(directory, { ref: values.ref, all: values.all });
    process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : values.all ? formatAll(result) : formatSuggestion(result));
    return;
  }
  if (command === 'handoff') return process.stdout.write(formatHandoff(handoff, readGuide(directory, values.ref)));
  if (command === 'status' && values.share) return process.stdout.write(formatShare(readShare(directory, { ref: values.ref })));
  if (command === 'status') {
    const status = readStatus(directory, { ref: values.ref });
    process.stdout.write(values.json ? `${JSON.stringify(status, null, 2)}\n` : formatStatus(status));
    return;
  }
  if (command === 'history') {
    const history = readHistory(directory, values.ref);
    process.stdout.write(formatHistory(history));
    if (history.reviews.missing) process.stderr.write(`Review comments were not collected because ${history.reviews.missing}.\n`);
    process.stderr.write('This includes text from reviews and commits. Read it before you share it.\n');
    return;
  }
  if (command === 'patch') {
    const { patch, built, published } = values.create
      ? createWorkflowPatch(directory, { ...values, noOtherTests: values['no-other-tests'] })
      : { patch: createPatch(directory, values) };
    process.stdout.write(patch);
    if (published) process.stderr.write('Add .github to .npmignore too, or npm will publish the workflow with your package.\n');
    if (built) process.stderr.write(`package.json points to ${built}, which is not in Git. If the checks need it, add: --before 'npm run build'\n`);
    if (patch && values.create) process.stderr.write('This workflow has not been run. Open it as a pull request and check that it passes. If it fails only in CI, the usual causes are a missing build step (--before <command>) and tests that expect your timezone.\n');
    if (!patch) process.stderr.write('Tests already run on pull requests. No patch needed.\n');
    return;
  }
  const report = audit(directory, values.ref);
  if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(command === 'audit' ? formatAudit(report) : formatAdvice(report));
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = error instanceof NeedsChoice ? 2 : 1;
}
