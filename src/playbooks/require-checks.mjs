import { posix } from 'node:path';
import { firstMissing } from '../facts.mjs';
import { block, code, indent, shell } from '../markdown.mjs';

// A job named "test (${{ matrix.os }})" shows up as "test (ubuntu-latest)", and a matrix job without a name as "test (a, b)".
function matchesCheck({ name, matrix }, check) {
  const fixed = name.split('${{')[0];
  return check === name || (matrix && check.startsWith(`${name} (`)) || (name.includes('${{') && fixed.trim() !== '' && check.startsWith(fixed));
}

const isDynamic = ({ name, matrix, conditional }) => matrix || conditional || name.includes('${{');
// A job that waits for others is skipped when they fail, unless it says otherwise, and a skipped check counts as passed.
const reportsFailures = /\b(?:always|failure|cancelled)\(\)/;

function requiredJobs(jobs, names) {
  const required = new Set();
  const add = (job) => {
    if (required.has(job)) return;
    required.add(job);
    if (reportsFailures.test(job.condition)) for (const need of job.needs) jobs.filter(({ file, id, top }) => file === job.file && (id === need || top === need)).forEach(add);
  };
  jobs.filter((job) => names.some((name) => matchesCheck(job, name))).forEach(add);
  return required;
}

const list = (items) => items.map((item) => code(item)).join(', ');
const stem = (file) => posix.basename(file).replace(/\.ya?ml$/, '').replace(/[^\w-]/g, '-');

function gateFor(file, jobs, taken) {
  // A job id starts with a letter or an underscore, and a workflow can be called 01-ci.yml.
  let id = `${stem(file)}-passed`.replace(/^(?![A-Za-z_])/, '_');
  while (taken.has(id)) id += '-gate';
  return { file, id, needs: [...new Set(jobs.map(({ top }) => top))] };
}

// `integrationId` ties each check to the app that must report it, such as 15368 for GitHub Actions.
/**
 * @param {string} branch
 * @param {string[]} contexts
 * @param {{ name?: string, integrationId?: number }} [options]
 */
export function ruleset(branch, contexts, { name = 'Require checks', integrationId } = {}) {
  return {
    name,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: [`refs/heads/${branch}`], exclude: [] } },
    rules: [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: contexts.map((context) => (integrationId ? { context, integration_id: integrationId } : { context })) } }],
    bypass_actors: [],
  };
}

export default {
  name: 'require-checks',
  title: 'Require the checks',
  cost: '30 minutes plus an admin. A flaky required check blocks everyone.',
  after: [],

  detect(facts) {
    const { workflows } = facts;
    if (firstMissing(workflows)) return { unknown: firstMissing(workflows) };
    const all = workflows.flatMap(({ path, filtered, onPullRequest, into, jobs }) => jobs.map((job) => ({ ...job, file: path, filtered, onPullRequest, into })));
    const onPullRequests = all.filter(({ onPullRequest }) => onPullRequest);
    const candidates = onPullRequests.filter(({ runs }) => runs.length);
    const blind = [...workflows.filter(({ missing }) => missing).map(({ missing }) => missing), ...onPullRequests.filter(({ unreadable }) => unreadable).map(({ name, unreadable }) => `${code(name)}: ${unreadable}`)];
    if (!candidates.length) {
      const targeted = workflows.find((workflow) => workflow.targeted);
      if (targeted) return { unknown: `${code(targeted.path)} runs on pull_request_target, which this tool does not read, so it is not known whether a pull request job runs checks` };
      return blind.length ? { unknown: `part of the workflows cannot be read (${blind[0]}), so it is not known whether a pull request job runs checks` }
        : { applies: false, because: 'no pull request job runs tests, a type check or lint' };
    }

    const required = facts.required();
    if (required.missing) return { unknown: `the required checks could not be read: ${required.missing}` };
    if (required.unavailable) return { applies: false, because: 'GitHub does not offer required checks on this plan for a private repository' };
    const { branch, names } = required;
    // A required check from a workflow that skips this branch would stay pending on every pull request.
    const checking = candidates.filter(({ into }) => into(branch));
    if (!checking.length) return { applies: false, because: `no job that runs tests, a type check or lint runs on pull requests into ${code(branch)}` };
    const covered = requiredJobs(all, names);
    const open = checking.filter((job) => !covered.has(job));
    if (!open.length) return { applies: false, because: `${code(branch)} already requires every pull request job that runs tests, types or lint` };
    if (checking.some((job) => job.runs.includes('tests') && covered.has(job))) return { applies: false, because: `${code(branch)} already requires a job that runs the tests` };
    const unmatched = names.filter((name) => !all.some((job) => matchesCheck(job, name)));
    if (names.length && (unmatched.length || blind.length)) {
      return { unknown: `${code(branch)} requires ${list(names)}, and this tool cannot tell whether they run the tests: ${unmatched.length ? `no job in the workflows is named ${list(unmatched)}` : blind[0]}` };
    }

    const taken = new Set(all.map(({ id }) => id));
    const unstable = [...new Set(open.map(({ file }) => file))].map((file) => [file, open.filter((job) => job.file === file)])
      .filter(([, jobs]) => jobs.some(isDynamic) || jobs[0].filtered);
    // A job that already waits for these jobs and runs when they fail does the work of a gate.
    const existing = unstable.map(([file, jobs]) => all.find((job) => job.file === file && reportsFailures.test(job.condition)
      && jobs.every((other) => requiredJobs(all.filter((same) => same.file === file), [job.name]).has(other))));
    const gates = unstable.filter((_, index) => !existing[index]).map(([file, jobs]) => gateFor(file, jobs, taken));
    const reused = existing.filter(Boolean).map(({ file, name }) => ({ file, name }));
    const handled = new Set([...gates, ...reused].map(({ file }) => file));
    const contexts = [...new Set([...reused.map(({ name }) => name), ...gates.map(({ id }) => id), ...open.filter(({ file }) => !handled.has(file)).map(({ name }) => name)])];
    const runScript = `${facts.manager.missing ? 'npm' : facts.manager} run`;
    const merged = facts.pullRequests();
    const failed = merged.missing ? 0 : merged.filter(({ checks }) => ['FAILURE', 'ERROR'].includes(checks)).length;
    const why = [
      `${open.length} pull request ${open.length === 1 ? 'job runs' : 'jobs run'} tests, types or lint and ${open.length === 1 ? 'is' : 'are'} not required: ${list(open.map(({ name }) => name))}.`,
      names.length ? `${code(branch)} requires only ${list(names)}, so a pull request can merge while the jobs above fail.` : `${code(branch)} requires no checks, so a pull request can merge while they fail.`,
      ...(failed ? [`${failed} of the last ${merged.length} merged pull requests had a failing check when they merged.`] : []),
    ];
    const fill = {
      branch, required: names, runScript, contexts, gates, reused,
      jobs: open.map(({ file, id, name, runs }) => ({ file, id, name, runs })),
      filtered: [...new Set(open.filter(({ filtered }) => filtered).map(({ file }) => file))],
      ruleset: ruleset(branch, contexts),
    };
    return { applies: true, why, key: names.length ? 'requires-other-checks' : 'requires-nothing', fill };
  },

  steps({ branch, jobs, gates, reused, contexts, filtered, ruleset: json, runScript }) {
    const gateYaml = ({ id, needs }) => `  ${id}:
    if: always()
    needs: ${JSON.stringify(needs)}
    runs-on: ubuntu-latest
    steps:
      - run: exit 1
        if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')`;
    return [
      `List the pull request jobs that run tests, types or lint, with the exact check names GitHub shows. This tool found:\n${jobs.map(({ file, name, runs }) => `   - ${code(name)} in ${code(file)} (${runs.join(', ')})`).join('\n')}\n   Compare them with the Checks tab of a recent pull request. If a name is built from a matrix or an expression, do not require it by hand.`,
      `Look at the last 50 runs of each job, for example ${code(`gh run list --workflow ${shell(posix.basename(jobs[0].file))} --limit 50 --json attempt,conclusion,databaseId`)}. A run that passed on a second attempt without a new commit failed on its own. Leave out any job that does that, because requiring it blocks every pull request. Send it to ${code('stop-hidden-flakes')} and require the rest.`,
      reused.length && !gates.length
        ? `${reused.map(({ file, name }) => `${code(name)} in ${code(file)}`).join(' and ')} already ${reused.length === 1 ? 'waits' : 'wait'} for these jobs and ${reused.length === 1 ? 'runs' : 'run'} when they fail, so require ${reused.length === 1 ? 'it' : 'them'} and do not add a gate job. A skipped check counts as passed, which is why a gate has to run even when a job fails.`
        : gates.length
        ? `Add a gate job to ${list(gates.map(({ file }) => file))}, because job names change with a matrix, or jobs skip by path or condition, and a skipped check counts as passed. The gate fails when any job it needs failed or was cancelled:\n${indent(block(gates.map(gateYaml).join('\n\n'), 'yaml'))}${filtered.length ? `\n   ${list(filtered)} only runs for some paths. A required check from a workflow that does not run stays pending and blocks every other pull request, so delete the filter from the trigger, let the workflow run on every pull request, and skip the jobs with an ${code('if:')} that reads the changed files from an earlier job.` : ''}`
        : 'No job uses a matrix, a skip condition or a path filter, so the check names stay the same and no gate job is needed.',
      `Write the ruleset as JSON and show it to the person. Do not apply it. It requires ${list(contexts)} on ${code(branch)}:\n${indent(block(JSON.stringify(json, null, 2), 'json'))}`,
      `The repository admin applies it in Settings → Rules → Rulesets → New ruleset → Import a ruleset, or with ${code('gh api --method POST repos/{owner}/{repo}/rulesets --input ruleset.json')}.`,
      `Record who can bypass it. As written nobody can, not even admins. If the team wants admins or a release bot to bypass it, add them to ${code('bypass_actors')} and say who in the pull request. Check that ${code(`${runScript} test`)} is what the required job runs, so the rule protects what people run locally.`,
    ];
  },

  proof({ branch, runScript }) {
    return `Change one test so it fails, and check that ${code(`${runScript} test`)} fails locally. Open a pull request into ${code(branch)}, not as a draft, because a draft is always blocked. Expected: the check is red, and ${code('gh pr view --json mergeStateStatus')} gives ${code('BLOCKED')}. Close the pull request without merging and delete the branch.`;
  },

  undo({ gates }) {
    return `Delete the ruleset: find its id with ${code('gh api repos/{owner}/{repo}/rulesets')}, then run ${code('gh api --method DELETE repos/{owner}/{repo}/rulesets/<id>')}, or delete it in Settings → Rules.${gates.length ? ` Remove the gate job from ${list(gates.map(({ file }) => file))} too.` : ''}`;
  },
};
