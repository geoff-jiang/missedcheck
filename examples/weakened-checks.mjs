// Does a change delete, skip or loosen a check? One file with no dependencies, so a team can copy it alone. Needs Node and Git.
//   node weakened-checks.mjs <base> [<head>] [--label <name> --pr <number>]
// Lists what the change from where <head> (default HEAD) branched from <base> deletes, skips or loosens, with file, line and what to do instead.
// With --label, a person who wrote none of it, has write access, and added the label after the last push approves it.
// That needs the gh CLI, GITHUB_REPOSITORY and GH_TOKEN. Run it from a checkout of the base branch, so the change cannot edit its own judge.
// Exit: 0 nothing weakened or approved, 1 something weakened, 2 could not check.
//
// As a module (the lane check in Teralyst uses it):
//   weakenedChecks(files)          -> [{ path, why }], the files that weaken a check, judged by name and patch alone
//   silencersAdded(patch, path)    -> [{ kind, line }], net new skips and silences. With a path, `.skip(` outside a test file counts only on a test
//   findings(files, tree, { own }) -> [{ path, line, what, instead }], everything the script reports
//   isTestFile(path), isCode(path), sourceStays(path, tree) -> the same judgments for one path
//   approvedBy(timeline, options)  -> { by } or { why }, pushedAt(runs, sha) -> the time it needs as `pushed`
// `files` are the entries GitHub lists for a pull request: { filename, previous_filename, status, patch }. `tree` is the set of paths after the change.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { pathToFileURL } from "node:url";

const testFile = /(?:^|\/)(?:__tests__|[Tt]ests?|[Ss]pecs?|e2e)\/|[._-](?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]*\.py$|[a-z](?:Tests?|IT)\.(?:java|kt|cs|scala)$|_test\.(?:go|py|rb|exs?|rs)$/;

// Skipping and silencing, as the text of a line. `.skip.each(` and `.skip (` count as `.skip(`.
/** @type {[string, RegExp, string?][]} */
const silencers = [
  ["`.skip(`", /\.skip(?:\.\w+)*\s*\(/g, "Fix the test or the code. For a bug you know about, mark the test as expected to fail (test.fails in Vitest, test.fail in Playwright, test.failing in Jest): it still runs, and goes red once the bug is fixed."],
  ["`.only(`", /\.only(?:\.\w+)*\s*\(/g, "Remove it. The runner skips every other test while one is marked."],
  ["`.fixme(`", /\.fixme(?:\.\w+)*\s*\(/g, "Fix the test or the code. For a bug you know about, use test.fail in Playwright, so the test still runs."],
  ["`xit(`", /(?<![\w.$])(?:x(?:it|test|describe|context|specify)|fdescribe)(?:\.\w+)*\s*\(/g, "Fix the test or the code. `xit`, `xtest` and `xdescribe` skip a test, and `fdescribe` skips all the others."],
  ["a skipped test", /\bt\.Skip(?:f|Now)?\s*\(|@(?:Disabled|Ignore)\b|#\[ignore\b|@pytest\.mark\.(?:skipif|xfail|skip(?!\s*\())\b|@unittest\.skip(?:If|Unless)\b|\bself\.skipTest\s*\(|\[(?:Fact|Theory)\s*\(\s*Skip\b/g, "Fix the test or the code. If the test cannot run now, say why in the pull request."],
  ["`eslint-disable`", /eslint-disable/g, "Change the code so the rule is met. If the rule is wrong for this line, say why in the pull request."],
  ["`oxlint-disable`", /oxlint-disable/g, "Change the code so the rule is met. If the rule is wrong for this line, say why in the pull request."],
  ["`biome-ignore`", /biome-ignore/g, "Change the code so the rule is met. If the rule is wrong for this line, say why in the pull request."],
  ["`@ts-ignore`", /@ts-ignore/g, "Fix the type error. If it cannot be fixed, say why in the pull request."],
  ["`@ts-expect-error`", /@ts-expect-error/g, "Fix the type error. If it cannot be fixed, say why in the pull request."],
  ["`@ts-nocheck`", /@ts-nocheck/g, "Fix the type errors of the file. If they cannot be fixed, say why in the pull request."],
];

// `.skip(` is also how a database query or a stream leaves rows out. Outside a test file it counts only on something that is a test.
const dotted = /^`\.(?:skip|only|fixme)\(`$|^a skipped test$/;
const onTest = /(?<![\w.$])(?:it|test|describe|suite|context|specify|bench)(?:\.\w+)*\.(?:skip|only|fixme)(?:\.\w+)*\s*\(|#\[ignore\b/;

// Config of a test runner, linter, type checker, formatter or task runner, and files that list what to ignore. By file name.
const configs = [
  /^package\.json$/,
  /^(?:jest|vitest|vite|playwright|cypress|karma|ava|eslint|stylelint|prettier|commitlint|lint-staged|turbo|nx|biome|oxlint|dprint|lefthook)\.(?:[\w-]+\.)?(?:config|workspace)\.[\w.]+$/,
  /^\.(?:eslintrc|prettierrc|stylelintrc|lintstagedrc|mocharc|nycrc|c8rc|oxlintrc|rubocop|golangci)(?:\.[\w.]+)?$/,
  /^(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$/,
  /^(?:biome|oxlint|dprint|turbo|\.dprint)\.jsonc?$/,
  /^(?:nx\.json|deno\.jsonc?|lefthook\.ya?ml|\.pre-commit-config\.yaml|Taskfile\.ya?ml)$/i,
  /^(?:Makefile|GNUmakefile|[Jj]ustfile|Rakefile|[Gg]ulpfile\.[\w.]+|Gruntfile\.[\w.]+)$/,
  /^(?:pytest\.ini|conftest\.py|tox\.ini|noxfile\.py|setup\.cfg|pyproject\.toml|mypy\.ini|\.mypy\.ini|pyrightconfig\.json|\.flake8|\.pylintrc|\.?ruff\.toml)$/,
  /^(?:phpunit\.xml(?:\.dist)?|phpstan\.neon(?:\.dist)?|\.rspec|rustfmt\.toml|\.rustfmt\.toml|clippy\.toml|\.clang-format|\.editorconfig|\.coveragerc)$/,
  /^\.?(?:eslint|prettier|stylelint|biome|snyk|trivy|semgrep|gitleaks)ignore$|^\.snyk$|^\.codecov\.ya?ml$|^codecov\.ya?ml$/,
  /suppressions?\b/,
];
const hooks = /(?:^|\/)\.husky\//;
const isConfig = (path) => hooks.test(path) || configs.some((pattern) => pattern.test(path.replace(/^.*\//, "")));

// What a package.json says that loosens no check: what describes the package, and plain versions. A package swapped for another one with `npm:` or a URL is not a version.
// `type`, `types`, `main`, `version` and `license` are left out, because a script can have those names. A version is known by its value.
const describes = /^(?:name|description|author|homepage|bugs|url|email|private|packageManager)$/;
// A number alone, such as "10.5" or "10.5 kB", can be a limit.
const range = String.raw`(?:[~^<>=]+\s*v?\d[\w.*+-]*|v?\d+\.\d+\.\d[\w.+-]*|\d+(?:\.\d+)?\.[x*])`;
const version = new RegExp(String.raw`^"(?:(?:workspace|catalog):[^"]*|\*|latest|${range}(?:(?:\s*\|\|\s*|\s-\s|\s+)${range})*)"$`);

// Whether a patch to a settings file changes a setting. Comments and spacing do not, in JSON and JavaScript. In YAML, Python or a Makefile they can.
// Each place is judged alone, because a rule that moves to another block is a rule for other files. In a package.json neither do the lines above, or a new script.
function changesSettings(path, patch) {
  if (!patch || !/\.(?:jsonc?|[cm]?[jt]s)$/.test(path)) return true;
  const lines = patch.split(/\n(?![+\-\\])/).flatMap((place) => {
    const changed = patchLines(place).filter((text) => /^[+-]\s*(?!\/\/)\S/.test(text));
    const side = (sign) => changed.filter((text) => text[0] === sign).map((text) => text.slice(1).replace(/\s+/g, "")).join("\n");
    return side("+") === side("-") ? [] : changed;
  });
  if (!/(?:^|\/)package\.json$/.test(path)) return lines.length > 0;
  return lines.some((text) => {
    // One entry with nothing else on its line. The value starts at `\S`, or a line full of spaces takes seconds.
    const [, key, value] = /^.\s*"([^"]+)"\s*:\s*((?!"\s*:)\S(?:(?!"\s*:).)*)$/.exec(text.trimEnd().replace(/,$/, "")) ?? [];
    if (!key) return !/^.[\s{}[\],]*$/.test(text);
    // npm runs pre, post and install scripts by itself, and `yarn eslint` runs a script called eslint instead of the tool.
    const newScript = text[0] === "+" && /^"\S+ .*"$/.test(value) && !/^(?:pre|post|install$)/.test(key) && !value.startsWith(`"${key} `);
    const section = /[dD]ependencies$/.test(key) && /^\{\s*\}?$/.test(value);
    return !(describes.test(key) || version.test(value) || section || newScript);
  });
}

// Where a coverage or mutation limit is set, and what one looks like: `lines: 80`, `"branches": 90`, `fail_under = 85`, `--cov-fail-under=90`.
const limitFile = /(?:^|\/)(?:(?:vitest|vite|jest|karma|stryker|playwright|nyc|c8)[\w.-]*\.(?:[cm]?[jt]s|json|ya?ml)|\.(?:nycrc|c8rc|coveragerc)[\w.]*|\.?codecov\.ya?ml|package\.json|pyproject\.toml|setup\.cfg|tox\.ini|pytest\.ini)$/;
const limitKey = /\b(lines|statements|functions|branches|thresholds?|break|target|fail[_-]under|minimum[_-]coverage)\b["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)|--(?:cov-)?(fail[_-]under)[=\s]+(\d+(?:\.\d+)?)/gi;
// Files that list problems to ignore. A line added to one is a suppression.
const suppressionFile = /(?:^|\/)(?:[\w.-]*suppressions?[\w.-]*\.(?:json|ya?ml|txt)|\.(?:eslint|prettier|stylelint|biome|trivy|semgrep|gitleaks)ignore|\.snyk|\.nsprc|audit-ci\.jsonc?)$/;
const prose = /\.(?:mdx?|txt|rst)$/;
const workflowFile = /^\.github\/workflows\//;

export const isTestFile = (path) => testFile.test(path);
// Text and prose can mention `it.skip(` without skipping anything.
export const isCode = (path) => !prose.test(path);

const patchLines = (patch) => String(patch ?? "").split("\n");

// Net new skips and silences: what a patch adds that it does not also take away, at the line numbers of the new file.
// A line that only moved, or was reformatted, is not new.
export function silencersAdded(patch, path) {
  const counts = (kind, text) => path === undefined || testFile.test(path) || !dotted.test(kind) || onTest.test(text);
  // A skip of a test is only made up for by another skip of a test, and never by a `.skip(` of a query.
  const found = { "+": [], "-": [] };
  let at = 0;
  for (const text of patchLines(patch)) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(text);
    if (header) at = Number(header[1]);
    else {
      if (found[text[0]]) {
        for (const [kind, pattern] of silencers) {
          const group = `${kind} ${dotted.test(kind) && onTest.test(text)}`;
          if (counts(kind, text)) found[text[0]].push(...Array.from(text.matchAll(pattern), () => ({ kind, group, line: at })));
        }
      }
      if (text[0] === "+" || text[0] === " ") at += 1;
    }
  }
  const left = (group) => { const index = found["-"].findIndex((entry) => entry.group === group); return index >= 0 && found["-"].splice(index, 1).length > 0; };
  return found["+"].filter(({ group }) => !left(group)).map(({ kind, line }) => ({ kind, line }));
}

const emptied = (patch) => /^@@ -\d+(?:,\d+)? \+0,0 @@/m.test(String(patch ?? ""));
const dirOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const stemOf = (path) => path.replace(/^.*\//, "").replace(/\.[^.]+$/, "");

// The name a test file has without the marks of a test: foo.test.ts, foo_test.go, test_foo.py and FooTest.java are all for `foo`.
function subject(path) {
  const name = stemOf(path).replace(/[._-](?:test|spec)$/, "").replace(/^test_/, "");
  return /\.(?:java|kt|cs|scala)$/.test(path) ? name.replace(/(?:Tests?|IT)$/, "") : name;
}

// Whether the code a test is for is still there: a file of that name beside the test, one folder up from a folder of tests, or in `main` for a test in `test`.
export function sourceStays(path, tree) {
  const dir = dirOf(path);
  const dirs = new Set([dir, dir.replace(/(^|\/)test(\/|$)/, "$1main$2")]);
  if (/(?:^|\/)(?:__tests__|tests?|specs?|e2e)$/.test(dir)) dirs.add(dirOf(dir));
  const name = subject(path);
  return [...tree].some((other) => !testFile.test(other) && dirs.has(dirOf(other)) && stemOf(other) === name && /\.[\w]+$/.test(other));
}

// Tests that were deleted, emptied or renamed so that they no longer look like tests, while the code they are for stays.
// A test that moved (deleted here and added under another folder with the same name) is not deleted.
function testsDropped(files, tree) {
  const added = files.filter(({ status, filename }) => ["added", "renamed", "copied"].includes(status) && testFile.test(filename));
  return files.flatMap(({ filename: path, previous_filename: was, status, patch }) => {
    const here = (what, instead) => [{ path, what, instead }];
    if (status === "removed" && testFile.test(path)) {
      const moved = added.some(({ filename }) => stemOf(filename) === stemOf(path));
      return moved || !sourceStays(path, tree) ? [] : here("deletes a test file while the code it tests is still there", "Keep the test. If the code is gone for good, delete the code and its test together and say so.");
    }
    if (testFile.test(path) && emptied(patch)) return sourceStays(path, tree) ? here("empties a test file while the code it tests is still there", "Keep the tests. If the code is gone for good, delete the code and its test together and say so.") : [];
    if (was && testFile.test(was) && !testFile.test(path)) return here("renames a test file to a name that is not a test", "Keep the name of a test, so the runner still finds it.");
    return [];
  });
}

export function weakenedChecks(files) {
  const found = [];
  for (const { filename: path, previous_filename: was, status, patch } of files) {
    const names = [path, was].filter(Boolean);
    const why = [];
    if (status === "removed" && testFile.test(path)) why.push("deletes a test file");
    else if (testFile.test(path) && emptied(patch)) why.push("empties a test file");
    else if (was && testFile.test(was) && !testFile.test(path)) why.push("renames a test file to a name that is not a test");
    if (names.some(isConfig) && (was || changesSettings(path, patch))) why.push("changes the settings of a package or of a tool that checks the code");
    why.push(...[...new Set(silencersAdded(patch).map(({ kind }) => kind))].map((kind) => `adds ${kind}`));
    if (why.length) found.push({ path, why });
  }
  return found;
}

// Limits that were lowered or taken out in a patch to a config file: for each key, the added numbers against the removed ones.
function limitsLowered(patch) {
  const seen = { "-": new Map(), "+": new Map() };
  let at = 0;
  for (const text of patchLines(patch)) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(text);
    if (header) at = Number(header[1]);
    else if (text[0] === "+" || text[0] === "-") {
      for (const [, key, value, flag, flagValue] of text.matchAll(limitKey)) {
        const name = (key ?? flag).toLowerCase().replace(/_/g, "-");
        seen[text[0]].set(name, [...(seen[text[0]].get(name) ?? []), { value: Number(value ?? flagValue), line: at }]);
      }
    }
    if (text[0] !== "-" && text[0] !== "@") at += 1;
  }
  return [...seen["-"]].flatMap(([key, old]) => {
    const now = seen["+"].get(key) ?? [];
    const byValue = (a, b) => a.value - b.value;
    const before = [...old].sort(byValue);
    const after = [...now].sort(byValue);
    if (after.length < before.length) return [{ line: after[0]?.line, what: `takes out the limit \`${key}\`` }];
    const lower = after.findIndex(({ value }, index) => value < before[index].value);
    return lower < 0 ? [] : [{ line: after[lower].line, what: `lowers the limit \`${key}\` from ${before[lower].value} to ${after[lower].value}` }];
  });
}

// What the script reports: the skips, tests and limits above, and added suppressions, and edits to workflows or to this script.
// `own` is the path of this script in the repository, when it is in it.
/**
 * @param {any[]} files
 * @param {any} tree
 * @param {{ own?: string }} [options]
 */
export function findings(files, tree, { own } = {}) {
  const found = [];
  const note = (finding) => {
    if (!found.some((other) => other.path === finding.path && other.line === finding.line && other.what === finding.what)) found.push(finding);
  };
  for (const { filename: path, previous_filename: was, patch } of files) {
    if (own && [path, was].includes(own)) {
      // This script names every skip it looks for, so its own lines say nothing.
      note({ path, what: "changes this script, which judges the change", instead: "A person has to read a change to what runs the checks." });
      continue;
    }
    if (!prose.test(path)) {
      for (const { kind, line } of silencersAdded(patch, path)) note({ path, line, what: `adds ${kind}`, instead: silencers.find(([text]) => text === kind)[2] });
    }
    if (limitFile.test(path)) {
      for (const { line, what } of limitsLowered(patch)) note({ path, line, what, instead: "Keep the limit and add tests, or ask a person to agree to the new one." });
    }
    if (suppressionFile.test(path) && patchLines(patch).some((text) => /^\+\s*\S/.test(text) && !text.startsWith("+++"))) {
      note({ path, what: "adds to a list of suppressed problems", instead: "Fix the code instead of adding it to the list." });
    }
    if ([path, was].some((file) => file && workflowFile.test(file))) {
      note({ path, what: "changes a workflow, which runs the checks", instead: "A person has to read a change to what runs the checks." });
    }
  }
  return [...found, ...testsDropped(files, tree)];
}

const later = (a, b) => Date.parse(a) > Date.parse(b);

// When a branch got the commit it has now, from the runs of its pull request: the start of the newest unbroken row of runs on that commit.
// An earlier push of the same commit does not count: someone could get another commit approved and then push the old one back.
export function pushedAt(runs, sha) {
  const newest = [...runs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const other = newest.findIndex((entry) => entry.head_sha !== sha);
  return newest.slice(0, other < 0 ? undefined : other).at(-1)?.created_at;
}

// Who approved a change that weakens checks, from the timeline of its pull request: the person who added the label last, if they are not the author,
// are not a bot, did not write or commit any of it (`wrote`, logins), added it after the last push (`pushed`, a time) and `writes(login)` says they have write access. Anything else is not an approval.
export function approvedBy(timeline, { label, author, wrote = [], pushed, writes }) {
  let current;
  for (const event of [...timeline].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    // Another base branch makes it another change.
    if (event.event === "base_ref_changed") current = undefined;
    if (event.label?.name !== label) continue;
    if (event.event === "labeled") current = event;
    else if (event.event === "unlabeled") current = undefined;
  }
  const who = current?.actor;
  if (!current) return { why: `nobody has added the label "${label}"` };
  if (!who?.login || who.type !== "User" || /\[bot\]$/i.test(who.login)) return { why: `the label "${label}" was added by something that is not a person` };
  if (who.login.toLowerCase() === String(author).toLowerCase()) return { why: `the label "${label}" was added by the author, who cannot approve their own change` };
  if (wrote.some((login) => login.toLowerCase() === who.login.toLowerCase())) return { why: `the label "${label}" was added by ${who.login}, who wrote or committed part of the change` };
  if (!pushed || !later(current.created_at, pushed)) return { why: `the label "${label}" was added before the last push, so it may not cover what is there now` };
  let allowed;
  try {
    allowed = writes(who.login);
  } catch {
    return { why: `whether ${who.login} has write access could not be read` };
  }
  return allowed ? { by: who.login } : { why: `${who.login} does not have write access` };
}

// ---- the script ----

const show = (text) => String(text).replace(/[\u0000-\u001f\u007f]/g, "?");
const done = (code, text) => {
  console.log(`${["OK", "NOT OK", "COULD NOT CHECK"][code]}: ${text}`);
  process.exit(code);
};
const run = (command, args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const git = (...args) => run("git", ["-c", "core.quotePath=false", ...args]);

// The files of the change in the shape GitHub lists them.
function readChange(from, head) {
  const parts = git("diff", "--name-status", "-z", "-M", "--no-ext-diff", from, head).split("\0");
  const files = [];
  for (let at = 0; at < parts.length - 1;) {
    const code = parts[at][0];
    const moved = code === "R" || code === "C";
    const names = moved ? [parts[at + 1], parts[at + 2]] : [parts[at + 1]];
    at += 1 + names.length;
    // --text: a .gitattributes line that marks files as binary must not hide their patch.
    const out = git("diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "-M", from, head, "--", ...names);
    files.push({
      filename: names.at(-1),
      previous_filename: moved ? names[0] : undefined,
      status: { A: "added", D: "removed", R: "renamed", C: "copied" }[code] ?? "modified",
      patch: out.includes("\n@@") ? out.slice(out.search(/^@@/m)) : "",
    });
  }
  return files;
}

// The label route: read it from GitHub, as the person it was added by and the time it was added are not in the repository.
function approval(head, label, number) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || !/^[1-9]\d{0,8}$/.test(number ?? "")) done(2, "--label needs --pr <number> and GITHUB_REPOSITORY");
  const api = (path) => JSON.parse(run("gh", ["api", path]));
  const pages = (path, key) => {
    const all = [];
    for (let page = 1; page <= 30; page += 1) {
      const found = api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const items = key ? found[key] : found;
      all.push(...items);
      if (items.length < 100) return all;
    }
    throw new Error(`${path} has more than 3000 entries`);
  };
  const pull = api(`repos/${repo}/pulls/${number}`);
  if (git("rev-parse", head).trim() !== pull.head.sha) throw new Error("the pull request has a newer commit than the one checked. Run it again");
  const commits = pages(`repos/${repo}/pulls/${number}/commits`);
  if (commits.length !== pull.commits) throw new Error(`GitHub listed ${commits.length} of the ${pull.commits} commits, so who wrote them is not known`);
  const runs = pages(`repos/${repo}/actions/runs?event=pull_request_target&branch=${encodeURIComponent(pull.head.ref)}`, "workflow_runs");
  return approvedBy(pages(`repos/${repo}/issues/${number}/timeline`), {
    label,
    author: pull.user.login,
    wrote: commits.flatMap(({ author, committer }) => [author?.login, committer?.login]).filter(Boolean),
    pushed: pushedAt(runs, pull.head.sha),
    writes: (login) => ["admin", "maintain", "write"].includes(api(`repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`).permission),
  });
}

function main(args) {
  const options = {};
  const positional = [];
  for (let at = 0; at < args.length; at += 1) {
    if (args[at] === "--label" || args[at] === "--pr") options[args[at].slice(2)] = args[(at += 1)];
    else positional.push(args[at]);
  }
  const [base, head = "HEAD", ...extra] = positional;
  if (!base || base.startsWith("-") || head.startsWith("-") || extra.length || (options.label !== undefined && !options.label)) done(2, "usage: node weakened-checks.mjs <base> [<head>] [--label <name> --pr <number>]");
  const top = realpathSync(git("rev-parse", "--show-toplevel").trim());
  const self = relative(top, realpathSync(process.argv[1]));
  let from;
  try {
    from = git("merge-base", base, head).trim();
  } catch {
    done(2, `could not find where ${show(head)} branched from ${show(base)}. In GitHub Actions, check out with fetch-depth: 0`);
  }
  const tree = new Set(git("ls-tree", "-r", "-z", "--name-only", head).split("\0").filter(Boolean));
  const found = findings(readChange(from, head), tree, { own: self.startsWith("..") ? undefined : self.split("\\").join("/") });
  if (!found.length) done(0, "nothing is deleted, skipped or loosened");
  const total = `${found.length} ${found.length === 1 ? "change weakens" : "changes weaken"} a check`;
  const lines = found.slice(0, 30).map(({ path, line, what, instead }) => `  ${show(path)}${line ? `:${line}` : ""}  ${what}. ${instead}`);
  const list = [...lines, ...(found.length > 30 ? [`  and ${found.length - 30} more`] : [])].join("\n");
  if (options.label === undefined) done(1, `${total}:\n${list}`);
  const result = approval(head, options.label, options.pr);
  if (result.by) done(0, `${total}, and ${show(result.by)} approved it with the label "${show(options.label)}":\n${list}`);
  done(1, `${total}:\n${list}\nA person other than the author can approve it with the label "${show(options.label)}" (${show(result.why)}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // A crash of this script must never look like "something is weakened" or like a pass, so it ends with 2.
  process.on("uncaughtException", (error) => done(2, `the check itself failed: ${show(String(error.message).split("\n")[0])}`));
  main(process.argv.slice(2));
}
