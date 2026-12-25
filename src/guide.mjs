import { posix } from 'node:path';
import { audit, instructionFile, openRevision } from './audit.mjs';
import { readChoices } from './choices.mjs';
import { handoffs } from './handoffs.mjs';
import { command as self } from './hook.mjs';

// What `teralyst handoff` needs: the commands that check the work, the instructions that load in every session, and the choices in teralyst.json.
// `teralyst start` no longer uses this. Ticket #58 removes the handoffs and this file.

// Copies used as data, not instructions for this repository.
export const sample = /(?:^|\/)(?:node_modules|vendor|fixtures?|__fixtures__|__tests__|tests?|templates?|examples?)\//;
const claudeFile = /(?:^|\/)CLAUDE\.md$/;
const agentsFile = /(?:^|\/)AGENTS\.md$/;

export function readInstructions({ files, read }) {
  const known = new Set(files);
  const texts = new Map();
  const text = (path) => {
    if (!texts.has(path)) texts.set(path, read(path));
    return texts.get(path);
  };
  const imports = (path) => {
    const near = (target) => posix.normalize(posix.join(posix.dirname(path), target));
    // Git stores a symbolic link as the path it points to.
    if (known.has(near(text(path).trim()))) return [near(text(path).trim())];
    const prose = text(path).replace(/```[\s\S]*?```|`[^`\n]*`/g, '');
    return [...prose.matchAll(/(?:^|\s)@([\w./-]+)/g)].map(([, target]) => near(target.replace(/\.$/, ''))).filter((target) => known.has(target));
  };
  const loaded = (path, seen = new Set()) => {
    if (seen.has(path)) return seen;
    seen.add(path);
    for (const target of imports(path)) loaded(target, seen);
    return seen;
  };
  const all = files.filter((path) => instructionFile.test(path) && !sample.test(path));
  const claude = all.filter((path) => claudeFile.test(path));
  const rootClaude = claude.filter((path) => path === 'CLAUDE.md' || path === '.claude/CLAUDE.md');
  const imported = new Set(claude.flatMap((path) => [...loaded(path)]));
  const rootFiles = [...new Set((rootClaude.length ? rootClaude : all.filter((path) => path === 'AGENTS.md')).flatMap((path) => [...loaded(path)]))];
  // Seen in a live session: see docs/evidence/instruction-loading.md.
  const neverLoaded = all.filter((path) => agentsFile.test(path) && !imported.has(path)
    && (rootClaude.length || claude.includes(path.replace(/AGENTS\.md$/, 'CLAUDE.md'))));
  return { all, rootFiles, neverLoaded, words: rootFiles.flatMap((path) => text(path).split(/\s+/).filter(Boolean)).length };
}

export function readGuide(directory, ref = 'HEAD') {
  const source = openRevision(directory, ref);
  return { revision: source.revision, report: audit(directory, source.revision), choices: readChoices(source) ?? {}, instructions: readInstructions(source) };
}

export function formatHandoff(name, guide) {
  if (!handoffs[name]) throw new Error(`Unknown handoff. Choose one of: ${Object.keys(handoffs).join(', ')}`);
  const { report, revision, instructions, choices } = guide;
  const commands = report.hookRecommendations.finish[0]?.commands ?? ['every check'];
  const { title, text } = handoffs[name]({ revision, commands, words: instructions.words, instructionFiles: instructions.rootFiles, comments: choices.comments, self });
  return `# ${title}\n\n${text}\n`;
}
