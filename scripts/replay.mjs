// Shows what a change does to the answers on real repositories. It runs examples/weakened-checks.mjs on merged pull requests and
// `suggest --all` on checkouts, with the code of a base commit and with yours, on the same data, and prints each answer that differs. Needs `gh`, signed in.
// It does not compare other commands, the steps of a playbook that applies to none of these repositories, deleted tests (they need the whole file tree),
// or a change of dependencies: both sides use yours.
// Run: node scripts/replay.mjs [base commit, default origin/main]
// The first run downloads about 200 MB to .replay/ and takes 10 minutes. Later runs read it again. Delete the folder for newer data.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { diffArrays } from 'diff';

const here = fileURLToPath(new URL('..', import.meta.url));
const cache = join(here, '.replay');
const reviewed = ['umami-software/umami', 'haierkeys/obsidian-fast-note-sync', 'pmndrs/math', 'kpdecker/jsdiff'];
const suggested = [...reviewed, 'leeoniya/uPlot', 'pallets/click', 'pmndrs/zustand', 'expressjs/express'];
const minutes = 60_000;

// The lines that were removed, added or moved. The order counts, because steps are followed in order.
export const differing = (before, after) =>
  diffArrays(before, after).flatMap(({ added, removed, value }) => (added || removed ? value.map((line) => `${added ? '+' : '-'} ${line}`) : []));

// Everything `suggest --all --json` answers, with the name of the playbook on each line.
export const linesOf = ({ suggestion, results, notes }) => [`first suggestion: ${suggestion?.name}`, ...notes.map((note) => `note: ${note}`),
  ...results.flatMap(({ name, ...rest }) => Object.entries(rest).flatMap(([key, value]) => [value].flat().map((text) => `${name}, ${key}: ${text}`)))];

// Fetched under another name first, so that an interrupted download is not taken for a whole one.
function cached(name, fetch) {
  const path = join(cache, name);
  if (!existsSync(path)) {
    rmSync(`${path}.part`, { recursive: true, force: true });
    fetch(`${path}.part`);
    renameSync(`${path}.part`, path);
  }
  return path;
}

const gh = (...args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1024 ** 3, stdio: ['ignore', 'pipe', 'pipe'], timeout: 2 * minutes }));

const pullRequests = (repo) => JSON.parse(readFileSync(cached(`${repo.replace('/', '-')}.json`, (path) => writeFileSync(path, JSON.stringify(
  gh('pr', 'list', '-R', repo, '--state', 'merged', '--limit', '60', '--json', 'number,author').filter(({ author }) => !author.is_bot)
    .map(({ number }) => ({ name: `${repo}#${number}`, files: gh('api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/files?per_page=100`).flat() })),
))), 'utf8'));

const checkout = (repo) => cached(repo.replace('/', '-'), (path) => execFileSync('git', ['clone', '-q', `https://github.com/${repo}.git`, path], { stdio: 'inherit', timeout: 5 * minutes }));

async function main(base = 'origin/main') {
  mkdirSync(cache, { recursive: true });
  const old = mkdtempSync(join(tmpdir(), 'teralyst-replay-'));
  process.on('exit', () => rmSync(old, { recursive: true, force: true }));
  process.on('SIGINT', () => process.exit(130));
  execFileSync('tar', ['-x', '-C', old], { input: execFileSync('git', ['-C', here, 'archive', base], { maxBuffer: 1024 ** 3 }) });
  symlinkSync(join(here, 'node_modules'), join(old, 'node_modules'));
  const versions = [old, here];

  const rules = await Promise.all(versions.map((root) => import(pathToFileURL(join(root, 'examples/weakened-checks.mjs')).href)));
  const all = reviewed.flatMap(pullRequests);
  const count = (each) => all.filter(({ files }) => each.weakenedChecks(files).length).length;
  const reports = ({ weakenedChecks, findings }) => all.flatMap(({ name, files }) => [
    ...weakenedChecks(files).map(({ path, why }) => `${name} ${path}: ${why.join(', ')}`),
    ...findings(files, []).map(({ path, line, what, instead }) => `${name} ${path}:${line ?? ''} ${what}. ${instead}`)]);
  console.log(`weakened-checks: ${all.length} merged pull requests, ${count(rules[0])} flagged before and ${count(rules[1])} now`);
  console.log(differing(...rules.map(reports)).join('\n') || 'No answer differs.');

  const applied = new Map();
  for (const repo of suggested) {
    console.log(`\nsuggest --all on ${repo}`);
    try {
      const path = checkout(repo);
      // Both at once, because `suggest` also reads GitHub, where an answer can change from one minute to the next.
      const answers = (await Promise.all(versions.map((root) => promisify(execFile)(process.execPath, [join(root, 'bin/teralyst.mjs'), 'suggest', '--all', '--json', path], { maxBuffer: 1024 ** 3, timeout: 5 * minutes }))))
        .map(({ stdout }) => JSON.parse(stdout));
      for (const { name, status } of answers.flatMap(({ results }) => results)) applied.set(name, applied.get(name) || status === 'applies');
      console.log(differing(...answers.map(linesOf)).join('\n') || 'No answer differs.');
      // An answer that could not be read hides a difference, so it is named.
      for (const { name, reason } of answers[1].results.filter(({ status }) => status === 'unknown')) console.log(`  unknown now: ${name}, ${reason}`);
    } catch (error) {
      process.exitCode = 1;
      console.log(`Not compared: ${error.killed || error.code === 'ETIMEDOUT' ? 'it took more than 5 minutes' : error.message}`);
    }
  }
  const unseen = [...applied].filter(([, seen]) => !seen).map(([name]) => name);
  if (unseen.length) console.log(`\nThese apply to none of the repositories, so a change to their steps does not show: ${unseen.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main(process.argv[2]);
