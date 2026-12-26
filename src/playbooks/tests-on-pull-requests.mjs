import { audit, otherCi } from '../audit.mjs';
import { firstMissing, unseen } from '../facts.mjs';
import { code, shell } from '../markdown.mjs';
import { eventMap, isTestScript, neverPasses, runsOnEveryBranch } from '../workflow.mjs';

export const testScript = (scripts = {}) => ['test', ...Object.keys(scripts)].find((name) => scripts[name] && isTestScript(name) && !neverPasses.test(scripts[name]));

// Whether an event that runs the tests may be about a pull request: a merge queue, a preview deployment, a label, or a push to a branch that one can come from.
function mayCover([event, filter]) {
  if (event !== 'push') return !/^(?:schedule|workflow_dispatch|workflow_call|release)$/.test(event);
  return filter.branches ? String(filter.branches).includes('*') : 'branches-ignore' in filter || !('tags' in filter || 'tags-ignore' in filter);
}

// Whether pull requests run the tests, as far as the workflows tell: { tested: sentence }, { unknown: reason }, or { after }: the path of a workflow that runs them at another moment, or undefined.
export function testedBy({ workflows, required }) {
  if (firstMissing(workflows)) return { unknown: firstMissing(workflows) };
  const testing = workflows.filter(({ jobs }) => jobs.some(({ runs }) => runs.includes('tests')));
  const direct = testing.filter(({ onPullRequest }) => onPullRequest).toSorted((a, b) => Number(a.filtered) - Number(b.filtered));
  const { branch } = direct.length ? required() : {};
  const found = direct.find(({ into }) => !branch || into(branch));
  if (found) return { tested: `${code(found.path)} runs the tests on pull requests${found.filtered ? ', except those its path filter skips' : ''}` };
  if (direct.length) return { unknown: `${code(direct[0].path)} runs the tests on pull requests, but not on those into ${code(branch)}, the default branch` };
  const pushed = testing.find(({ value }) => runsOnEveryBranch(eventMap(value.on)));
  if (pushed) return { tested: `${code(pushed.path)} runs the tests on every push, so every branch of this repository is tested. A pull request from a fork is not. ${code('teralyst patch')} adds that, or says why it will not and what to do instead` };
  const [blind] = unseen(workflows);
  if (blind) return { unknown: `part of the workflows cannot be read (${blind}), so it is not known whether pull requests run the tests` };
  const [other] = testing.flatMap(({ path, value }) => Object.entries(eventMap(value.on)).filter(mayCover).map(([event]) => ({ path, event })));
  if (other) return { unknown: `${code(other.path)} runs the tests on ${code(other.event)}, which may or may not cover each pull request` };
  return { after: testing.find(({ value }) => 'push' in eventMap(value.on))?.path };
}

export default {
  name: 'tests-on-pull-requests',
  title: 'Run your tests on pull requests',
  cost: '15 minutes. GitHub Actions is free for public repositories on standard runners. In a private one, each run uses minutes of the plan.',
  after: [],

  detect(facts) {
    const { tested, unknown, after } = testedBy(facts);
    if (tested) return { applies: false, because: tested };
    if (unknown) return { unknown };
    if (facts.manifest.missing) return { unknown: `the tests cannot be found: ${facts.manifest.missing}` };
    const script = testScript(facts.scripts);
    if (!script) return { applies: false, because: '`package.json` has no test script that runs once and exits' };
    // A service such as CircleCI reports on pull requests without a workflow.
    const outside = facts.outsideChecks();
    if (outside.missing) return { unknown: `whether another service runs the tests could not be read: ${outside.missing}` };
    if (outside.names.length) return { unknown: `no workflow runs the tests on pull requests, but checks from outside GitHub Actions ran on recent ones and may: ${outside.names.slice(0, 3).map(code).join(', ')}` };
    const config = facts.source.files.find((path) => otherCi.test(path));
    if (config && !outside.of) return { unknown: `${code(config)} sets up another CI system, and there is no merged pull request that shows whether it runs` };
    // `teralyst patch` refuses a workflow that has secrets or a token that can write, and asks about one that also releases. Here both are left alone.
    const { workflows } = audit(facts.source.root, facts.source.revision);
    const releases = ({ status, reasons }) => status === 'unsupported' || reasons.some((reason) => reason.startsWith('it appears to publish'));
    const extend = ['candidate', 'unclear'].map((wanted) => workflows.find((each) => each.status === wanted && !releases(each))).find(Boolean)?.path;
    const left = extend ? undefined : workflows.find((each) => each.path === after && releases(each));
    const leave = left && `${code(left.path)}: ${left.reasons.join('; ')}`;
    return {
      applies: true,
      why: [
        `${code('package.json')} has the script ${code(script)}, and no pull request runs it. Someone has to remember to run the tests by hand.`,
        ...(after ? [`${code(after)} runs the tests, but only after a change is merged or pushed.`] : []),
        ...(config ? [`${code(config)} is there, but no check from another CI system ran on the last ${outside.of} merged pull requests.`] : []),
      ],
      key: 'no-pull-request-tests',
      fill: { extend, leave, script, manager: facts.manager },
    };
  },

  steps({ extend, leave, script, manager }) {
    return [
      extend ? `Run ${code('teralyst patch | git apply')}. It adds ${code('pull_request')} to ${code(extend)}. If it prints a question instead of a patch, that needs a decision first.`
        : `Run ${code(`teralyst patch --create --run ${shell(script)} | git apply`)}. It writes a workflow that installs with ${code(manager)}, runs ${code(script)} and can only read the code.${leave ? ` Do not add ${code('pull_request')} to ${leave}.` : ''} If it prints a question instead of a patch, that needs a decision first.`,
      `Run ${code(`${manager} run ${script}`)} in a fresh clone first. The usual reasons a new workflow fails are a missing build step (add ${code('--before <command>')}), a file that exists only on one machine, and tests that expect one timezone.`,
      'Open it as a pull request of its own and see it pass. Say in it what it costs, from the last section here. On a project that is not yours, also say that GitHub holds the first run of a new contributor until a maintainer approves it, and link a run in your fork.',
      `Nothing makes a merge wait for the tests yet. ${code('require-checks')} is the next step.`,
    ];
  },

  proof({ manager, script }) {
    return `On a second branch that has the workflow, break one line that a test covers, check that ${code(`${manager} run ${script}`)} fails, and open a pull request. Expected: the run is red and names that test. Close it without merging and delete the branch.`;
  },

  undo({ extend }) {
    return extend ? `Remove ${code('pull_request')} from the triggers of ${code(extend)}.` : `Delete the workflow that ${code('teralyst patch --create')} wrote.`;
  },
};
