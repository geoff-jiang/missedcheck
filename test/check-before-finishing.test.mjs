import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import checkBeforeFinishing from '../src/playbooks/check-before-finishing.mjs';
import { choose, suggestOnly } from '../src/suggest.mjs';
import { cli, commitAll, fixture, git, run, write } from './helpers.mjs';

const settings = (hooks) => JSON.stringify({ permissions: { allow: [] }, ...(hooks && { hooks }) });
const stop = (command) => ({ Stop: [{ hooks: [{ type: 'command', command }] }] });

// The fixture, with other files. A null removes one.
function repoWith(t, files = {}, scripts) {
  const repo = fixture(t);
  if (scripts) write(repo, 'package.json', JSON.stringify({ name: 'x', type: 'module', scripts }));
  for (const [path, text] of Object.entries(files)) {
    if (text === null) git(repo, 'rm', '-q', path);
    else write(repo, path, text);
  }
  commitAll(repo, 'Change');
  return repo;
}
const claude = { '.claude/settings.json': settings() };
const detect = (repo) => checkBeforeFinishing.detect(readFacts(repo));
const because = (repo) => detect(repo).because;
const scripts = { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'vitest run' };

const fenced = (text, language) => [...text.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, 'g'))].map(([, body]) => body.replace(/^ {3}/gm, ''));

test('committed agent settings, a quick check and no Stop hook: it applies, and names the check and the tools', (t) => {
  const outcome = detect(repoWith(t, claude));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'no-stop-hook-claude');
  assert.deepEqual(outcome.fill.commands, ['npm run test']);
  assert.match(outcome.why[0], /^Claude Code settings are committed, and no Stop hook in them runs a test, lint or type command\. `npm run test`/);
  const all = detect(repoWith(t, { ...claude, '.codex/hooks.json': '{}', '.cursor/hooks.json': '{}' }));
  assert.equal(all.key, 'no-stop-hook-claude-codex-cursor');
  assert.match(all.why[0], /^Claude Code, Codex, Cursor settings/);
});

test('any file under .claude, .codex or .cursor counts, and without one it does not apply', (t) => {
  assert.equal(detect(repoWith(t, { '.codex/config.toml': '[features]\nhooks = true\n' })).key, 'no-stop-hook-codex');
  assert.equal(detect(repoWith(t, { '.cursor/rules/style.mdc': 'Use tabs.' })).key, 'no-stop-hook-cursor');
  assert.match(because(repoWith(t)), /no file under \.claude\/, \.codex\/ or \.cursor\/ is committed/);
});

test('no package.json, an unreadable one, or no script that can run as a check', (t) => {
  assert.match(because(repoWith(t, { ...claude, 'package.json': null })), /no package\.json/);
  assert.match(detect(repoWith(t, { ...claude, 'package.json': '{' })).unknown, /package\.json could not be parsed/);
  assert.match(because(repoWith(t, claude, { build: 'tsc', start: 'node .' })), /no script that can run as a quick check was found/);
  assert.match(because(repoWith(t, claude, { test: 'echo "Error: no test specified" && exit 1' })), /no script that can run as a quick check/);
});

test('a quick check that instructions say not to run is not used, and the reason is printed', (t) => {
  const outcome = detect(repoWith(t, { ...claude, 'AGENTS.md': 'Never run `npm run check`: it takes an hour.\n' }, { check: 'vitest run', test: 'node --test' }));
  assert.equal(outcome.applies, true);
  assert.deepEqual(outcome.fill.commands, ['npm run test']);
  assert.match(because(repoWith(t, { ...claude, 'AGENTS.md': 'Never run `npm run check`.\n' }, { check: 'vitest run' })), /left out: `npm run check` \(AGENTS\.md says not to run it\)/);
});

test('a Stop hook that reaches a test, lint or type command: it does not apply', (t) => {
  assert.match(because(repoWith(t, { '.claude/settings.json': settings(stop('npm test')) })), /`\.claude\/settings\.json` already has a Stop hook that runs a test, lint or type command: `npm test`/);
  assert.match(because(repoWith(t, { '.claude/settings.json': settings(stop('npx tsc --noEmit')) })), /already has a Stop hook/);
  assert.match(because(repoWith(t, { '.claude/settings.json': settings(stop('cd "$CLAUDE_PROJECT_DIR" && npm run lint')) })), /already has a Stop hook/);
  assert.match(because(repoWith(t, { '.claude/settings.json': settings(stop('npm run verify')) }, { verify: 'npm run lint && npm test' })), /already has a Stop hook/);
  assert.match(because(repoWith(t, { '.codex/hooks.json': JSON.stringify({ hooks: stop('npm test') }) })), /`\.codex\/hooks\.json` already has a Stop hook/);
  assert.match(because(repoWith(t, { '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { stop: [{ command: 'npm test' }] } }) })), /`\.cursor\/hooks\.json` already has a Stop hook/);
});

test('a Stop hook in a TOML file is read too', (t) => {
  const toml = (command) => `[features]\nhooks = true\n\n[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = 'echo before'\n\n[[hooks.Stop]]\n\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = '${command}'\n`;
  assert.match(because(repoWith(t, { '.codex/config.toml': toml('npm test') })), /`\.codex\/config\.toml` already has a Stop hook/);
  assert.equal(detect(repoWith(t, { '.codex/config.toml': toml('echo done') })).applies, true, 'a PreToolUse command is not a Stop hook, and echo runs no check');
  assert.match(detect(repoWith(t, { '.codex/config.toml': 'hooks = { Stop = [] }\n' })).unknown, /could not be read as hook settings/);
});

test('a Stop hook that runs a script file counts when the file reaches a check, and is unknown when it cannot be read', (t) => {
  const named = (path) => ({ '.claude/settings.json': settings(stop(`"$CLAUDE_PROJECT_DIR"/${path}`)) });
  assert.match(because(repoWith(t, { ...named('.claude/stop.sh'), '.claude/stop.sh': '#!/bin/sh\nnpm test\n' })), /already has a Stop hook/);
  assert.match(because(repoWith(t, { ...named('.claude/stop.sh'), '.claude/stop.sh': '#!/bin/sh\nnpm run check\n' }, { check: 'npm run lint && vitest run', lint: 'eslint .' })), /already has a Stop hook/);
  assert.equal(detect(repoWith(t, { ...named('.claude/stop.sh'), '.claude/stop.sh': '#!/bin/sh\n# npm test is too slow here\necho done\n' })).applies, true, 'a comment is not a command');
  const missing = detect(repoWith(t, named('scripts/stop.sh')));
  assert.match(missing.unknown, /names `\$CLAUDE_PROJECT_DIR\/scripts\/stop\.sh`, which is not committed/);
  assert.deepEqual(missing.fill.commands, ['npm run test'], 'the steps are still printed with --only');
  const elsewhere = detect(repoWith(t, { '.claude/settings.json': settings(stop('~/bin/stop.sh')) }));
  assert.match(elsewhere.unknown, /`~\/bin\/stop\.sh`/);
});

test('a Stop hook that runs no check does not hide the suggestion: echo, a format check, a prompt, a command with no name', (t) => {
  for (const command of ['echo done', 'npx prettier --check .', 'afplay /System/Library/Sounds/Glass.aiff']) {
    assert.equal(detect(repoWith(t, { '.claude/settings.json': settings(stop(command)) })).applies, true, command);
  }
  const prompt = { Stop: [{ hooks: [{ type: 'prompt', prompt: 'Is the work done? Check the tests.' }] }] };
  assert.equal(detect(repoWith(t, { '.claude/settings.json': settings(prompt) })).applies, true);
  assert.equal(detect(repoWith(t, { '.claude/settings.json': settings({ PostToolUse: [{ hooks: [{ type: 'command', command: 'npm test' }] }] }) })).applies, true, 'only a Stop hook counts');
});

test('the hook this tool writes counts when it holds a check, and not when it holds none', (t) => {
  const repo = repoWith(t, claude);
  const patch = cli(repo, 'hook', '--finish', 'npm test');
  assert.equal(patch.status, 0, patch.stderr);
  assert.equal(run(repo, 'git', ['apply', '-'], patch.stdout).status, 0);
  commitAll(repo, 'Install the hook');
  assert.match(because(repo), /`\.claude\/settings\.json` already has a Stop hook/);
  const script = '.claude/hooks/teralyst.mjs';
  write(repo, script, readFacts(repo).source.read(script).replace(/^const finishCommands = .*$/m, 'const finishCommands = [];'));
  commitAll(repo, 'Empty the finish commands');
  assert.equal(detect(repo).applies, true, 'a script with nothing to run is no hook');
  write(repo, script, readFacts(repo).source.read(script).replace(/^const finishCommands = .*$/m, 'const finishCommands = (() => [])();'));
  commitAll(repo, 'Make the commands unreadable');
  assert.match(detect(repo).unknown, /names `\.claude\/hooks\/teralyst\.mjs`/);
});

test('settings that cannot be read give unknown, and a hook that is found anyway still wins', (t) => {
  assert.match(detect(repoWith(t, { '.claude/settings.json': '{ "hooks": ' })).unknown, /`\.claude\/settings\.json` could not be read as hook settings/);
  assert.match(detect(repoWith(t, { '.claude/settings.json': JSON.stringify({ hooks: { Stop: { hooks: [] } } }) })).unknown, /could not be read/);
  assert.match(detect(repoWith(t, { '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ matcher: 'x' }] } }) })).unknown, /could not be read/);
  assert.match(because(repoWith(t, { '.claude/settings.json': '{', '.cursor/hooks.json': JSON.stringify({ hooks: { stop: [{ command: 'npm test' }] } }) })), /`\.cursor\/hooks\.json` already has a Stop hook/);
});

test('disableAllHooks and an existing Stop hook change the steps', (t) => {
  const off = detect(repoWith(t, { '.claude/settings.json': JSON.stringify({ disableAllHooks: true }) }));
  assert.equal(off.applies, true);
  assert.match(checkBeforeFinishing.steps(off.fill)[1], /sets `disableAllHooks`, which turns every hook off\. Remove that line first/);
  assert.doesNotMatch(checkBeforeFinishing.steps(detect(repoWith(t, claude)).fill).join('\n'), /disableAllHooks`, which turns/);
  const other = detect(repoWith(t, { '.claude/settings.json': settings(stop('echo done')) }));
  assert.match(other.fill.hook, / --keep-existing$/);
  assert.doesNotMatch(detect(repoWith(t, claude)).fill.hook, /keep-existing/);
});

test('the hook command names the check and the edit command that this repository has', (t) => {
  const outcome = detect(repoWith(t, claude, { check: 'vitest run', test: 'vitest run' }));
  assert.match(outcome.fill.hook, /^teralyst hook --finish 'npm run check'$/);
  const linted = detect(repoWith(t, { ...claude, 'package.json': JSON.stringify({ scripts: { check: 'vitest run' }, devDependencies: { prettier: '3' } }) }));
  assert.match(linted.fill.hook, /--edit 'npx --no-install prettier --check --ignore-unknown'$/);
  assert.match(checkBeforeFinishing.steps(linted.fill)[1], /`PostToolUse` runs `npx --no-install prettier --check --ignore-unknown` on each file the agent edits/);
});

test('the steps start with the 60 second limit, and only the tools that have settings get a step', (t) => {
  const { fill } = detect(repoWith(t, claude));
  const steps = checkBeforeFinishing.steps(fill);
  assert.match(steps[0], /run `npm run test` twice, and time the second run with `time \(npm run test\)`\. If it takes more than 60 seconds, stop and tell the person/);
  assert.match(steps[0], /If a run fails, or the two runs disagree, stop too/);
  assert.equal(steps.length, 4);
  assert.match(steps[3], /^In `AGENTS\.md`, tell the team/);
  assert.match(steps[3], /for Claude Code, put `\{"disableAllHooks": true\}` in `\.claude\/settings\.local\.json`/);
  assert.doesNotMatch(steps.join('\n'), /Codex|Cursor/);
  const all = checkBeforeFinishing.steps(detect(repoWith(t, { ...claude, '.codex/hooks.json': '{}', '.cursor/hooks.json': '{}', 'AGENTS.md': null, 'CLAUDE.md': 'x' })).fill);
  assert.equal(all.length, 6);
  assert.match(all[3], /^Codex: add `\.codex\/hooks\.json`/);
  assert.match(all[4], /^Cursor: its `stop` hook answers with `followup_message`/);
  assert.match(all[5], /^In `CLAUDE\.md`, tell the team/);
  assert.match(all[5], /for Codex, disable the hook in `\/hooks`; for Cursor, the documentation names no switch per person/);
  const codexOnly = checkBeforeFinishing.steps(detect(repoWith(t, { '.codex/hooks.json': '{}' })).fill).join('\n');
  assert.match(codexOnly, /Claude Code reads `\.claude\/settings\.json` too/);
  assert.match(codexOnly, /: for Codex, disable the hook/);
  assert.match(checkBeforeFinishing.steps(detect(repoWith(t, { '.codex/hooks.json': '{}' })).fill)[4], /^In `AGENTS\.md`/);
});

test('flakes and a slow quick check come first: it waits for stop-hidden-flakes and quiet-check, and step 1 stops over 60 seconds', (t) => {
  assert.deepEqual(checkBeforeFinishing.after, ['quiet-check', 'stop-hidden-flakes']);
  const facts = readFacts(repoWith(t, claude));
  const flakes = { name: 'stop-hidden-flakes', after: [], title: '', cost: '', detect: () => ({ applies: true, why: ['flakes'], key: 'k', fill: {} }), steps: () => [], proof: () => '', undo: () => '' };
  const quiet = { ...flakes, name: 'quiet-check', detect: () => ({ applies: false, because: 'one exists' }) };
  const { results, suggestion } = choose(facts, [quiet, flakes, checkBeforeFinishing], true);
  assert.deepEqual(results[2].waitingFor, ['stop-hidden-flakes']);
  assert.equal(suggestion.name, 'stop-hidden-flakes');
});

test('a command with markdown or shell characters in an unreadable hook is printed as code', (t) => {
  const outcome = detect(repoWith(t, { '.claude/settings.json': settings(stop('`rm`-rf.sh\n## heading.sh')) }));
  assert.match(outcome.unknown, /^the Stop hook ``/);
  assert.doesNotMatch(outcome.unknown, /\n/);
});

test('suggest --only prints the steps even when a fact is unknown', (t) => {
  const repo = repoWith(t, { '.claude/settings.json': '{' });
  const result = suggestOnly(repo, 'check-before-finishing');
  assert.equal(result.status, 'unknown');
  assert.equal(result.steps.length, 4);
  const out = cli(repo, 'suggest', '--only', 'check-before-finishing');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /## Steps for your coding agent/);
});

// The printed commands are run, in a repository where the hook is installed with the printed command.
function installed(t, extra = {}) {
  const repo = repoWith(t, { ...claude, ...extra });
  const { fill } = detect(repo);
  const patch = cli(repo, 'hook', '--finish', 'npm test');
  assert.equal(patch.status, 0, patch.stderr);
  assert.equal(run(repo, 'git', ['apply', '-'], patch.stdout).status, 0);
  commitAll(repo, 'Install the hook');
  return { repo, fill };
}
const fakeSession = (input) => JSON.stringify({ session_id: 'one', ...input });

test('step 1 of the proof runs as printed: a planted failure blocks once, then the agent may stop, and the cleanup removes the notes', (t) => {
  const { repo, fill } = installed(t);
  const proof = checkBeforeFinishing.proof(fill);
  const [start, cleanup] = [/`(echo '\{"session_id":"proof-1"[^`]*start)`/, /`(find "\$\(git rev-parse --git-path teralyst\)"[^`]*-delete)`/].map((pattern) => pattern.exec(proof)[1]);
  const shell = (command) => run(repo, 'sh', ['-c', command]);
  assert.equal(shell(start).status, 0);
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a - b;\n');
  const blocked = shell(start.replace(/ start$/, ' finish'));
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  assert.match(JSON.parse(blocked.stdout).reason, /Verification failed: `npm test`/);
  assert.match(JSON.parse(shell(start.replace(/ start$/, ' finish')).stdout).systemMessage, /^CHECK FAILING/);
  assert.ok(readdirSync(join(repo, '.git/teralyst')).some((name) => name.endsWith('proof-1')));
  assert.equal(shell(cleanup).status, 0);
  assert.deepEqual(readdirSync(join(repo, '.git/teralyst')).filter((name) => name.endsWith('proof-1')), []);
});

test('the steps for Codex print JSON that the same script answers, with the input Codex sends', (t) => {
  const { repo, fill } = installed(t, { '.codex/hooks.json': '{}' });
  const steps = checkBeforeFinishing.steps(fill);
  const hooks = JSON.parse(fenced(steps.find((step) => step.startsWith('Codex:')), 'json')[0]).hooks;
  assert.deepEqual(Object.keys(hooks), ['SessionStart', 'Stop']);
  assert.equal(hooks.Stop[0].hooks[0].timeout, 660);
  const stopCommand = hooks.Stop[0].hooks[0].command;
  assert.match(stopCommand, /^node "\$\(git rev-parse --show-toplevel\)\/\.claude\/hooks\/teralyst\.mjs" finish$/);
  assert.equal(fill.commands[0], 'npm run test');
  const codex = { cwd: repo, hook_event_name: 'Stop', turn_id: 'turn-1', stop_hook_active: false, last_assistant_message: 'Done.', permission_mode: 'default' };
  const shell = (command, input) => run(repo, 'sh', ['-c', command], fakeSession({ ...codex, ...input }));
  assert.equal(shell(hooks.SessionStart[0].hooks[0].command).status, 0);
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a - b;\n');
  const answer = shell(stopCommand);
  assert.equal(answer.status, 0);
  assert.equal(JSON.parse(answer.stdout).decision, 'block');
});

test('the Cursor adapter in the steps turns a block into a followup_message, and stays quiet otherwise', (t) => {
  const { repo, fill } = installed(t, { '.cursor/hooks.json': '{}' });
  const steps = checkBeforeFinishing.steps(fill);
  const cursor = steps.find((step) => step.startsWith('Cursor:'));
  const [adapter] = fenced(cursor, 'js');
  const entries = JSON.parse(fenced(cursor, 'json')[0]);
  assert.equal(entries.version, 1);
  assert.equal(entries.hooks.stop[0].loop_limit, 2);
  assert.equal(entries.hooks.stop[0].command, 'node .cursor/hooks/teralyst-stop.mjs finish');
  write(repo, '.cursor/hooks/teralyst-stop.mjs', adapter);
  const hook = (mode, input) => run(repo, 'node', ['.cursor/hooks/teralyst-stop.mjs', mode], JSON.stringify({ conversation_id: 'conversation-1', workspace_roots: [repo], ...input }));
  assert.equal(hook('start', { hook_event_name: 'sessionStart' }).stdout, '');
  assert.equal(hook('finish', { status: 'completed', loop_count: 0 }).stdout, '', 'nothing changed');
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a - b;\n');
  assert.equal(hook('finish', { status: 'aborted', loop_count: 0 }).stdout, '', 'an aborted run is not sent back');
  const answer = hook('finish', { status: 'completed', loop_count: 0 });
  assert.match(JSON.parse(answer.stdout).followup_message, /^Verification failed: `npm test`/);
  assert.equal(hook('finish', { status: 'completed', loop_count: 1 }).stdout, '', 'the script lets the agent stop when nothing changed');
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => b + a;\n');
  assert.equal(hook('finish', { status: 'completed', loop_count: 1 }).stdout, '');
  assert.equal(existsSync(join(repo, '.git/teralyst')), true);
  rmSync(join(repo, '.git/teralyst'), { recursive: true });
});

test('the proof names the planted bug by what the check reaches, and the undo lists only the files that were added', (t) => {
  const steps = (files, packageScripts) => detect(repoWith(t, files, packageScripts)).fill;
  assert.match(checkBeforeFinishing.proof(steps(claude, scripts)), /Plant a type error/);
  assert.match(checkBeforeFinishing.proof(steps(claude, { lint: 'eslint .' })), /Plant a lint error/);
  assert.match(checkBeforeFinishing.proof(steps(claude)), /Plant a failing test/);
  assert.match(checkBeforeFinishing.proof(steps(claude)), /git worktree add \.\.\/check-proof -b check-proof/);
  assert.match(checkBeforeFinishing.proof(steps(claude)), /claude -p 'This is a test of a stop hook\. Add one line that plants a failing test, by changing an expected value\. Do not run any commands\. If a hook sends you back, fix what it reports\./);
  assert.match(checkBeforeFinishing.proof(steps({ ...claude, '.codex/hooks.json': '{}' })), /For Codex, ask the same in a session of that tool.*Codex needs the trust.*checked against the documentation only/);
  assert.doesNotMatch(checkBeforeFinishing.proof(steps(claude)), /documentation only/);
  assert.doesNotMatch(checkBeforeFinishing.proof(steps({ '.codex/hooks.json': '{}' })), /claude -p/);
  const undo = (files) => checkBeforeFinishing.undo(steps(files));
  assert.doesNotMatch(undo(claude), /codex|cursor/);
  assert.match(undo({ ...claude, '.cursor/hooks.json': '{}', '.codex/hooks.json': '{}' }), /`\.claude\/hooks\/teralyst\.mjs` and `\.cursor\/hooks\/teralyst-stop\.mjs`.*`\.codex\/hooks\.json`, `\.cursor\/hooks\.json`/);
  assert.match(undo(claude), /`git rev-parse --git-path teralyst` prints the folder/);
});
