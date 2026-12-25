import { readFileSync } from 'node:fs';
import { readFacts } from './facts.mjs';
import { currentRules } from './lanes.mjs';
import { areaStats, offers, stillInPlace } from './measures.mjs';
import { playbooks } from './playbooks/index.mjs';

// `teralyst status --share`: a summary that a person reads and may choose to send to us. Nothing is sent by this tool.
//   readShare(directory, { ref, github, now }) -> { version, areas, fixes, reworked, playbooks: [{ name, offered, accepted, declined, adopted, inPlace }] }
//   formatShare(share)                          -> text
// Everything in it comes from an allow-list: names of the playbooks in this version, the lanes, ranges, 'unknown' and the version.
// Text from the repository or GitHub is never copied. It only decides which of these fixed values is chosen, and a playbook name found in
// an issue or in teralyst.json is looked up in the list and never printed from the source.

const lanes = ['person', 'proof', 'checks'];
const steps = [[0, '0'], [1, '1'], [4, '2 to 4'], [9, '5 to 9'], [Infinity, '10 or more']];
const range = (count) => steps.find(([most]) => count <= most)[1];
const version = () => {
  const text = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  return /^\d+\.\d+\.\d+$/.test(text) ? text : 'unknown';
};

/**
 * @param {string} directory
 * @param {{ ref?: string, github?: any, now?: number }} [options]
 */
export function readShare(directory, { ref = 'HEAD', github, now } = {}) {
  const facts = readFacts(directory, { ref, github });
  const options = { now };
  const rules = currentRules(facts);
  // Without a teralyst.json there are no areas, and areaStats would rank folders instead.
  const stats = rules?.missing ? rules : rules ? areaStats(facts, options) : { areas: [] };
  const sent = offers(facts, options);
  const kept = stillInPlace(facts, options);
  const rows = playbooks.map(({ name }) => {
    const own = sent.missing ? undefined : sent.find(({ playbook }) => playbook === name);
    const entries = kept.missing ? undefined : kept.entries.filter(({ playbook }) => playbook === name);
    const count = (value) => (value === undefined ? 'unknown' : range(value));
    return {
      name,
      offered: sent.missing ? 'unknown' : range(own?.offered ?? 0),
      accepted: sent.missing ? 'unknown' : range(own?.accepted ?? 0),
      declined: sent.missing ? 'unknown' : range(own?.declined ?? 0),
      adopted: count(entries?.length),
      inPlace: count(entries?.filter(({ status }) => status === 'in-place').length),
    };
  });
  return {
    version: version(),
    areas: rules?.missing ? Object.fromEntries(lanes.map((lane) => [lane, 'unknown'])) : Object.fromEntries(lanes.map((lane) => [lane, range((rules?.areas ?? []).filter((area) => area.lane === lane).length)])),
    fixes: stats.missing ? 'unknown' : range(stats.areas.reduce((sum, { fixes }) => sum + fixes, 0)),
    reworked: stats.missing || stats.reworkMissing ? 'unknown' : range(stats.areas.reduce((sum, { reworked }) => sum + reworked, 0)),
    // A playbook that was not offered, adopted or unknown is not listed.
    playbooks: rows.filter((row) => Object.entries(row).some(([key, value]) => key !== 'name' && value !== '0')),
  };
}

export function formatShare({ version: number, areas, fixes, reworked, playbooks: rows }) {
  const lines = [
    '# Teralyst status, to share',
    '',
    'This is confidential, not anonymous: if you send it to us, we know who sent it. Teralyst sends nothing. You read it, and you choose whether to send it.',
    '',
    'It holds only the names of Teralyst playbooks, fixed labels, ranges and the version. It holds no repository, people, file, area or branch names, no code, paths, commands or issue text, and no links, commit IDs or hashes of any of these.',
    '',
    `Teralyst version: ${number}`,
    '',
    '## Playbooks',
    '',
    ...(rows.length ? rows.map(({ name, offered, accepted, declined, adopted, inPlace }) => `- \`${name}\`: offered ${offered}, accepted ${accepted}, declined ${declined}, adopted ${adopted}, still in place ${inPlace}`)
      : ['None was offered, accepted, declined or adopted.']),
    '',
    'Offered, accepted and declined count the issues Teralyst opened. Still in place counts improvements that were added more than 30 days ago and still pass their playbook\'s check.',
    '',
    '## Areas',
    '',
    ...lanes.map((lane) => `- Areas in the ${lane} lane: ${areas[lane]}`),
    `- Fixes in those areas, in the last 90 days: ${fixes}`,
    `- Fixes that changed lines written at most 14 days earlier: ${reworked}`,
    '',
    'Counts are in ranges. "unknown" means that it could not be read.',
  ];
  return `${lines.join('\n')}\n`;
}
