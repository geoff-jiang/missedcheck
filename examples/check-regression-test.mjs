// Does a fix bring a test that fails without the fix?
// Usage: node check-regression-test.mjs <base>   (run in a clean checkout of the PR)
// Exit: 0 proven, 1 not proven, 2 could not check.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const done = (code, text) => {
  console.log(`${["PROVEN", "NOT PROVEN", "COULD NOT CHECK"][code]}: ${text}`);
  process.exit(code);
};
const isTest = (f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
const isTestSupport = (f) => /(^|\/)(__mocks__|__tests__|__snapshots__|fixtures|test)\//.test(f);
const isSource = (f) => /\.[cm]?[jt]sx?$/.test(f) && !isTest(f) && !isTestSupport(f) && !/(^|\/)migrations\//.test(f);

if (git("status", "--porcelain", "-uno")) done(2, "the working tree has uncommitted changes");
const base = git("merge-base", process.argv[2] ?? "origin/main", "HEAD");
const changed = git("diff", "--no-renames", "--name-status", base, "HEAD").split("\n").filter(Boolean)
  .map((l) => l.split("\t")).map(([status, file]) => ({ status, file }));
const source = changed.filter((c) => isSource(c.file));
const tests = changed.filter((c) => isTest(c.file) && c.status !== "D").map((c) => c.file);
if (!source.length) {
  console.log("NOT NEEDED: no source files changed");
  process.exit(0);
}
if (!tests.length) done(1, "this fix has no test. Add one that fails without the fix");

const dir = mkdtempSync(join(tmpdir(), "regression-"));
const run = (name) => {
  const out = join(dir, `${name}.json`);
  const r = spawnSync("node", ["node_modules/vitest/vitest.mjs", "run", ...tests, "--maxWorkers=3", "--reporter=json", `--outputFile=${out}`],
    { encoding: "utf8", timeout: Number(process.env.REGRESSION_TIMEOUT_MS ?? 240_000), maxBuffer: 1 << 28 });
  if (!existsSync(out)) return { broken: (r.stderr || r.stdout || "timed out").trim().split("\n")[0], results: [], suites: [] };
  const report = JSON.parse(readFileSync(out, "utf8"));
  return {
    results: report.testResults.flatMap((s) => s.assertionResults.map((t) => ({
      id: `${relative(process.cwd(), s.name)} > ${t.fullName}`, status: t.status, why: (t.failureMessages?.[0] ?? "").split("\n")[0] }))),
    suites: report.testResults.filter((s) => s.status === "failed" && !s.assertionResults.some((t) => t.status === "failed"))
      .map((s) => `${relative(process.cwd(), s.name)}: ${(s.message ?? "").split("\n")[0]}`),
  };
};

let withFix, without, again;
try {
  withFix = run("with");
  for (const { status, file } of source) {
    if (status === "A") rmSync(file);
    else git("checkout", base, "--", file);
  }
  if (!withFix.broken && !withFix.suites.length) without = run("without");
  // Data left by the first run, or a flaky test, can also fail the second. Put the fix back and see what still fails.
  if (without?.results.some((t) => t.status === "failed")) {
    git("reset", "--hard", "HEAD");
    again = run("again");
  }
} finally {
  git("reset", "--hard", "HEAD");
  rmSync(dir, { recursive: true, force: true });
}

if (withFix.broken || withFix.suites.length) done(2, `tests do not run with the fix: ${withFix.broken ?? withFix.suites[0]}`);
const red = withFix.results.filter((t) => t.status === "failed");
if (red.length) done(2, `tests fail even with the fix: ${red[0].id}: ${red[0].why}`);
if (without.broken) done(2, `tests did not start without the fix: ${without.broken}`);

const passed = new Set(withFix.results.filter((t) => t.status === "passed").map((t) => t.id));
const failed = without.results.filter((t) => t.status === "failed" && passed.has(t.id));
if (failed.length && (again.broken || again.suites.length)) done(2, `tests did not run a second time with the fix: ${again.broken ?? again.suites[0]}`);
const stable = new Set(again?.results.filter((t) => t.status === "passed").map((t) => t.id));
// A name the fix introduced says nothing about the bug, and thrown inside a callback it looks like a timeout,
// which Vitest's JSON report calls STACK_TRACE_ERROR.
// Any other failure counts, including a crash.
const unclear = (why) => /is not a (function|constructor)|is not defined|does not provide an export|No ".*" export|timed out in \d+ms|STACK_TRACE_ERROR/.test(why);
const real = failed.filter((t) => !unclear(t.why) && stable.has(t.id));
if (real.length) done(0, `${real.length} test(s) fail without the fix, for example "${real[0].id}": ${real[0].why}`);
const unstable = failed.find((t) => !stable.has(t.id));
if (unstable) done(2, `this test also fails when rerun with the fix, so it is flaky or depends on leftover data: ${unstable.id}`);
if (failed.length || without.suites.length) done(2, `the test needs code the fix added, or timed out: ${failed[0] ? failed[0].id + ": " + failed[0].why : without.suites[0]}`);
done(1, `every changed test also passes without the fix (${tests.join(", ")})`);
