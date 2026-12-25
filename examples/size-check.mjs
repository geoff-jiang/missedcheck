// Is a change small enough to judge? One file with no dependencies, so a team can copy it alone. Needs Node and Git.
//   node size-check.mjs <base> [<head>] [--limit <lines>] [--label <name> --pr <number>]
//   node size-check.mjs spread [--limit <lines>] [--repo <owner/name>]
// The first counts the lines the change from where <head> (default HEAD) branched from <base> adds and deletes, and fails over the limit (default 400).
// Lock files and generated files are left out, with the same rule as the lane check of Teralyst (`sizeLimit` in teralyst.json), so the two never differ.
// With --label, a person who wrote none of it, has write access, and added the label after the last push approves a change that is over the limit.
// That needs the gh CLI, GITHUB_REPOSITORY and GH_TOKEN. Run it from a checkout of the base branch, so the change cannot edit its own judge.
// `spread` prints how big the last merged pull requests of the repository in the current folder were. It needs the gh CLI and writes nothing.
// Exit: 0 small enough or approved, 1 too big, 2 could not check.
//
// As a module: countLines(files) -> lines, approvedBy(timeline, options) -> { by } or { why }, spreadOf(sizes, limit) -> numbers.
// `files` are { filename, additions, deletions }.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const defaultLimit = 400;
export const lockfile = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock|pubspec\.lock|Podfile\.lock|mix\.lock|packages\.lock\.json|gradle\.lockfile)$/;
export const generated = /(?:^|\/)(?:generated|__generated__)\/|\.(?:gen|generated)\.[^/]+$|\.pb\.go$|_pb2\.pyi?$|\.snap$/;

export const countLines = (files) => files.filter(({ filename }) => !lockfile.test(filename) && !generated.test(filename)).reduce((sum, file) => sum + (file.additions ?? 0) + (file.deletions ?? 0), 0);

const later = (a, b) => Date.parse(a) > Date.parse(b);

// When a branch got the commit it has now, from the runs of its pull request: the start of the newest unbroken row of runs on that commit.
// An earlier push of the same commit does not count: someone could get another commit approved and then push the old one back.
export function pushedAt(runs, sha) {
  const newest = [...runs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const other = newest.findIndex((entry) => entry.head_sha !== sha);
  return newest.slice(0, other < 0 ? undefined : other).at(-1)?.created_at;
}

// Who approved a change that is over the limit, from the timeline of its pull request: the person who added the label last, if they are not the author,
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

const percentile = (sorted, share) => sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)];

// The sizes (lines, after the exclusions) of pull requests, in the numbers `spread` prints.
export function spreadOf(sizes, limit) {
  const sorted = [...sizes].sort((a, b) => a - b);
  const edges = [...new Set([...[100, 200].filter((edge) => edge < limit), limit])];
  const bands = edges.map((top, index) => {
    const low = index ? edges[index - 1] : -1;
    return { label: `${low + 1} to ${top}`, count: sorted.filter((size) => size > low && size <= top).length };
  });
  bands.push({ label: `over ${limit}`, count: sorted.filter((size) => size > limit).length });
  return { total: sorted.length, over: sorted.filter((size) => size > limit).length, median: percentile(sorted, 0.5), p75: percentile(sorted, 0.75), p90: percentile(sorted, 0.9), largest: sorted.at(-1), bands };
}

// ---- the script ----

const show = (text) => String(text).replace(/[\u0000-\u001f\u007f]/g, "?");
const done = (code, text) => {
  console.log(`${["OK", "NOT OK", "COULD NOT CHECK"][code]}: ${text}`);
  process.exit(code);
};
const run = (command, args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const git = (...args) => run("git", ["-c", "core.quotePath=false", ...args]);

// The files of the change with their lines. A binary file has none. A rename keeps only the lines that changed, as on GitHub.
function readChange(from, head) {
  const parts = git("diff", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv", from, head).split("\0");
  const files = [];
  for (let at = 0; at < parts.length - 1;) {
    const [added, deleted, name] = parts[at].split("\t");
    const moved = name === "";
    files.push({ filename: moved ? parts[at + 2] : name, additions: Number(added) || 0, deletions: Number(deleted) || 0 });
    at += moved ? 3 : 1;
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

function spread(limit, repo) {
  const days = 90;
  const found = JSON.parse(run("gh", ["pr", "list", ...(repo ? ["--repo", repo] : []), "--state", "merged", "--limit", "100", "--json", "number,author,mergedAt,files,changedFiles"]));
  // The newest 60 by people in the last 90 days, as the playbook of Teralyst reads them.
  const recent = found.filter(({ author, mergedAt }) => !author?.is_bot && Date.parse(mergedAt) >= Date.now() - days * 864e5).sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt)).slice(0, 60);
  if (!recent.length) done(2, `no merged pull requests by people in the last ${days} days`);
  const counted = recent.map((pr) => ({ lines: countLines(pr.files.map(({ path, additions, deletions }) => ({ filename: path, additions, deletions }))), cut: pr.files.length < pr.changedFiles }));
  const numbers = spreadOf(counted.map(({ lines }) => lines), limit);
  const cut = counted.filter(({ cut: partly, lines }) => partly && lines <= limit).length;
  console.log(`The last ${numbers.total} merged pull requests by people, in the last ${days} days. Lines added and deleted, not counting lock files and generated files:`);
  console.log(`  median ${numbers.median}, 75th percentile ${numbers.p75}, 90th percentile ${numbers.p90}, largest ${numbers.largest}`);
  for (const { label, count } of numbers.bands.slice(0, -1)) console.log(`  ${label}: ${count}`);
  console.log(`  over ${limit}: ${numbers.over} of ${numbers.total} (${Math.round((numbers.over * 100) / numbers.total)}%)${cut ? `. ${cut} of them have more than 100 files, and only the first 100 were counted, so the real count may be higher` : ""}`);
}

function main(args) {
  const options = {};
  const positional = [];
  for (let at = 0; at < args.length; at += 1) {
    if (["--label", "--pr", "--limit", "--repo"].includes(args[at])) options[args[at].slice(2)] = args[(at += 1)];
    else positional.push(args[at]);
  }
  const limit = options.limit === undefined ? defaultLimit : Number(options.limit);
  const usage = "usage: node size-check.mjs <base> [<head>] [--limit <lines>] [--label <name> --pr <number>], or node size-check.mjs spread [--limit <lines>] [--repo <owner/name>]";
  if (!Number.isSafeInteger(limit) || limit < 1) done(2, `--limit must be a whole number of lines, 1 or more. ${usage}`);
  if (positional[0] === "spread" && positional.length === 1) return spread(limit, options.repo);
  const [base, head = "HEAD", ...extra] = positional;
  if (!base || base.startsWith("-") || head.startsWith("-") || extra.length || (options.label !== undefined && !options.label)) done(2, usage);
  let from;
  try {
    from = git("merge-base", base, head).trim();
  } catch {
    done(2, `could not find where ${show(head)} branched from ${show(base)}. In GitHub Actions, check out with fetch-depth: 0`);
  }
  const files = readChange(from, head);
  const lines = countLines(files);
  if (lines <= limit) done(0, `${lines} lines changed, and the limit is ${limit}. Lock files and generated files are not counted`);
  const largest = files.filter(({ filename }) => !lockfile.test(filename) && !generated.test(filename)).sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions)).slice(0, 5)
    .map(({ filename, additions, deletions }) => `  ${show(filename)}  ${additions + deletions}`).join("\n");
  const message = `${lines} lines changed, ${lines - limit} over the limit of ${limit}. Split it into changes that can be judged one at a time, such as moves and renames apart from changes, and schema, then server, then screen. The largest files:\n${largest}`;
  if (options.label === undefined) done(1, message);
  const result = approval(head, options.label, options.pr);
  if (result.by) done(0, `${lines} lines changed, over the limit of ${limit}, and ${show(result.by)} approved it with the label "${show(options.label)}"`);
  done(1, `${message}\nA person other than the author can approve it with the label "${show(options.label)}" (${show(result.why)}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // A crash of this script must never look like "too big" or like a pass, so it ends with 2.
  process.on("uncaughtException", (error) => done(2, `the check itself failed: ${show(String(error.message).split("\n")[0])}`));
  main(process.argv.slice(2));
}
