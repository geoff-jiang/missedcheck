import { readFacts } from './facts.mjs';
import { currentRules } from './lanes.mjs';
import { code, npxNote, plain } from './markdown.mjs';
import { playbooks } from './playbooks/index.mjs';

// A reason is one line of a list. A name with a line break in it must not start a line of its own.
const line = (text) => text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');

function describe({ name, title, cost, steps, proof, undo }, outcome, waitingFor, skip) {
  // A playbook that does not apply says so, skipped or not. One that applies or is unknown keeps quiet.
  if (skip && outcome.applies !== false) return { name, title, status: 'skipped', reason: line(plain(skip.reason)).replace(/\.+$/, ''), ...(outcome.applies && { why: outcome.why.map(line) }) };
  if (outcome.applies) {
    const { why, key, fill } = outcome;
    return { name, title, status: 'applies', why: why.map(line), key, cost, waitingFor, steps: steps(fill), proof: proof(fill), undo: undo(fill) };
  }
  if (outcome.applies === false) return { name, title, status: 'does-not-apply', reason: line(outcome.because) };
  return { name, title, status: 'unknown', reason: line(outcome.unknown) };
}

// What the team said no to in teralyst.json, and what is wrong with that list.
function readSkips(facts) {
  const rules = currentRules(facts);
  if (rules?.missing) return { skips: new Map(), unreadable: `What the team skipped is unknown: ${plain(rules.missing)}.` };
  const skips = new Map((rules?.skipped ?? []).map((entry) => [entry.playbook, entry]));
  const wrong = [...skips.keys()].filter((name) => !playbooks.some((each) => each.name === name));
  return { skips, notes: wrong.map((name) => `${code('teralyst.json')} skips ${code(name)}, but this version has no playbook of that name.`) };
}

// Playbooks in order, until the first suggestion unless `all`. One whose `after` playbooks still apply waits, but not for one the team skipped.
export function choose(facts, list, all) {
  const { skips, unreadable, notes = [unreadable] } = readSkips(facts);
  const outcomes = new Map();
  const outcomeOf = (playbook) => {
    if (!outcomes.has(playbook.name)) {
      let outcome;
      try {
        outcome = playbook.detect(facts);
      } catch (error) {
        outcome = { unknown: `its check failed: ${plain(error.message)}` };
      }
      outcomes.set(playbook.name, outcome);
    }
    return outcomes.get(playbook.name);
  };
  const results = [];
  let suggestion;
  for (const playbook of list) {
    if (suggestion && !all) break;
    const outcome = outcomeOf(playbook);
    const waitingFor = outcome.applies ? playbook.after.filter((name) => !skips.has(name) && outcomeOf(list.find((other) => other.name === name)).applies) : [];
    const result = describe(playbook, outcome, waitingFor, skips.get(playbook.name));
    results.push(result);
    if (result.status === 'applies' && !waitingFor.length) suggestion ??= result;
  }
  return { revision: facts.source.revision, suggestion: suggestion ?? null, results, notes, ...(unreadable && { unreadable }) };
}

/**
 * @param {string} directory
 * @param {{ ref?: string, all?: boolean, github?: any }} [options]
 */
export const suggest = (directory, { ref, all = false, github } = {}) => choose(readFacts(directory, { ref, github }), playbooks, all);

// One playbook by name, for an agent that decides what files cannot show. Steps are included whenever the check could fill them in.
/**
 * @param {string} directory
 * @param {string} name
 * @param {{ ref?: string, github?: any }} [options]
 */
export function suggestOnly(directory, name, { ref, github } = {}) {
  const playbook = playbooks.find((each) => each.name === name);
  if (!playbook) throw new Error(`Unknown playbook. Choose one of: ${playbooks.map((each) => each.name).join(', ')}`);
  const facts = readFacts(directory, { ref, github });
  const { results: [result] } = choose(facts, [playbook, ...playbooks.filter((each) => playbook.after.includes(each.name))], true);
  const { fill } = result.status === 'applies' ? {} : playbook.detect(facts);
  const { title, cost } = playbook;
  return { revision: facts.source.revision, ...result, ...(fill && { title, cost, steps: playbook.steps(fill), proof: playbook.proof(fill), undo: playbook.undo(fill) }) };
}

const sayNo = (name) => `To say no for good, add \`{ "playbook": "${name}", "reason": "<why>" }\` to \`skipped\` in \`teralyst.json\`. Remove the entry to hear about it again.`;
const said = (notes) => (notes?.length ? `\n${notes.map((note) => `- ${note}`).join('\n')}\n` : '');

export function formatOnly({ revision, name, title, status, reason, why, waitingFor, steps, proof, undo, cost }) {
  const head = `# ${title}\n\nRevision ${revision.slice(0, 7)}. Playbook \`${name}\`. Read-only: nothing has been changed.\n\n`;
  const wait = waitingFor?.length ? `Do ${waitingFor.map((other) => `\`${other}\``).join(', ')} first.\n\n` : '';
  if (status === 'applies') return `${head}${wait}${suggestionSections({ why, steps, proof, undo, cost })}\n\n${sayNo(name)}\n\n${npxNote}\n`;
  const verdict = `${status === 'skipped' ? 'The team skipped this in `teralyst.json`' : status === 'unknown' ? 'This could not be decided' : 'This does not apply'}: ${reason}`;
  return steps ? `${head}${suggestionSections({ why: [`${verdict}. The steps are here in case you or the team decide otherwise.`], steps, proof, undo, cost })}\n\n${npxNote}\n` : `${head}${verdict}.\n`;
}

const numbered = (steps) => steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
const reasons = (results) => results.map(({ name, status, reason, waitingFor }) => (waitingFor?.length
  ? `- \`${name}\` applies, but only after ${waitingFor.map((other) => `\`${other}\``).join(', ')} stops applying`
  : `- \`${name}\` ${status === 'skipped' ? 'is skipped by the team' : status === 'unknown' ? 'could not be decided' : 'does not apply'}: ${reason}`)).join('\n');

export const suggestionSections = ({ why, steps, proof, undo, cost }) => `## Why it applies here

${why.map((sentence) => `- ${sentence}`).join('\n')}

## Steps for your coding agent

${numbered(steps)}

## How to prove it works

${proof}

## How to undo it

${undo}

## Cost and risk

${cost}`;

export function formatSuggestion({ revision, suggestion, results, notes: warnings }) {
  const open = results.filter(({ status }) => status === 'unknown');
  const notes = open.length ? [`Could not be decided, because a fact could not be read:\n${reasons(open)}`] : [];
  if (!suggestion) {
    const rest = results.filter(({ status, waitingFor }) => ['does-not-apply', 'skipped'].includes(status) || waitingFor?.length);
    return `Revision ${revision.slice(0, 7)}. Nothing to suggest right now.

${rest.length ? `${reasons(rest)}\n\n` : ''}${notes.join('\n\n')}${notes.length ? '\n' : ''}${said(warnings)}`;
  }
  const { name, title } = suggestion;
  return `# ${title}

Revision ${revision.slice(0, 7)}. Playbook \`${name}\`. Read-only: nothing has been changed.

${suggestionSections(suggestion)}

${sayNo(name)}

${npxNote}
${notes.length ? `\n${notes.join('\n\n')}\n` : ''}${said(warnings)}`;
}

export function formatAll({ revision, results, notes }) {
  const row = ({ name, status, why, reason, waitingFor }) => (status === 'applies'
    ? `- \`${name}\`: applies. ${why[0]}${waitingFor.length ? ` Wait: ${waitingFor.map((other) => `\`${other}\``).join(', ')} comes first.` : ''}`
    : status === 'skipped' ? `- \`${name}\`: skipped by the team: ${reason}.${why ? ` What it found: ${why[0]}` : ''}`
    : `- \`${name}\`: ${status === 'unknown' ? 'unknown' : 'does not apply'}. ${reason}`);
  return `# Playbooks for revision ${revision.slice(0, 7)}\n\n${results.map(row).join('\n')}\n${said(notes)}`;
}
