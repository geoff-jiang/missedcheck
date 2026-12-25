// One command for every check, with short output. Usage: node scripts/check.mjs [test files...]
// Exit: 0 passed, 1 a check failed, 2 a check could not run.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";

// The only part to edit: one [name, command] per check, in the order they run.
// Only list checks that pass on the default branch. A check that is always red teaches agents to ignore the result.
const files = process.argv.slice(2);
const steps = [
  ["lint", ["npm", "run", "lint"]],
  ["types", ["npm", "run", "typecheck"]],
  // Tests that need a database or another service belong in CI, not in this run.
  ["tests", files.length ? ["npm", "test", "--", ...files] : ["npm", "test"]],
];
// Must be git-ignored. Check with: git check-ignore -v <logs>/x.log
const logs = "node_modules/.cache/check";
const minutes = Number(process.env.CHECK_TIMEOUT_MINUTES ?? 10);

mkdirSync(logs, { recursive: true });
let running;
const stop = () => {
  try {
    process.kill(-running.pid, "SIGKILL");
  } catch {}
};
// An agent that gives up on this script must not leave the checks running.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (running) stop();
    process.exit(2);
  });
}

/** @param {any} step */
const run = ([name, [cmd, ...args]]) =>
  new Promise((resolve) => {
    const log = `${logs}/${name}.log`;
    const out = createWriteStream(log);
    // Own process group, so a timeout also stops what the command started.
    const child = (running = spawn(cmd, args, { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } }));
    let broke;
    const timer = setTimeout(() => {
      broke = `no result after ${minutes} minutes`;
      stop();
      child.stdout.destroy();
      child.stderr.destroy();
    }, minutes * 60_000);
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on("error", (e) => (broke = e.message));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      out.end(() => resolve({ name, log, code, broke: broke ?? (signal ? `stopped by ${signal}` : code === 127 ? "command not found" : undefined) }));
    });
  });

// A short log is shown whole, because the useful line is often above the word "error". A long one starts at the first error message,
// not at a list of failed names. A line of a file's report is indented, so back up to the file name above it.
function excerpt(lines) {
  if (lines.length <= 15) return lines;
  const find = (re) => lines.findIndex((l) => re.test(l) && !/\b0 errors?\b/i.test(l));
  let first = find(/^\s*FAIL\s/);
  if (first < 0) {
    first = Math.max(0, find(/error|fail|✖|✗|^not ok/i));
    const above = lines.findLastIndex((l, i) => i < first && i >= first - 5 && !/^\s/.test(l));
    if (/^\s/.test(lines[first]) && above >= 0) first = above;
  }
  return lines.slice(first, first + 15);
}

let exit = 0;
for (const step of steps) {
  const r = await run(step);
  if (!r.broke && r.code === 0) continue;
  exit = Math.max(exit, r.broke ? 2 : 1);
  const lines = readFileSync(r.log, "utf8").split("\n").filter((l) => l.trim());
  console.log(`${r.name} ${r.broke ? `could not run: ${r.broke}` : "failed"}`);
  if (lines.length) console.log(excerpt(lines).map((l) => `  ${l.slice(0, 200)}`).join("\n"));
  console.log(`  full log: ${r.log}\n`);
}
if (!exit) console.log(`passed: ${steps.map(([n]) => n).join(", ")}`);
process.exit(exit);
