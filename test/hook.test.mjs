import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRevision, readPackage } from '../src/audit.mjs';
import { hookCommandLine, recommendHooks } from '../src/hook.mjs';
import { cli, fixture, git, run, write } from './helpers.mjs';

const recommendations = (repo) => {
  const source = openRevision(repo, 'HEAD');
  const recommended = recommendHooks(source, readPackage(source));
  return { ...recommended, run: hookCommandLine(recommended) };
};

const settingsPath = '.claude/settings.json';
const scriptPath = '.claude/hooks/teralyst.mjs';
const settingsOf = (repo) => JSON.parse(readFileSync(join(repo, settingsPath), 'utf8'));

function install(repo, ...args) {
  const patch = cli(repo, 'hook', ...args);
  assert.equal(patch.status, 0, patch.stderr);
  const applied = run(repo, 'git', ['apply', '-'], patch.stdout);
  assert.equal(applied.status, 0, applied.stderr);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Install hooks');
  return patch;
}

const fire = (repo, mode, input = {}) =>
  run(repo, process.execPath, [join(repo, scriptPath), mode], JSON.stringify({ session_id: 'one', ...input }));

// Claude Code reads the decision from stdout, and ignores exit code 2 when the message mentions a missing file.
const reasonOf = ({ status, stdout }) => {
  assert.equal(status, 0);
  const { decision, reason } = JSON.parse(stdout);
  assert.equal(decision, 'block');
  return reason;
};

test('the finish hook blocks failing work, passes fixed work, and skips when nothing changed', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'echo ran >> .git/ran; npm test');
  const runs = () => (existsSync(join(repo, '.git/ran')) ? readFileSync(join(repo, '.git/ran'), 'utf8').split('\n').length - 1 : 0);

  fire(repo, 'start');
  assert.equal(fire(repo, 'finish').status, 0);
  assert.equal(runs(), 0, 'an unchanged checkout runs nothing');

  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a - b;\n');
  const red = fire(repo, 'finish');
  assert.match(reasonOf(red), /Verification failed/);
  assert.match(reasonOf(red), /-1 !== 5/);
  git(repo, 'commit', '-qam', 'Hide the failure in a commit');
  const unfixed = fire(repo, 'finish');
  assert.equal(unfixed.status, 0, 'the agent can stop to ask the user');
  assert.match(JSON.parse(unfixed.stdout).systemMessage, /CHECK FAILING/, 'committing does not hide the failure');
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a * b;\n');
  assert.ok(reasonOf(fire(repo, 'finish')), 'a new failing edit blocks again');

  write(repo, 'total.ts', 'export const total = (a: number, b: number) => b + a;\n');
  const green = fire(repo, 'finish');
  assert.equal(green.stdout, '');
  assert.equal(runs(), 4);
  assert.equal(fire(repo, 'finish').status, 0);
  assert.equal(runs(), 4, 'verified work is not checked twice');
  write(repo, 'untracked.txt', 'new');
  fire(repo, 'finish');
  assert.equal(runs(), 5, 'a new file counts as a change');
  assert.equal(git(repo, 'status', '--porcelain'), 'M total.ts\n?? untracked.txt', 'the index is untouched');
});

test('a check that cannot run blocks once, then finishes with a visible warning', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'no-such-tool');
  const first = fire(repo, 'finish');
  assert.match(reasonOf(first), /Could not verify/);
  const second = fire(repo, 'finish');
  assert.equal(second.status, 0);
  assert.match(JSON.parse(second.stdout).systemMessage, /NOT VERIFIED/);
});

test('a check that runs too long is stopped with everything it started', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'sleep 41.5 & sleep 41.5');
  const script = readFileSync(join(repo, scriptPath), 'utf8');
  write(repo, scriptPath, script.replace('10 * 60 * 1000', '300'));
  const result = fire(repo, 'finish');
  assert.match(reasonOf(result), /did not finish within 0.3 seconds/);
  assert.equal(run(repo, 'pgrep', ['-fx', 'sleep 41.5']).stdout, '');
});

test('the edit hook reports problems in the edited file only', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'npm test', '--edit', '! grep -n forbidden');
  const odd = 'an odd $(touch pwned) name.ts';
  const edited = (file_path) => fire(repo, 'edit', { tool_input: { file_path } });
  write(repo, odd, 'fine');
  assert.equal(edited(join(repo, odd)).stdout, '');
  write(repo, odd, 'forbidden');
  const bad = edited(join(repo, odd));
  assert.match(reasonOf(bad), /1:forbidden/);
  assert.equal(existsSync(join(repo, 'pwned')), false);
  assert.equal(edited(join(repo, 'deleted.ts')).status, 0);
  assert.equal(edited('/etc/hosts').status, 0);
});

test('existing settings are kept, duplicates are removed, and reinstalling changes nothing', (t) => {
  const repo = fixture(t);
  const edit = 'npx eslint';
  write(repo, settingsPath, JSON.stringify({
    permissions: { allow: ['Bash(npm test)'] },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './guard.sh' }] }],
      PostToolUse: [{ matcher: 'Edit', hooks: [
        { type: 'command', command: `jq -r '.tool_input.file_path' | xargs ${edit}` },
        { type: 'command', command: './notify.sh' },
      ] }],
      Stop: [{ hooks: [{ type: 'command', command: 'cd "$CLAUDE_PROJECT_DIR" && npm test' }] }],
    },
  }, null, 2));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Existing hooks');

  const args = ['--finish', 'npm test', '--edit', edit];
  assert.equal(install(repo, ...args).stderr.match(/Removes a duplicate hook/g).length, 2);
  const { permissions, hooks } = settingsOf(repo);
  assert.deepEqual(permissions, { allow: ['Bash(npm test)'] });
  assert.equal(hooks.PreToolUse[0].hooks[0].command, './guard.sh');
  assert.deepEqual(hooks.PostToolUse[0].hooks.map(({ command }) => command), ['./notify.sh']);
  assert.equal(hooks.Stop.length, 1);

  assert.equal(cli(repo, 'hook', ...args).stdout, '');
  install(repo, '--finish', 'npm run other');
  assert.equal(settingsOf(repo).hooks.Stop.length, 1, 'changing the command replaces our hook');
  assert.match(readFileSync(join(repo, scriptPath), 'utf8'), /finishCommands = \["npm run other"\]/);
});

test('an unrelated finish hook or broken settings need a decision', (t) => {
  const repo = fixture(t);
  const commit = (text) => {
    write(repo, settingsPath, text);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'Change settings');
  };
  commit(JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: './say-done.sh' }] }] } }));
  const refused = cli(repo, 'hook', '--finish', 'npm test');
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  install(repo, '--finish', 'npm test', '--keep-existing');
  assert.equal(settingsOf(repo).hooks.Stop.length, 2);
  commit('{ broken');
  assert.equal(cli(repo, 'hook', '--finish', 'npm test').status, 2);
});

test('recommendations follow the instructions and end in a command that works', (t) => {
  const repo = fixture(t);
  write(repo, 'justfile', 'default:\n    just --list\nverify: lint\n    npm test\ncheck:\n    npm test\nlint:\n    true\nversion := "1"\n');
  write(repo, 'AGENTS.md', 'Run `just verify` when done. Never run `just check` locally.\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Add recipes');
  const { finish, skipped, run: line } = recommendations(repo);
  assert.deepEqual(finish.map(({ commands }) => commands), [['just verify'], ['npm run test']]);
  assert.deepEqual(skipped.map(({ command }) => command), ['just check']);
  assert.equal(line, "teralyst hook --finish 'just verify'");
  const undecided = cli(repo, 'hook');
  assert.equal(undecided.status, 2);
  assert.match(undecided.stderr, /--finish 'just verify'/);
});

test('a same-size edit in the same second as a commit is still checked', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'false');
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const session_id = `race-${attempt}`;
    write(repo, 'total.ts', `// ${attempt}a\n`);
    git(repo, 'commit', '-qam', 'Edit');
    fire(repo, 'start', { session_id });
    write(repo, 'total.ts', `// ${attempt}b\n`);
    assert.ok(reasonOf(fire(repo, 'finish', { session_id })));
  }
});

test('recommendations skip scripts that rewrite files or only look like a full check', (t) => {
  const repo = fixture(t);
  const recommend = (scripts, devDependencies = {}) => {
    write(repo, 'package.json', JSON.stringify({ name: 'x', scripts, devDependencies }));
    git(repo, 'commit', '-qam', 'Change scripts');
    const { finish, edit } = recommendations(repo);
    return { finish: finish.map(({ commands }) => commands), edit: edit?.command };
  };
  assert.deepEqual(recommend({ check: 'tsc', test: 'jest' }).finish, [['npm run check', 'npm run test']]);
  assert.deepEqual(recommend({ check: 'npm run lint && npm test', lint: 'eslint .', test: 'jest' }).finish[0], ['npm run check']);
  assert.deepEqual(recommend({ lint: 'biome lint --write .', 'lint:check': 'biome lint .', 'test:all': 'jest' }).finish, [['npm run lint:check', 'npm run test:all']]);
  assert.deepEqual(recommend({ lint: 'eslint .', test: 'npm run lint && jest' }).finish, [['npm run test']]);
  assert.match(recommend({ test: 'jest' }, { oxlint: '1' }).edit, /oxlint/);
});

test('the patch says how to format the new files when the repository checks formatting', (t) => {
  const repo = fixture(t);
  assert.equal(cli(repo, 'hook', '--finish', 'npm test').stderr, '');
  write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'jest' }, devDependencies: { prettier: '3' } }));
  git(repo, 'commit', '-qam', 'Add prettier');
  assert.match(cli(repo, 'hook', '--finish', 'npm test').stderr, /npx --no-install prettier --write \.claude\/hooks\/teralyst\.mjs \.claude\/settings\.json/);
});

test('a hook that breaks says the work is not verified instead of letting it pass', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'npm test');
  fire(repo, 'start');
  git(repo, 'init', '-q', 'nested');
  assert.match(reasonOf(fire(repo, 'finish')), /Could not verify/);
  assert.match(JSON.parse(fire(repo, 'finish', { stop_hook_active: true }).stdout).systemMessage, /NOT VERIFIED/);
});

test('a process that outlives the check does not break the time limit', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', `node -e "require('child_process').spawn('sleep', ['3.7'], { detached: true, stdio: 'inherit' }).unref()"`);
  write(repo, scriptPath, readFileSync(join(repo, scriptPath), 'utf8').replace('10 * 60 * 1000', '1500'));
  assert.match(reasonOf(fire(repo, 'finish')), /did not finish/);
});

test('work in another worktree of the same repository is checked there', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'grep -q "a + b" total.ts');
  fire(repo, 'start');
  git(repo, 'worktree', 'add', '-q', 'other');
  const other = join(repo, 'other');
  write(other, 'total.ts', 'broken');
  assert.match(reasonOf(fire(repo, 'finish', { cwd: other })), /Verification failed/);
});

test('a failing check that writes a new report each time still blocks only once', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'echo $$ > report.txt; false');
  assert.ok(reasonOf(fire(repo, 'finish')));
  assert.match(JSON.parse(fire(repo, 'finish').stdout).systemMessage, /CHECK FAILING/);
});

test('recommendations leave out commands that cannot work and read "never without" correctly', (t) => {
  const repo = fixture(t);
  const recommend = (files) => {
    for (const [path, text] of Object.entries(files)) write(repo, path, text);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'Change');
    const { finish, edit, skipped } = recommendations(repo);
    return { finish: finish.map(({ commands }) => commands), edit: edit?.command, skipped };
  };
  const manifest = (scripts, devDependencies = {}) => ({ 'package.json': JSON.stringify({ name: 'x', scripts, devDependencies }) });
  assert.deepEqual(recommend(manifest({ test: 'echo "Error: no test specified" && exit 1' })).finish, []);
  assert.deepEqual(recommend(manifest({ test: 'jest --watch' })).finish, []);
  assert.deepEqual(recommend(manifest({ verify: 'npm run fix && jest', fix: 'biome check --write .' })).finish, []);
  assert.equal(recommend(manifest({ test: 'jest' }, { eslint: '8' })).edit, undefined);
  assert.match(recommend({ 'eslint.config.js': '' }).edit, /eslint --no-warn-ignored/);
  assert.deepEqual(recommend({ Makefile: 'check:\n\tprettier --write .\nverify:\n\tgo test\n' }).finish[0], ['make verify']);
  assert.deepEqual(recommend({ 'AGENTS.md': 'Never finish without running `make verify`.\n' }).skipped, []);
  assert.equal(recommend({ 'AGENTS.md': '`make verify` must never be run locally.\n' }).skipped.length, 1);
});

test('hooks that could not take effect are pointed out', (t) => {
  const repo = fixture(t);
  write(repo, '.gitignore', '.claude\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Ignore');
  assert.match(cli(repo, 'hook', '--finish', 'npm test').stderr, /Git ignores \.claude/);
  write(repo, settingsPath, '{ "disableAllHooks": true }');
  git(repo, 'add', '--force', '.');
  git(repo, 'commit', '-qm', 'Disable');
  assert.match(cli(repo, 'hook', '--finish', 'npm test').stderr, /disableAllHooks/);
});

test('passing after the check itself was changed shows a warning', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'npm test');
  const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  const change = (scripts) => write(repo, 'package.json', JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, ...scripts } }));
  fire(repo, 'start');
  change({ unrelated: 'echo hi' });
  assert.equal(fire(repo, 'finish').stdout, '', 'other scripts can change freely');
  write(repo, 'total.ts', 'broken');
  change({ test: 'true' });
  assert.match(JSON.parse(fire(repo, 'finish').stdout).systemMessage, /CHECK CHANGED.*script test/);
});
