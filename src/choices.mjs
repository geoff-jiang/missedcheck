import { posix } from 'node:path';

export const choicesPath = 'teralyst.json';

const allowed = { level: [1, 2, 3, 4], oldProblems: ['block-new', 'fix-now'], comments: ['none', 'noise', 'all'] };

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
