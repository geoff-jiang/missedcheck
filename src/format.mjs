import { command as self } from './hook.mjs';

const statusText = {
  present: 'tests are wired to pull requests',
  candidate: 'can be patched',
  covered: 'the same tests are already wired to pull requests elsewhere',
  unclear: 'needs your decision',
  unsupported: 'cannot be patched by this tool',
  unknown: 'could not tell whether it runs tests',
  'no-tests': 'no package test script found',
};

const pushCoverage = (everyBranch) => (everyBranch
  ? 'tests run on every push in this repository, but not on pull requests from forks; adding pull_request covers forks and runs the tests twice for pull requests from this repository'
  : 'tests run only on filtered pushes, so a pull request can be merged without them; adding pull_request closes that gap');

const list = (items) => (items.length ? items.map((item) => `- ${item}\n`).join('') : '- None found\n');

const workflowLine = ({ path, events, status, tests, reasons, testsEveryBranch, unreadCommands }) => {
  const jobs = tests.map(({ job, scripts }) => `job \`${job}\` runs ${scripts.join(', ')}`);
  const coverage = ['candidate', 'unclear'].includes(status) ? [pushCoverage(testsEveryBranch)] : [];
  const unread = status === 'unknown' ? [`commands this tool cannot read: ${unreadCommands.join(', ')}`] : [];
  const details = [...jobs, ...unread, ...coverage, ...reasons].map((detail) => `\n  - ${detail}`).join('');
  return `\`${path}\` (${events.join(', ') || 'no events'}): ${statusText[status]}${details}`;
};

const questionLine = ({ files, question }) => `${question} (${files.map((path) => `\`${path}\``).join(', ')})`;

function hookAdvice({ finish, edit, skipped, run }) {
  if (!run) return '- No verify, lint, or test command was found to recommend\n';
  const describe = ({ commands, reason }) => `${commands.map((command) => `\`${command}\``).join(', then ')}: ${reason}`;
  const [best, ...others] = finish;
  return list([
    `Before the agent finishes, ${describe(best)}`,
    ...(edit ? [`After each edit, \`${edit.command}\`: ${edit.reason}`] : []),
    ...others.map((option) => `Alternative finish check, ${describe(option)}`),
    ...skipped.map(({ command, reason }) => `Not recommended, \`${command}\`: ${reason}`),
  ]) + `\nTo get this as a patch:\n\n    ${run} > hook.patch\n`;
}

function skipped({ skippedChecks }) {
  if (!skippedChecks.length) return '- None found. Lint, type, and format scripts were compared with what this tool could read.\n';
  return `${list(skippedChecks.map((name) => `\`${name}\` is in package.json, but no pull request workflow runs it`))}
If they pass today, add them:

    ${self} patch --create ${skippedChecks.map((name) => `--run ${name}`).join(' ')} > checks.patch
`;
}

export function formatAudit(report) {
  const { package: pkg } = report;
  return `# Repository audit

Revision: ${report.revision}

## Package

- \`${pkg.path}\`: test scripts: ${pkg.testScripts.join(', ') || 'none'}
- Lockfiles: ${pkg.lockfiles.join(', ') || 'none'}

## Workflows

${list(report.workflows.map(workflowLine))}
## Checks pull requests skip

${skipped(report)}
## Agent instructions

${list(report.instructions.map((path) => `\`${path}\``))}
## Hook configuration

${list(report.hooks.map((path) => `\`${path}\``))}
## Recommended Claude Code hooks

${hookAdvice(report.hookRecommendations)}
## Questions for the maintainer

${list(report.questions.map(questionLine))}
## Not known from this checkout

${list(report.unknowns)}`;
}

export function formatAdvice(report) {
  return `# Advice request

Help the maintainer answer the questions below about revision ${report.revision}.
Recommend an answer for each and say which file supports it. The maintainer decides.
This summary has file paths, job names, and command names. It contains no file contents.

## Questions

${list(report.questions.map(questionLine))}
## Workflows

${list(report.workflows.map(workflowLine))}
## Other relevant files

${list([report.package.path, ...report.package.lockfiles, ...report.instructions, ...report.hooks].map((path) => `\`${path}\``))}
## Not known from this checkout

${list(report.unknowns)}
To apply a workflow decision: \`${self} patch --ref ${report.revision} --workflow <path>\`
`;
}
