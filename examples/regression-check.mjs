// Does a fix bring a test that fails without the fix?
// Usage: node regression-check.mjs <base>   (run in a clean checkout of the PR; <base> is where the PR branched from, such as origin/main)
// Exit: 0 proven, 1 not proven, 2 could not check.
// It runs the changed tests with the fix, puts the old source back and runs them again, and runs them a third time with the fix if one failed.
// Runs Vitest, Jest or node --test, each test from the package folder that lists its runner. NODE_OPTIONS reaches node --test.
// REGRESSION_TIMEOUT_MS: how long one run may take. PR_BODY: the pull request text, to read a "Regression check: none, because ..." line.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const waiver = /^\s*Regression check:\s*none,\s*because\s+(\S[^\r\n]*)/im.exec(process.env.PR_BODY ?? "")?.[1];
const done = (code, text) => {
  // A person decides whether this fix may go without a test, so "not proven" waits for them.
  if (code === 1 && waiver) [code, text] = [2, `the pull request says "Regression check: none, because ${waiver}". A person should read it. Without that line: ${text}`];
  console.log(`${["PROVEN", "NOT PROVEN", "COULD NOT CHECK"][code]}: ${text}`);
  process.exit(code);
};
// A crash of this script must never look like "not proven", which is exit 1.
process.on("uncaughtException", (error) => done(2, `the check itself failed: ${error.message.split("\n")[0]}`));
const isTest = (f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
const isTestSupport = (f) => /(^|\/)(__mocks__|__tests__|__snapshots__|fixtures|tests?|e2e)\//.test(f);
const isSource = (f) => /\.[cm]?[jt]sx?$/.test(f) && !isTest(f) && !isTestSupport(f) && !/(^|\/)migrations\//.test(f);

// Written next to the reports. node --test has no JSON report, so this one writes the shape Vitest and Jest write.
const reporter = String.raw`import { resolve } from "node:path";
const stderr = {};
export default async function* (source) {
  const files = {}, names = {};
  for await (const { type, data } of source) {
    if (type === "test:stderr") (stderr[resolve(data.file)] ??= []).push(data.message);
    if (type === "test:start") {
      names[data.file] = [...(names[data.file] ?? []).slice(0, data.nesting), data.name];
    }
    if (type !== "test:pass" && type !== "test:fail") continue;
    const file = (files[data.file] ??= { name: data.file, status: "passed", message: "", assertionResults: [] });
    const error = data.details?.error;
    if (type === "test:fail" && data.nesting === 0 && data.name === data.file.split(/[\\/]/).pop()) {
      // The file itself failed, so it did not load.
      const lines = (stderr[data.file] ?? []).join("").split("\n");
      Object.assign(file, { status: "failed", message: lines.find((line) => /Error/.test(line)) ?? error.message });
    } else if (data.details?.type !== "suite") {
      const status = type === "test:fail" ? "failed" : data.skip ? "skipped" : "passed";
      file.assertionResults.push({ fullName: names[data.file].join(" "), status, failureMessages: error ? [error.message] : [] });
    }
  }
  yield JSON.stringify({ testResults: Object.values(files) });
}`;

// Where a test runs: the nearest package.json at or above it that lists Vitest or Jest, else node --test in its own package.
function runnerFor(file) {
  let own;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = existsSync(join(dir, "package.json")) ? JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) : {};
    own ??= manifest.name ? dir : undefined;
    for (const name of ["vitest", "jest"]) if (name in { ...manifest.dependencies, ...manifest.devDependencies }) return { name, dir };
    if (dir === ".") return { name: "node", dir: own ?? "." };
  }
}

const first = (text) => (text ?? "").split("\n").map((l) => l.trim()).find((l) => l && !/Test suite failed to run/.test(l)) ?? "";

if (git("status", "--porcelain", "-uno")) done(2, "the working tree has uncommitted changes");
process.chdir(git("rev-parse", "--show-toplevel"));
const root = process.cwd();
const base = git("merge-base", process.argv[2] ?? "origin/main", "HEAD");
const parts = execFileSync("git", ["diff", "--no-renames", "--name-status", "-z", base, "HEAD"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0");
const changed = Array.from({ length: Math.floor(parts.length / 2) }, (_, i) => ({ status: parts[2 * i][0], file: parts[2 * i + 1] }));
const source = changed.filter((c) => isSource(c.file));
const tests = changed.filter((c) => isTest(c.file) && c.status !== "D").map((c) => c.file);
if (!source.length) {
  console.log("NOT NEEDED: no source files changed");
  process.exit(0);
}
if (!tests.length) done(1, "this fix has no test. Add one that fails without the fix");
// Putting a deleted file back would overwrite a file that is not in Git.
const inTheWay = source.find((c) => c.status === "D" && existsSync(c.file));
if (inTheWay) done(2, `${inTheWay.file} exists but is not in Git, and putting the old code back would overwrite it`);

const dir = mkdtempSync(join(tmpdir(), "regression-"));
writeFileSync(join(dir, "reporter.mjs"), reporter);
const groups = new Map();
for (const file of tests) {
  const { name, dir: where } = runnerFor(file);
  const group = groups.get(`${name} ${where}`) ?? { name, where, files: [] };
  groups.set(`${name} ${where}`, group);
  group.files.push(relative(where, file));
}

let running;
const timeout = Number(process.env.REGRESSION_TIMEOUT_MS ?? 240_000);
const workers = process.env.REGRESSION_WORKERS ?? 3;
const run = ({ name, where, files }, out) => new Promise((resolve) => {
  const bin = (pkg) => {
    const folder = dirname(createRequire(join(root, where, "x.js")).resolve(`${pkg}/package.json`));
    const { bin: path } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    return join(folder, typeof path === "string" ? path : path[pkg]);
  };
  const commands = {
    vitest: () => [bin("vitest"), "run", ...files, `--maxWorkers=${workers}`, "--reporter=json", `--outputFile=${out}`],
    jest: () => [bin("jest"), "--runTestsByPath", ...files, `--maxWorkers=${workers}`, "--json", `--outputFile=${out}`],
    node: () => ["--test", `--test-concurrency=${workers}`, `--test-reporter=${join(dir, "reporter.mjs")}`, `--test-reporter-destination=${out}`, ...files],
  };
  let args;
  try {
    args = commands[name]();
  } catch (error) {
    return resolve(`could not find ${name} from ${where}: ${error.message.split("\n")[0]}`);
  }
  // Its own process group, so a timeout or Ctrl-C also stops what the runner started.
  running = spawn(process.execPath, args, { cwd: join(root, where), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  let late = false;
  const read = (chunk) => (text = (text + chunk).slice(-(1 << 16)));
  running.stdout.on("data", read);
  running.stderr.on("data", read);
  const timer = setTimeout(() => { late = true; stop(); }, timeout);
  running.on("error", (error) => resolve(error.message));
  running.on("close", () => {
    clearTimeout(timer);
    resolve(late ? "timed out" : existsSync(out) ? undefined : text.trim().split("\n")[0] || "no report was written");
  });
});
const stop = () => {
  try { process.kill(-running.pid, "SIGKILL"); } catch {}
};

let count = 0;
const runAll = async () => {
  const all = { results: [], suites: [] };
  for (const group of groups.values()) {
    const out = join(dir, `${count++}.json`);
    const broken = await run(group, out);
    if (broken) return { ...all, broken };
    const report = JSON.parse(readFileSync(out, "utf8"));
    const name = (s) => relative(root, s.name);
    // Vitest takes a name as a filter, so it can also run other files whose path contains it.
    report.testResults = report.testResults.filter((s) => tests.includes(name(s)));
    all.results.push(...report.testResults.flatMap((s) => s.assertionResults.map((t) => ({ id: `${name(s)} > ${t.fullName}`, status: t.status, why: first(t.failureMessages?.[0]) }))));
    all.suites.push(...report.testResults.filter((s) => s.status === "failed" && !s.assertionResults.some((t) => t.status === "failed")).map((s) => `${name(s)}: ${first(s.message)}`));
  }
  return all;
};

// Always put the code back. Nothing here removes a file Git does not know, and the check above refused to start on changes.
const restore = () => {
  git("reset", "--hard", "HEAD");
  rmSync(dir, { recursive: true, force: true });
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    stop();
    restore();
    console.log(`COULD NOT CHECK: stopped by ${signal}. The checkout is as it was.`);
    process.exit(2);
  });
}

let withFix, without, again;
try {
  withFix = await runAll();
  for (const { status, file } of source) {
    if (status === "A") rmSync(file);
    else git("checkout", base, "--", file);
  }
  if (!withFix.broken && !withFix.suites.length) without = await runAll();
  // Data left by the first run, or a flaky test, can also fail the second. Put the fix back and see what still fails.
  if (without?.results.some((t) => t.status === "failed")) {
    git("reset", "--hard", "HEAD");
    again = await runAll();
  }
} catch (error) {
  restore();
  done(2, `the check itself failed: ${error.message.split("\n")[0]}`);
}
restore();

if (withFix.broken || withFix.suites.length) done(2, `tests do not run with the fix: ${withFix.broken ?? withFix.suites[0]}`);
const red = withFix.results.filter((t) => t.status === "failed");
if (red.length) done(2, `tests fail even with the fix: ${red[0].id}: ${red[0].why}`);
const passed = new Set(withFix.results.filter((t) => t.status === "passed").map((t) => t.id));
if (!passed.size) done(2, "no test ran with the fix");
if (without.broken) done(2, `tests did not start without the fix: ${without.broken}`);

const failed = without.results.filter((t) => t.status === "failed" && passed.has(t.id));
if (failed.length && (again.broken || again.suites.length)) done(2, `tests did not run a second time with the fix: ${again.broken ?? again.suites[0]}`);
const stable = new Set(again?.results.filter((t) => t.status === "passed").map((t) => t.id));
// A name the fix introduced says nothing about the bug, and thrown inside a callback it looks like a timeout,
// which Vitest's JSON report calls STACK_TRACE_ERROR.
// Any other failure counts, including a crash.
const unclear = (why) => /is not a (function|constructor)|is not defined|does not provide an export|No ".*" export|timed out (in|after) \d+ ?ms|Exceeded timeout of \d+ ?ms|STACK_TRACE_ERROR/.test(why);
const real = failed.filter((t) => !unclear(t.why) && stable.has(t.id));
if (real.length) done(0, `${real.length} test(s) fail without the fix, for example "${real[0].id}": ${real[0].why}`);
const unstable = failed.find((t) => !stable.has(t.id));
if (unstable) done(2, `this test also fails when rerun with the fix, so it is flaky or depends on leftover data: ${unstable.id}`);
if (failed.length || without.suites.length) done(2, `the test needs code the fix added, or timed out: ${failed[0] ? failed[0].id + ": " + failed[0].why : without.suites[0]}`);
done(1, `every changed test also passes without the fix (${tests.join(", ")})`);
