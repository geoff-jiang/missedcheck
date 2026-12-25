import checkInstructions from './check-instructions.mjs';
import fixNeedsFailingTest from './fix-needs-failing-test.mjs';
import guardOneWayDoors from './guard-one-way-doors.mjs';
import oneCommandSetup from './one-command-setup.mjs';
import quietCheck from './quiet-check.mjs';
import requireChecks from './require-checks.mjs';
import safeMigrations from './safe-migrations.mjs';
import showYourWork from './show-your-work.mjs';
import stopHiddenFlakes from './stop-hidden-flakes.mjs';

// In the order they are suggested.
export const playbooks = [requireChecks, checkInstructions, guardOneWayDoors, stopHiddenFlakes, fixNeedsFailingTest, quietCheck, oneCommandSetup, showYourWork, safeMigrations];
