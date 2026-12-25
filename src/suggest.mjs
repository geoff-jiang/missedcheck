import { readFacts } from './facts.mjs';
import { npxNote, plain } from './markdown.mjs';
import { playbooks } from './playbooks/index.mjs';

export const notBuilt = 'not built yet';

// A reason is one line of a list. A name with a line break in it must not start a line of its own.
const line = (text) => text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');

function describe({ name, title, cost, steps, proof, undo }, outcome, waitingFor) {
  if (outcome.applies) {
    const { why, key, fill } = outcome;
    return { name, title, status: 'applies', why: why.map(line), key, cost, waitingFor, steps: steps(fill), proof: proof(fill), undo: undo(fill) };
  }
  if (outcome.applies === false) return { name, title, status: 'does-not-apply', reason: line(outcome.because) };
  return { name, title, status: 'unknown', reason: line(outcome.unknown) };
}

// Playbooks in order, until the first suggestion unless `all`. One whose `after` playbooks still apply waits.
export function choose(facts, list, all) {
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
    const waitingFor = outcome.applies ? playbook.after.filter((name) => outcomeOf(list.find((other) => other.name === name)).applies) : [];
    const result = describe(playbook, outcome, waitingFor);
    results.push(result);
    if (result.status === 'applies' && !waitingFor.length) suggestion ??= result;
  }
  return { revision: facts.source.revision, suggestion: suggestion ?? null, results };
}

export const suggest = (directory, { ref, all = false, github } = {}) => choose(readFacts(directory, { ref, github }), playbooks, all);

// One playbook by name, for an agent that decides what files cannot show. Steps are included whenever the check could fill them in.
export function suggestOnly(directory, name, { ref, github } = {}) {
  const playbook = playbooks.find((each) => each.name === name);
  if (!playbook) throw new Error(`Unknown playbook. Choose one of: ${playbooks.map((each) => each.name).join(', ')}`);
  const facts = readFacts(directory, { ref, github });
  const { results: [result] } = choose(facts, [playbook, ...playbooks.filter((each) => playbook.after.includes(each.name))], true);
  const { fill } = result.status === 'applies' ? {} : playbook.detect(facts);
  const { title, cost } = playbook;
  return { revision: facts.source.revision, ...result, ...(fill && { title, cost, steps: playbook.steps(fill), proof: playbook.proof(fill), undo: playbook.undo(fill) }) };
}

export function formatOnly({ revision, name, title, status, reason, why, waitingFor, steps, proof, undo, cost }) {
  const head = `# ${title}\n\nRevision ${revision.slice(0, 7)}. Playbook \`${name}\`. Read-only: nothing has been changed.\n\n`;
  const wait = waitingFor?.length ? `Do ${waitingFor.map((other) => `\`${other}\``).join(', ')} first.\n\n` : '';
  if (status === 'applies') return `${head}${wait}${suggestionSections({ why, steps, proof, undo, cost })}\n\n${npxNote}\n`;
  const verdict = `${status === 'unknown' ? 'This could not be decided' : 'This does not apply'}: ${reason}`;
  return steps ? `${head}${suggestionSections({ why: [`${verdict}. The steps are here in case you or the team decide otherwise.`], steps, proof, undo, cost })}\n\n${npxNote}\n` : `${head}${verdict}.\n`;
}

const numbered = (steps) => steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
const reasons = (results) => results.map(({ name, status, reason, waitingFor }) => (waitingFor?.length
  ? `- \`${name}\` applies, but only after ${waitingFor.map((other) => `\`${other}\``).join(', ')} stops applying`
  : `- \`${name}\` ${status === 'unknown' ? 'could not be decided' : 'does not apply'}: ${reason}`)).join('\n');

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

export function formatSuggestion({ revision, suggestion, results }) {
  const open = results.filter(({ status, reason }) => status === 'unknown' && reason !== notBuilt);
  const unbuilt = results.filter(({ reason }) => reason === notBuilt).length;
  const notes = [
    ...(open.length ? [`Could not be decided, because a fact could not be read:\n${reasons(open)}`] : []),
    ...(unbuilt ? [`${unbuilt} more ${unbuilt === 1 ? 'playbook is' : 'playbooks are'} not built yet.`] : []),
  ];
  if (!suggestion) {
    const rest = results.filter(({ status, waitingFor }) => status === 'does-not-apply' || waitingFor?.length);
    return `Revision ${revision.slice(0, 7)}. Nothing to suggest right now.

${rest.length ? `${reasons(rest)}\n\n` : ''}${notes.join('\n\n')}${notes.length ? '\n' : ''}`;
  }
  const { name, title } = suggestion;
  return `# ${title}

Revision ${revision.slice(0, 7)}. Playbook \`${name}\`. Read-only: nothing has been changed.

${suggestionSections(suggestion)}

${npxNote}
${notes.length ? `\n${notes.join('\n\n')}\n` : ''}`;
}

export function formatAll({ revision, results }) {
  const row = ({ name, status, why, reason, waitingFor }) => (status === 'applies'
    ? `- \`${name}\`: applies. ${why[0]}${waitingFor.length ? ` Wait: ${waitingFor.map((other) => `\`${other}\``).join(', ')} comes first.` : ''}`
    : `- \`${name}\`: ${status === 'unknown' ? 'unknown' : 'does not apply'}. ${reason}`);
  return `# Playbooks for revision ${revision.slice(0, 7)}\n\n${results.map(row).join('\n')}\n`;
}
