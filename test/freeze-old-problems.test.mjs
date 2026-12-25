import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readFacts } from '../src/facts.mjs';
import freeze from '../src/playbooks/freeze-old-problems.mjs';
import { choose, formatOnly, suggestOnly } from '../src/suggest.mjs';
import { cli, commitAll, fixture, git, run, write } from './helpers.mjs';

const example = fileURLToPath(new URL('../examples/suppressions-check.mjs', import.meta.url));

// The fixture with other scripts, and any other files.
function repoWith(t, scripts, files = {}, extra = {}) {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'x', type: 'module', scripts, devDependencies: { eslint: '^9.30.0' }, ...extra }));
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}
const detect = (repo) => freeze.detect(readFacts(repo));
const because = (repo) => detect(repo).because;
const stepsOf = (outcome) => freeze.steps(outcome.fill);

test('a lint script that allows 50 or more warnings applies, and says where and how many', (t) => {
  const outcome = detect(repoWith(t, { lint: 'eslint . --max-warnings 200' }));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'max-warnings-eslint');
  assert.match(outcome.why[0], /^the script `lint` in `package\.json` lets lint pass with up to 200 warnings \(`--max-warnings 200`\), so ESLint warnings can pile up/);
  assert.match(outcome.why[1], /^That is a ceiling, not a count: step 3 counts the warnings per rule and stops if no rule has 50 or more\./);
  assert.equal(outcome.fill.limit.value, 200);
});

test('50 is the least that applies, and the form --max-warnings=N counts too', (t) => {
  assert.equal(detect(repoWith(t, { lint: 'eslint . --max-warnings=50' })).applies, true);
  assert.match(because(repoWith(t, { lint: 'eslint . --max-warnings 49' })), /^every lint command has a limit on warnings, and the highest is 49 \(the script `lint` in `package\.json`\), so no rule can have 50$/);
  assert.equal(detect(repoWith(t, { lint: 'eslint . --max-warnings 0' })).applies, false);
  assert.match(because(repoWith(t, { lint: 'oxlint --deny-warnings' })), /^every lint command has a limit on warnings, and the highest is 0 /);
});

test('a limit of -1 is no limit, and a limit on one command does not cover another that has none', (t) => {
  assert.match(detect(repoWith(t, { lint: 'eslint . --max-warnings -1' })).unknown, /^the number of warnings is in no committed file/);
  assert.match(detect(repoWith(t, { lint: 'eslint . --max-warnings 10', 'lint:all': 'eslint src' })).unknown, /^the number of warnings is in no committed file/);
  // A command that fixes files or only prints the version is not a lint run.
  assert.equal(detect(repoWith(t, { lint: 'eslint . --max-warnings 10', fix: 'eslint --fix .', version: 'eslint --version' })).applies, false);
});

test('Oxlint, a limit in a workflow job and a limit in a package of the workspace apply too', (t) => {
  const oxlint = detect(repoWith(t, { lint: 'oxlint --max-warnings=100 src' }, { '.oxlintrc.json': '{}' }, { devDependencies: { oxlint: '1.99.0' } }));
  assert.equal(oxlint.key, 'max-warnings-oxlint');
  assert.equal(oxlint.fill.tools[0].file, 'oxlint-suppressions.json');

  const job = repoWith(t, { test: 'vitest run' }, { '.github/workflows/lint.yml': 'name: Lint\non: pull_request\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx eslint . --max-warnings 300\n' });
  const outcome = detect(job);
  assert.equal(outcome.applies, true);
  assert.match(outcome.why[0], /^`\.github\/workflows\/lint\.yml` lets lint pass with up to 300 warnings/);
  assert.equal(outcome.fill.tools[0].script, undefined);

  const workspace = repoWith(t, { test: 'vitest run' }, { 'packages/web/package.json': JSON.stringify({ name: 'web', scripts: { lint: 'eslint src --max-warnings 120' } }) }, { workspaces: ['packages/*'] });
  const inPackage = detect(workspace);
  assert.match(inPackage.why[0], /^the script `lint` in `packages\/web\/package\.json` lets lint pass/);
  assert.deepEqual([inPackage.fill.tools[0].dir, inPackage.fill.tools[0].file], ['packages/web', 'packages/web/eslint-suppressions.json']);
  assert.match(stepsOf(inPackage)[0], /Run the ESLint commands in these steps from `packages\/web`/);
  assert.match(stepsOf(inPackage).join('\n'), /suppressions-check\.mjs "\$BASE" packages\/web\/eslint-suppressions\.json/);
});

test('with both linters the one that has the limit comes first, and the other is named at the end', (t) => {
  const repo = repoWith(t, { 'lint:js': 'eslint .', 'lint:fast': 'oxlint --max-warnings 80' }, {}, { devDependencies: { eslint: '9.30.0', oxlint: '1.99.0' } });
  const outcome = detect(repo);
  assert.equal(outcome.key, 'max-warnings-oxlint-eslint');
  assert.deepEqual(outcome.fill.tools.map(({ name }) => name), ['oxlint', 'eslint']);
  const steps = stepsOf(outcome);
  assert.match(steps[4], /--suppress-all/);
  assert.match(steps.at(-1), /^This repository also uses ESLint\. .* `eslint-suppressions\.json`/);
  assert.match(steps.join('\n'), /suppressions-check\.mjs "\$BASE" oxlint-suppressions\.json eslint-suppressions\.json/);
});

test('rules at warn with no number in a file is unknown, never a yes, and the steps are still there for --only', (t) => {
  const repo = repoWith(t, { lint: 'eslint .' }, { 'eslint.config.mjs': 'export default [];\n' });
  const outcome = detect(repo);
  assert.equal(outcome.applies, undefined);
  assert.match(outcome.unknown, /^the number of warnings is in no committed file, and counting it takes one lint run, which Teralyst never does\. ESLint is used \(`eslint\.config\.mjs`\) and no lint command has `--max-warnings 50` or more$/);
  assert.equal(outcome.fill.limit, undefined);
  assert.match(stepsOf(outcome)[2], /No committed file says how many warnings there are, so this count is the first evidence\./);

  const facts = readFacts(repo);
  const { suggestion, results } = choose(facts, [freeze], true);
  assert.equal(suggestion, null);
  assert.equal(results[0].status, 'unknown');
  assert.equal(results[0].steps, undefined);
  const only = suggestOnly(repo, 'freeze-old-problems');
  assert.equal(only.status, 'unknown');
  assert.equal(only.steps.length, 10);
  assert.match(formatOnly(only), /This could not be decided: the number of warnings is in no committed file/);
});

test('what cannot be read is unknown, and a repository without package.json does not apply', (t) => {
  const repo = repoWith(t, { lint: 'eslint . --max-warnings 100' });
  write(repo, 'package.json', '{ not json');
  commitAll(repo, 'Broken');
  assert.deepEqual(detect(repo), { unknown: 'the scripts cannot be read: package.json could not be parsed' });
  git(repo, 'rm', '-q', 'package.json');
  commitAll(repo, 'No manifest');
  assert.deepEqual(detect(repo), { applies: false, because: 'there is no package.json at the root' });

  // A workspace package that cannot be read might be the one that lints.
  const broken = repoWith(t, { test: 'vitest run' }, { 'packages/a/package.json': '{ nope' }, { workspaces: ['packages/*'], devDependencies: {} });
  assert.match(detect(broken).unknown, /part of the scripts or workflows cannot be read/);
  const brokenWorkflow = repoWith(t, { test: 'vitest run' }, { '.github/workflows/x.yml': 'on: [\n' }, { devDependencies: {} });
  assert.match(detect(brokenWorkflow).unknown, /part of the scripts or workflows cannot be read/);
});

test('Biome alone, no linter, and an unreadable repository without one are three different answers', (t) => {
  const biome = repoWith(t, { lint: 'biome check .' }, { 'biome.json': '{}' }, { devDependencies: { '@biomejs/biome': '2.6.12' } });
  assert.deepEqual(detect(biome), { applies: false, because: 'the only linter is Biome, which suppresses with comments in the code (`biome lint --suppress`), not with a file of counts that can only go down' });
  assert.equal(detect(repoWith(t, { lint: 'biome lint . --max-warnings 100' }, {}, { devDependencies: {} })).applies, false);
  assert.deepEqual(detect(repoWith(t, { test: 'vitest run' }, {}, { devDependencies: {} })), { applies: false, because: 'no ESLint or Oxlint was found' });
  // Biome next to ESLint is not Biome only.
  assert.equal(detect(repoWith(t, { lint: 'eslint . --max-warnings 100', format: 'biome format .' }, { 'biome.json': '{}' })).applies, true);
});

test('every way a team already holds old problems means it does not apply', (t) => {
  const limit = { lint: 'eslint . --max-warnings 100' };
  assert.match(because(repoWith(t, limit, { 'eslint-suppressions.json': '{}' })), /^`eslint-suppressions\.json` already holds old problems$/);
  assert.match(because(repoWith(t, limit, { 'packages/web/oxlint-suppressions.json': '{}' })), /^`packages\/web\/oxlint-suppressions\.json` already holds/);
  assert.match(because(repoWith(t, { lint: 'eslint . --suppressions-location .github/eslint.json --max-warnings 100' })), /^the script `lint` in `package\.json` already freezes old problems with `--suppressions-location`$/);
  assert.match(because(repoWith(t, { ...limit, 'lint:prune': 'oxlint --prune-suppressions' })), /with `--prune-suppressions`$/);
  assert.match(because(repoWith(t, limit, { '.github/workflows/lint.yml': 'name: Lint\non: pull_request\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx oxlint --suppress-all\n' })), /^`\.github\/workflows\/lint\.yml` already freezes old problems with `--suppress-all`$/);
  for (const path of ['scripts/lint-ratchet.mjs', 'tools/eslint-baseline.json', 'scripts/warning-budget.js', '.betterer.ts', 'scripts/suppressions-check.mjs']) {
    assert.match(because(repoWith(t, limit, { [path]: '' })), /looks like a check that counts old problems/, path);
  }
  for (const name of ['betterer', '@betterer/cli', 'eslint-seatbelt']) {
    assert.match(because(repoWith(t, limit, {}, { devDependencies: { eslint: '9.30.0', [name]: '1.0.0' } })), new RegExp(`^\`${name}\` is installed and counts old problems$`));
  }
  // Copies and fixtures are not the team's own files.
  assert.equal(detect(repoWith(t, limit, { 'examples/app/eslint-suppressions.json': '{}', 'docs/ratchet.md': '', 'test/fixtures/lint-ratchet.mjs': '' })).applies, true);
});

test('ESLint is found by its dependency, its config, eslintConfig or a command, and typescript-eslint counts', (t) => {
  const none = { devDependencies: {} };
  assert.match(detect(repoWith(t, { test: 'vitest' }, { 'eslint.config.mjs': '' }, none)).unknown, /ESLint is used \(`eslint\.config\.mjs`\)/);
  assert.match(detect(repoWith(t, { test: 'vitest' }, { '.eslintrc.json': '{}' }, none)).unknown, /ESLint is used \(`\.eslintrc\.json`\)/);
  assert.match(detect(repoWith(t, { test: 'vitest' }, {}, { devDependencies: { 'typescript-eslint': '8.0.0' } })).unknown, /ESLint is used \(`package\.json`\)/);
  assert.match(detect(repoWith(t, { test: 'vitest' }, {}, { devDependencies: {}, eslintConfig: { root: true } })).unknown, /ESLint is used \(`package\.json`\)/);
  assert.match(detect(repoWith(t, { lint: 'cross-env CI=1 eslint .' }, {}, none)).unknown, /ESLint is used \(a lint command\)/);
  assert.match(detect(repoWith(t, { lint: 'oxlint' }, { '.oxlintrc.json': '{}' }, none)).unknown, /Oxlint is used \(`\.oxlintrc\.json`\)/);
  assert.equal(detect(repoWith(t, { test: 'vitest' }, { 'examples/eslint.config.mjs': '' }, none)).applies, false);
});

test('the commands are the repository own, with the flags that hide or change the report taken out', (t) => {
  const outcome = detect(repoWith(t, { lint: 'NODE_OPTIONS=--max-old-space-size=4096 eslint src "app/[id]" --quiet -f stylish --max-warnings 100 --cache' }));
  assert.equal(outcome.fill.tools[0].command, 'NODE_OPTIONS=--max-old-space-size=4096 npx eslint src "app/[id]" --cache');
  const fixes = detect(repoWith(t, { 'lint:fix': 'eslint --fix .', lint: 'eslint packages --max-warnings 100', 'lint:ci': 'eslint . --max-warnings 100' }));
  assert.equal(fixes.fill.tools[0].script, 'lint');
  assert.equal(fixes.fill.tools[0].command, 'npx eslint packages');
  // With no command found the tool is run on the whole repository.
  assert.equal(detect(repoWith(t, { test: 'vitest' }, { 'eslint.config.mjs': '' })).fill.tools[0].command, 'npx eslint .');
});

test('the runner follows the package manager, and a script name with odd characters is quoted', (t) => {
  const forms = [
    [{}, { devDependencies: { eslint: '9.30.0' } }, 'npx eslint', 'npm run lint'],
    [{ 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }, { packageManager: 'pnpm@9.0.0' }, 'pnpm exec eslint', 'pnpm run lint'],
    [{ 'yarn.lock': '# yarn lockfile v1\n' }, { packageManager: 'yarn@1.22.22' }, 'yarn eslint', 'yarn run lint'],
    [{ 'bun.lock': '{}' }, { packageManager: 'bun@1.2.0' }, 'bunx eslint', 'bun run lint'],
  ];
  for (const [files, extra, tool, script] of forms) {
    const outcome = detect(repoWith(t, { lint: 'eslint . --max-warnings 100' }, files, extra));
    const steps = stepsOf(outcome);
    assert.match(steps[1], new RegExp(`^Check the version: \`${tool} --version\``));
    assert.match(steps[2], new RegExp(`^Run \`${script}\` and check that it exits 0.*\`${tool} \\. -f json\` piped into \`node scripts/suppressions-check\\.mjs --count\``));
    assert.match(steps[4], new RegExp(`Run \`${tool} \\. --suppress-rule <rule>\``));
    assert.doesNotMatch(steps.join('\n'), / -- /);
  }
  const odd = detect(repoWith(t, { 'lint web [a]': 'eslint . --max-warnings 100' }));
  assert.match(stepsOf(odd)[2], /^Run `npm run 'lint web \[a\]'` and check/);
});

test('text from the repository cannot break out of the line or a code span', (t) => {
  const outcome = detect(repoWith(t, { 'lint`x\nnew line': 'eslint . --max-warnings 100' }));
  assert.match(outcome.why[0], /^the script ``lint`x new line`` in `package\.json` lets lint pass/);
  assert.doesNotMatch(outcome.why[0], /\n/);
  const frozen = because(repoWith(t, {}, { 'eslint.config.mjs': '', 'sub/eslint-suppressions.json': '{}', 'x/`odd`/lint-ratchet.mjs': '' }));
  assert.equal(frozen, '`sub/eslint-suppressions.json` already holds old problems');
});

test('ESLint steps: version, the rule at error first, the empty file, and a prune in the same pull request', (t) => {
  const steps = stepsOf(detect(repoWith(t, { lint: 'eslint . --max-warnings 200' }, { 'eslint.config.mjs': '' })));
  assert.equal(steps.length, 10);
  assert.match(steps[0], /^Copy https:\/\/raw\.githubusercontent\.com\/geoff-jiang\/teralyst\/main\/examples\/suppressions-check\.mjs to `scripts\/suppressions-check\.mjs`\./);
  assert.match(steps[1], /since 9\.24\.0 \(9\.23\.0 refuses it, checked\), and `package\.json` asks for `\^9\.30\.0`/);
  assert.match(steps[2], /the script `lint` in `package\.json` allows 200 warnings in all, which is a ceiling and does not show that one rule has 50\./);
  assert.match(steps[2], /If no rule has 50 or more warnings, delete `scripts\/suppressions-check\.mjs`/);
  assert.match(steps[4], /^In `eslint\.config\.mjs`, set the rule to `'error'`, after any preset that sets it/);
  assert.match(steps[4], /with the rule at warn it writes an empty `\{\}` file and suppresses nothing/);
  assert.match(steps[4], /show no warning of this rule.*another part of the config sets it there/);
  assert.match(steps[7], /^Fixing an old case makes lint fail until its entry is removed\. ESLint exits 2 .*`npx eslint \. --prune-suppressions` in the same pull request\. Do not add `--pass-on-unpruned-suppressions`.* no weekly pull request is needed\.$/);
  assert.match(steps[8], /^In `AGENTS\.md`, add: old lint problems are frozen in `eslint-suppressions\.json`/);
  assert.match(steps[9], /^If the default branch requires checks, add `suppressions-check`/);
});

test('Oxlint steps: the hidden flags, no way to pick one rule, and a check that the file names only that rule', (t) => {
  const outcome = detect(repoWith(t, { lint: 'oxlint --max-warnings 100 app' }, { '.oxlintrc.json': '{}' }, { devDependencies: { oxlint: '1.99.0' } }));
  const steps = stepsOf(outcome);
  assert.match(steps[1], /Oxlint 1\.64\.0 \(1\.63\.0 refuses the flags, checked\)\. They are not in `oxlint --help`.*pull\/22328\)\. Pin the exact version/);
  assert.match(steps[2], /^Run `npm run lint` and check that it exits 0\. If it fails, stop and tell the person\. Oxlint has no way to suppress one rule/);
  assert.match(steps[3], /Oxlint prints a rule as `plugin\(rule\)`, and the config calls it `plugin\/rule`/);
  assert.match(steps[4], /^In `\.oxlintrc\.json`, set the rule to `"error"`\. Run `npx oxlint app --suppress-all`\. Oxlint has no `--suppress-rule` \(checked on 1\.99\.0\).* If it names another rule, delete the file, put the config back with `git restore`, and stop\./);
  assert.match(steps[7], /^Fixing an old case makes lint fail until its entry is removed\. Oxlint exits 1 .*`npx oxlint app --prune-suppressions`/);
});

test('the printed workflow is valid, checks out the history and never uses pull_request_target', (t) => {
  const steps = stepsOf(detect(repoWith(t, { lint: 'eslint . --max-warnings 100' })));
  assert.match(steps[6], /^Add `\.github\/workflows\/suppressions-check\.yml`\./);
  const workflow = parse(/```yaml\n([\s\S]*?)\n\s*```/.exec(steps[6])[1].replace(/^ {3}/gm, ''));
  assert.equal(workflow.on, 'pull_request');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const [checkout, check] = workflow.jobs['suppressions-check'].steps;
  assert.deepEqual(checkout.with, { 'fetch-depth': 0, 'persist-credentials': false });
  assert.equal(check.run, 'node scripts/suppressions-check.mjs "$BASE" eslint-suppressions.json');
  assert.equal(check.env.BASE, '${{ github.event.pull_request.base.sha }}');
  assert.doesNotMatch(JSON.stringify(workflow), /pull_request_target|\$\{\{ github\.event\.pull_request\.(?:title|body)/);
});

test('the printed check and proof run against the shipped script, pass when nothing grew and fail when something did', (t) => {
  const repo = repoWith(t, { lint: 'eslint . --max-warnings 100' }, { 'eslint-suppressions.json': JSON.stringify({ 'src/[id]/a b.js': { 'no-var': { count: 2 } } }) });
  const outcome = detect(repo);
  assert.equal(outcome.applies, false);
  // The playbook stops applying once the file is there, so the steps are printed from before it.
  git(repo, 'rm', '-q', 'eslint-suppressions.json');
  const base = commitAll(repo, 'Before the freeze');
  const steps = freeze.steps(detect(repo).fill);
  const proof = freeze.proof(detect(repo).fill);
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  copyFileSync(example, join(repo, 'scripts/suppressions-check.mjs'));
  write(repo, 'eslint-suppressions.json', JSON.stringify({ 'src/[id]/a b.js': { 'no-var': { count: 2 } } }));
  commitAll(repo, 'Freeze');
  const printed = parse(/```yaml\n([\s\S]*?)\n\s*```/.exec(steps[6])[1].replace(/^ {3}/gm, '')).jobs['suppressions-check'].steps[1].run;
  const job = () => run(repo, 'sh', ['-c', printed], undefined, { BASE: git(repo, 'rev-parse', 'HEAD~1') });
  assert.equal(job().status, 0, job().stdout);
  const command = /`(node scripts\/suppressions-check\.mjs HEAD eslint-suppressions\.json)`/.exec(proof)[1];
  const proven = () => run(repo, 'sh', ['-c', command]);
  assert.equal(proven().status, 0);
  write(repo, 'eslint-suppressions.json', JSON.stringify({ 'src/[id]/a b.js': { 'no-var': { count: 3 } } }));
  const failed = proven();
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /src\/\[id\]\/a b\.js no-var rose from 2 to 3/);
  commitAll(repo, 'Suppress again');
  assert.equal(job().status, 1);
  // The proof restores both files with the printed git command.
  git(repo, 'restore', '--source', 'HEAD~1', '--', 'eslint-suppressions.json');
  assert.equal(proven().status, 0);
  assert.equal(git(repo, 'diff', 'HEAD~1', '--stat', '--', 'eslint-suppressions.json'), '');
  assert.notEqual(base, '');
});

test('the proof and the undo name the repository files, and the undo leaves nothing behind', (t) => {
  const outcome = detect(repoWith(t, { lint: 'eslint . --max-warnings 100' }, { 'tools/x.js': '', 'eslint.config.mjs': '' }));
  const proof = freeze.proof(outcome.fill);
  assert.match(proof, /^On the branch with everything committed and a clean tree, pick a file that `eslint-suppressions\.json` names/);
  assert.match(proof, /Run `npm run lint`: expected red\. It also lists the old violations of the rule in that file/);
  assert.match(proof, /Run the suppress command again, `npx eslint \. --suppress-rule <rule>`: lint turns green, which is the hole\./);
  assert.match(proof, /Put both files back with `git restore -- eslint-suppressions\.json <the file you changed>`/);
  assert.match(proof, /draft pull request: `suppressions-check` must be red while lint is green\. Close it and delete the branch\.$/);
  const undo = freeze.undo(outcome.fill);
  assert.equal(undo, 'Delete `.github/workflows/suppressions-check.yml`, `tools/suppressions-check.mjs` and `eslint-suppressions.json`, and set the rule back to its old level in `eslint.config.mjs`. Remove the lines added to `AGENTS.md`. If `suppressions-check` was made a required check, remove it from the ruleset first, because a required check that never runs blocks every pull request. Nothing else is left: the check and the count write no files.');
  assert.match(stepsOf(outcome)[0], /to `tools\/suppressions-check\.mjs`/);
});

test('the command line prints the steps for a repository where the count is unknown', (t) => {
  const repo = repoWith(t, { lint: 'eslint .' }, { 'eslint.config.mjs': '' });
  const result = cli(repo, 'suggest', '--only', 'freeze-old-problems');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^# Block new problems without fixing the old ones first\n/);
  assert.match(result.stdout, /This could not be decided: the number of warnings is in no committed file/);
  assert.match(result.stdout, /\n9\. In `AGENTS\.md`, add:/);
  assert.match(cli(repo, 'suggest').stdout, /Nothing to suggest|^# /);
});
