// Is there proof for this commit? Needs no model and no network.
//   node proof-check.mjs stamp <dir> [--sides before,after]   after the run: writes <dir>/proof.json for the checked-out commit
//   node proof-check.mjs check <dir> [--sides before,after] [--require .png,.zip]
// <dir> holds one folder per side, such as before/ and after/. Each needs a file that is not empty, and one of each --require extension.
// Exit: 0 proof found, 1 no proof, 2 could not check.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

const [mode, dir, ...flags] = process.argv.slice(2);
const option = (name, fallback) => (flags.includes(`--${name}`) ? flags[flags.indexOf(`--${name}`) + 1]?.split(",").filter(Boolean) : undefined) ?? fallback;
const sides = option("sides", ["before", "after"]);
const required = option("require", []);
// File names come from a pull request, so they are quoted: a name with a newline and "::error::" must not become a workflow command.
const quote = (text) => JSON.stringify(text);
const done = (code, text) => {
  console.log(`${["PROOF FOUND", "NO PROOF", "COULD NOT CHECK"][code]}: ${text}`);
  process.exit(code);
};

if (!["stamp", "check"].includes(mode) || !dir) done(2, "usage: proof-check.mjs stamp|check <dir>");
for (const name of ["sides", "require"]) if (flags.includes(`--${name}`) && !option(name)?.length) done(2, `--${name} needs a value`);
let head;
try {
  head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {
  done(2, "git could not name the checked-out commit");
}
if (!existsSync(dir)) done(1, `${quote(dir)} does not exist`);

const walk = (folder) =>
  readdirSync(join(dir, folder), { withFileTypes: true }).flatMap((entry) => {
    const name = join(folder, entry.name);
    return entry.isDirectory() ? walk(name) : [{ name, bytes: statSync(join(dir, name)).size }];
  });
const filesOf = (side) => (existsSync(join(dir, side)) ? walk(side) : []);

if (mode === "stamp") {
  const files = Object.fromEntries(sides.flatMap(filesOf).map(({ name, bytes }) => [name, bytes]));
  if (!Object.keys(files).length) done(1, `${quote(dir)} has no files to stamp`);
  writeFileSync(join(dir, "proof.json"), JSON.stringify({ commit: head, files }, null, 2));
  done(0, `${Object.keys(files).length} files stamped for ${head.slice(0, 7)}`);
}

let stamp;
try {
  stamp = JSON.parse(readFileSync(join(dir, "proof.json"), "utf8"));
} catch {
  done(1, `${quote(dir)} has no readable proof.json, so nothing says which commit it is for`);
}
if (stamp.commit !== head) done(1, `the proof is for ${quote(String(stamp.commit).slice(0, 12))}, and this is ${head.slice(0, 7)}`);
for (const side of sides) {
  const files = filesOf(side);
  if (!files.length) done(1, `${quote(side)} has no files`);
  const bad = files.find(({ name, bytes }) => !bytes || stamp.files?.[name] !== bytes);
  if (bad) done(1, `${quote(bad.name)} is empty, or is not the file that was stamped`);
  const missing = required.find((extension) => !files.some(({ name }) => extname(name) === extension));
  if (missing) done(1, `${quote(side)} has no ${quote(missing)} file`);
}
done(0, `${sides.join(" and ")} for ${head.slice(0, 7)}`);
