import { posix } from 'node:path';
import { git } from './audit.mjs';
import { isTestScript } from './workflow.mjs';

export const choicesPath = 'missedcheck.json';

const allowed = { level: [1, 2, 3, 4], oldProblems: ['block-new', 'fix-now'], comments: ['none', 'noise', 'all'] };
const codeFile = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const testFile = /\.(?:test|spec)\.|(?:^|\/)(?:tests?|__tests__|e2e)\//;
const checkScript = /^(?:pre|post)|^(?:lint|format|fmt|type-?check|check|verify|validate|ci|prepare)(?:$|:)/;

const shorten = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 200);

export function readChoices({ files, read }) {
  if (!files.includes(choicesPath)) return undefined;
  let choices;
  try {
    choices = JSON.parse(read(choicesPath));
  } catch {
    throw new Error(`${choicesPath} is not valid JSON. Fix it, commit it, and run this again.`);
  }
  if (!choices || typeof choices !== 'object' || Array.isArray(choices)) throw new Error(`${choicesPath} must hold an object`);
  for (const [key, values] of Object.entries(allowed)) {
    if (choices[key] !== undefined && !values.includes(choices[key])) throw new Error(`${choicesPath}: "${key}" must be one of ${values.join(', ')}`);
  }
  const { areas = [], reviewedAt } = choices;
  if (!Array.isArray(areas) || areas.some((area) => typeof area?.path !== 'string' || !area.path)) throw new Error(`${choicesPath}: every entry in "areas" needs a "path"`);
  if ([reviewedAt, ...areas.map((area) => area.reviewedAt)].some((commit) => commit !== undefined && !/^[0-9a-f]{7,40}$/.test(commit))) {
    throw new Error(`${choicesPath}: "reviewedAt" must be a commit`);
  }
  return { ...choices, areas: areas.map((area) => ({ ...area, path: posix.normalize(area.path).replace(/\/$/, ''), risk: shorten(String(area.risk ?? '')) })) };
}

function filesAt(root, commit) {
  try {
    return git(root, 'ls-tree', '-r', '-z', '--name-only', commit).split('\0').filter(Boolean);
  } catch {
    return undefined;
  }
}

function newFolders(files, before) {
  const known = new Set(before.flatMap((path) => parents(path)));
  const found = new Map();
  for (const path of files.filter((file) => codeFile.test(file) && !testFile.test(file))) {
    // The highest folder that did not exist, so one new area is one line.
    const folder = parents(path).find((parent) => !known.has(parent));
    if (folder) found.set(folder, (found.get(folder) ?? 0) + 1);
  }
  return [...found].sort().map(([folder, count]) => ({
    folder, files: count, tested: files.some((path) => path.startsWith(`${folder}/`) && testFile.test(path)),
  }));
}

const parents = (path) => path.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/')).filter((path) => !path.startsWith('.'));

function linesChanged(root, commit, revision, path) {
  const total = (text) => text.split('\n').filter(Boolean).reduce((sum, line) => {
    const [added, removed] = line.split('\t');
    return sum + (Number(added) || 0) + (Number(removed) || 0);
  }, 0);
  const empty = git(root, 'hash-object', '-t', 'tree', '/dev/null').trim();
  return {
    changed: total(git(root, 'diff', '--numstat', commit, revision, '--', path)),
    lines: total(git(root, 'diff', '--numstat', empty, revision, '--', path)),
  };
}

// What appeared or changed since the developer last reviewed the repository.
export function findNew({ root, revision, files, read }, { scripts }, choices) {
  if (!choices?.reviewedAt && !choices?.areas.length) return undefined;
  const result = { folders: [], packages: [], scripts: [], areas: [], unreadable: [] };
  if (choices.reviewedAt) {
    const before = filesAt(root, choices.reviewedAt);
    if (before) {
      result.folders = newFolders(files, before);
      result.packages = files.filter((path) => /(?:^|\/)package\.json$/.test(path) && !before.includes(path));
      const old = before.includes('package.json') ? JSON.parse(git(root, 'cat-file', 'blob', `${choices.reviewedAt}:package.json`)).scripts ?? {} : {};
      result.scripts = Object.keys(scripts).filter((name) => !(name in old) && !isTestScript(name) && !checkScript.test(name));
    } else result.unreadable.push(choices.reviewedAt);
  }
  for (const { path, risk, reviewedAt = choices.reviewedAt } of choices.areas) {
    if (!files.some((file) => file === path || file.startsWith(`${path}/`))) {
      result.areas.push({ path, risk, reason: 'no longer exists' });
      continue;
    }
    if (!reviewedAt || result.unreadable.includes(reviewedAt)) continue;
    if (!filesAt(root, reviewedAt)) {
      result.unreadable.push(reviewedAt);
      continue;
    }
    const { changed, lines } = linesChanged(root, reviewedAt, revision, path);
    // shortcut: a quarter of the lines counts as a lot, tune it when real projects report noise
    if (changed > Math.max(20, lines / 4)) result.areas.push({ path, risk, reason: `${changed} lines changed since its review` });
  }
  return Object.values(result).some((list) => list.length) ? result : undefined;
}
