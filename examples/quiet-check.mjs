// One command for every check, with short output. Usage: yarn check [test files...]
// Exit: 0 passed, 1 a check failed, 2 a check could not run.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";

const logs = "node_modules/.cache/check";
const files = process.argv.slice(2);
const steps = [
  ["lint", ["yarn", "lint", "--quiet"]],
  ["types", ["yarn", "tsc", "--noEmit", "--incremental", "false", "--pretty", "false"]],
  // Server tests need Postgres and Redis, so the full run leaves them to CI.
  ["tests", files.length ? ["yarn", "test", ...files] : ["yarn", "test", "--project", "app", "--project", "shared-*"]],
];
const minutes = Number(process.env.CHECK_TIMEOUT_MINUTES ?? 10);
mkdirSync(logs, { recursive: true });

const run = ([name, [cmd, ...args]]) =>
  new Promise((resolve) => {
    const log = `${logs}/${name}.log`;
    const out = createWriteStream(log);
    // Own process group, so a timeout also stops what yarn started.
    const child = spawn(cmd, args, { detached: true, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
    let broke;
    const timer = setTimeout(() => {
      broke = `no result after ${minutes} minutes`;
      process.kill(-child.pid, "SIGKILL");
    }, minutes * 60_000);
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on("error", (e) => (broke = e.message));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      out.end(() => resolve({ name, log, code, broke: broke ?? (signal ? `stopped by ${signal}` : code === 127 ? "command not found" : undefined) }));
    });
  });

let exit = 0;
for (const step of steps) {
  const r = await run(step);
  if (!r.broke && r.code === 0) continue;
  exit = Math.max(exit, r.broke ? 2 : 1);
  const lines = readFileSync(r.log, "utf8").split("\n").filter((l) => l.trim());
  // Short logs are shown whole: the useful line is often above the word "error".
  // Vitest lists names first and errors later, so start at the errors.
  const find = (re) => lines.findIndex((l) => re.test(l));
  const first = lines.length <= 15 ? 0 : Math.max(0, find(/^\s*FAIL\s/) >= 0 ? find(/^\s*FAIL\s/) : find(/error|fail/i));
  console.log(`${r.name} ${r.broke ? `could not run: ${r.broke}` : "failed"}`);
  console.log(lines.slice(first, first + 15).map((l) => `  ${l.slice(0, 200)}`).join("\n"));
  console.log(`  full log: ${r.log}\n`);
}
if (!exit) console.log(`passed: ${steps.map(([n]) => n).join(", ")}`);
process.exit(exit);
