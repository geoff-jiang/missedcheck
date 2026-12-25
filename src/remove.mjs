import { readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { readPages } from './check.mjs';
import { readFacts } from './facts.mjs';
import { code, npxNote, plain } from './markdown.mjs';
import { currentRules } from './lanes.mjs';
import { context } from './post.mjs';
import { playbooks } from './playbooks/index.mjs';

// `teralyst remove`: what Teralyst put in this repository, and how to take each part out. It reads Git and, when it can, GitHub. It deletes nothing.
//   readRemove(directory, { ref, github }) -> { revision, sections: [{ title, items: [{ what, how }], note }], unread: [reason], nothing }
//   formatRemove(result)                    -> text
// The playbooks a team adopted are the team's, so they are listed with the command that prints their own undo, and not removed with the rest.

const lane = '.github/workflows/teralyst-lane.yml';
const review = '.github/workflows/teralyst-review.yml';
const weekly = '.github/workflows/teralyst.yml';
const hookScripts = ['.claude/hooks/teralyst.mjs', '.cursor/hooks/teralyst-stop.mjs'];
const hookSettings = ['.claude/settings.json', '.claude/settings.local.json', '.codex/hooks.json', '.codex/config.toml', '.cursor/hooks.json'];
const agentLine = 'When someone corrects you on something a tool could catch, propose the check in the same pull request.';
const skillFolder = /(?:^|\/)skills\/teralyst\//;
const instructionFiles = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$|^\.github\/copilot-instructions\.md$/;
const label = 'teralyst';

// The script each playbook copies from the examples folder, with the first lines that make a copy known.
const copies = { 'check-instructions.mjs': 'check-instructions', 'flaky-report.mjs': 'stop-hidden-flakes', 'migration-exceptions.mjs': 'safe-migrations', 'one-command-setup.sh': 'one-command-setup', 'proof-check.mjs': 'show-your-work', 'quiet-check.mjs': 'quiet-check', 'regression-check.mjs': 'fix-needs-failing-test', 'size-check.mjs': 'smaller-prs', 'suppressions-check.mjs': 'freeze-old-problems', 'weakened-checks.mjs': 'protect-the-tests' };
const known = new Set(playbooks.map(({ name }) => name));
const head = (text) => text.split('\n').slice(0, 2).join('\n');
const examples = new URL('../examples/', import.meta.url);

function copiedScripts({ files, read }) {
  const heads = Object.fromEntries(readdirSync(examples).filter((name) => copies[name]).map((name) => [name, head(readFileSync(new URL(name, examples), 'utf8'))]));
  return files.filter((path) => heads[basename(path)] && head(read(path)) === heads[basename(path)]).map((path) => ({ path, playbook: copies[basename(path)] }));
}

const notFound = (error) => /\b404\b|Not Found/.test(error.message);
const unreadable = (error) => plain(error.message.replace(/^gh could not read them: /, '')).slice(0, 200);

// A plan without rulesets has none that could require the check.
function rulesOf({ rest }, repo, branch) {
  try {
    return rest(`${repo}/rules/branches/${encodeURIComponent(branch)}`);
  } catch (error) {
    if (/upgrade to github/i.test(error.message)) return [];
    throw error;
  }
}

function readGitHub(facts) {
  const github = facts.github();
  if (github.missing) return { unread: github.missing };
  const repo = `repos/${github.owner}/${github.name}`;
  const found = { repo: `${github.owner}/${github.name}`, rulesets: [], label: undefined, unread: [] };
  try {
    found.rulesets = readPages(github.rest, `${repo}/rulesets`).filter(({ name }) => name === 'Require the lane check').map(({ id, name }) => ({ id, name }));
  } catch (error) {
    found.unread.push(`the rulesets (${unreadable(error)})`);
  }
  try {
    const branch = github.rest(repo).default_branch;
    found.required = github.rest(`${repo}/branches/${encodeURIComponent(branch)}`).protection?.required_status_checks?.contexts?.includes(context) ? branch : undefined;
    // A ruleset may have another name, or belong to the organization.
    const rules = rulesOf(github, repo, branch).filter(({ type, parameters }) => type === 'required_status_checks' && parameters.required_status_checks.some((check) => check.context === context));
    for (const { ruleset_id: id, ruleset_source: source, ruleset_source_type: type } of rules) if (!found.rulesets.some((ruleset) => ruleset.id === id)) found.rulesets.push({ id, source, shared: type !== 'Repository' });
  } catch (error) {
    found.unread.push(`the branch protection (${unreadable(error)})`);
  }
  try {
    github.rest(`${repo}/labels/${label}`);
    found.label = true;
  } catch (error) {
    if (notFound(error)) found.label = false;
    else found.unread.push(`the label (${unreadable(error)})`);
  }
  return found;
}

/**
 * @param {string} directory
 * @param {{ ref?: string, github?: any }} [options]
 */
export function readRemove(directory, { ref = 'HEAD', github } = {}) {
  const facts = readFacts(directory, { ref, github });
  const { files, read } = facts.source;
  const here = (path) => files.includes(path);
  const remote = readGitHub(facts);
  const rules = currentRules(facts);
  const sections = [];
  const unread = [];
  if (remote.unread && typeof remote.unread === 'string') unread.push(`GitHub (${remote.unread}), so the rulesets, branch protection and label were not read`);
  else if (remote.unread?.length) unread.push(...remote.unread.map((part) => `GitHub: ${part}`));

  const gate = [
    ...(remote.rulesets ?? []).map(({ id, name, source, shared }) => (name === undefined ? {
      what: `The ruleset ${id} of ${code(source ?? remote.repo)} requires ${code(context)}`,
      how: shared ? 'It covers more than this repository. Ask someone who manages it to take the check out.' : 'It may require more than this. Take the check out in Settings, Rules, Rulesets.',
    } : { what: `The ruleset ${code(name)} requires ${code(context)}`, how: `Delete it: ${code(`gh api --method DELETE repos/${remote.repo}/rulesets/${id}`)}, or in Settings, Rules, Rulesets.` })),
    ...(remote.required ? [{ what: `Branch protection of ${code(remote.required)} requires ${code(context)}`, how: 'Remove the check from Settings, Branches.' }] : []),
  ];
  if (gate.length || here(lane)) {
    const looked = !remote.unread || (Array.isArray(remote.unread) && !remote.unread.length);
    sections.push({ title: 'The rule that requires the check', items: gate, note: gate.length ? 'Do this first. Once the workflow is gone, a required check never reports and every pull request waits for it.' : looked ? `GitHub shows no ruleset or branch protection that requires ${code(context)}.` : `If a ruleset or branch protection requires ${code(context)}, remove it first. Look in Settings, Rules, Rulesets, and Settings, Branches. A required check that never reports blocks every pull request.` });
  }
  const workflows = [[lane, 'the lane check'], [review, 'the review check'], [weekly, 'the weekly job that opens suggestions']].filter(([path]) => here(path));
  if (workflows.length) sections.push({ title: 'Workflows', items: workflows.map(([path, what]) => ({ what: `${code(path)}, ${what}`, how: `${code(`git rm ${path}`)}` })) });
  const scripts = hookScripts.filter(here);
  const entries = hookSettings.filter((path) => here(path) && hookScripts.some((script) => read(path).includes(script)));
  if (scripts.length || entries.length) {
    sections.push({
      title: 'The finish hook, which sends the agent back when its checks fail',
      items: [...scripts.map((path) => ({ what: code(path), how: code(`git rm ${path}`) })),
        ...entries.map((path) => ({ what: `The entries in ${code(path)} that run ${scripts.length ? scripts.map(code).join(' or ') : 'it'}`, how: 'Delete the SessionStart, PostToolUse and Stop entries that call it. Keep every other entry, and delete the file if nothing else is in it.' }))],
    });
  }
  const set = copiedScripts(facts.source);
  const lines = files.filter((path) => instructionFiles.test(path) && read(path).includes(agentLine));
  if (lines.length) sections.push({ title: 'A line added to the agent instructions', items: lines.map((path) => ({ what: `${code(path)} says: "${agentLine}"`, how: 'Delete that line.' })) });
  if (here('teralyst.json')) {
    const detail = rules?.missing ? 'It cannot be read by this version' : `${rules?.areas.length ?? 0} area${rules?.areas.length === 1 ? '' : 's'}`;
    sections.push({ title: 'The lanes', items: [{ what: `${code('teralyst.json')} (${detail})`, how: code('git rm teralyst.json') }], note: 'Without it, every pull request is in the person lane and the check has nothing to compare.' });
  }
  if (remote.label) sections.push({ title: 'The label', items: [{ what: `The label ${code(label)}, on the issues that ${code('teralyst suggest --open')} and the weekly job opened`, how: `${code(`gh label delete ${label} --repo ${remote.repo}`)}. The issues stay, as issues without the label.` }] });
  const skills = files.filter((path) => skillFolder.test(path) || (path === 'skills-lock.json' && read(path).includes('teralyst')));
  if (skills.length) sections.push({ title: 'The skill', items: [{ what: [...new Set(skills.map((path) => code(path.replace(/(skills\/teralyst)\/.*$/, '$1'))))].join(', '), how: `${code('npx skills remove teralyst')}, and ${code('--global')} if you installed it for yourself.` }] });

  const written = files.filter((path) => /^\.github\/workflows\/pull-request-[\w-]+\.ya?ml$/.test(path));
  if (written.length) sections.push({ title: 'Tests on pull requests', items: written.map((path) => ({ what: code(path), how: `Written by ${code('teralyst patch --create')}, and ordinary CI now. Keep it, or ${code(`git rm ${path}`)}.` })) });
  const adopted = [...new Set([...(rules?.missing ? [] : rules?.adopted ?? []).map(({ playbook }) => playbook), ...set.map(({ playbook }) => playbook)])].filter((name) => known.has(name));
  if (adopted.length) {
    sections.push({
      title: "Playbooks the team adopted, which are the team's",
      items: adopted.map((name) => {
        const own = set.filter(({ playbook }) => playbook === name).map(({ path }) => code(path));
        return { what: `${code(name)}${own.length ? `, with the copied script ${own.join(', ')}` : ''}`, how: `${code(`teralyst suggest --only ${name}`)} prints its undo when it can still be filled in here. Otherwise the pull request that added it says what to take out.` };
      }),
      note: 'These are not removed with Teralyst. Keep a playbook that still catches something.',
    });
  }
  return { revision: facts.source.revision, sections, unread, nothing: !sections.length };
}

export function formatRemove({ revision, sections, unread, nothing }) {
  const lines = ['# Remove Teralyst', '', `Revision ${revision.slice(0, 7)}. This lists what Teralyst put in this repository and how to take each part out. It deletes nothing. Take the parts out in this order, in one pull request, except what is on GitHub.`];
  if (nothing) lines.push('', 'Nothing of Teralyst was found at this revision.');
  sections.forEach(({ title, items, note }, index) => {
    lines.push('', `## ${index + 1}. ${title}`, '');
    for (const { what, how } of items) lines.push(`- ${what}. ${how}`);
    if (note) lines.push(...(items.length ? [''] : []), note);
  });
  if (unread.length) lines.push('', '## Not read', '', ...unread.map((part) => `- ${part}`), '', 'Check these by hand.');
  lines.push('', 'Teralyst keeps nothing outside the repository and GitHub. If you ran it with `npx`, there is nothing else to uninstall.', '', npxNote);
  return `${lines.join('\n')}\n`;
}
