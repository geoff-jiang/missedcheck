// Lists the flaky tests of a Playwright JSON report in the job summary, and fails when a quarantine entry has expired.
// Usage: node flaky-report.mjs <quarantine.json> [<report.json>]
// A quarantine entry is { "test": "<file> > <describe> > <title>", "owner": "...", "expires": "YYYY-MM-DD" }.
// The file is relative to the config's testDir, as the summary shows it. A quarantined test still runs and its result still shows. Without a report only the expiry is checked.
// Exit: 0 fine, 1 an entry has expired, is incomplete or ends more than 30 days from now, 2 the list or the report could not be read.
import { appendFileSync, readFileSync } from "node:fs";

const [listFile, reportFile] = process.argv.slice(2);
const today = new Date().toISOString().slice(0, 10);
const cell = (text) => String(text ?? "").replace(/\u001b\[[\d;]*m/g, "").replace(/\s+/g, " ").replace(/[|`<]/g, "\\$&").slice(0, 160);
const lines = [];

// A day more than 30, because it is already tomorrow somewhere.
const furthest = new Date(Date.now() + 31 * 864e5).toISOString().slice(0, 10);
let entries;
try {
  entries = JSON.parse(readFileSync(listFile, "utf8"));
  if (!Array.isArray(entries)) throw new Error("it is not a list");
} catch (error) {
  console.error(`Cannot read the quarantine list ${listFile}: ${error.message}. An empty list is [].`);
  process.exit(2);
}
const state = (entry) => (!entry.owner || !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires ?? "") ? "incomplete" : entry.expires < today ? "expired" : entry.expires > furthest ? "more than 30 days long" : "ok");
const broken = entries.filter((entry) => state(entry) !== "ok");

if (reportFile) {
  let report;
  try {
    report = JSON.parse(readFileSync(reportFile, "utf8"));
  } catch (error) {
    console.error(`Cannot read the Playwright report ${reportFile}: ${error.message}`);
    process.exit(2);
  }
  const walk = (suite, titles = []) => [
    ...(suite.specs ?? []).flatMap((spec) => spec.tests.filter((test) => test.status === "flaky")
      .map((test) => ({ name: [spec.file, ...titles, spec.title].join(" > "), project: test.projectName, attempts: test.results.length, error: test.results.find((result) => result.error)?.error.message }))),
    ...(suite.suites ?? []).flatMap((inner) => walk(inner, [...titles, inner.title])),
  ];
  const flaky = report.suites.flatMap((suite) => walk(suite));
  lines.push(`## Flaky tests: ${flaky.length}`, "");
  if (flaky.length) {
    lines.push("| Test | Project | Attempts | Quarantine | First error |", "| --- | --- | --- | --- | --- |");
    for (const { name, project, attempts, error } of flaky) {
      const entry = entries.find(({ test }) => test === name);
      lines.push(`| ${cell(name)} | ${cell(project)} | ${attempts} | ${entry ? `${cell(entry.owner)} until ${cell(entry.expires)}` : "none"} | ${cell(error)} |`);
    }
    lines.push("");
  }
}

if (entries.length) {
  lines.push(`## Quarantine: ${entries.length}`, "");
  for (const entry of entries) lines.push(`- ${state(entry)}: ${cell(entry.test)}, owner ${cell(entry.owner) || "missing"}, expires ${cell(entry.expires) || "missing"}`);
  lines.push("");
}
for (const entry of broken) console.log(`::error::Quarantine entry for ${cell(entry.test)} is ${state(entry)}. Fix the test, or renew the entry with an owner and a new date.`);

const text = `${lines.join("\n")}\n`;
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else process.stdout.write(text);
process.exit(broken.length ? 1 : 0);
