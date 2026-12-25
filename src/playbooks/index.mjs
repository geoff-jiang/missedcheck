import checkInstructions from './check-instructions.mjs';
import fixNeedsFailingTest from './fix-needs-failing-test.mjs';
import guardOneWayDoors from './guard-one-way-doors.mjs';
import oneCommandSetup from './one-command-setup.mjs';
import quietCheck from './quiet-check.mjs';
import requireChecks from './require-checks.mjs';
import safeMigrations from './safe-migrations.mjs';
import showYourWork from './show-your-work.mjs';
import stopHiddenFlakes from './stop-hidden-flakes.mjs';

// Every playbook default-exports this shape. `facts` is what readFacts returns in src/facts.mjs.
//   name, title, cost  what to call it, and what it takes and risks
//   after              names of playbooks that must stop applying before this one is suggested
//   detect(facts)      { applies: true, why: [sentence], key, fill } | { applies: false, because } | { unknown: because }
//                      `key` names the evidence in a few stable words. `fill` is passed to steps, proof and undo.
//   steps(fill)        [string], one per step, written with this repository's own tools and paths
//   proof(fill), undo(fill)   string
// Text from the repository or GitHub goes through code() or plain() from src/markdown.mjs before it is printed.
// In the order they are suggested.
export const playbooks = [requireChecks, checkInstructions, guardOneWayDoors, stopHiddenFlakes, fixNeedsFailingTest, quietCheck, oneCommandSetup, showYourWork, safeMigrations];
