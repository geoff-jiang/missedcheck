import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFacts } from '../src/facts.mjs';
import quietCheck from '../src/playbooks/quiet-check.mjs';
import { choose, formatSuggestion } from '../src/suggest.mjs';
import { commitAll, fixture, git, run, write } from './helpers.mjs';

const scripts = { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'vitest run' };

// The fixture with other scripts, and any other files.
function repoWith(t, packageScripts, files = {}, extra = {}) {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'x', type: 'module', scripts: packageScripts, ...extra }));
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}
const detect = (repo) => quietCheck.detect(readFacts(repo));
const because = (repo) => detect(repo).because;

test('lint, types and tests as separate scripts with no one command: it applies and says what it found', (t) => {
  const outcome = detect(repoWith(t, scripts));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'separate-lint-types-tests');
  assert.match(outcome.why[0], /^3 checks run as separate scripts: `npm run lint`, `npm run typecheck`, `npm run test`\.$/);
  assert.deepEqual(outcome.fill.steps.map(({ name, command }) => [name, command.join(' ')]), [['lint', 'npm run lint --  --quiet'.replace('  ', ' ')], ['types', 'npm run typecheck'], ['tests', 'npm run test']]);
});

test('two of the scripts are enough, and every name of the type check counts', (t) => {
  assert.equal(detect(repoWith(t, { lint: 'eslint .', 'format:check': 'prettier --check .' })).applies, true);
  assert.equal(detect(repoWith(t, { 'check-types': 'tsc', test: 'vitest run' })).fill.found[0].name, 'check-types');
  assert.match(because(repoWith(t, { test: 'vitest run', build: 'tsc' })), /fewer than two/);
  assert.match(because(repoWith(t, { lint: 'eslint --fix .', test: 'echo "Error: no test specified" && exit 1' })), /fewer than two/);
});

test('a script named check, verify, validate, ci or agent:* means it does not apply', (t) => {
  for (const name of ['check', 'verify', 'validate', 'ci', 'agent:all']) assert.match(because(repoWith(t, { ...scripts, [name]: 'echo' })), new RegExp(`already has a script named \`${name}\``));
  assert.equal(detect(repoWith(t, { ...scripts, 'ci-docs': 'echo' })).applies, true);
});

test('another script that runs everything does not apply, whatever it is called', (t) => {
  assert.match(because(repoWith(t, { ...scripts, 'test:all': 'npm run lint && npm run typecheck && npm test' })), /the script `test:all` already runs lint, type check, tests/);
  assert.match(because(repoWith(t, { lint: 'eslint .', test: 'npm run lint && vitest run' })), /the script `test` already runs lint, tests/);
  assert.match(because(repoWith(t, { ...scripts, qa: 'run-s lint typecheck test' })), /`qa` already runs/);
});

test('a script that only covers some of the checks, rewrites files, publishes or is a hook does not hide the suggestion', (t) => {
  assert.equal(detect(repoWith(t, { ...scripts, build: 'tsc && vite build', 'test:unit': 'vitest run' })).applies, true);
  assert.equal(detect(repoWith(t, { ...scripts, fix: 'npm run lint -- --fix && npm test && tsc', 'lint:fix': 'eslint --fix . && tsc && vitest run' })).applies, true);
  assert.equal(detect(repoWith(t, { ...scripts, release: 'npm run lint && npm run typecheck && npm test && npm publish', precommit: 'npm run lint && npm run typecheck && npm test' })).applies, true);
});

test('a Makefile or justfile target that runs everything does not apply, also through its dependencies', (t) => {
  assert.match(because(repoWith(t, scripts, { Makefile: 'check: lint types test\n\nlint:\n\tnpm run lint\ntypes:\n\tnpx tsc\ntest:\n\tnpm test\n' })), /`make check` already runs/);
  assert.match(because(repoWith(t, scripts, { justfile: 'check:\n  npm run lint\n  npm run typecheck\n  npm test\n' })), /`just check` already runs lint, type check, tests/);
  assert.equal(detect(repoWith(t, scripts, { Makefile: 'up:\n\tdocker compose up\ntest:\n\tnpm test\n' })).applies, true);
  assert.equal(detect(repoWith(t, scripts, { Makefile: 'X := lint\n.PHONY: all\nall:\n\techo $(X)\n' })).applies, true);
});

test('AGENTS.md or CLAUDE.md naming one command that runs everything does not apply', (t) => {
  assert.match(because(repoWith(t, scripts, { 'AGENTS.md': 'Before you finish run `pnpm turbo run lint typecheck test`.\n' })), /AGENTS\.md already names `pnpm turbo run lint typecheck test`, which runs lint, type check, tests/);
  assert.match(because(repoWith(t, scripts, { 'CLAUDE.md': '```sh\nnpm run lint && npm run typecheck && npm test\n```\n' })), /CLAUDE\.md already names/);
  assert.match(because(repoWith(t, scripts, { 'AGENTS.md': 'Run `make verify`.\n', Makefile: 'verify:\n\tnpm run lint\n\tnpm run typecheck\n\tnpm test\n' })), /AGENTS\.md already names `make verify`|`make verify` already runs/);
  // Three commands named one by one are exactly what the playbook replaces.
  assert.equal(detect(repoWith(t, scripts, { 'AGENTS.md': 'Run `npm run lint`, then `npm run typecheck`, then `npm test`.\n```\nnpm run lint\nnpm run typecheck\n```\n' })).applies, true);
});

test('what cannot be read is unknown, not a guess', (t) => {
  const repo = repoWith(t, scripts);
  // A submodule in place of the file: git lists it, but it has no content in this checkout.
  git(repo, 'rm', '-q', 'AGENTS.md');
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(repo, 'rev-parse', 'HEAD')},AGENTS.md`);
  git(repo, 'commit', '-qm', 'Submodule');
  assert.match(detect(repo).unknown, /^AGENTS\.md could not be read/);
  write(repo, 'package.json', '{ not json');
  commitAll(repo, 'Broken');
  assert.deepEqual(detect(repo), { unknown: 'package.json could not be parsed' });
  git(repo, 'rm', '-q', 'package.json');
  commitAll(repo, 'No manifest');
  assert.deepEqual(detect(repo), { applies: false, because: 'there is no package.json at the root' });
});

test('the key names the evidence and changes only when it does', (t) => {
  const key = (packageScripts, files) => detect(repoWith(t, packageScripts, files)).key;
  const base = key(scripts);
  assert.equal(key({ ...scripts, 'type-check': undefined, typecheck: 'vue-tsc --noEmit', build: 'vite build' }), base);
  assert.equal(key({ ...scripts, 'format:check': 'prettier --check .' }), 'separate-lint-types-tests-format');
  assert.equal(key({ lint: 'eslint .', test: 'vitest run' }), 'separate-lint-tests');
  assert.equal(key({ ...scripts, lint: 'turbo run lint', typecheck: 'turbo run typecheck' }, { 'turbo.json': '{}' }), 'separate-lint-types-tests-turbo');
});

test('the package manager decides how the scripts are run, and npm needs -- before arguments', (t) => {
  const pnpm = detect(repoWith(t, scripts, { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }, { packageManager: 'pnpm@9.0.0' }));
  assert.deepEqual(pnpm.fill.steps.map(({ command }) => command.slice(0, 2).join(' ')), Array(3).fill('pnpm run'));
  assert.deepEqual(pnpm.fill.steps[0].command, ['pnpm', 'run', 'lint', '--quiet']);
  assert.equal(detect(repoWith(t, { ...scripts, lint: 'eslint . --max-warnings 0' })).fill.steps[0].command.includes('--quiet'), false);
  assert.deepEqual(detect(repoWith(t, { ...scripts, lint: 'oxlint .' })).fill.steps[0].command, ['npm', 'run', 'lint', '--', '--quiet']);
  assert.equal(detect(repoWith(t, { ...scripts, lint: 'oxlint --deny-warnings .' })).fill.steps[0].command.includes('--quiet'), false);
  assert.equal(detect(repoWith(t, { ...scripts, lint: 'next lint' })).fill.steps[0].command.includes('--quiet'), false);
  const steps = quietCheck.steps(detect(repoWith(t, scripts)).fill);
  assert.match(steps[1], /\["tests", files\.length \? \["npm", "run", "test", "--", \.\.\.files\] : \["npm", "run", "test"\]\]/);
  assert.match(steps[1], /\["lint", \["npm", "run", "lint", "--", "--quiet"\]\]/);
});

test('Turborepo runs the scripts that only call it as one command, and Nx the same', (t) => {
  const turbo = detect(repoWith(t, { lint: 'turbo run lint', typecheck: 'turbo typecheck', test: 'vitest run' }, { 'turbo.json': '{}' }));
  assert.deepEqual(turbo.fill.steps.map(({ name }) => name), ['turbo', 'tests']);
  assert.deepEqual(turbo.fill.steps[0].command, ['turbo', 'run', 'lint', 'typecheck', '--output-logs=errors-only']);
  assert.match(quietCheck.steps(turbo.fill).join('\n'), /`turbo run lint typecheck --output-logs=errors-only`/);
  // Without a turbo.json, or with only one script that calls it, the scripts stay as they are.
  assert.equal(detect(repoWith(t, { lint: 'turbo run lint', typecheck: 'turbo typecheck', test: 'vitest run' })).fill.tool, undefined);
  assert.equal(detect(repoWith(t, { lint: 'turbo run lint', test: 'vitest run' }, { 'turbo.json': '{}' })).fill.tool, undefined);

  const nx = detect(repoWith(t, { lint: 'nx run-many -t lint', test: 'nx run-many --targets=test,e2e' }, { 'nx.json': '{}' }));
  assert.deepEqual(nx.fill.steps.map(({ command }) => command), [['nx', 'run-many', '--targets=lint,test,e2e', '--outputStyle=static-failures-only', '--nxBail']]);
  assert.match(quietCheck.steps(nx.fill).join('\n'), /older Nx versions do not have it/);
});

test('test files are only passed on when the test script can take them', (t) => {
  assert.match(quietCheck.steps(detect(repoWith(t, { ...scripts, test: 'pnpm test-unit && pnpm test-e2e' })).fill).join('\n'), /The test script is `pnpm test-unit && pnpm test-e2e`, so a file path/);
  assert.doesNotMatch(quietCheck.steps(detect(repoWith(t, scripts)).fill).join('\n'), /The test script is/);
  assert.doesNotMatch(quietCheck.steps(detect(repoWith(t, scripts)).fill)[1], /delete the `files` line/);
  assert.doesNotMatch(quietCheck.steps(detect(repoWith(t, { ...scripts, test: 'turbo run test' })).fill)[1], /delete the `files` line/, 'the next step uses it');
  const noTests = Object.fromEntries(Object.entries(scripts).filter(([name]) => name !== 'test'));
  assert.match(quietCheck.steps(detect(repoWith(t, noTests)).fill)[1], /delete the `files` line/);
});

test('the steps name the repository\'s scripts, files and instruction file, and nothing from later work', (t) => {
  const repo = repoWith(t, scripts, { 'docker-compose.yml': 'services: {}\n', 'AGENTS.md': 'Be careful.\n' });
  const { fill } = detect(repo);
  const steps = quietCheck.steps(fill);
  const text = steps.join('\n');
  assert.equal(steps.length, 7);
  assert.match(steps[0], /`npm run lint`, `npm run typecheck`, `npm run test`/);
  assert.match(steps[1], /examples\/quiet-check\.mjs to `scripts\/check\.mjs`/);
  assert.match(text, /`"check": "node scripts\/check\.mjs"`/);
  assert.match(text, /`docker-compose\.yml`, which suggests/);
  assert.match(text, /In `AGENTS\.md`, name `npm run check` as the command/);
  assert.match(text, /`npm run check -- path\/to\/file\.test\.ts` for one test file/);
  assert.doesNotMatch(text, /\bplays?\b/i);
  assert.match(quietCheck.proof(fill), /a lint error.*a type error.*a failing test/);
  assert.match(quietCheck.undo(fill), /Delete `scripts\/check\.mjs`/);
  const existing = detect(repoWith(t, scripts, { 'scripts/check.mjs': '' }));
  assert.equal(existing.fill.path, 'scripts/quiet-check.mjs');
});

// The list the steps print replaces the list in the shipped script, and the result runs the repository's own scripts.
test('the printed list drops into the shipped script, and the script then runs the real scripts', (t) => {
  const repo = repoWith(t, { lint: 'node -e "console.log(\'src/a.ts:3:5 error no-unused-vars\'); process.exit(1)"', test: 'node -e "0"', 'format:check': 'node -e "0"' });
  const steps = quietCheck.steps(detect(repo).fill);
  const listing = /```js\n([\s\S]*?)\n\s*```/.exec(steps[1])[1].replace(/^ {3}/gm, '');
  const shipped = readFileSync(fileURLToPath(new URL('../examples/quiet-check.mjs', import.meta.url)), 'utf8');
  write(repo, 'scripts/check.mjs', shipped.replace(/const steps = \[[\s\S]*?\n\];/, listing));
  const result = run(repo, process.execPath, ['scripts/check.mjs']);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^lint failed\n[\s\S]*src\/a\.ts:3:5 error no-unused-vars\n[\s\S]*full log: node_modules\/\.cache\/check\/lint\.log\n/);
  assert.doesNotMatch(result.stdout, /tests failed|format failed/);
  assert.match(readFileSync(join(repo, 'node_modules/.cache/check/format.log'), 'utf8'), /format:check/);
});

test('in the suggestion, it comes after the playbooks before it, with the default text sections', (t) => {
  const repo = repoWith(t, scripts);
  const results = choose(readFacts(repo), [quietCheck], true);
  assert.equal(results.suggestion.name, 'quiet-check');
  const text = formatSuggestion(results);
  assert.match(text, /^# One check command with short output\n/);
  assert.equal(text.match(/^\d+\. /gm).length, 7);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});
