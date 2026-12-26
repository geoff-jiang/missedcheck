// Fails when an agent instruction file names a path or script that does not exist, or the root file is too long.
// Usage: node scripts/check-instructions.mjs     Exit: 0 all true, 1 something to fix.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const maxLines = 200;
const instructionFile = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$|^\.github\/copilot-instructions\.md$|^\.cursorrules$|^\.cursor\/rules\//;
// A line that gives an example or makes something new does not name what exists now.
const notAFact = /e\.g\.|example|creat(?:e|ing)/i;
const vendored = /(?:^|\/)(?:node_modules|dist)\//;
// A path has a folder in it and ends in a slash or a file name with an extension. Aliases, globs and placeholders do not match.
const filePath = /^(?:\.{1,2}\/)*(?:[\w.()+-]+\/)+(?:[\w.()+-]*\.[A-Za-z]\w{0,7})?$/;
// With "run", so that "pnpm install" and "yarn add" are never taken for scripts. "pnpm run", "pnpm --filter web run", "yarn workspace web run".
const scriptCall = /\b(npm|pnpm|yarn|bun)\s+(?:(?:(?:--filter|-F)[=\s]+|workspace\s+)([^\s"'`=][^\s"'`]*)\s+)?(?:run|run-script)\s+([^\s"'`;&|)]+)/g;
const placeholder = /[<>{}*$[\]!^…]|\.\.\.|^-|[:.-]$/;

const scriptWord = /:|^(?:dev|start|serve|build|test|lint|format|fmt|type-?check|check|verify|clean|setup|seed|migrate|generate|codegen|preview|watch|release|deploy)(?:-|$)/;

const lines = (text) => text.replace(/\n+$/, '').split('\n').length;

function referencesIn(text) {
  const found = [];
  let fenced = false;
  text.split('\n').forEach((content, index) => {
    const line = index + 1;
    if (/^\s*(?:```|~~~)/.test(content)) fenced = !fenced;
    if (notAFact.test(content)) return;
    for (const [call, manager, filter, name] of content.matchAll(scriptCall)) {
      if (!placeholder.test(name) && !(filter && placeholder.test(filter))) found.push({ line, kind: 'script', text: call, manager, name, filter });
    }
    if (fenced) return;
    for (const [, span] of content.matchAll(/`([^`\n]+)`/g)) {
      const written = span.replace(/(?::\d+(?:-\d+)?|#\S*)$/, '');
      const folder = written.endsWith('/');
      const path = written.replace(/^(?:\.{1,2}\/)+/, '').replace(/\/$/, '');
      // Not "../" or "a/./b", and not a host name or a package name.
      if (filePath.test(written) && !/(?:^|\/)\.{0,2}(?:\/|$)/.test(path) && !vendored.test(`${path}/`) && !/^@|^[\w-]+\.(?:com|org|io|dev|net|app)\//.test(path)) found.push({ line, kind: 'path', text: span, path, folder });
    }
  });
  return found;
}

function ignoredAmong(root, paths) {
  if (!paths.length) return new Set();
  try {
    const out = execFileSync('git', ['-C', root, 'check-ignore', '-z', '--stdin'], { input: `${paths.join('\0')}\0`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    return new Set(out.split('\0'));
  } catch (error) {
    if (error.status === 1) return new Set();
    throw error;
  }
}

// What an instruction file points at: "@AGENTS.md" lines, or the path a symlink holds. Otherwise undefined.
export function pointsAt(file, text, files) {
  const body = text.trim();
  const base = posix.dirname(file);
  if (/^@\S+(?:\s+@\S+)*$/.test(body)) return body.split(/\s+/).map((token) => posix.join(base, token.slice(1)));
  const target = posix.join(base, body);
  return !/\s/.test(body) && files.includes(target) ? [target] : undefined;
}

// `files` are the tracked paths, `read(path)` gives a file's text, `packages` is [{ dir, manifest }].
// Returns every reference with `dead` set, and the root files over `maxLines`: [{ file, lines }].
export function check({ root, files, instructions, read, packages }) {
  const text = (path) => { try { return read(path); } catch { return undefined; } };
  const wrapped = files.map((file) => `/${file}/`);
  const matching = (path) => files.filter((_, index) => wrapped[index].includes(`/${path}/`));
  // A submodule is one entry, and what is inside it cannot be seen.
  const inside = (path) => files.some((file) => path.startsWith(`${file}/`));
  // A path in a top-level folder that does not exist is more likely another repository, an illustration or a tool's own folder than a rename.
  const rooted = (path) => wrapped.some((file) => file.includes(`/${path.split('/')[0]}/`));
  const scripts = packages.map(({ dir, manifest }) => ({ dir, name: manifest.name, names: Object.keys(manifest.scripts ?? {}) }));
  const all = new Set(scripts.flatMap(({ names }) => names));
  // yarn, pnpm and bun also run the programs that dependencies install, such as "yarn run tsc". npm run does not.
  const dependencies = new Set(packages.flatMap(({ manifest }) => ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((key) => Object.keys(manifest[key] ?? {}).map((name) => name.split('/').pop()))));
  // Without an install, a program such as "tsc" (from typescript) cannot be told from a script that is gone, so only names that read as a script count.
  const bin = posix.join(root, 'node_modules/.bin');
  const isProgram = (name) => dependencies.has(name) || (existsSync(bin) ? existsSync(posix.join(bin, name)) : !scriptWord.test(name));

  const references = [];
  for (const file of instructions) {
    const body = text(file);
    if (body === undefined || pointsAt(file, body, files)) continue;
    for (const reference of referencesIn(body)) {
      const { kind, path, name, filter, folder } = reference;
      if (kind === 'script') {
        const target = filter && scripts.find(({ dir, name: packageName }) => packageName === filter || dir === filter.replace(/^\.\//, ''));
        // Without a package.json, or for a package that cannot be found, there is nothing to compare with.
        if (scripts.length && !(filter && !target)) references.push({ ...reference, file, dead: !(target ? new Set(target.names) : all).has(name) && (reference.manager === 'npm' || !isProgram(name)) });
      } else {
        const found = matching(path);
        const only = !folder && found.length === 1 && (found[0] === path || found[0].endsWith(`/${path}`));
        references.push({ ...reference, file, dead: !found.length && rooted(path) && !inside(path), ...(only && { target: found[0] }) });
      }
    }
  }
  // Git cannot tell a missing folder from a missing file, so both are asked about.
  const spellings = ({ file, path }) => [path, posix.join(posix.dirname(file), path)].flatMap((spelling) => [spelling, `${spelling}/`]);
  const unclear = references.filter(({ kind, dead }) => kind === 'path' && dead);
  const ignored = ignoredAmong(root, [...new Set(unclear.flatMap(spellings))]);
  const dead = references.filter((reference) => reference.dead && !(reference.kind === 'path' && spellings(reference).some((spelling) => ignored.has(spelling))));

  // CLAUDE.md that only says "@AGENTS.md", or a symlink to it, is the same text and counts once.
  const finalOf = (file, seen = []) => {
    const body = text(file);
    const next = body === undefined || seen.includes(file) ? undefined : pointsAt(file, body, files);
    return next ? next.flatMap((target) => finalOf(target, [...seen, file])) : [file];
  };
  const isRoot = (path) => !path.includes('/') || path === '.github/copilot-instructions.md';
  const counted = new Map();
  for (const file of instructions.filter(isRoot)) {
    for (const target of finalOf(file)) {
      const body = text(target);
      if (body !== undefined && !counted.has(target)) counted.set(target, { file: isRoot(target) ? target : file, lines: lines(body) });
    }
  }
  return { references, dead, long: [...counted.values()].filter((entry) => entry.lines > maxLines) };
}

export const describe = ({ kind, text }) => (kind === 'path' ? `\`${text}\` is not a file or folder in this repository` : `\`${text}\` names a script that no package.json defines`);

// Every tracked package.json, also of a folder that is no workspace. One that cannot be parsed has no scripts to compare with.
export const isManifest = (file) => /(?:^|\/)package\.json$/.test(file) && !vendored.test(file);
export function packagesOf(files, read) {
  const manifestOf = (file) => { try { return JSON.parse(read(file)) ?? {}; } catch { return {}; } };
  return files.filter(isManifest).map((file) => ({ dir: posix.dirname(file), manifest: manifestOf(file) }));
}

function main() {
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1024 ** 3 }).split('\0').filter(Boolean);
  const packages = packagesOf(files, (file) => readFileSync(file, 'utf8'));
  const instructions = files.filter((file) => instructionFile.test(file) && !vendored.test(file));
  const { dead, long } = check({ root: '.', files, instructions, read: (path) => (lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(path, 'utf8')), packages });
  for (const reference of dead) console.log(`${reference.file}:${reference.line}: ${describe(reference)}`);
  for (const { file, lines: count } of long) console.log(`${file}: ${count} lines, over the ${maxLines} a root file should stay under`);
  process.exitCode = dead.length || long.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
