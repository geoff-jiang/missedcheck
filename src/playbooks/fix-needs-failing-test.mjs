import { firstMissing } from '../facts.mjs';
import { example } from '../examples.mjs';
import { block, code, indent } from '../markdown.mjs';
import { isTestScript, neverPasses } from '../workflow.mjs';

const minimumFixes = 8;
const minimumPercent = 30;
export const fixTitle = /^\W*(?:\w+(?:\([^)]*\))?!?:\s*)?\W*(?:fix(?:e[sd]|ing)?|bug(?:fix(?:es)?)?|hotfix(?:es)?)\b/i;
// The four the ticket names, plus tests/ and test/ folders and *.test-d.ts type tests, which are tests too.
const testFile = /(?:^|\/)[^/]*\.(?:test|spec)(?:-d)?\.[^/]*$|(?:^|\/)(?:__tests__|e2e|tests?)\//;
// Files that do not make a fix a code change: documentation, CI, styles, dependencies, and config or images, which no test can cover.
const notCode = [
  /\.(?:mdx?|rst|txt|adoc)$|(?:^|\/)(?:docs?|\.changeset)\//i,
  /^\.(?:github|circleci|buildkite|husky)\/|(?:^|\/)\.gitlab-ci\.ya?ml$/,
  /\.(?:css|scss|sass|less|styl|pcss)$/,
  /\.(?:ya?ml|toml|json5?|ini|env|png|jpe?g|gif|svg|ico|webp|woff2?)$|(?:^|\/)(?:Dockerfile[^/]*|docker-compose[^/]*|\.env[^/]*|\.gitignore|\.dockerignore)$/i,
  /(?:^|\/)(?:package\.json|\.npmrc|\.nvmrc|\.node-version|pnpm-workspace\.yaml|\.yarnrc(?:\.ya?ml)?|renovate\.json5?|requirements[^/]*\.txt|Gemfile|go\.(?:mod|sum)|Cargo\.toml|pyproject\.toml)$/,
];
// Text that shows a pull request job already asks fixes for a test: the shipped checker, or a name that says so.
const alreadyChecked = /^regression-check$|regression-check\.mjs|(?:require|enforce|need)s?[-_ ](?:a[-_ ])?tests?[-_ ](?:for|with)[-_ ](?:bug[-_ ]?)?fix|(?:fail|red)s?[-_ ]without[-_ ](?:the[-_ ])?fix|\bgit\s+diff\b[^\n]*(?:\.test\b|\.spec\b|\((?:test\|spec|spec\|test)\)|__tests__)/i;
const installing = /\b(?:npm (?:ci|install)|(?:pnpm|yarn|bun) install)\b|^yarn$/;
const checkerFile = 'regression-check.mjs';
const workflowFile = '.github/workflows/regression-check.yml';

// Every key and text in a parsed workflow.
const strings = (value) => (value && typeof value === 'object' ? Object.entries(value).flatMap(([key, inner]) => [...(Array.isArray(value) ? [] : [key]), ...strings(inner)]) : typeof value === 'string' ? [value] : []);

// { runner, others } from what each package lists, the root's first. 'other' when a test script runs something this checker does not know.
function runnerOf(packages, scripts) {
  const found = new Map();
  for (const { dir, manifest } of packages) {
    if (manifest.missing) continue;
    const listed = { ...manifest.dependencies, ...manifest.devDependencies };
    const runner = ['vitest', 'jest'].find((name) => name in listed) ?? (Object.values(manifest.scripts ?? {}).some((script) => /\bnode\s(?:\S+\s)*--test\b/.test(script)) ? 'node --test' : undefined);
    if (runner) found.set(runner, [...(found.get(runner) ?? []), dir]);
  }
  if (!found.size) {
    const test = Object.keys(scripts).find((name) => isTestScript(name) && !neverPasses.test(scripts[name]));
    return test ? { runner: 'other', others: [], script: scripts[test] } : undefined;
  }
  const ranked = [...found].sort(([, a], [, b]) => b.length - a.length);
  const runner = [...found].find(([, dirs]) => dirs.includes('.'))?.[0] ?? ranked[0][0];
  return { runner, others: ranked.map(([name]) => name).filter((name) => name !== runner) };
}

// Bug-fix pull requests as { number, bare }, `bare` when they change code and no test file. Those that touch only docs, CI, styles or dependencies are left out.
function readFixes(pullRequests) {
  const fixes = pullRequests.filter((pr) => fixTitle.test(pr.title ?? ''));
  const readable = fixes.filter(({ truncated }) => !truncated).map(({ number, files }) => {
    const paths = files.map(({ path }) => path);
    const changed = paths.filter((path) => !notCode.some((pattern) => pattern.test(path)));
    return { number, other: !changed.length, bare: !changed.some((path) => testFile.test(path)) && changed.length > 0 };
  });
  const counted = readable.filter(({ other }) => !other);
  return { counted, left: readable.length - counted.length, skipped: fixes.length - readable.length };
}

const share = (bare, total) => `${Number(((100 * bare) / total).toFixed(1))}%`;

export default {
  name: 'fix-needs-failing-test',
  title: 'A bug fix brings a test that failed before it',
  cost: 'Half a day. Some fixes end as "could not check", and a person has to read those.',
  after: [],

  detect(facts) {
    const { manifest, packages } = facts;
    if (firstMissing(manifest, packages)) return { unknown: `the test runner cannot be read: ${firstMissing(manifest, packages)}` };
    const found = runnerOf(packages, manifest.scripts);
    if (!found) return { applies: false, because: 'no test runner was found' };

    const merged = facts.pullRequests();
    if (merged.missing) return { unknown: `the merged pull requests could not be read: ${merged.missing}` };
    const { counted, left, skipped } = readFixes(merged);
    const bare = counted.filter((fix) => fix.bare);
    const enough = (fixes, withoutTest) => fixes >= minimumFixes && withoutTest * 100 >= fixes * minimumPercent;
    if (!enough(counted.length, bare.length)) {
      // A pull request with too many files to read could have been the one that tips it.
      if (enough(counted.length + skipped, bare.length + skipped)) return { unknown: `${skipped} bug-fix pull ${skipped === 1 ? 'request has' : 'requests have'} more than 100 files and could not be read, and they could decide this` };
      return { applies: false, because: counted.length < minimumFixes
        ? `${merged.length} recent merged pull requests were read and only ${counted.length} are bug fixes that change code, and this needs ${minimumFixes}`
        : `${bare.length} of ${counted.length} bug-fix pull requests (${share(bare.length, counted.length)}) change code without a test file, below ${minimumPercent}%` };
    }

    const { workflows } = facts;
    if (firstMissing(workflows)) return { unknown: `the workflows cannot be read: ${firstMissing(workflows)}` };
    const onPullRequests = workflows.filter(({ onPullRequest }) => onPullRequest);
    const unreadable = workflows.find(({ missing }) => missing)?.missing ?? onPullRequests.flatMap(({ jobs }) => jobs).find(({ unreadable: reason }) => reason)?.unreadable;
    const checking = onPullRequests.find(({ value }) => strings(value).some((text) => alreadyChecked.test(text)));
    if (checking) return { applies: false, because: `${code(checking.path)} already runs on pull requests and checks that a fix has a test` };
    if (unreadable) return { unknown: `part of the workflows cannot be read (${unreadable}), so it is not known whether a pull request job already checks this` };

    const jobs = onPullRequests.flatMap(({ path, value, jobs: list }) => list.filter(({ runs }) => runs.includes('tests')).map((job) => ({ ...job, file: path, secrets: strings(value?.jobs?.[job.id]).some((text) => /\bsecrets\./.test(text)) })));
    const testJob = jobs[0];
    const numbers = bare.slice(0, 5).map(({ number }) => `#${number}`).join(', ');
    const why = [
      `${bare.length} of the last ${counted.length} merged bug-fix pull requests (${share(bare.length, counted.length)}) change code but no test file: ${numbers}${bare.length > 5 ? ` and ${bare.length - 5} more` : ''}.`,
      `A bug fix is a pull request titled fix, bug or hotfix.${left ? ` ${left} that change only docs, CI, styles, dependencies or config were left out.` : ''}${skipped ? ` ${skipped} with more than 100 files were not read.` : ''} No pull request workflow asks a fix for a test.`,
    ];
    const files = facts.source.files;
    const folder = files.map((path) => /^(?:scripts?|tools)(?=\/)/.exec(path)?.[0]).find(Boolean) ?? 'scripts';
    const fill = {
      runner: found.runner, others: found.others, script: found.script,
      checker: `${folder}/${checkerFile}`, instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
      workspace: packages.length > 1, testJob: testJob && { file: testJob.file, name: testJob.name, secrets: testJob.secrets, install: testJob.commands.find((command) => installing.test(command)) },
    };
    return { applies: true, why, key: `fix-prs-without-test-${found.runner.replace(/\W+/g, '-')}`, fill };
  },

  steps({ runner, others, script, checker, instructions, workspace, testJob }) {
    const job = `  regression-check:
    if: \${{ startsWith(github.event.pull_request.title, 'fix') || startsWith(github.event.pull_request.title, 'bug') || startsWith(github.event.pull_request.title, 'hotfix') }}
    runs-on: ubuntu-latest
    timeout-minutes: 30
    continue-on-error: true
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false
      # the setup, install and build steps of the test job, as they are there
      - name: Check that the fix has a test that fails without it
        run: |
          status=0
          node ${checker} "$BASE" || status=$?
          if [ "$status" -eq 2 ]; then echo "::warning::could not check, a person should read the log"; exit 0; fi
          exit "$status"
        env:
          BASE: \${{ github.event.pull_request.base.sha }}
          PR_BODY: \${{ github.event.pull_request.body }}`;
    return [
      `Add one line to ${code(instructions)}: a bug fix includes a test that fails without the fix. Add a second: if a fix cannot have such a test, as with speed or memory, say so in the pull request body in a line that starts with ${code('Regression check: none, because')} and gives the reason.`,
      `Copy ${example(checkerFile)} to ${code(checker)}. It needs only Node and the test runner the repository already has. ${runner === 'other'
        ? `This repository runs its tests with ${code(script)}, which the script does not know. It knows Vitest, Jest and ${code('node --test')}. Add the runner to ${code('commands')} in the script, and make it write a JSON report that has ${code('testResults[].assertionResults[]')} with ${code('fullName')}, ${code('status')} and ${code('failureMessages')}, as Jest does. Change nothing else.`
        : `This tool found ${code(runner)}${others.length ? ` and also ${others.map((name) => code(name)).join(', ')}` : ''}. The script chooses for each changed test: the nearest ${code('package.json')} at or above it that lists Vitest or Jest, and ${code('node --test')} when there is none, and it runs the test from that folder. It counts files named ${code('*.test.*')} or ${code('*.spec.*')} as tests; if tests here are kept in other files, such as snapshots only, change ${code('isTest')}.${workspace ? ' This is a workspace, so check that each package it picks has what the tests need. If the tests only run from the root, make ' + code('runnerFor') + ' in the script return ' + code('dir: "."') + '.' : ''} If the ${code('test')} script passes flags or a config file, pass the same ones; for ${code('node --test')} set ${code('NODE_OPTIONS')} in the job.`}`,
      `Keep the rules in the script, because each one came from a real mistake. A fix passes only when a test that passed with the fix fails without it. A crash counts, because many bugs are crashes. A missing name does not ("x is not a function", a failed import), because it only shows the test uses new code. Nor does a timeout, because a missing name thrown inside a callback looks like one. Both give "could not check". A test that fails without the fix is run once more with the fix back, and ignored if it still fails, because it is flaky or data left by the first run broke it. The script runs ${code('git reset --hard')}, so it refuses a checkout with uncommitted changes, and it always puts the code back, also after an error or Ctrl-C. Do not make it delete files.`,
      `Try it on real fixes before any workflow. List fixes that came with a test: ${code("git log --oneline -i -E --grep='^(fix|bug|hotfix)' --since=90.days.ago -n 5 -- '*.test.*' '*.spec.*'")}. Old commits do not have the script, so first copy it out of the repository: ${code(`cp ${checker} "${'$'}{TMPDIR:-/tmp}/regression-check.mjs"`)}. For each, run ${code('git switch --detach <sha>')} and ${code('node "${TMPDIR:-/tmp}/regression-check.mjs" <sha>^')}, then ${code('git switch -')}. Check that ${code('git status --short')} shows the same before and after. Expect most to say PROVEN. Read every other answer: if the reason is wrong, fix the script, not the history.`,
      `Add ${code(workflowFile)}. It runs on ${code('pull_request')}, never ${code('pull_request_target')}, with no secrets and read-only permissions. The title is only compared in the ${code('if')}, so change that to how this repository titles fixes. The pull request text goes in as an environment variable, never into the shell line:\n${indent(block(`name: Regression check
on: pull_request
permissions:
  contents: read
jobs:
${job}`, 'yaml'))}`,
      testJob
        ? `Give the job what ${code(testJob.name)} in ${code(testJob.file)} has: the same ${code('services:')} such as the database, ${code('env:')}, and setup${testJob.install ? `, including ${code(testJob.install)}` : ' and install'} and build steps, in place of the comment. Run the migrations from the pull request's own code, and keep migration files in place when the script puts the source back.${testJob.secrets ? ' That job reads secrets. Do not copy them: a pull request from a fork has none and a secret in this job could be read by the code under test. A test that needs one ends as "could not check".' : ''}`
        : `No pull request job runs the tests, so write the setup, install and build steps from the ${code('test')} script and its documentation, with the same database and environment the tests need, in place of the comment. Run the migrations from the pull request's own code. Use no secrets.`,
      `Leave ${code('continue-on-error: true')} on for two weeks and read every ${code('NOT PROVEN')} and ${code('COULD NOT CHECK')} in the logs, for example with ${code('gh run list --workflow regression-check.yml --limit 30')}. "Could not check" never blocks: the shell lines above turn it into a warning for a person.`,
      `Then delete ${code('continue-on-error: true')} so "not proven" blocks. The job is skipped for pull requests that are not fixes, and a skipped check counts as passed. If the branch requires checks, add ${code('regression-check')}; ${code('require-checks')} describes how.`,
    ];
  },

  proof({ checker }) {
    return `Open a draft pull request titled ${code('fix: test the check')} that changes a comment in one source file and adds a test that asserts ${code('true')}. Expected: the job log says ${code('NOT PROVEN')} with "also passes without the fix", and the job is red once ${code('continue-on-error')} is gone. Then make the test assert something the old code gets wrong: expected ${code('PROVEN')}. Close the pull request and delete the branch. Running ${code(`node ${checker} origin/main`)} on that branch does the same locally.`;
  },

  undo() {
    return `Delete ${code(workflowFile)} and the script. If ${code('regression-check')} was made a required check, remove it from the ruleset first, because a required check that never runs blocks every pull request. Remove the lines added to the instructions file.`;
  },
};
