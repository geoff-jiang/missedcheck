import { readFileSync } from 'node:fs';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { neverPasses, runsTests, scriptsReachedBy } from './workflow.mjs';
import { git, instructionFile, NeedsChoice, openRevision, packageManagerOf, readPackage } from './audit.mjs';

// npx does not put the command on the PATH, so suggestions must repeat it.
// shortcut: runs from GitHub, change to "npx teralyst" when it is on npm
export const command = process.env.npm_command === 'exec' ? 'npx github:geoff-jiang/teralyst' : 'teralyst';

const settingsPath = '.claude/settings.json';
const scriptPath = '.claude/hooks/teralyst.mjs';
const aggregateNames = ['verify', 'validate', 'check', 'ci'];
const partNames = [['lint', 'lint:check', 'lint:all'], ['check'], ['typecheck', 'type-check', 'typecheck:all'], ['test', 'test:all']];
const rewritesFiles = /(?:^|\s)--(?:write|fix)\b/;
const prohibition = /\b(?:never|don't|do not|avoid)\b/i;
// "Never finish without running X" and "don't forget X" ask for X.
const reversal = /\b(?:without|until|unless|before|forget|skip)\b/i;

const runScript = { npm: 'npm run', pnpm: 'pnpm run', yarn: 'yarn run', bun: 'bun run' };
const runBinary = { npm: 'npx --no-install', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx --no-install' };
/** @type {[string, string, RegExp?][]} */
const linters = [
  ['@biomejs/biome', 'biome check --no-errors-on-unmatched --files-ignore-unknown=true'],
  ['oxlint', 'oxlint --no-error-on-unmatched-pattern'],
  // The older .eslintrc setup fails on files it cannot parse, so it gets no edit check.
  ['eslint', 'eslint --no-warn-ignored', /^eslint\.config\./],
  ['prettier', 'prettier --check --ignore-unknown'],
];
const formatters = [['@biomejs/biome', 'biome check --write'], ['oxfmt', 'oxfmt'], ['prettier', 'prettier --write']];

export function availableCommands({ files, read }, scripts, manager) {
  /** @type {{ name: string, command: string, source: string, recipe?: string }[]} */
  const commands = Object.keys(scripts).map((name) => ({ name, command: `${runScript[manager]} ${name}`, source: 'package.json' }));
  for (const [path, runner] of [['justfile', 'just'], ['Justfile', 'just'], ['Makefile', 'make']]) {
    if (!files.includes(path)) continue;
    for (const found of read(path).matchAll(/^([A-Za-z][\w-]*)(?:[^\w:=\n-][^:=\n]*)?:(?!=).*((?:\n[ \t]+.*)*)/gm)) commands.push({ name: found[1], command: `${runner} ${found[1]}`, source: path, recipe: found[2] });
  }
  return commands;
}

function mentions(source, { name, command }) {
  const [runner] = command.split(' ');
  const pattern = new RegExp(`\\b${runner} (?:run )?${name}(?![\\w:-])`);
  let recommended = 0;
  let where;
  for (const path of source.files.filter((file) => instructionFile.test(file))) {
    for (const sentence of source.read(path).split(/\n|(?<=[.;])\s/)) {
      if (!pattern.test(sentence)) continue;
      const [before, after] = [sentence.slice(0, sentence.search(pattern)), sentence.slice(sentence.search(pattern))];
      if ((prohibition.test(before) && !reversal.test(before)) || /\b(?:never|not) (?:be )?run\b/i.test(after)) return { prohibitedIn: path };
      recommended += 1;
      where ??= path;
    }
  }
  return { recommended, where };
}

// A check must be able to pass, and must not change files.
export const isCheck = (name, scripts) => [scripts[name], ...[...scriptsReachedBy(scripts[name], scripts)].map((reached) => scripts[reached])]
  .every((text) => !neverPasses.test(text) && !rewritesFiles.test(text));

export function recommendHooks(source, manifest) {
  const manager = packageManagerOf(source, manifest);
  const available = availableCommands(source, manifest.scripts, manager);
  const skipped = [];

  const finish = available
    .filter(({ name, source: definedIn, recipe }) => aggregateNames.includes(name)
      && (definedIn === 'package.json' ? runsTests(manifest.scripts[name], manifest.scripts) && isCheck(name, manifest.scripts) : !rewritesFiles.test(recipe)))
    .map((option) => ({ ...option, ...mentions(source, option) }))
    .filter((option) => {
      if (option.prohibitedIn) skipped.push({ command: option.command, reason: `${option.prohibitedIn} says not to run it` });
      return !option.prohibitedIn;
    })
    .sort((a, b) => Number(Boolean(b.recommended)) - Number(Boolean(a.recommended))
      || aggregateNames.indexOf(a.name) - aggregateNames.indexOf(b.name))
    .map(({ command, source: definedIn, where, recommended }) => ({
      commands: [command],
      reason: recommended ? `defined in ${definedIn}, and ${where} tells agents to use it` : `defined in ${definedIn}`,
    }));

  const { scripts } = manifest;
  const usable = partNames.map((names) => names.find((name) => scripts[name] && isCheck(name, scripts)
    && !finish.some(({ commands }) => commands.includes(`${runScript[manager]} ${name}`)))).filter(Boolean);
  const parts = usable.filter((name) => !usable.some((other) => other !== name && scriptsReachedBy(scripts[other], scripts).has(name)))
    .map((name) => available.find((option) => option.name === name && option.source === 'package.json'));
  if (parts.length) finish.push({ commands: parts.map(({ command }) => command), reason: `package.json defines ${parts.map(({ name }) => name).join(', ')}` });

  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const linter = linters.find(([name, , config]) => name in dependencies && (!config || source.files.some((file) => config.test(file))));
  const edit = linter && { command: `${runBinary[manager]} ${linter[1]}`, reason: `package.json depends on ${linter[0]}` };
  return { finish, edit, skipped };
}

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/** @param {{ finish: { commands: string[] }[], edit?: { command: string } }} recommended */
export function hookCommandLine({ finish: [best], edit }) {
  if (!best) return undefined;
  return [`${command} hook`, ...best.commands.map((check) => `--finish ${quote(check)}`), ...(edit ? [`--edit ${quote(edit.command)}`] : [])].join(' ');
}

const withoutDirectoryChange = (command) => command.trim().replace(/^cd "?\$\{?CLAUDE_PROJECT_DIR\}?"? && /, '');

function isDuplicate(event, command, { finish, edit }) {
  if (typeof command !== 'string') return false;
  const plain = withoutDirectoryChange(command);
  if (event === 'Stop') return plain.split(/\s*&&\s*/).every((part) => finish.includes(part));
  const onEditedFile = plain.match(/^jq -r (['"]?)\.tool_input\.file_path\1 \| xargs (.+)$/);
  return Boolean(edit) && onEditedFile?.[2] === edit;
}

function mergeSettings(text, choice) {
  let settings;
  try {
    settings = text === undefined ? {} : JSON.parse(text);
    if (Object.values(settings.hooks ?? {}).some((groups) => groups.some((group) => !Array.isArray(group.hooks)))) throw new Error();
  } catch {
    throw new NeedsChoice(`${settingsPath} is not valid hook configuration. Fix it, commit it, and run this again.`);
  }

  if (settings.disableAllHooks) throw new NeedsChoice(`${settingsPath} sets "disableAllHooks", so no hook would run. Remove that first.`);

  const removed = [];
  const hooks = {};
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    hooks[event] = groups.map((group) => ({
      ...group,
      hooks: group.hooks.filter(({ command }) => {
        if (command?.includes(scriptPath)) return false;
        if (!['Stop', 'PostToolUse'].includes(event) || !isDuplicate(event, command, choice)) return true;
        removed.push(command);
        return false;
      }),
    })).filter((group) => group.hooks.length);
  }
  if (hooks.Stop?.length && !choice.keepExisting) {
    throw new NeedsChoice(`${settingsPath} already has a finish hook that is not a duplicate. Add --keep-existing to run both, or remove it first.`);
  }

  const add = (event, mode, timeout, extra = {}) => {
    hooks[event] = [...(hooks[event] ?? []), {
      ...extra,
      hooks: [{ type: 'command', command: `node "$CLAUDE_PROJECT_DIR"/${scriptPath} ${mode}`, timeout }],
    }];
  };
  add('SessionStart', 'start', 60);
  if (choice.edit) add('PostToolUse', 'edit', 90, { matcher: 'Edit|Write' });
  // Longer than the script's own limit, because a hook that Claude Code times out does not block.
  add('Stop', 'finish', 660);

  const kept = Object.fromEntries(Object.entries(hooks).filter(([, groups]) => groups.length));
  const indent = text?.match(/^([ \t]+)"/m)?.[1] ?? '  ';
  return { text: `${JSON.stringify({ ...settings, hooks: kept }, null, indent)}\n`, removed };
}

function hookScript({ finish, edit }) {
  return readFileSync(new URL('./claude-hook.mjs', import.meta.url), 'utf8')
    .replace('const finishCommands = [];', () => `const finishCommands = ${JSON.stringify(finish)};`)
    .replace("const editCommand = '';", () => `const editCommand = ${JSON.stringify(edit ?? '')};`);
}

/**
 * @param {string} directory
 * @param {{ ref?: string, finish?: string[], edit?: string, keepExisting?: boolean }} [options]
 */
export function createHookPatch(directory, { ref = 'HEAD', finish = [], edit, keepExisting = false } = {}) {
  const source = openRevision(directory, ref);
  if (!finish.length || [...finish, edit ?? 'none'].some((command) => !command.trim())) {
    const suggestion = hookCommandLine(recommendHooks(source, readPackage(source)));
    throw new NeedsChoice(suggestion
      ? `Choose what must pass before the agent can finish. Recommended for this repository:\n\n  ${suggestion}`
      : 'Choose what must pass before the agent can finish with --finish <command>. No verify, lint, or test command was found to recommend.');
  }

  const current = (path) => (source.files.includes(path) ? source.read(path) : undefined);
  let ignored = false;
  try {
    git(source.root, 'check-ignore', '--quiet', settingsPath);
    ignored = !source.files.includes(settingsPath);
  } catch {
    // Not ignored.
  }
  const settings = mergeSettings(current(settingsPath), { finish, edit, keepExisting });
  const patch = [[scriptPath, hookScript({ finish, edit })], [settingsPath, settings.text]]
    .filter(([path, after]) => current(path) !== after)
    .map(([path, after]) => createTwoFilesPatch(
      current(path) === undefined ? '/dev/null' : `a/${path}`, `b/${path}`, current(path) ?? '', after, '', '',
      { headerOptions: FILE_HEADERS_ONLY },
    )).join('');
  const manifest = readPackage(source);
  const formatter = formatters.find(([name]) => name in { ...manifest.dependencies, ...manifest.devDependencies });
  const format = formatter && `${runBinary[packageManagerOf(source, manifest)]} ${formatter[1]} ${scriptPath} ${settingsPath}`;
  return { patch, removed: settings.removed, format, ignored };
}
