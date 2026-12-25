// Do the packages that must stay strict still list themselves, and still turn strict on? One file with no dependencies, so a team can copy it alone. Needs Node and Git.
//   node strict-packages-check.mjs <base> [file]   (<base> is where the PR branched from, such as origin/main)
// <file> is a JSON array of folders, from the repository root: ["packages/api", "packages/core"]. The default is strict-packages.json at the repository root.
// It fails when a folder that is in the file on the merge base is not in it now, and when a folder in it has no tsconfig.json or one that does not turn strict on.
// A tsconfig is followed through its "extends", also into a package of this repository. One of an installed package (such as @tsconfig/strictest) cannot be read here:
// then the folder needs its own "strict": true, and without it the answer is "could not check". A single strict option which that package turns off is not seen.
// Exit: 0 nothing was removed and all are strict, 1 one was removed or is not strict, 2 could not check. A clone with history is needed (fetch-depth: 0).
//
// As a module (the playbook in Teralyst uses it):
//   strictOptions                   -> the options that strict turns on
//   parseConfig(text)               -> the value of a tsconfig.json, which may hold comments
//   strictness(read, path, packages) -> { strict, off, unread }: whether strict is true, the strict options set to false, and the extends that could not be read.
//                                      `read(path)` gives text or undefined. `packages` is a Map of the package names of this repository to their folders.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { posix, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const strictOptions = ["noImplicitAny", "strictNullChecks", "strictFunctionTypes", "strictBindCallApply", "strictPropertyInitialization", "strictBuiltinIteratorReturn", "noImplicitThis", "useUnknownInCatchVariables", "alwaysStrict"];

const show = (text) => String(text).replace(/[\u0000-\u001f\u007f]/g, "?");
const done = (code, text) => {
  console.log(`${["OK", "NOT OK", "COULD NOT CHECK"][code]}: ${text}`);
  process.exit(code);
};
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

// tsconfig.json allows comments and a comma before a closing bracket. A string is left alone.
export const parseConfig = (text) => JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (part[0] === '"' ? part : "")).replace(/,(\s*[}\]])/g, "$1"));

function readChain(read, path, packages, trail = []) {
  const text = read(path);
  if (text === undefined) throw new Error(`${path} cannot be read`);
  if (trail.includes(path) || trail.length > 10) throw new Error(`${path} extends itself`);
  const config = parseConfig(text);
  const options = {};
  const unread = [];
  for (const parent of [config.extends ?? []].flat()) {
    const [, name, rest = ""] = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/.exec(parent) ?? [];
    const relative = /^\.{1,2}(?:\/|$)/.test(parent);
    if (!relative && !packages.has(name)) {
      unread.push(String(parent));
      continue;
    }
    const base = posix.normalize(relative ? posix.join(posix.dirname(path), parent) : `${packages.get(name)}${rest}`);
    const found = [base, `${base}.json`, `${base}/tsconfig.json`].find((candidate) => candidate.endsWith(".json") && read(candidate) !== undefined);
    if (!found) throw new Error(`${path} extends ${parent}, which cannot be read`);
    const inherited = readChain(read, found, packages, [...trail, path]);
    Object.assign(options, inherited.options);
    unread.push(...inherited.unread);
  }
  return { options: { ...options, ...config.compilerOptions }, unread };
}

export function strictness(read, path, packages = new Map()) {
  const { options, unread } = readChain(read, path, packages);
  return { strict: options.strict === true, off: strictOptions.filter((name) => options[name] === false), unread };
}

function folders(text, label) {
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string" || !entry)) throw new Error(`${label} is not an array of folders`);
  return new Set(list.map((entry) => posix.normalize(entry).replace(/\/$/, "")));
}

function check(base, file = "strict-packages.json") {
  if (!base || base.startsWith("-")) done(2, "usage: node strict-packages-check.mjs <base> [file]");
  const top = git("rev-parse", "--show-toplevel").trim();
  const path = posix.normalize(git("rev-parse", "--show-prefix").trim() + file.split(sep).join("/"));
  if (path.startsWith("../")) done(2, `${show(path)} is outside this repository`);
  let from;
  try {
    from = git("merge-base", base, "HEAD").trim();
  } catch {
    done(2, `could not find where HEAD branched from ${show(base)}. In GitHub Actions, check out with fetch-depth: 0`);
  }
  const before = git("ls-tree", "--full-tree", "-z", "--name-only", from, "--", path) ? folders(git("show", `${from}:${path}`), `${show(path)} on ${show(base)}`) : undefined;
  const after = existsSync(`${top}/${path}`) ? folders(readFileSync(`${top}/${path}`, "utf8"), show(path)) : undefined;
  if (!before && !after) done(2, `${show(path)} is not on ${show(base)} or on disk`);
  if (!after) done(1, `${show(path)} is gone, and it listed ${before.size} strict ${before.size === 1 ? "package" : "packages"} on ${show(base)}. Put it back.`);
  const problems = [...(before ?? [])].filter((folder) => !after.has(folder)).map((folder) => `  ${show(folder)} was removed from ${show(path)}. Make it strict again and list it.`);
  const read = (name) => (existsSync(`${top}/${name}`) ? readFileSync(`${top}/${name}`, "utf8") : undefined);
  const packages = new Map(git("ls-files", "--full-name", "-z", "--", ":/package.json", ":/**/package.json").split("\0").filter(Boolean).flatMap((manifest) => {
    try {
      const { name } = JSON.parse(read(manifest));
      return typeof name === "string" ? [[name, posix.dirname(manifest)]] : [];
    } catch {
      return [];
    }
  }));
  const unread = [];
  for (const folder of after) {
    const config = posix.join(folder, "tsconfig.json");
    if (read(config) === undefined) {
      problems.push(`  ${show(folder)} has no tsconfig.json`);
      continue;
    }
    const found = strictness(read, config, packages);
    if (found.unread.length && !found.strict) unread.push(`${show(config)} extends ${found.unread.map(show).join(", ")}`);
    else if (!found.strict) problems.push(`  ${show(config)} does not set "strict": true`);
    else if (found.off.length) problems.push(`  ${show(config)} sets ${found.off.join(", ")} to false`);
  }
  if (problems.length) done(1, `${problems.length} strict ${problems.length === 1 ? "package" : "packages"} lost or never had strict:\n${problems.slice(0, 20).join("\n")}`);
  if (unread.length) done(2, `${unread.join("; ")}, which this script cannot read. Set "strict": true in the folder's own tsconfig.json`);
  done(0, `${after.size} strict ${after.size === 1 ? "package" : "packages"} listed in ${show(path)}${before ? `, ${before.size} on ${show(base)}` : " (nothing on the base branch to compare)"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    check(...process.argv.slice(2));
  } catch (error) {
    done(2, show(error.message.split("\n")[0]));
  }
}
