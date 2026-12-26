import { execFileSync } from 'node:child_process';
import { git } from './audit.mjs';
import { bot, readBlobs } from './facts.mjs';
import { readIssues } from './issues.mjs';
import { areaOf, currentRules, emptyFile, generated, laneNames, lockfile, parseRules, pickLane, proofName } from './lanes.mjs';
import { plain } from './markdown.mjs';
import { fixTitle } from './playbooks/fix-needs-failing-test.mjs';
import { playbooks } from './playbooks/index.mjs';

// What happened in a repository's lanes, worked out from Git, GitHub and teralyst.json each time. `status` prints it, and `start` ranks areas with the same numbers.
// Every function takes `facts` from readFacts() and returns data. A part that cannot be read is { missing: reason }, and only what needs it is missing.
// The history is the first-parent line of facts.source.revision, 90 days back, which is the default branch when that is what you read.
// `options` are { now, limits, paths }. The first call for a `facts` decides now and limits, and every later call reuses what that one read.
//   laneMap(facts)               -> { rules, enforced }   rules: { areas, sizeLimit, oneWayDoors, adopted, skipped } | null (no teralyst.json) | { missing }. enforced: teralyst/lane is a required check: true | false | { missing }
//   mergedChanges(facts)         -> { lanes: { person | proof | checks | norules | unknown: { code, docs } }, total, direct, since, stopped }   by the rules just before each merge
//   areaStats(facts, { paths })  -> { areas: [{ path, lane, merged, docs, lines, fixes, fixesInside, reverts, lastRevert, reworked }], outside, unread, stopped }
//                                   Busiest first. `paths` are the folders to rank. Without them: the areas of teralyst.json, or folders worked out from the history when it has none.
//   folders(facts)               -> [path], the folders that changed in the history, for ranking with areaStats(facts, { paths })
//   laneMoves(facts)             -> { moves: [{ path, from, to, direction, at, sha }], since: { path: ms }, addedAt: { 'playbook area': ms } }
//   suggestions(facts)           -> { accepted, declined, open }   of the issues Teralyst opened
//   offers(facts)                -> [{ playbook, offered, accepted, declined }]   of the issues Teralyst opened, by the name in each issue
//   stillInPlace(facts)          -> { entries: [{ playbook, area, provenBy, proven: ci | team, addedAt, status: in-place | applies-again | not-due | unknown, reason }] }
//   approvalTime(facts)          -> { median: ms, count, of }
//   eligibility(facts)           -> [{ path, lane, to, eligible: true | false | undefined, met, unmet, unknown }], the bar for moving each area one lane
//   changesOf(facts)             -> { since, commits, direct, stopped }, what the rest is built on. parsePatch(text) reads `git diff -p`.
// Every `stopped` is a list of the reasons a read ended early, and is empty when nothing did.

const day = 864e5;
export const limits = { days: 90, commits: 1000, chunk: 50, seconds: 20, blames: 100, blameSeconds: 10, moves: 200 };
const reworkDays = 14;
const inPlaceDays = 30;
const settledDays = 14;
const settledChanges = 10;
const laneCheck = 'teralyst/lane';
const buckets = [...laneNames, 'norules', 'unknown'];
const strictness = { person: 2, proof: 1, checks: 0 };
export const docsFile = /\.(?:mdx?|rst|adoc)$|(?:^|\/)docs?\//i;
const revertTitle = /^\W*revert\b/i;
// Folders that hold many projects, so the second level names the area.
const containers = new Set(['apps', 'packages', 'libs', 'services', 'modules', 'plugins', 'crates', 'projects', 'src', 'lib', 'app']);
const ciRun = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/(\d+)(?:[/?#]\S*)?$/;
const isCiRun = (link) => ciRun.test(link);

class Unreadable extends Error {}
const need = (fact) => {
  if (fact?.missing) throw new Unreadable(fact.missing);
  return fact;
};

const cache = new WeakMap();
/** @param {any} facts
 * @param {{ now?: number, limits?: Partial<typeof limits> }} [options] */
function state(facts, { now = Date.now(), limits: more } = {}) {
  if (!cache.has(facts)) cache.set(facts, { now, limits: { ...limits, ...more }, memo: new Map() });
  return cache.get(facts);
}

function once(facts, options, key, compute) {
  const s = state(facts, options);
  if (!s.memo.has(key)) {
    try {
      s.memo.set(key, compute(s));
    } catch (error) {
      s.memo.set(key, { missing: error instanceof Unreadable ? error.message : plain(error.message.replace(/^gh could not read them: /, '')).slice(0, 300) });
    }
  }
  return s.memo.get(key);
}

const run = (root, args, input) => execFileSync('git', ['-C', root, '-c', 'core.quotePath=false', '-c', 'core.hooksPath=/dev/null', ...args], {
  encoding: 'utf8', maxBuffer: 512 * 1024 ** 2, input, stdio: ['pipe', 'pipe', 'pipe'],
});
const noHistory = (root) => {
  if (git(root, 'rev-parse', '--is-shallow-repository').trim() === 'true') throw new Unreadable('this is a shallow clone, so its history is incomplete');
};
const unquote = (text) => {
  try {
    return text.startsWith('"') ? JSON.parse(text) : text;
  } catch {
    return text;
  }
};

// The files of `git diff -p` text, in the shape of GitHub's list of a pull request's files: { filename, previous_filename, status, additions, deletions, patch }.
export function parsePatch(text) {
  return text.split(/^diff --git /m).slice(1).map((block) => {
    const [header, ...lines] = block.split('\n');
    const first = lines.findIndex((line) => line.startsWith('@@'));
    const meta = first < 0 ? lines : lines.slice(0, first);
    const hunks = first < 0 ? [] : lines.slice(first);
    const named = (prefix) => meta.find((line) => line.startsWith(prefix))?.slice(prefix.length);
    const to = named('rename to ');
    const from = named('rename from ');
    // Without a rename both names are the same, so the header is two equal halves.
    const filename = to === undefined ? unquote(header.slice(0, (header.length - 1) / 2)).slice(2) : unquote(to);
    return {
      filename,
      ...(from !== undefined && { previous_filename: unquote(from) }),
      status: meta.some((line) => line.startsWith('new file mode')) ? 'added' : meta.some((line) => line.startsWith('deleted file mode')) ? 'removed' : to === undefined ? 'modified' : 'renamed',
      additions: hunks.filter((line) => line.startsWith('+')).length,
      deletions: hunks.filter((line) => line.startsWith('-')).length,
      patch: hunks.join('\n').trimEnd(),
      ...(meta.some((line) => /^index 0+\.\.e69de29/.test(line)) && { sha: emptyFile }),
    };
  });
}

const diffFlags = ['-p', '-U0', '-M', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

function listCommits(root, revision, { now, limits: bound }) {
  const log = run(root, ['log', '--first-parent', `--max-count=${bound.commits}`, '--format=%x00%H%x02%P%x02%ct%x02%s%x02%an %ae%x02%b', revision]);
  const listed = log.split('\0').slice(1).map((entry) => {
    const [sha, parents, time, subject, author, body = ''] = entry.split('\x02');
    const list = parents.split(' ').filter(Boolean);
    const number = /^Merge pull request #(\d+)/.exec(subject)?.[1] ?? /\(#(\d+)\)\s*$/.exec(subject)?.[1];
    // GitHub's merge commit is titled by its pull request, in the first line of its message.
    const title = /^Merge pull request #/.test(subject) ? body.split('\n').find((line) => line.trim()) ?? subject : subject;
    return { sha, parent: list[0], date: Number(time) * 1000, title, bot: bot.test(author), number: number && Number(number), kind: list.length > 1 ? 'merge' : number ? 'squash' : 'direct' };
  });
  const recent = listed.filter(({ date }) => date >= now - bound.days * day);
  return { recent, capped: listed.length === bound.commits && recent.length === listed.length };
}

// The lane of a merged change by the rules in force just before it: teralyst.json at its first parent.
// GitHub's file list, which pickLane reads, is built from Git here, and Git cannot know what GitHub saw:
// how many files GitHub counted (the diff is counted instead, so 3,000 files or more is not marked incomplete), its own rename matching,
// and the pull request's own diff before the merge, which can differ from the first-parent diff when the merge had conflicts.
function laneOf(files, rules) {
  if (rules === null) return 'norules';
  if (rules.missing) return 'unknown';
  return pickLane({ files, changedFiles: files.length, rules }).lane;
}

function readChanges(facts, { now, limits: bound }) {
  const { root, revision } = facts.source;
  noHistory(root);
  const { recent, capped } = listCommits(root, revision, { now, limits: bound });
  const started = Date.now();
  const read = [];
  const stopped = capped ? [`only the newest ${bound.commits} commits were read`] : [];
  for (let at = 0; at < recent.length; at += bound.chunk) {
    const chunk = recent.slice(at, at + bound.chunk);
    const out = run(root, ['log', '--no-walk=unsorted', '--stdin', '--root', '--diff-merges=first-parent', ...diffFlags, '--format=%x00%H'], `${chunk.map(({ sha }) => sha).join('\n')}\n`);
    const patches = new Map(out.split('\0').slice(1).map((entry) => [entry.slice(0, 40), parsePatch(entry.slice(41))]));
    read.push(...chunk.map((commit) => ({ ...commit, files: patches.get(commit.sha) ?? [] })));
    if (at + bound.chunk < recent.length && Date.now() - started > bound.seconds * 1000) {
      stopped.push(`read the newest ${read.length} of ${recent.length} commits, because reading them took over ${bound.seconds} seconds`);
      break;
    }
  }
  const merged = read.filter(({ kind, files }) => kind !== 'direct' && files.length);
  const texts = readBlobs(root, [...new Set(merged.filter(({ parent }) => parent).map(({ parent }) => `${parent}:teralyst.json`))]);
  const parsed = new Map();
  const rulesAt = (parent) => {
    const text = texts.get(`${parent}:teralyst.json`);
    if (text === undefined) return null;
    if (!parsed.has(text)) {
      try {
        parsed.set(text, parseRules(text));
      } catch (error) {
        parsed.set(text, { missing: error.message });
      }
    }
    return parsed.get(text);
  };
  const commits = read.map((commit) => {
    const files = commit.files.map(({ filename, previous_filename: was, additions, deletions }) => ({
      path: filename, ...(was && { was }), lines: lockfile.test(filename) || generated.test(filename) ? 0 : additions + deletions,
    }));
    // A bot's "fix(deps)" is an update, not a person fixing a mistake.
    const revert = !commit.bot && revertTitle.test(commit.title);
    return {
      sha: commit.sha,
      parent: commit.parent,
      date: commit.date,
      title: commit.title,
      number: commit.number,
      kind: commit.kind,
      fix: !revert && !commit.bot && fixTitle.test(commit.title),
      revert,
      files,
      docs: files.length > 0 && files.every(({ path, was }) => docsFile.test(path) && (!was || docsFile.test(was))),
      ...(commit.kind !== 'direct' && commit.files.length && { lane: laneOf(commit.files, rulesAt(commit.parent)) }),
    };
  });
  return { since: now - bound.days * day, commits, direct: commits.filter(({ kind }) => kind === 'direct').length, stopped };
}

export const changesOf = (facts, options) => once(facts, options, 'changes', (s) => readChanges(facts, s));
const isMerged = (commit) => commit.lane !== undefined;

export function laneMap(facts, options) {
  state(facts, options);
  const required = facts.required();
  const enforced = required.missing ? { missing: required.missing } : required.unavailable ? false : required.names.includes(laneCheck);
  return { rules: currentRules(facts), enforced, ...(required.unavailable && { advisory: 'this plan has no required checks for a private repository' }) };
}

export function mergedChanges(facts, options) {
  const changes = changesOf(facts, options);
  if (changes.missing) return changes;
  const lanes = Object.fromEntries(buckets.map((name) => [name, { code: 0, docs: 0 }]));
  const merged = changes.commits.filter(isMerged);
  for (const commit of merged) lanes[commit.lane][commit.docs ? 'docs' : 'code'] += 1;
  return { since: changes.since, total: merged.length, lanes, direct: changes.direct, stopped: changes.stopped };
}

// Rework: a later fix changed lines that were written at most 14 days before it. A fix is a commit whose title says so, as fix-needs-failing-test reads it, or a revert.
// For the lines a fix replaced or deleted, `git blame -w -M --first-parent` on its parent names the commit that brought them into the branch, so a pull request merged
// as a merge commit counts as one change and never as rework of itself. Lines that only changed their spacing are not read, and lockfiles and generated files are left out.
// It blames at most `blames` files, newest fix first, and stops after `blameSeconds`. `unread` counts the fixes it did not reach.
function blame(root, parent, path, ranges) {
  const out = run(root, ['blame', '-w', '-M', '--first-parent', '--porcelain', ...ranges.flatMap(([start, end]) => ['-L', `${start},${end}`]), parent, '--', path]);
  const written = new Map();
  const time = new Map();
  const boundary = new Set();
  let current;
  for (const line of out.split('\n')) {
    if (line.startsWith('\t')) continue;
    const head = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
    if (head) {
      current = head[1];
      written.set(current, (written.get(current) ?? 0) + 1);
    } else if (line.startsWith('committer-time ')) time.set(current, Number(line.slice(15)) * 1000);
    else if (line === 'boundary') boundary.add(current);
  }
  return [...written].filter(([sha]) => !boundary.has(sha)).map(([sha, lines]) => ({ lines, time: time.get(sha) }));
}

function readRework(facts, options, { limits: bound }) {
  const { commits } = need(changesOf(facts, options));
  const { root } = facts.source;
  const fixes = commits.filter(({ fix, revert }) => fix || revert);
  const started = Date.now();
  const read = new Map();
  let blames = 0;
  for (const commit of fixes) {
    if (blames >= bound.blames || Date.now() - started > bound.blameSeconds * 1000) break;
    const files = [];
    let cut = false;
    if (commit.parent) {
      for (const file of parsePatch(run(root, ['diff', '-w', ...diffFlags, commit.parent, commit.sha]))) {
        if (file.status === 'added' || lockfile.test(file.filename) || generated.test(file.filename)) continue;
        const ranges = [...file.patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)].map(([, start, count = '1']) => [Number(start), Number(start) + Number(count) - 1, Number(count)])
          .filter(([, , count]) => count > 0);
        if (!ranges.length) continue;
        if (blames >= bound.blames) {
          cut = true;
          break;
        }
        blames += 1;
        try {
          const lines = blame(root, commit.parent, file.previous_filename ?? file.filename, ranges.map(([start, end]) => [start, end]))
            .filter(({ time }) => commit.date - time >= 0 && commit.date - time <= reworkDays * day).reduce((sum, each) => sum + each.lines, 0);
          files.push({ path: file.filename, was: file.previous_filename, reworked: lines });
        } catch {
          files.push({ path: file.filename, was: file.previous_filename, unread: true });
        }
      }
    }
    if (cut) break;
    read.set(commit.sha, files);
  }
  const stopped = read.size < fixes.length ? [`blamed ${blames} files of ${read.size} of the ${fixes.length} fixes and reverts, the newest first, to keep to ${bound.blames} files and ${bound.blameSeconds} seconds`] : [];
  return { read, fixes: fixes.length, stopped };
}

const reworkOf = (facts, options) => once(facts, options, 'rework', (s) => readRework(facts, options, s));

// The first folders of a path, such as apps/web for apps/web/src/index.ts and docs for docs/a.md. A file at the root has none.
function folderOf(path) {
  const parts = path.split('/');
  if (parts.length < 2) return undefined;
  return parts.slice(0, containers.has(parts[0]) && parts.length > 2 ? 2 : 1).join('/');
}

// The folders that changed in the history, as candidates for an area.
export function folders(facts, options) {
  const changes = changesOf(facts, options);
  if (changes.missing) return changes;
  return [...new Set(changes.commits.flatMap(({ files }) => files.flatMap(({ path, was }) => [path, was]).filter(Boolean).map(folderOf).filter(Boolean)))];
}

// The areas a commit touches. A renamed file counts for both names.
const touched = (commit, areas) => new Set(commit.files.flatMap(({ path, was }) => [path, was]).filter(Boolean).map((path) => areaOf(path, areas)?.path).filter(Boolean));

export function areaStats(facts, options) {
  const changes = changesOf(facts, options);
  if (changes.missing) return changes;
  const rules = currentRules(facts);
  if (rules?.missing && !options?.paths) return rules;
  const lanes = new Map((rules?.areas ?? []).map(({ path, lane }) => [path, lane]));
  const paths = options?.paths ?? (rules?.areas ? [...lanes.keys()] : folders(facts, options));
  const areas = paths.map((path) => ({ path }));
  const stats = new Map(paths.map((path) => [path, { path, lane: lanes.get(path), merged: 0, docs: 0, lines: 0, fixes: 0, fixesInside: 0, reverts: 0, reworked: 0 }]));
  const outside = { merged: 0, docs: 0 };
  const rework = reworkOf(facts, options);
  for (const commit of changes.commits) {
    const inside = touched(commit, areas);
    if (isMerged(commit)) {
      if (commit.files.some(({ path, was }) => [path, was].filter(Boolean).some((name) => !areaOf(name, areas)))) outside[commit.docs ? 'docs' : 'merged'] += 1;
      for (const { path, lines } of commit.files) {
        const owner = areaOf(path, areas);
        if (owner) stats.get(owner.path).lines += lines;
      }
    }
    for (const path of inside) {
      const area = stats.get(path);
      if (isMerged(commit)) area[commit.docs ? 'docs' : 'merged'] += 1;
      if (commit.fix) area.fixes += 1;
      if (commit.revert) {
        area.reverts += 1;
        area.lastRevert = Math.max(area.lastRevert ?? 0, commit.date);
      }
      if (rework.read?.get(commit.sha)?.some((file) => file.reworked > 0 && [file.path, file.was].some((name) => name && areaOf(name, areas)?.path === path))) area.reworked += 1;
    }
  }
  const hidden = once(facts, options, 'fixesInside', () => fixesInside(facts, changes));
  for (const commit of hidden.missing ? [] : hidden) {
    for (const path of touched(commit, areas)) stats.get(path).fixesInside += 1;
  }
  return {
    since: changes.since,
    areas: [...stats.values()].sort((a, b) => b.merged - a.merged || (a.path < b.path ? -1 : 1)),
    outside,
    unread: rework.missing ? undefined : rework.fixes - rework.read.size,
    ...(rework.missing && { reworkMissing: rework.missing }),
    stopped: [...changes.stopped, ...(rework.stopped ?? []), ...(hidden.missing ? [`fix commits inside merged branches could not be read: ${hidden.missing}`] : [])],
  };
}

// Fix commits that merge commits brought in: a pull request titled "Add the export" can hold ten of them, and only its title is counted as a change.
// They are the commits that the changes above reached and that are not on the first-parent line, so there are none where pull requests are squashed.
function fixesInside(facts, { commits }) {
  if (!commits.some(({ kind }) => kind === 'merge')) return [];
  const { root, revision } = facts.source;
  const line = new Set(commits.map(({ sha }) => sha));
  const oldest = commits.at(-1).parent;
  const log = run(root, ['log', '--no-merges', '--no-renames', '--name-only', '-i', '-E', '--grep=fix|bug', '--format=%x00%H%x02%an %ae%x02%s%x02', revision, ...(oldest ? [`^${oldest}`] : [])]);
  return log.split('\0').slice(1).map((entry) => {
    const [sha, author, title, names] = entry.split('\x02');
    return { sha, author, title, files: names.split('\n').filter(Boolean).map((path) => ({ path: unquote(path) })) };
  }).filter(({ sha, author, title }) => !line.has(sha) && !bot.test(author) && fixTitle.test(title));
}

const keyOf = ({ playbook, area }) => `${playbook} ${area}`;

// The history of teralyst.json on the first-parent line: each area whose lane changed, when each area last changed, and when each `adopted` entry was added.
export function laneMoves(facts, options) {
  return once(facts, options, 'moves', ({ limits: bound }) => {
    const { root, revision } = facts.source;
    noHistory(root);
    const log = run(root, ['log', '--first-parent', `--max-count=${bound.moves}`, '--format=%H%x02%ct', revision, '--', 'teralyst.json']).split('\n').filter(Boolean)
      .map((line) => ({ sha: line.slice(0, 40), at: Number(line.slice(41)) * 1000 }));
    const texts = readBlobs(root, log.flatMap(({ sha }) => [`${sha}:teralyst.json`, `${sha}^1:teralyst.json`]));
    const version = (name) => {
      if (!texts.has(name)) return { lanes: new Map(), adopted: new Set() };
      try {
        const { areas, adopted } = parseRules(texts.get(name));
        return { lanes: new Map(areas.map(({ path, lane }) => [path, lane])), adopted: new Set(adopted.map(keyOf)) };
      } catch {
        return undefined;
      }
    };
    const moves = [];
    const since = {};
    const addedAt = {};
    let unread = 0;
    for (const { sha, at } of log) {
      const before = version(`${sha}^1:teralyst.json`);
      const after = version(`${sha}:teralyst.json`);
      if (!before || !after) {
        unread += 1;
        continue;
      }
      for (const path of new Set([...before.lanes.keys(), ...after.lanes.keys()])) {
        const [from, to] = [before.lanes.get(path), after.lanes.get(path)];
        if (from === to) continue;
        since[path] ??= at;
        // An area that is not listed is in the person lane.
        const [was, now] = [from ?? 'person', to ?? 'person'];
        if (was !== now) moves.push({ path, from: was, to: now, direction: strictness[now] > strictness[was] ? 'stricter' : 'looser', at, sha });
      }
      for (const key of after.adopted) if (!before.adopted.has(key)) addedAt[key] ??= at;
    }
    return { moves, since, addedAt, unread, stopped: log.length === bound.moves ? [`only the newest ${bound.moves} changes of teralyst.json were read`] : [] };
  });
}

export function suggestions(facts, options) {
  return once(facts, options, 'suggestions', () => {
    const github = need(facts.github());
    const issues = readIssues(github.rest, github);
    return {
      accepted: issues.filter(({ open, completed }) => !open && completed).length,
      declined: issues.filter(({ open, completed }) => !open && !completed).length,
      open: issues.filter(({ open }) => open).length,
    };
  });
}

// The issues Teralyst opened, counted for each playbook name found in them. Names come from the issues, so a caller must check them against its own list.
export function offers(facts, options) {
  return once(facts, options, 'offers', () => {
    const github = need(facts.github());
    const found = readIssues(github.rest, github);
    return [...new Set(found.map(({ playbook }) => playbook))].map((playbook) => {
      const own = found.filter((issue) => issue.playbook === playbook);
      return { playbook, offered: own.length, accepted: own.filter(({ open, completed }) => !open && completed).length, declined: own.filter(({ open, completed }) => !open && !completed).length };
    });
  });
}

// Runs a playbook's check again. A playbook that no longer applies is read as in place, which includes one that never did.
function recheck(facts, options, name) {
  const { memo } = state(facts, options);
  if (!memo.has(`recheck ${name}`)) {
    const playbook = playbooks.find((each) => each.name === name);
    let result;
    try {
      const outcome = playbook?.detect(facts);
      result = !playbook ? { status: 'unknown', reason: 'this version of Teralyst has no playbook of that name' }
        : outcome.applies ? { status: 'applies-again' }
          : outcome.applies === false ? { status: 'in-place' } : { status: 'unknown', reason: outcome.unknown };
    } catch (error) {
      result = { status: 'unknown', reason: `its check failed: ${plain(error.message)}` };
    }
    memo.set(`recheck ${name}`, result);
  }
  return memo.get(`recheck ${name}`);
}

// Each `adopted` entry added more than 30 days ago has its playbook's check run again. The check reads the whole repository, not only the entry's area.
export function stillInPlace(facts, options) {
  return once(facts, options, 'in place', (s) => {
    const rules = currentRules(facts);
    if (rules?.missing) throw new Unreadable(rules.missing);
    const moves = laneMoves(facts, options);
    const entries = (rules?.adopted ?? []).map((entry) => {
      const addedAt = moves.addedAt?.[keyOf(entry)];
      const base = { ...entry, proven: isCiRun(entry.provenBy) ? 'ci' : 'team', addedAt };
      if (addedAt === undefined) return { ...base, status: 'unknown', reason: moves.missing ?? 'when it was added is not in the history of teralyst.json' };
      return s.now - addedAt <= inPlaceDays * day ? { ...base, status: 'not-due' } : { ...base, ...recheck(facts, options, entry.playbook) };
    });
    return { entries };
  });
}

// The most recently updated merged pull requests, which is a lighter read than the one the playbooks use, because only the reviews are needed.
const approvalsQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 60, states: MERGED, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { createdAt mergedAt author { login __typename } reviews(first: 20) { nodes { state submittedAt author { login __typename } } } }
    }
  }
}`;
const isBot = (who) => who?.__typename === 'Bot' || /\[bot\]$/.test(who?.login ?? '');

// From a pull request being opened to the first approval of someone who is not its author or a bot, over the ones merged in the last 90 days that were approved.
export function approvalTime(facts, options) {
  return once(facts, options, 'approval time', (s) => {
    const github = need(facts.github());
    const { nodes } = github.graphql(approvalsQuery).pullRequests;
    const pulls = nodes.filter(({ author, mergedAt }) => !isBot(author) && Date.parse(mergedAt) >= s.now - s.limits.days * day);
    const waits = pulls.flatMap(({ createdAt, author, reviews }) => {
      const first = Math.min(...reviews.nodes.filter(({ state, author: who }) => state === 'APPROVED' && !isBot(who) && who?.login !== author?.login).map(({ submittedAt }) => Date.parse(submittedAt)));
      const made = Date.parse(createdAt);
      return Number.isFinite(first) && first >= made ? [first - made] : [];
    }).sort((a, b) => a - b);
    return { median: waits.length ? (waits[Math.floor((waits.length - 1) / 2)] + waits[Math.floor(waits.length / 2)]) / 2 : undefined, count: waits.length, of: pulls.length };
  });
}

function hasWorkingProof(facts, options, path) {
  const github = need(facts.github());
  const { artifacts } = github.rest(`repos/${github.owner}/${github.name}/actions/artifacts?name=${encodeURIComponent(proofName(path))}&per_page=100`);
  return artifacts.some(({ expired, size_in_bytes: size, expires_at: expires }) => !expired && size > 0 && !(Date.parse(expires) <= state(facts, options).now));
}

// Whether one of the linked Actions runs failed, which is what a planted bug should do. Undefined, with the reason, when the only ones left could not be read.
function sawFailure(facts, links) {
  let why;
  for (const link of links) {
    try {
      const [, repository, id] = ciRun.exec(link);
      if (need(facts.github()).rest(`repos/${repository}/actions/runs/${id}`).conclusion === 'failure') return { failed: true };
    } catch (error) {
      why = plain(error.message.replace(/^gh could not read them: /, ''));
    }
  }
  return why === undefined ? { failed: false } : { why };
}

// What each area still needs before a person may move it one lane. Eligible is not safe, and only a person changes a lane.
// person to proof: required checks, a playbook with a link to an Actions run that failed, and proof that works. proof to checks: stop-hidden-flakes and protect-the-tests in place,
// 10 merged changes at least 14 days old since the last move with no reverts and at most one follow-up fix, and teralyst/lane required, which `checks` never goes without.
// Changes older than the 90 days that were read are not counted, so an old move can only make an area look less ready.
export function eligibility(facts, options) {
  const rules = currentRules(facts);
  if (rules?.missing) return rules;
  const s = state(facts, options);
  const changes = changesOf(facts, options);
  const moves = laneMoves(facts, options);
  const required = facts.required();
  const { enforced } = laneMap(facts, options);
  return (rules?.areas ?? []).map(({ path, lane }) => {
    const met = [];
    const unmet = [];
    const unknown = [];
    const judge = (text, yes) => (yes === undefined ? unknown : yes ? met : unmet).push(text);
    const to = { person: 'proof', proof: 'checks' }[lane];
    const adopted = rules.adopted.filter((entry) => entry.area === path);
    if (to === 'proof') {
      if (required.missing) unknown.push(`whether the default branch requires checks could not be read: ${required.missing}`);
      else judge('the default branch requires checks', required.unavailable ? false : required.names.length > 0);
      const { failed, why } = sawFailure(facts, adopted.map(({ provenBy }) => provenBy).filter(isCiRun));
      if (why) unknown.push(`whether the Actions run that a playbook links to failed could not be read: ${why}`);
      else judge('a playbook adopted here links to an Actions run that failed', failed);
      try {
        judge('an unexpired proof artifact exists', hasWorkingProof(facts, options, path));
      } catch (error) {
        unknown.push(`whether proof works could not be read: ${error instanceof Unreadable ? error.message : plain(error.message.replace(/^gh could not read them: /, ''))}`);
      }
    }
    if (to === 'checks') {
      for (const name of ['stop-hidden-flakes', 'protect-the-tests']) {
        if (!adopted.some(({ playbook }) => playbook === name)) unmet.push(`\`${name}\` is adopted here`);
        else {
          const { status, reason } = recheck(facts, options, name);
          if (status === 'unknown') unknown.push(`whether \`${name}\` is still in place is unknown: ${reason}`);
          else judge(`\`${name}\` is in place`, status === 'in-place');
        }
      }
      if (changes.missing || moves.missing) unknown.push(`the changes since the last move could not be read: ${changes.missing ?? moves.missing}`);
      else {
        const from = Math.max(changes.since, moves.since[path] ?? 0);
        const mine = changes.commits.filter((commit) => commit.date >= from && touched(commit, rules.areas).has(path));
        const old = mine.filter((commit) => isMerged(commit) && !commit.docs && commit.date <= s.now - settledDays * day).length;
        const reverts = mine.filter(({ revert }) => revert).length;
        const fixes = mine.filter(({ fix }) => fix).length;
        judge(`merged changes at least ${settledDays} days old since the last move: ${old} (it needs ${settledChanges})`, old >= settledChanges);
        judge(`reverts since the last move: ${reverts} (it needs none)`, reverts === 0);
        judge(`follow-up fixes since the last move: ${fixes} (at most one)`, fixes <= 1);
      }
      if (enforced.missing) unknown.push(`whether \`${laneCheck}\` is required could not be read: ${enforced.missing}`);
      else judge(`\`${laneCheck}\` is a required check`, enforced);
    }
    return { path, lane, to: to ?? null, eligible: !to || unmet.length ? false : unknown.length ? undefined : true, met, unmet, unknown };
  });
}
