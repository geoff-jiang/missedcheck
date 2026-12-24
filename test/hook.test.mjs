import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli, fixture, git, run, write } from './helpers.mjs';

const settingsPath = '.claude/settings.json';
const scriptPath = '.claude/hooks/missedcheck.mjs';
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

test('the finish hook blocks failing work, passes fixed work, and skips when nothing changed', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'echo ran >> .git/ran; npm test');
  const runs = () => (existsSync(join(repo, '.git/ran')) ? readFileSync(join(repo, '.git/ran'), 'utf8').split('\n').length - 1 : 0);

  fire(repo, 'start');
  assert.equal(fire(repo, 'finish').status, 0);
  assert.equal(runs(), 0, 'an unchanged checkout runs nothing');

  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a - b;\n');
  const red = fire(repo, 'finish');
  assert.equal(red.status, 2);
  assert.match(red.stderr, /Verification failed/);
  assert.match(red.stderr, /-1 !== 5/);
  git(repo, 'commit', '-qam', 'Hide the failure in a commit');
  const unfixed = fire(repo, 'finish');
  assert.equal(unfixed.status, 0, 'the agent can stop to ask the user');
  assert.match(JSON.parse(unfixed.stdout).systemMessage, /CHECK FAILING/, 'committing does not hide the failure');
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a * b;\n');
  assert.equal(fire(repo, 'finish').status, 2, 'a new failing edit blocks again');

  write(repo, 'total.ts', 'export const total = (a: number, b: number) => b + a;\n');
  const green = fire(repo, 'finish');
  assert.equal(green.status, 0, green.stderr);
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
  assert.equal(first.status, 2);
  assert.match(first.stderr, /Could not verify/);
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
  assert.equal(result.status, 2);
  assert.match(result.stderr, /did not finish within 0.3 seconds/);
  assert.equal(run(repo, 'pgrep', ['-fx', 'sleep 41.5']).stdout, '');
});

test('the edit hook reports problems in the edited file only', (t) => {
  const repo = fixture(t);
  install(repo, '--finish', 'npm test', '--edit', '! grep -n forbidden');
  const odd = 'an odd $(touch pwned) name.ts';
  const edited = (file_path) => fire(repo, 'edit', { tool_input: { file_path } });
  write(repo, odd, 'fine');
  assert.equal(edited(join(repo, odd)).status, 0);
  write(repo, odd, 'forbidden');
  const bad = edited(join(repo, odd));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /1:forbidden/);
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
  const { finish, skipped, run: line } = JSON.parse(cli(repo, 'audit', '--json').stdout).hookRecommendations;
  assert.deepEqual(finish.map(({ commands }) => commands), [['just verify'], ['npm run test']]);
  assert.deepEqual(skipped.map(({ command }) => command), ['just check']);
  assert.equal(line, "missedcheck hook --finish 'just verify'");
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
    assert.equal(fire(repo, 'finish', { session_id }).status, 2);
  }
});

test('recommendations skip scripts that rewrite files or only look like a full check', (t) => {
  const repo = fixture(t);
  const recommend = (scripts, devDependencies = {}) => {
    write(repo, 'package.json', JSON.stringify({ name: 'x', scripts, devDependencies }));
    git(repo, 'commit', '-qam', 'Change scripts');
    const { finish, edit } = JSON.parse(cli(repo, 'audit', '--json').stdout).hookRecommendations;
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
  assert.match(cli(repo, 'hook', '--finish', 'npm test').stderr, /npx --no-install prettier --write \.claude\/hooks\/missedcheck\.mjs \.claude\/settings\.json/);
});
