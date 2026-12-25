import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join, posix } from 'node:path';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import boundaries from '../src/playbooks/boundaries.mjs';
import { suggestOnly } from '../src/suggest.mjs';
import { cli, commitAll, fixture, git, run, write } from './helpers.mjs';

const detect = (repo) => boundaries.detect(readFacts(repo));
const because = (repo) => detect(repo).because;
const ci = (command) => `name: CI
on: pull_request
jobs:
  checks:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: ${command}
`;

// A monorepo with packages a, b and c, and `crossings` relative imports from a into b.
function monorepo(t, { crossings = 6, files = {}, manifest = {}, extra = {} } = {}) {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'], scripts: { lint: 'eslint .', test: 'node --test' }, devDependencies: { typescript: '5' }, ...manifest }));
  for (const name of ['a', 'b', 'c']) {
    write(repo, `packages/${name}/package.json`, JSON.stringify({ name: `@mono/${name}`, version: '1.0.0' }));
    write(repo, `packages/${name}/src/index.ts`, `export const ${name} = 1;\n`);
  }
  for (let index = 0; index < crossings; index += 1) write(repo, `packages/a/src/use-${index}.ts`, `import { b } from '../../b/src/index';\nexport const use${index} = b;\n`);
  write(repo, 'tsconfig.json', '{}\n');
  write(repo, '.github/workflows/check.yml', ci('npm test'));
  for (const [path, text] of Object.entries({ ...files, ...extra })) {
    if (text === null) unlinkSync(join(repo, path));
    else write(repo, path, text);
  }
  commitAll(repo, 'Monorepo');
  return repo;
}

function electron(t, { files = {}, manifest = {} } = {}) {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'app', scripts: { test: 'node --test' }, devDependencies: { electron: '40' }, ...manifest }));
  write(repo, 'src/main/index.ts', 'export const start = () => 1;\n');
  write(repo, 'src/renderer/app.ts', 'export const app = 1;\n');
  write(repo, 'tsconfig.json', '{}\n');
  for (const [path, text] of Object.entries(files)) {
    if (text === null) unlinkSync(join(repo, path));
    else write(repo, path, text);
  }
  commitAll(repo, 'Electron app');
  return repo;
}

test('five relative imports from one workspace into another: it applies, and names the pair, the count and an example', (t) => {
  const outcome = detect(monorepo(t, { crossings: 5 }));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'crossings');
  assert.match(outcome.why[0], /^5 relative imports leave one workspace and enter another\. The most are from `packages\/a` into `packages\/b` \(5\), for example `packages\/a\/src\/use-0\.ts` imports `packages\/b\/src\/index`\./);
  assert.equal(outcome.fill.rule.name, 'a-not-into-b');
  assert.equal(outcome.fill.rule.comment, 'Import @mono/b by its package name, not by a path into packages/b. A path skips what the package chooses to export.');
});

test('four crossings, imports inside one workspace, by package name, from ./ or from the root do not count', (t) => {
  assert.match(because(monorepo(t, { crossings: 4 })), /^4 relative imports leave one workspace and enter another, and the trigger is 5 or more, and there is no Electron app/);
  const inside = {};
  for (let index = 0; index < 6; index += 1) {
    inside[`packages/a/src/in-${index}.ts`] = "import { a } from './index';\nimport { x } from '../src/index';\n";
    inside[`packages/a/src/name-${index}.ts`] = "import { b } from '@mono/b';\n";
  }
  inside['scripts/tool.ts'] = "import { b } from '../packages/b/src/index';\n".repeat(6);
  assert.match(because(monorepo(t, { crossings: 0, files: inside })), /^0 relative imports leave/);
  assert.equal(detect(monorepo(t, { crossings: 2, files: { 'packages/c/src/x.ts': "export * from '../../b/src/index';\nimport('../../a/src/index');\nconst z = require('../../a/src/index');\n" } })).applies, true, 'dynamic imports, require and re-exports count');
});

test('a single package has no workspaces to cross', (t) => {
  const repo = fixture(t);
  assert.match(because(repo), /^there are no workspaces to cross, and there is no Electron app with main and renderer folders$/);
  assert.match(because(monorepo(t, { crossings: 9, manifest: { workspaces: undefined }, files: { 'packages/b/package.json': null, 'packages/a/package.json': null, 'packages/c/package.json': null } })), /^there are no workspaces to cross/);
});

test('files in fixtures, vendored folders and examples are not the team\'s own imports', (t) => {
  const files = {};
  for (let index = 0; index < 6; index += 1) files[`packages/a/fixtures/f-${index}.ts`] = "import { b } from '../../b/src/index';\n";
  assert.match(because(monorepo(t, { crossings: 0, files })), /^0 relative imports/);
});

test('an Electron app with main and renderer folders and no tool applies', (t) => {
  const outcome = detect(electron(t));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'electron');
  assert.match(outcome.why[0], /^This is an Electron app with `src\/main` and `src\/renderer`/);
  assert.equal(outcome.fill.rule.name, 'renderer-not-into-main');
  assert.equal(outcome.fill.tsconfig, 'tsconfig.json');
  assert.match(because(electron(t, { manifest: { devDependencies: {} } })), /no Electron app/);
  assert.match(because(electron(t, { files: { 'src/renderer/app.ts': null } })), /no Electron app/);
});

test('Electron: the folders may sit anywhere, and a main folder alone is not enough', (t) => {
  const nested = electron(t, { files: { 'src/main/index.ts': null, 'src/renderer/app.ts': null, 'apps/desktop/src/main/index.ts': 'export {};\n', 'apps/desktop/src/renderer/app.ts': 'export {};\n', 'apps/desktop/tsconfig.json': '{}' } });
  assert.equal(detect(nested).fill.rule.fromDir, 'apps/desktop/src/renderer');
  assert.match(because(electron(t, { files: { 'src/renderer/app.ts': null, 'src/renderer/readme.md': 'x' } })), /no Electron app/);
});

test('a boundary tool that runs in CI means it does not apply, whatever the tool is', (t) => {
  const depcruise = { devDependencies: { 'dependency-cruiser': '18' }, scripts: { lint: 'eslint .', deps: 'depcruise packages' } };
  assert.match(because(monorepo(t, { manifest: depcruise, extra: { '.github/workflows/check.yml': ci('npm run deps') } })), /^dependency-cruiser runs in CI$/);
  assert.match(because(monorepo(t, { manifest: depcruise, extra: { '.github/workflows/check.yml': ci('npx depcruise packages') } })), /^dependency-cruiser runs in CI$/);
  assert.match(because(monorepo(t, { manifest: depcruise, extra: { '.github/workflows/check.yml': ci('npm run check'), 'package.json': JSON.stringify({ name: 'x', workspaces: ['packages/*'], devDependencies: { 'dependency-cruiser': '18' }, scripts: { check: 'npm run lint && npm run deps', lint: 'eslint .', deps: 'depcruise packages' } }) } })), /^dependency-cruiser runs in CI$/, 'through the scripts it reaches');
  assert.match(because(monorepo(t, { extra: { 'turbo.json': '{ "boundaries": { "tags": {} } }', '.github/workflows/check.yml': ci('npx turbo boundaries') } })), /^turbo boundaries runs in CI$/);
  assert.match(because(monorepo(t, { manifest: { devDependencies: { 'eslint-plugin-boundaries': '5' } }, extra: { '.github/workflows/check.yml': ci('npm run lint') } })), /^eslint-plugin-boundaries runs in CI$/);
  assert.match(because(monorepo(t, { extra: { 'eslint.config.mjs': "export default [{ rules: { '@nx/enforce-module-boundaries': 'error' } }];\n", '.github/workflows/check.yml': ci('npm run lint') } })), /^@nx\/enforce-module-boundaries runs in CI$/);
  assert.match(because(monorepo(t, { manifest: { devDependencies: { 'dependency-cruiser': '18' } }, extra: { 'packages/a/package.json': JSON.stringify({ name: '@mono/a', scripts: { lint: 'depcruise src' } }), '.github/workflows/check.yml': ci('npm run lint --workspaces') } })), /^dependency-cruiser runs in CI$/, 'a script of a workspace that a command names');
});

test('a tool that is set up and not run in CI: dependency-cruiser applies, the others point at the workflow', (t) => {
  const outcome = detect(monorepo(t, { manifest: { devDependencies: { 'dependency-cruiser': '^18.9.0' } } }));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.fill.present, true);
  assert.equal(outcome.key, 'crossings-unused-tool');
  assert.match(outcome.why.at(-1), /`dependency-cruiser` is already set up but no workflow runs it/);
  assert.match(checkSteps(outcome)[0], /already a dependency \(`\^18\.9\.0`\) but no workflow runs it/);
  assert.match(because(monorepo(t, { extra: { 'turbo.json': '{ "boundaries": {} }' } })), /^turbo boundaries is set up, but no workflow runs it/);
  assert.match(because(monorepo(t, { manifest: { devDependencies: { 'eslint-plugin-boundaries': '5' } }, extra: { '.github/workflows/check.yml': ci('npm test') } })), /^eslint-plugin-boundaries is set up, but no workflow runs it/);
  assert.match(because(electron(t, { manifest: { devDependencies: { electron: '40', 'dependency-cruiser': '18' } } })), /a boundary tool is set up for the Electron app/, 'the Electron trigger needs no tool at all');
});

const checkSteps = (outcome) => boundaries.steps(outcome.fill);

test('unreadable facts give unknown: workflows, a job that calls another repository, package.json, and the packages', (t) => {
  const tool = { manifest: { devDependencies: { 'dependency-cruiser': '18' } } };
  assert.match(detect(monorepo(t, { ...tool, extra: { '.github/workflows/check.yml': 'on: [\n' } })).unknown, /a boundary tool is set up \(dependency-cruiser\), and the workflows cannot be read/);
  const remote = "name: CI\non: pull_request\njobs:\n  shared:\n    uses: someone/else/.github/workflows/ci.yml@v1\n";
  assert.match(detect(monorepo(t, { ...tool, extra: { '.github/workflows/check.yml': remote } })).unknown, /a job cannot be read, so it is not known whether it runs in CI/);
  assert.equal(detect(monorepo(t, { extra: { '.github/workflows/check.yml': 'on: [\n' } })).applies, true, 'no tool is set up, so the workflows do not matter for deciding');
  assert.match(detect(monorepo(t, { extra: { 'package.json': '{' } })).unknown, /the packages cannot be read/);
  assert.match(because(monorepo(t, { extra: { 'package.json': null } })), /no package\.json/);
});

test('with Nx and ESLint the steps use the Nx rule, and freeze with the suppressions playbook', (t) => {
  const outcome = detect(monorepo(t, { extra: { 'nx.json': '{}', 'eslint.config.mjs': 'export default [];\n' } }));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.fill.route, 'nx');
  const text = checkSteps(outcome).join('\n');
  assert.match(text, /npx nx graph --file=graph\.html/);
  assert.match(text, /"tags": \["scope:a"\]/);
  assert.match(text, /sourceTag: 'scope:a', notDependOnLibsWithTags: \['scope:b'\]/);
  assert.match(text, /eslint --suppress-rule @nx\/enforce-module-boundaries/);
  assert.match(text, /teralyst suggest --only freeze-old-problems/);
  assert.match(text, /has no message of its own/);
  assert.match(boundaries.proof(outcome.fill), /npx eslint packages\/a\/src\/boundary-proof\.ts/);
  assert.match(boundaries.undo(outcome.fill), /@nx\/enforce-module-boundaries/);
  assert.equal(detect(monorepo(t, { extra: { 'nx.json': '{}' } })).fill.route, 'depcruise', 'Nx without ESLint has no rule to use');
});

test('the steps name the install command of each package manager', (t) => {
  const install = (manager, lock, extra = {}) => checkSteps(detect(monorepo(t, { manifest: { packageManager: manager, ...extra }, extra: lock }))).join('\n');
  assert.match(install('npm@10.0.0', { 'package-lock.json': '{}' }), /Then add it with `npm install --save-dev dependency-cruiser` and run `npx depcruise --version`/);
  assert.match(install('pnpm@10.0.0', { 'pnpm-lock.yaml': 'x', 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' }), /`pnpm add --save-dev --workspace-root dependency-cruiser` and run `pnpm exec depcruise --version`/);
  assert.match(install('yarn@1.22.22', { 'yarn.lock': '# yarn lockfile v1\n' }), /`yarn add --dev --ignore-workspace-root-check dependency-cruiser`/);
  assert.match(install('yarn@4.10.0', { 'yarn.lock': '__metadata:\n  version: 8\n' }), /`yarn add --dev dependency-cruiser`/);
  assert.match(install('bun@1.3.0', { 'bun.lock': '{}' }), /`bun add --dev dependency-cruiser`/);
});

test('the steps print the folders, the scripts and the job of this repository', (t) => {
  const repo = monorepo(t, { manifest: { scripts: { lint: 'eslint .', check: 'npm run lint && tsc' } }, extra: { '.github/workflows/check.yml': ci('npm run check'), 'CLAUDE.md': 'x', 'AGENTS.md': null } });
  const outcome = detect(repo);
  const steps = checkSteps(outcome);
  assert.equal(steps.length, 8);
  assert.match(steps[1], /npx depcruise packages --no-config --do-not-follow node_modules --include-only '\^\(\?:packages\)' --collapse '\^\(\?:packages\)\/\[\^\/\]\+' --output-type mermaid/);
  assert.match(steps[1], /Teralyst counted 6 relative imports/);
  assert.match(steps[3], /^Create `\.dependency-cruiser\.cjs`\./);
  assert.match(steps[3], /tsConfig: \{ fileName: 'tsconfig\.json' \},\n\s+tsPreCompilationDeps: true,/);
  assert.match(steps[3], /dependencyTypes: \['local'\], dependencyTypesNot: \['aliased'\]/);
  assert.match(steps[4], /`npx depcruise packages --baseline --baseline-mode full`.*`\.dependency-cruiser-known-violations\.json`.*checked on 18\.9\.1/);
  assert.match(steps[4], /Two holes remain/);
  assert.match(steps[5], /"boundaries": "depcruise packages --ignore-known --output-type err-long"/);
  assert.match(steps[5], /`&& npm run boundaries` to the end of the `check` script/);
  assert.match(steps[6], /in job `checks` of `\.github\/workflows\/check\.yml`/);
  assert.match(steps[7], /^In `CLAUDE\.md`, add: import `packages\/b` by its package name, never by a path from `packages\/a`; `npm run boundaries` must pass; never run `depcruise --baseline` with `--baseline-mode full`/);
  assert.match(boundaries.undo(outcome.fill), /`&& npm run boundaries` from `check`, and the step in `\.github\/workflows\/check\.yml`.*`npm uninstall dependency-cruiser`/);
});

test('an existing config is extended and not replaced, and an unreadable workflow is said so', (t) => {
  const outcome = detect(monorepo(t, { manifest: { devDependencies: { 'dependency-cruiser': '18' } }, extra: { '.dependency-cruiser.js': 'module.exports = {};\n' } }));
  const steps = checkSteps(outcome);
  assert.match(steps[3], /^Add the rule to `forbidden` in `\.dependency-cruiser\.js`, and the `baseline` line to its `options`\./);
  assert.match(boundaries.undo(outcome.fill), /the rule and the `baseline` line from `\.dependency-cruiser\.js`/);
  assert.doesNotMatch(boundaries.undo(outcome.fill), /uninstall/);
  const lonely = monorepo(t, { extra: { '.github/workflows/check.yml': null, '.github/workflows/size.yml': null } });
  assert.match(checkSteps(detect(lonely))[6], /No workflow job runs lint, tests or types on pull requests, so there is nothing to add it to: `require-checks` comes first/);
});

test('the printed config is JavaScript, and its patterns match the example import and nothing in its own package', (t) => {
  const outcome = detect(monorepo(t));
  const text = /```js\n([\s\S]*?)```/.exec(checkSteps(outcome)[3])[1].replace(/^ {3}/gm, '');
  const module = { exports: {} };
  new Function('module', text)(module);
  const [rule] = module.exports.forbidden;
  assert.equal(rule.name, 'a-not-into-b');
  assert.ok(new RegExp(rule.from.path).test('packages/a/src/use-0.ts'));
  assert.ok(new RegExp(rule.to.path).test('packages/b/src/index.ts'));
  assert.ok(!new RegExp(rule.from.path).test('packages/b/src/index.ts'));
  assert.ok(!new RegExp(rule.to.path).test('packages/c/src/index.ts'));
  assert.deepEqual(module.exports.options.baseline, { mode: 'shrink-only', staleEntriesSeverity: 'error' });
  const collapse = /--collapse '([^']+)'/.exec(checkSteps(outcome)[1])[1];
  assert.deepEqual(['packages/a/src/x.ts', 'packages/b/y.ts'].map((path) => new RegExp(collapse).exec(path)[0]), ['packages/a', 'packages/b']);
});

test('the Electron rule keeps the renderer out of main, by any import', (t) => {
  const outcome = detect(electron(t));
  const text = /```js\n([\s\S]*?)```/.exec(checkSteps(outcome)[3])[1].replace(/^ {3}/gm, '');
  const module = { exports: {} };
  new Function('module', text)(module);
  const [rule] = module.exports.forbidden;
  assert.ok(new RegExp(rule.from.path).test('src/renderer/app.ts') && new RegExp(rule.to.path).test('src/main/index.ts'));
  assert.equal(rule.to.dependencyTypes, undefined);
  assert.match(checkSteps(outcome)[1], /--collapse '\^\(\?:src\\\/renderer\|src\\\/main\)'|--collapse '\^\(\?:src\/renderer\|src\/main\)'/);
});

test('the proof plants an import that breaks the rule, in a new file of the importing folder, and the command runs', (t) => {
  for (const repo of [monorepo(t), electron(t)]) {
    const outcome = detect(repo);
    const proof = boundaries.proof(outcome.fill);
    const [command] = /```sh\n   (printf [^\n]*)\n/.exec(proof).slice(1);
    const file = /Create `([^`]+)`/.exec(proof)[1];
    assert.match(file, /boundary-proof\.ts$/);
    assert.equal(run(repo, 'sh', ['-c', command]).status, 0);
    const line = readFileSync(join(repo, file), 'utf8');
    const [, spec] = /^import '([^']+)';\n$/.exec(line);
    assert.ok(spec.startsWith('.'));
    const target = posix.join(posix.dirname(file), spec);
    assert.ok(existsSync(join(repo, `${target}.ts`)), `${target} is a file the repository has`);
    assert.ok(new RegExp(outcome.fill.rule.from).test(file) && new RegExp(outcome.fill.rule.to).test(`${target}.ts`));
  }
  assert.match(boundaries.proof(detect(monorepo(t)).fill), /Run `npm run boundaries`\. Expected: a non-zero exit, and the output names both files and the rule, `a-not-into-b`, with its comment under it\. Delete `packages\/a\/src\/boundary-proof\.ts`/);
});

test('names from the repository are printed as code, and a folder with a quote in it is quoted for the shell', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'mono', private: true, workspaces: ['pkgs/*'] }));
  for (const name of ["it's here", 'b']) {
    write(repo, `pkgs/${name}/package.json`, JSON.stringify({ name: `@m/${name.replace(/\W/g, '')}` }));
    write(repo, `pkgs/${name}/src/index.ts`, 'export {};\n');
  }
  for (let index = 0; index < 5; index += 1) write(repo, `pkgs/b/src/u${index}.ts`, 'import {} from "../../it\'s here/src/index";\n');
  commitAll(repo, 'Odd names');
  const outcome = detect(repo);
  assert.equal(outcome.applies, true);
  const steps = checkSteps(outcome);
  assert.match(steps[1], /depcruise pkgs --no-config/);
  assert.match(steps[2], /`pkgs\/b` does not import `pkgs\/it's here` by a path/);
  const config = /```js\n([\s\S]*?)```/.exec(steps[3])[1].replace(/^ {3}/gm, '');
  const module = { exports: {} };
  new Function('module', config)(module);
  assert.ok(new RegExp(module.exports.forbidden[0].to.path).test("pkgs/it's here/src/index.ts"));
});

test('suggest --only prints the steps, and the command line reports an unknown without failing', (t) => {
  const repo = monorepo(t, { manifest: { devDependencies: { 'dependency-cruiser': '18' } }, extra: { '.github/workflows/check.yml': 'on: [\n' } });
  const result = suggestOnly(repo, 'boundaries');
  assert.equal(result.status, 'unknown');
  assert.equal(result.steps.length, 8);
  const out = cli(repo, 'suggest', '--only', 'boundaries');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /This could not be decided/);
  assert.match(out.stdout, /## Steps for your coding agent/);
});

test('imports between a workspace and one inside it do not count, because a rule on the outer folder would match the inner one too', (t) => {
  const files = { 'packages/a/inner/package.json': JSON.stringify({ name: '@mono/inner' }) };
  for (let index = 0; index < 6; index += 1) files[`packages/a/inner/in-${index}.ts`] = "import { a } from '../src/index';\n";
  assert.match(because(monorepo(t, { crossings: 0, files, manifest: { workspaces: ['packages/*', 'packages/a/inner'] } })), /^0 relative imports leave/);
});
