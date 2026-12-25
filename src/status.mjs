import { readFacts } from './facts.mjs';
import { currentRules } from './lanes.mjs';
import { approvalTime, areaStats, eligibility, laneMap, laneMoves, mergedChanges, stillInPlace, suggestions } from './measures.mjs';
import { code, npxNote, plain } from './markdown.mjs';

// `teralyst status`: where a team stands, from Git, GitHub and teralyst.json. It only reads, and a fact that cannot be read is unknown, with the reason.
//   readStatus(directory, { ref, github, now }) -> { revision, map, merged, areas, moves, suggestions, adopted, approval, eligibility, next, seconds }, which is also what --json prints
//   formatStatus(status)                        -> text for people, with everything from the repository and GitHub escaped
// The numbers come from src/measures.mjs. Nothing here says that a playbook caused a change: it shows what happened, and what a person may decide.

// Playbooks a team carries out one area at a time. The others cover the whole repository at once.
export const perArea = new Set(['show-your-work', 'no-new-any']);
const stricter = { checks: 'proof', proof: 'person' };

// One step only. A revert in an area suggests a stricter lane; then an area that meets the bar; then the busiest area without a playbook that is still in place in another area after 30 days.
function nextStep({ map, areas, moves, adopted, eligibility: bars }) {
  if (!map.rules || map.rules.missing || areas.missing) return null;
  // A revert from before the last move was already answered by that move.
  const reverted = areas.areas.filter(({ path, lastRevert, lane }) => stricter[lane] && lastRevert > (moves.since?.[path] ?? 0)).sort((a, b) => b.reverts - a.reverts)[0];
  if (reverted) return { kind: 'stricter', path: reverted.path, from: reverted.lane, to: stricter[reverted.lane], reverts: reverted.reverts };
  const ready = areas.areas.find(({ path }) => bars.find?.((bar) => bar.path === path)?.eligible === true);
  if (ready) return { kind: 'eligible', path: ready.path, from: ready.lane, to: bars.find((bar) => bar.path === ready.path).to };
  const kept = new Map();
  for (const { playbook, area, status } of adopted.entries ?? []) if (status === 'in-place' && perArea.has(playbook)) kept.set(playbook, [...(kept.get(playbook) ?? []), area]);
  for (const { path } of areas.areas) {
    const playbook = [...kept].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).find(([, owners]) => !owners.includes(path) && owners.length > 0)?.[0];
    if (playbook) return { kind: 'playbook', playbook, path, kept: kept.get(playbook) };
  }
  return null;
}

/**
 * @param {string} directory
 * @param {{ ref?: string, github?: any, now?: number }} [options]
 */
export function readStatus(directory, { ref = 'HEAD', github, now } = {}) {
  const facts = readFacts(directory, { ref, github });
  const options = { now };
  const rules = currentRules(facts);
  // Without a readable teralyst.json there is no map to measure, and `start` is where one is made. GitHub is not asked.
  if (!rules || rules.missing) return { revision: facts.source.revision, map: { rules, enforced: undefined }, next: null };
  const seconds = {};
  const timed = (name, measure) => {
    const started = Date.now();
    const result = measure(facts, options);
    seconds[name] = Math.round((Date.now() - started) / 100) / 10;
    return result;
  };
  const map = timed('required checks', laneMap);
  const status = { revision: facts.source.revision, map };
  const result = {
    ...status,
    merged: timed('merged changes', mergedChanges),
    areas: timed('areas and rework', areaStats),
    moves: timed('lane moves', laneMoves),
    suggestions: timed('suggestions', suggestions),
    adopted: timed('improvements after 30 days', stillInPlace),
    approval: timed('time to approval', approvalTime),
    eligibility: timed('what each area needs', eligibility),
  };
  return { ...result, next: nextStep(result), seconds };
}

const date = (ms) => new Date(ms).toISOString().slice(0, 10);
const unknown = (fact) => `Unknown: ${fact.missing}.`;
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hours = (ms) => (ms < 48 * 36e5 ? `${Number((ms / 36e5).toFixed(1))} hours` : `${Number((ms / 864e5).toFixed(1))} days`);
const shownBy = ({ proven, provenBy }) => (proven === 'ci' ? `Links to an Actions run: ${code(provenBy)}` : `Shown by the team: ${code(provenBy)}`);

function formatMap({ rules, enforced, advisory }) {
  if (rules.missing) return [`Unknown: ${plain(rules.missing)}. Until it is fixed, the current rules cannot be shown.`];
  return [
    ...(rules.areas.length ? rules.areas.map(({ path, lane }) => `- ${code(path)}: ${lane}`) : ['- No area is listed, so everything is in the person lane.']),
    `Everything else is in the person lane. Size limit: ${rules.sizeLimit} lines. One-way doors: ${rules.oneWayDoors.length ? rules.oneWayDoors.map(code).join(', ') : 'none listed'}, besides teralyst.json, .github and code owners.`,
    enforced.missing ? `Whether ${code('teralyst/lane')} is a required check is unknown: ${plain(enforced.missing)}.`
      : enforced ? `${code('teralyst/lane')} is a required check, so GitHub enforces the lanes.`
        : `Not enforced: ${code('teralyst/lane')} is not a required check${advisory ? `, and ${plain(advisory)}` : ''}.`,
  ];
}

function formatMerged(merged) {
  if (merged.missing) return [unknown({ missing: plain(merged.missing) })];
  const { lanes, direct } = merged;
  const names = { person: 'person', proof: 'proof', checks: 'checks', norules: 'before there was a teralyst.json', unknown: 'rules that could not be read' };
  const rows = Object.entries(lanes).filter(([name, { code: made, docs }]) => made + docs > 0 || ['person', 'proof', 'checks'].includes(name))
    .map(([name, { code: made, docs }]) => `- ${names[name]}: ${count(made, 'change')}${docs ? `, and ${count(docs, 'documentation change')} on their own` : ''}`);
  return [
    `Since ${date(merged.since)}. Each change is judged by the ${code('teralyst.json')} that was in force just before it merged.`,
    ...rows,
    ...(direct ? [`Not counted: ${count(direct, 'commit')} on the branch without a pull request number.`] : []),
    ...merged.stopped.map((why) => `Stopped early: ${plain(why)}.`),
  ];
}

function formatAreas(areas) {
  if (areas.missing) return [unknown({ missing: plain(areas.missing) })];
  return [
    ...areas.areas.map((area) => `- ${code(area.path)}${area.lane ? ` (${area.lane})` : ''}: ${area.merged} merged${area.docs ? `, ${area.docs} of documentation only` : ''}, ${count(area.lines, 'line')}, ${count(area.fixes, 'fix', 'fixes')}${area.fixesInside ? ` (and ${count(area.fixesInside, 'fix commit')} inside merged branches)` : ''}, ${count(area.reverts, 'revert')}, ${area.reworked} reworked within 14 days`),
    ...(areas.reworkMissing ? [`Rework is unknown: ${plain(areas.reworkMissing)}.`] : areas.unread ? [`${count(areas.unread, 'fix', 'fixes')} could not be checked for rework in time.`] : []),
    ...areas.stopped.map((why) => `Stopped early: ${plain(why)}.`),
    'Rework means that a later fix changed lines written at most 14 days before it.',
  ];
}

function formatEligibility(bars) {
  if (bars.missing) return [unknown({ missing: plain(bars.missing) })];
  return bars.filter(({ to }) => to).flatMap(({ path, lane, to, eligible, unmet, unknown: open }) => [
    `- ${code(path)}, ${lane} to ${to}: ${eligible === true ? 'eligible' : eligible === false ? 'not yet' : 'unknown'}.`,
    ...unmet.map((text) => `  - Missing: ${text}.`),
    ...open.map((text) => `  - Unknown: ${text}.`),
  ]);
}

function sayNext(next) {
  if (next.kind === 'stricter') return `${count(next.reverts, 'revert')} in ${code(next.path)}, which is in the ${next.from} lane. Consider the ${next.to} lane.`;
  if (next.kind === 'eligible') return `${code(next.path)} meets the bar to move from ${next.from} to ${next.to}. Eligible does not mean safe, and only a person changes a lane.`;
  return `${code(next.playbook)} was kept in ${next.kept.map(code).join(', ')}. ${code(next.path)} is the busiest area without it. ${code('teralyst start')} walks your agent through it.`;
}

const sections = ({ map, merged, areas, moves, suggestions: advice, adopted, approval, eligibility: bars, next }) => {
  /** @type {[string, string[]][]} */
  const out = [['Map', formatMap(map)], ['Merged changes', formatMerged(merged)], ['Areas', formatAreas(areas)]];
  out.push(['Suggestions', advice.missing ? [unknown({ missing: plain(advice.missing) })] : [`${advice.accepted} accepted, ${advice.declined} declined, ${advice.open} open, of the issues Teralyst opened.`]]);
  out.push(['Improvements after 30 days', adopted.missing ? [unknown({ missing: plain(adopted.missing) })] : adopted.entries.length ? adopted.entries.map((entry) => {
    const how = { 'in-place': 'its check was run again and does not apply', 'applies-again': 'its check was run again and applies again', 'not-due': 'not checked yet, it is younger than 30 days', unknown: `unknown: ${plain(entry.reason ?? 'no reason was given')}` }[entry.status];
    return `- ${code(entry.playbook)} in ${code(entry.area)}, added ${entry.addedAt === undefined ? 'on an unknown date' : date(entry.addedAt)}: ${how}. ${shownBy(entry)}.`;
  }) : ['None adopted yet.']]);
  out.push(['Lane moves', moves.missing ? [unknown({ missing: plain(moves.missing) })] : moves.moves.length
    ? [...moves.moves.slice(0, 10).map(({ at, path, from, to, direction }) => `- ${date(at)} ${code(path)}: ${from} to ${to} (${direction})`), ...(moves.unread ? [`${count(moves.unread, 'version')} of teralyst.json could not be read.`] : [])]
    : ['No area has moved.']]);
  out.push(['Time to approval', approval.missing ? [unknown({ missing: plain(approval.missing) })] : approval.count
    ? [`Median ${hours(approval.median)} from opening to the first approval, over ${approval.count} of the last ${approval.of} merged pull requests. Background only.`] : ['No approval was found in the recent merged pull requests.']]);
  out.push(['What each area needs to move', formatEligibility(bars)]);
  out.push(['Next step', [next ? sayNext(next) : 'Nothing stands out in these numbers.']]);
  return out;
};

// A read of a large repository or a slow network says which parts took the time, so a long wait is not a mystery.
const slow = ({ seconds = {} }) => {
  const total = Object.values(seconds).reduce((sum, each) => sum + each, 0);
  const worst = Object.entries(seconds).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, took]) => `${name} ${took}`);
  return total > 30 ? [`## Time taken\n\n${Math.round(total)} seconds. The slowest parts, in seconds: ${worst.join(', ')}.`] : [];
};

export function formatStatus(status) {
  const { revision, map, next } = status;
  const head = `# Teralyst status\n\nRevision ${revision.slice(0, 7)}. Read-only: nothing has been changed.`;
  if (!map.rules) return `${head}\n\nThere is no ${code('teralyst.json')} at this revision, so there is no map of lanes to show.\nRun ${code('teralyst start')} to choose a first area.\n\n${npxNote}\n`;
  if (map.rules.missing) return `${head}\n\n## Map\n\n${formatMap(map).join('\n')}\n\n${npxNote}\n`;
  return `${head}\n\n${[...sections({ ...status, next }).map(([title, lines]) => `## ${title}\n\n${lines.join('\n')}`), ...slow(status), npxNote].join('\n\n')}\n`;
}
