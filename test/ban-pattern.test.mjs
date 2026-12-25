import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import banPattern from '../src/playbooks/ban-pattern.mjs';
import { choose, formatOnly, suggest, suggestOnly } from '../src/suggest.mjs';
import { cli, commitAll, fixture, git, run, write } from './helpers.mjs';

const json = (value) => JSON.stringify(value);

// The fixture with another package.json, and more files.
function repoWith(t, { scripts = { test: 'node --test' }, dependencies = {}, files = {}, extra = {} } = {}) {
  const repo = fixture(t);
  write(repo, 'package.json', json({ name: 'x', type: 'module', scripts, devDependencies: dependencies, ...extra }));
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}
const detect = (repo) => banPattern.detect(readFacts(repo));
const fillOf = (repo) => detect(repo).fill;
const stepsOf = (repo) => banPattern.steps(fillOf(repo));
const eslint = { eslint: '^10.0.0' };

test('it never applies on its own, says an agent raises it, and carries the steps for the tool the repository uses', (t) => {
  const outcome = detect(repoWith(t, { dependencies: eslint, scripts: { lint: 'eslint .' }, files: { 'eslint.config.mjs': 'export default [];\n', 'src/a.ts': 'export {};\n' } }));
  assert.equal(outcome.applies, false);
  assert.match(outcome.because, /^an agent raises this one, not `suggest`: when someone corrects it on something a tool could catch, or when `history` shows 3 or more human comments, from 2 or more pull requests, that ask for the same thing\./);
  assert.equal(outcome.fill.tool, 'eslint');
  assert.equal(outcome.fill.config, 'eslint.config.mjs');
  assert.equal(outcome.fill.lint, 'npm run lint');
  assert.equal(outcome.fill.source, 'src/a.ts');
});

test('suggest never picks it, and --only prints the steps under the reason', (t) => {
  const repo = repoWith(t, { dependencies: eslint, scripts: { lint: 'eslint .' }, files: { 'src/a.ts': 'export {};\n' } });
  const { suggestion, results } = suggest(repo, { all: true });
  assert.notEqual(suggestion?.name, 'ban-pattern');
  assert.equal(results.find(({ name }) => name === 'ban-pattern').status, 'does-not-apply');
  const only = suggestOnly(repo, 'ban-pattern');
  assert.equal(only.status, 'does-not-apply');
  assert.equal(only.steps.length, 7);
  assert.match(formatOnly(only), /This does not apply: an agent raises this one[\s\S]*The steps are here in case you or the team decide otherwise\./);
  const result = cli(repo, 'suggest', '--only', 'ban-pattern');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /## Steps for your coding agent/);
});

test('a linter is found by its dependency, a command or a config file, and a config file alone is unknown', (t) => {
  assert.equal(detect(repoWith(t, { dependencies: { oxlint: '1.99.0' } })).fill.tool, 'oxlint');
  assert.equal(detect(repoWith(t, { dependencies: { '@biomejs/biome': '2.6.12' } })).fill.tool, 'biome');
  assert.equal(detect(repoWith(t, { dependencies: { 'typescript-eslint': '8.0.0' } })).fill.tool, 'eslint');
  assert.equal(detect(repoWith(t, { scripts: { lint: 'oxlint src' } })).fill.tool, 'oxlint');
  assert.equal(detect(repoWith(t, { extra: { eslintConfig: {} } })).fill.tool, 'eslint');
  const workflow = 'name: Lint\non: pull_request\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx biome lint .\n';
  assert.equal(detect(repoWith(t, { files: { '.github/workflows/lint.yml': workflow } })).fill.tool, 'biome');
  // The config file of a tool that no dependency, script or job runs shows nothing about how lint runs.
  assert.match(detect(repoWith(t, { files: { 'eslint.config.mjs': 'export default [];\n' } })).unknown, /^a config file for ESLint exists \(`eslint\.config\.mjs`\), but no dependency, script or workflow command runs it, so it is not known how lint runs$/);
  assert.equal(detect(repoWith(t, { dependencies: { eslint: '^10.0.0', oxlint: '1.99.0' } })).fill.others[0], 'oxlint');
});

test('no linter, no package.json and what cannot be read are three different answers', (t) => {
  assert.match(detect(repoWith(t)).because, /^no ESLint, Oxlint or Biome was found, so there is no linter to hold the rule\. Add one first$/);
  const repo = repoWith(t, { dependencies: eslint });
  git(repo, 'rm', '-q', 'package.json');
  commitAll(repo, 'Remove it');
  assert.match(detect(repo).because, /^there is no package\.json at the root/);
  assert.match(detect(repoWith(t, { files: { 'package.json': '{' } })).unknown, /^the scripts cannot be read/);
  assert.match(detect(repoWith(t, { files: { '.github/workflows/broken.yml': 'a: [\n' } })).unknown, /^no ESLint, Oxlint or Biome was found in the files and scripts, and the workflows cannot be read/);
  const { results } = choose(readFacts(repoWith(t, { files: { 'package.json': '{' } })), [banPattern], true);
  assert.equal(results[0].status, 'unknown');
  assert.equal(results[0].steps, undefined);
});

test('the lint command is the repository own, the runner follows the package manager, and a script that fixes files is not run', (t) => {
  const lint = (options) => fillOf(repoWith(t, options)).lint;
  assert.equal(lint({ dependencies: eslint }), 'npx eslint .');
  assert.equal(lint({ dependencies: eslint, scripts: { lint: 'eslint . --fix' } }), 'npx eslint .');
  assert.equal(lint({ dependencies: eslint, scripts: { lint: 'eslint .', 'lint:fix': 'eslint . --fix' } }), 'npm run lint');
  // A script named lint counts when its text does not name the tool, as with `lerna run lint`.
  assert.equal(lint({ dependencies: eslint, scripts: { lint: 'pnpm lerna run lint --parallel' } }), 'npm run lint');
  assert.equal(lint({ dependencies: eslint, scripts: { 'lint:js': 'eslint .' } }), 'npm run lint:js');
  assert.equal(lint({ dependencies: eslint, scripts: { 'lint it': 'eslint .' } }), "npm run 'lint it'");
  for (const [lock, manager, expected] of [['pnpm-lock.yaml', 'pnpm', 'pnpm exec oxlint .'], ['yarn.lock', 'yarn', 'yarn oxlint .'], ['bun.lock', 'bun', 'bunx oxlint .'], ['package-lock.json', 'npm', 'npx oxlint .']]) {
    const repo = repoWith(t, { dependencies: { oxlint: '1.99.0' }, files: { [lock]: lock === 'pnpm-lock.yaml' ? 'lockfileVersion: 9\n' : '' } });
    if (lock !== 'package-lock.json') git(repo, 'rm', '-q', '-f', 'package-lock.json');
    commitAll(repo, 'Lock');
    assert.equal(fillOf(repo).lint, expected, manager);
  }
  const biome = fillOf(repoWith(t, { dependencies: { '@biomejs/biome': '2.6.12' } }));
  assert.equal(biome.lint, 'npx biome lint .');
});

test('the file for the proof is a source file of the project, not a test, a declaration or a config', (t) => {
  const source = (files) => fillOf(repoWith(t, { dependencies: eslint, files })).source;
  assert.equal(source({ 'index.ts': '', 'src/a.test.ts': '', 'src/types.d.ts': '', 'vitest.config.ts': '', 'src/a b/[id].tsx': '' }), 'src/a b/[id].tsx');
  assert.equal(source({ 'packages/web/src/app.ts': '', 'zzz.js': '' }), 'packages/web/src/app.ts');
  // The fixture has total.ts at the root, which is all there is when the rest is tests.
  assert.equal(source({ 'test/a.ts': '', 'e2e/b.ts': '' }), 'total.ts');
  assert.equal(source({ 'tools/run.mjs': '' }), 'tools/run.mjs');
});

test('each tool gets the mechanism it has, with the version it was checked on, and the others are named', (t) => {
  const eslintSteps = stepsOf(repoWith(t, { dependencies: eslint }));
  assert.match(eslintSteps[1], /^Look for a rule that is already installed and covers the identifier\. Run `npx eslint --print-config <a source file>`: its `rules` list is what is on for that file \(checked on ESLint 10\.17\.0\)/);
  assert.match(eslintSteps[2], /`no-restricted-imports` for a module \(`paths`\) or a folder \(`patterns`\), or `no-restricted-syntax` with an `selector`/);
  assert.match(eslintSteps[2], /a later config object that sets `no-restricted-syntax` replaces the selectors of an earlier one \(checked on ESLint 10\.17\.0\)/);
  const oxlint = stepsOf(repoWith(t, { dependencies: { oxlint: '1.99.0', '@biomejs/biome': '2.6.12' } }));
  assert.match(oxlint[2], /Oxlint prints it as the `help` line \(checked on Oxlint 1\.99\.0\)\. Oxlint 1\.99\.0 has no `no-restricted-syntax`/);
  assert.match(oxlint[2], /The repository also uses Biome: put the rule in the one that reads the files with the pattern\./);
  const biome = stepsOf(repoWith(t, { dependencies: { '@biomejs/biome': '2.6.12' } }));
  assert.match(biome[2], /`style\/noRestrictedImports` with `options\.paths`.*\(checked on Biome 2\.6\.12\).*`plugins`.*`register_diagnostic\(/);
  assert.match(biome[1], /^Look for a rule that is already installed and covers the identifier\. Read `biome\.json`, which does not exist yet, and the rule list at https:\/\/biomejs\.dev\/linter\/rules\//);
  assert.match(eslintSteps[2], /an ast-grep rule\. Add `sgconfig\.yml` with `ruleDirs: \[rules\]`.*install `@ast-grep\/cli` as a dev dependency, and run `npx --no-install ast-grep scan` .*: it exits 1 on an error \(checked on ast-grep 0\.51\.4\)/);
});

test('Yarn 1 prints a line before the output, and the step says how to avoid it', (t) => {
  const yarn = repoWith(t, { dependencies: eslint, files: { 'yarn.lock': '' } });
  assert.match(stepsOf(yarn)[1], /Yarn 1 prints a `yarn run v1\.22\.22` line before the output, so write `yarn --silent eslint` when you pipe it into another command\./);
  assert.doesNotMatch(stepsOf(repoWith(t, { dependencies: eslint }))[1], /Yarn 1/);
});

test('old uses are frozen with the playbook that exists, and Biome, which it does not handle, is told so', (t) => {
  const eslintSteps = stepsOf(repoWith(t, { dependencies: eslint }));
  assert.match(eslintSteps[5], /freeze them with `teralyst suggest --only freeze-old-problems`, which prints the steps for ESLint, and its check `suppressions-check\.mjs`\. `--suppress-rule no-restricted-syntax` freezes every selector of that rule, also the ones that were there before\.$/);
  assert.doesNotMatch(stepsOf(repoWith(t, { dependencies: { oxlint: '1.99.0' } }))[5], /--suppress-rule/);
  assert.match(stepsOf(repoWith(t, { dependencies: { '@biomejs/biome': '2.6.12' } }))[5], /`freeze-old-problems` does not handle Biome, which suppresses with comments in the code/);
});

test('the steps end with the rule at error, the same advice deleted, and the message in three parts', (t) => {
  const repo = repoWith(t, { dependencies: eslint, files: { 'CLAUDE.md': 'x\n' } });
  git(repo, 'rm', '-q', 'AGENTS.md');
  commitAll(repo, 'Only CLAUDE.md');
  const steps = stepsOf(repo);
  assert.match(steps[0], /^Read every linked comment\. If they do not ask for one rule that a tool can decide, stop and tell the person that you decline/);
  assert.equal(steps[3], 'Write the message as three parts: what is wrong, what to use instead, and one file that does it right, by its path.');
  assert.match(steps[6], /^Set the rule to `error` and run `npx eslint \.`: it must exit 0\. Then delete the same advice from `CLAUDE\.md` \(`grep -n "<a word of the advice>" CLAUDE\.md` finds it\)/);
  assert.match(steps[4], /Create `scripts\/lint-rules\.check\.mjs` if it is not there/);
  assert.match(steps[4], /Add the script `"lint-rules": "node --test scripts\/lint-rules\.check\.mjs"` to `package\.json`, run `npm run lint-rules`/);
  assert.match(steps[4], /It must fail while the rule is off\./);
  assert.match(stepsOf(repoWith(t, { dependencies: eslint, files: { 'tools/a.js': '' } }))[4], /Create `tools\/lint-rules\.check\.mjs`/);
});

// The text of the example test in step 5, with the three constants filled in.
function example(steps) {
  const text = /```js\n([\s\S]*?)\n\s*```/.exec(steps[4])[1].replace(/^ {3}/gm, '');
  return text.replace("'<code with the banned pattern>\\n'", "'BANNED\\n'").replace("'<the same, done the right way>\\n'", "'fine\\n'").replace("'<a piece of the message that only this rule prints>'", "'Use the logger'");
}

// Runs the example test with a stand-in for the linter, so that the printed test itself is run.
function runExample(t, tool, steps, { stopsBanned = true } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'teralyst-example-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'check.mjs'), example(steps));
  const bin = join(folder, 'bin');
  mkdirSync(bin);
  // The command line stand-in: reads the last argument as a file, and stops at BANNED like a rule would.
  writeFileSync(join(bin, 'bunx'), `#!${process.execPath}
import { readFileSync } from 'node:fs';
const file = process.argv.at(-1);
if (${stopsBanned} && readFileSync(file, 'utf8').includes('BANNED')) { console.log('error  Use the logger. Example: src/good.ts'); process.exit(1); }
`, { mode: 0o755 });
  chmodSync(join(bin, 'bunx'), 0o755);
  mkdirSync(join(folder, 'node_modules/eslint'), { recursive: true });
  writeFileSync(join(folder, 'node_modules/eslint/package.json'), '{"name":"eslint","type":"module","main":"index.js"}');
  writeFileSync(join(folder, 'node_modules/eslint/index.js'), `export class ESLint { async lintText(text) { return [{ messages: ${stopsBanned} && text.includes('BANNED') ? [{ severity: 2, message: 'Use the logger. Example: src/good.ts' }] : [] }]; } }\n`);
  const result = run(folder, process.execPath, ['--test', join(folder, 'check.mjs')], undefined, { PATH: `${bin}:${process.env.PATH}` });
  return { status: result.status, out: result.stdout };
}

test('the printed example test runs: it passes with the rule on, and fails with the rule off, for each tool', (t) => {
  const bun = (dependencies) => repoWith(t, { dependencies, files: { 'bun.lock': '', 'src/a.tsx': '' } });
  for (const [tool, dependencies] of [['eslint', eslint], ['oxlint', { oxlint: '1.99.0' }], ['biome', { '@biomejs/biome': '2.6.12' }]]) {
    const steps = stepsOf(bun(dependencies));
    const on = runExample(t, tool, steps);
    assert.equal(on.status, 0, `${tool}: ${on.out}`);
    assert.match(on.out, /pass 2/);
    const off = runExample(t, tool, steps, { stopsBanned: false });
    assert.equal(off.status, 1, `${tool}: ${off.out}`);
    assert.match(off.out, /fail 1/);
  }
});

test('the example test names the file the rule reads: an existing source file for ESLint, a copy outside the repository for the others', (t) => {
  const steps = (dependencies, files) => stepsOf(repoWith(t, { dependencies, files }));
  assert.match(example(steps(eslint, { 'src/app/[id]/a b.tsx': '' })), /filePath: "src\/app\/\[id\]\/a b\.tsx"/);
  assert.match(steps(eslint, { 'src/a.ts': '' })[4], /`lintText` takes the text in place of the file `src\/a\.ts`, which must exist: a file that is not in the project breaks rules that read types/);
  const other = example(steps({ oxlint: '1.99.0' }, { 'src/app/[id]/a b.tsx': '' }));
  assert.match(other, /join\(folder, "a b\.tsx"\)/);
  assert.match(other, /\["npx","oxlint","-c","\.oxlintrc\.json","<file>"\]/);
  assert.match(example(steps({ '@biomejs/biome': '2.6.12' }, {})), /\["npx","biome","lint","--config-path=\.","<file>"\]/);
});

test('the proof can fail, and the undo lists everything the steps added', (t) => {
  const outcome = detect(repoWith(t, { dependencies: eslint, scripts: { lint: 'eslint .' }, files: { 'src/a.ts': '', 'AGENTS.md': 'x\n', 'tools/b.js': '' } }));
  const proof = banPattern.proof(outcome.fill);
  assert.match(proof, /^On a new branch with everything committed, add the banned pattern to `src\/a\.ts`\. Run `npm run lint`: expected a failure \(a script that wraps the linter may exit with another number than 1\), with the rule's id and the message that says what to use instead\. Remove the pattern and run it again: expected exit 0\./);
  assert.match(proof, /`lint-rules` must fail with the rule off and pass with it on, which shows that the example can fail\.$/);
  const undo = banPattern.undo(outcome.fill);
  for (const part of ['`eslint.config.mjs`', '`tools/lint-rules.check.mjs`', 'the `lint-rules` script', 'the CI step', '`freeze-old-problems`', '`AGENTS.md`']) assert.ok(undo.includes(part), part);
});

test('text from the repository cannot break out of a code span in the printed steps', (t) => {
  const repo = repoWith(t, { dependencies: eslint, scripts: { 'lint:`x`': 'eslint .' }, files: { 'src/a`b.ts': '', 'CLAUDE.md': 'x\n' } });
  for (const text of [...stepsOf(repo), banPattern.proof(fillOf(repo)), banPattern.undo(fillOf(repo))]) assert.doesNotMatch(text.replace(/```[\s\S]*?```/g, ''), /\n\n/);
});

test('history ends by pointing to it', (t) => {
  const repo = repoWith(t, { dependencies: eslint });
  const result = cli(repo, 'history');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /## When a correction repeats\n\nIf 3 or more human review comments, from 2 or more pull requests, ask for the same thing and a lint rule could decide it, run `(?:teralyst|npx github:geoff-jiang\/teralyst) suggest --only ban-pattern` for the steps to turn it into a rule\. Read the linked comments first: if they are not one rule, decline\.\n$/);
});
