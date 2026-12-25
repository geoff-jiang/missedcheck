// Does a change add lint suppressions, or only remove them? For ESLint's eslint-suppressions.json and Oxlint's oxlint-suppressions.json.
// Usage: node suppressions-check.mjs <base> [file ...]   (<base> is where the PR branched from, such as origin/main)
//        <lint command> -f json | node suppressions-check.mjs --count   (warnings per rule)
// Without files it reads eslint-suppressions.json and oxlint-suppressions.json at the repository root. Other paths are relative to this folder.
// It compares the files on disk with the files at the merge base. A count that rose, a new rule or a new file entry fails. A file git sees as renamed keeps its counts.
// Exit: 0 nothing grew, 1 something grew, 2 could not check. Needs Git and Node (tested on 20, 22 and 26), and a clone with history (fetch-depth: 0).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, sep } from "node:path";

const show = (text) => String(text).replace(/[\u0000-\u001f\u007f]/g, "?");
const done = (code, text) => {
  console.log(`${["OK", "NOT OK", "COULD NOT CHECK"][code]}: ${text}`);
  process.exit(code);
};
// A crash of this script must never look like "something grew", which is exit 1.
process.on("uncaughtException", (error) => done(2, `the check itself failed: ${show(error.message.split("\n")[0])}`));
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

function parseReport(text) {
  try {
    return JSON.parse(text);
  } catch {
    // npm, pnpm and Yarn 1 print lines of their own before and after the report.
    const lines = text.split("\n");
    return JSON.parse(lines.slice(lines.findIndex((line) => /^[[{]/.test(line)), lines.findLastIndex((line) => /[\]}]\s*$/.test(line)) + 1).join("\n"));
  }
}

function count() {
  let report;
  try {
    report = parseReport(readFileSync(0, "utf8"));
  } catch {
    done(2, "the input is not a JSON report. Run the linter with -f json");
  }
  const counts = new Map();
  // ESLint: [{ messages: [{ ruleId, severity }] }], severity 1 is a warning. Oxlint: { diagnostics: [{ code, severity }] }.
  const warnings = Array.isArray(report) && report.every((file) => file && typeof file === "object")
    ? report.flatMap((file) => (file.messages ?? []).filter(({ severity }) => severity === 1).map(({ ruleId }) => ruleId ?? "(no rule)"))
    : Array.isArray(report?.diagnostics) ? report.diagnostics.filter(({ severity }) => severity === "warning").map(({ code }) => code ?? "(no rule)") : undefined;
  if (!warnings) done(2, "the input is not an ESLint or Oxlint report");
  for (const rule of warnings) counts.set(rule, (counts.get(rule) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [rule, number] of ranked.slice(0, 15)) console.log(`${String(number).padStart(6)}  ${show(rule)}`);
  const many = ranked.filter(([, number]) => number >= 50).length;
  console.log(many ? `\n${many} ${many === 1 ? "rule has" : "rules have"} 50 or more warnings.` : `\n${warnings.length} warnings, and no rule has 50 or more. Stop here.`);
}

// { file -> { rule -> count } } as Maps. Anything that is not that shape is refused, so a changed format is never read as "nothing grew".
function entries(text, label) {
  const bad = (why) => {
    throw new Error(`${label} ${why}`);
  };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    bad("is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) bad("is not an object of files");
  return new Map(Object.entries(value).map(([file, rules]) => {
    if (!rules || typeof rules !== "object" || Array.isArray(rules)) bad(`has no rules for ${show(file)}`);
    return [file, new Map(Object.entries(rules).map(([rule, entry]) => {
      if (!Number.isInteger(entry?.count) || entry.count < 0) bad(`has no count for ${show(file)} ${show(rule)}`);
      return [rule, entry.count];
    }))];
  }));
}
const total = (map) => [...map.values()].reduce((sum, rules) => sum + [...rules.values()].reduce((a, b) => a + b, 0), 0);

function renames(from) {
  const parts = git("diff", "--no-relative", "--name-status", "-M", "-z", "--diff-filter=R", from, "HEAD").split("\0");
  const moved = new Map();
  for (let at = 0; at + 2 < parts.length; at += 3) moved.set(parts[at + 2], parts[at + 1]);
  return moved;
}

function check(base, files) {
  if (!base || base.startsWith("-")) done(2, "usage: node suppressions-check.mjs <base> [file ...]");
  const top = git("rev-parse", "--show-toplevel").trim();
  const prefix = git("rev-parse", "--show-prefix").trim();
  const wanted = files.length
    ? files.map((file) => posix.normalize(prefix + file.split(sep).join("/")))
    : ["eslint-suppressions.json", "oxlint-suppressions.json"];
  const escaped = wanted.find((file) => file.startsWith("../"));
  if (escaped) done(2, `${show(escaped)} is outside this repository`);
  let from;
  try {
    from = git("merge-base", base, "HEAD").trim();
  } catch {
    done(2, `could not find where HEAD branched from ${show(base)}. In GitHub Actions, check out with fetch-depth: 0`);
  }

  const moved = renames(from);
  const problems = [];
  const summary = [];
  for (const file of wanted) {
    const onDisk = `${top}/${file}`;
    const before = git("ls-tree", "--full-tree", "-z", "--name-only", from, "--", file) ? git("show", `${from}:${file}`) : undefined;
    const after = existsSync(onDisk) ? readFileSync(onDisk, "utf8") : undefined;
    if (before === undefined && after === undefined) continue;
    if (after === undefined) {
      summary.push(`${show(file)} is gone`);
      continue;
    }
    const now = entries(after, show(file));
    if (before === undefined) {
      summary.push(`${show(file)} is new, with ${total(now)} suppressed (nothing on ${show(base)} to compare)`);
      continue;
    }
    const was = entries(before, `${show(file)} on ${show(base)}`);
    const folder = posix.dirname(file);
    const inFolder = (path) => (folder === "." ? path : path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : undefined);
    const full = (path) => (folder === "." ? path : `${folder}/${path}`);
    for (const [path, rules] of now) {
      const origin = moved.has(full(path)) ? inFolder(moved.get(full(path))) : path;
      const earlier = origin === undefined ? undefined : was.get(origin);
      for (const [rule, number] of rules) {
        const old = earlier?.get(rule);
        if (old === undefined) problems.push(`  ${show(file)}: ${show(path)} ${show(rule)} is new, ${number} suppressed${earlier ? "" : " in a file that had none"}`);
        else if (number > old) problems.push(`  ${show(file)}: ${show(path)} ${show(rule)} rose from ${old} to ${number}`);
      }
    }
    summary.push(`${show(file)}: ${total(was)} suppressed on ${show(base)}, ${total(now)} now`);
  }
  if (!summary.length) done(2, `no suppressions file was found: ${wanted.map(show).join(", ")}`);
  if (problems.length) {
    const more = problems.length > 20 ? [`  and ${problems.length - 20} more`] : [];
    done(1, `${problems.length} suppression${problems.length === 1 ? "" : "s"} grew or ${problems.length === 1 ? "is" : "are"} new:\n${[...problems.slice(0, 20), ...more].join("\n")}\nFix the code instead, and do not run the suppress command again. If a file was moved, commit the move first: git only matches a rename of a committed file that is at least half unchanged.`);
  }
  done(0, summary.join("; "));
}

const [first, ...rest] = process.argv.slice(2);
if (first === "--count") count();
else {
  try {
    check(first, rest);
  } catch (error) {
    done(2, show(error.message.split("\n")[0]));
  }
}
