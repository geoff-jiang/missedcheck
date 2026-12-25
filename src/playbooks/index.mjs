import banPattern from './ban-pattern.mjs';
import boundaries from './boundaries.mjs';
import checkBeforeFinishing from './check-before-finishing.mjs';
import checkInstructions from './check-instructions.mjs';
import dependencyWait from './dependency-wait.mjs';
import fixNeedsFailingTest from './fix-needs-failing-test.mjs';
import freezeOldProblems from './freeze-old-problems.mjs';
import guardOneWayDoors from './guard-one-way-doors.mjs';
import lintAndTypes from './lint-and-types.mjs';
import noNewAny from './no-new-any.mjs';
import oneCommandSetup from './one-command-setup.mjs';
import protectTheTests from './protect-the-tests.mjs';
import quietCheck from './quiet-check.mjs';
import requireChecks from './require-checks.mjs';
import reviewRules from './review-rules.mjs';
import runOneTest from './run-one-test.mjs';
import safeMigrations from './safe-migrations.mjs';
import showYourWork from './show-your-work.mjs';
import smallerPrs from './smaller-prs.mjs';
import stopHiddenFlakes from './stop-hidden-flakes.mjs';
import testsOnPullRequests from './tests-on-pull-requests.mjs';

// Every playbook default-exports this shape. `facts` is what readFacts returns in src/facts.mjs.
//   name, title, cost  what to call it, and what it takes and risks
//   after              names of playbooks that must stop applying before this one is suggested
//   detect(facts)      { applies: true, why: [sentence], key, fill } | { applies: false, because } | { unknown: because }
//                      The last two may carry a `fill` when a person or their agent can decide what files cannot. `suggest --only` then prints the steps.
//                      `key` names the evidence in a few stable words. `fill` is passed to steps, proof and undo.
//   steps(fill)        [string], one per step, written with this repository's own tools and paths
//   proof(fill), undo(fill)   string
// Text from the repository or GitHub goes through code() or plain() from src/markdown.mjs before it is printed.
// In the order they are suggested.
/** @type {{ name: string, title: string, cost: string, after: string[], detect: (facts: any) => any, steps: (fill: any) => string[], proof: (fill: any) => string, undo: (fill: any) => string }[]} */
export const playbooks = [testsOnPullRequests, requireChecks, lintAndTypes, checkInstructions, guardOneWayDoors, stopHiddenFlakes, protectTheTests, fixNeedsFailingTest, freezeOldProblems, banPattern, reviewRules, quietCheck, runOneTest, oneCommandSetup, showYourWork, boundaries, safeMigrations, dependencyWait, checkBeforeFinishing, noNewAny, smallerPrs];
