import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import noNewAny from '../src/playbooks/no-new-any.mjs';
import { choose, formatOnly, suggestOnly } from '../src/suggest.mjs';
import { playbooks } from '../src/playbooks/index.mjs';
import { cli, commitAll, git, pullRequestFixture, write } from './helpers.mjs';

const json = (value) => JSON.stringify(value);
const lines = (count, text = (i) => `export const a${i}: any = ${i};`) => `${Array.from({ length: count }, (_, i) => text(i)).join('\n')}\n`;
const eslintConfig = (level) => `import tseslint from 'typescript-eslint';\nexport default [{ rules: { '@typescript-eslint/no-explicit-any': '${level}' } }];\n`;
const eslint = { eslint: '^10.0.0', 'typescript-eslint': '^8.0.0', typescript: '^6.0.0' };

// A TypeScript repository whose pull requests run a type check, and `files`, and any other package.json fields.
function repoWith(t, { scripts = { lint: 'eslint .', typecheck: 'tsc --noEmit' }, dependencies = eslint, files = {}, extra = {}, jobs = { types: 'npm run typecheck' } } = {}) {
  const repo = pullRequestFixture(t, jobs);
  write(repo, 'package.json', json({ name: 'x', type: 'module', scripts, devDependencies: dependencies, ...extra }));
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}
const detect = (repo) => noNewAny.detect(readFacts(repo));
const because = (repo) => detect(repo).because;
const stepsOf = (repo) => noNewAny.steps(detect(repo).fill);
const warn = { 'eslint.config.mjs': eslintConfig('warn'), 'src/many.ts': lines(50) };

test('50 explicit any in source that is not a test applies, and 49 do not', (t) => {
  const outcome = detect(repoWith(t, { files: warn }));
  assert.equal(outcome.applies, true);
  assert.match(outcome.why[0], /^50 lines of source that is not test code have an explicit `any` or `@ts-ignore`, and the rule that bans `any` is not at `error`: `eslint\.config\.mjs` sets it to `warn`\.$/);
  assert.equal(outcome.key, 'any');
  assert.match(because(repoWith(t, { files: { ...warn, 'src/many.ts': lines(49) } })), /^49 lines of source that is not test code have an explicit `any` or `@ts-ignore`, fewer than 50, and no tsconfig sets `strict`, `noImplicitAny` or `strictNullChecks` to `false`$/);
});

test('every way to write an explicit any counts, and a @ts-ignore counts too', (t) => {
  const forms = ['const a: any = 1;', 'const a = <any>x;', 'const a = x as any;', 'const a: any[] = [];', 'const a: Record<string, any> = {};', 'type A = string | any;', 'type A = (a: any) => void;', 'type A = Array<any>;', 'const a = 1; // @ts-ignore', '// @ts-ignore: no types for it'];
  const outcome = detect(repoWith(t, { files: { 'eslint.config.mjs': eslintConfig('off'), 'src/forms.ts': `${forms.join('\n')}\n`, 'src/more.tsx': lines(40, () => forms[0]) } }));
  assert.equal(outcome.applies, true);
  assert.match(outcome.why[0], /^50 lines/);
});

test('tests, declaration files, copies, comments, other words and other languages do not count', (t) => {
  const quiet = {
    'src/a.test.ts': lines(60), 'src/__tests__/b.ts': lines(60), 'test/c.ts': lines(60), 'src/d.d.ts': lines(60), 'examples/e.ts': lines(60), 'dist/f.ts': lines(60), 'src/g.js': lines(60),
    'src/h.ts': lines(60, () => '// the value can be any of these, or any other'), 'src/i.ts': lines(60, () => ' * @param {any} value'), 'src/j.ts': lines(60, () => 'const company = anything + many; // : any'),
    'src/k.ts': lines(60, () => 'const a = 1; /* : any */'),
  };
  assert.match(because(repoWith(t, { files: { 'eslint.config.mjs': eslintConfig('warn'), ...quiet } })), /^0 lines of source/);
});

test('a rule that is at error means the count does not apply, and a selector on the any keyword counts as covering it', (t) => {
  assert.match(because(repoWith(t, { files: { ...warn, 'eslint.config.mjs': eslintConfig('error') } })), /^50 lines of source that is not test code have an explicit `any` or `@ts-ignore`, and the rule that bans `any` is at `error`, and no tsconfig/);
  assert.equal(detect(repoWith(t, { files: { ...warn, 'eslint.config.mjs': eslintConfig('2') } })).applies, false);
  assert.equal(detect(repoWith(t, { files: { ...warn, 'eslint.config.mjs': "export default [{ rules: { 'no-restricted-syntax': ['error', { selector: 'TSAnyKeyword', message: 'x' }] } }];\n" } })).applies, false);
  assert.equal(detect(repoWith(t, { files: { ...warn, 'eslint.config.mjs': eslintConfig('off') } })).applies, true);
});

test('with no statement, the default of the tool decides, and a preset that cannot be read is unknown', (t) => {
  const many = { 'src/many.ts': lines(50) };
  const unknown = detect(repoWith(t, { files: { ...many, 'eslint.config.mjs': 'export default [];\n' } }));
  assert.match(unknown.unknown, /^no config sets `@typescript-eslint\/no-explicit-any`, and a preset of typescript-eslint may turn it on\. Run `eslint --print-config <a \.ts file>`: the rule is on when its `rules` list it, and off when they do not$/);
  assert.equal(unknown.applies, undefined);
  assert.match(noNewAny.steps(unknown.fill)[0], /^First find out whether the rule is already on: no config sets/);
  // ESLint without typescript-eslint has no such rule, Biome ships it as a warning, and Oxlint has it off.
  assert.equal(detect(repoWith(t, { dependencies: { eslint: '^10.0.0' }, files: many })).applies, true);
  assert.match(detect(repoWith(t, { scripts: { lint: 'biome lint .', typecheck: 'tsc --noEmit' }, dependencies: { '@biomejs/biome': '^2.0.0' }, files: many })).why[0], /Biome ships it as a warning \(checked on 2\.6\.12\)/);
  assert.match(detect(repoWith(t, { scripts: { lint: 'oxlint', typecheck: 'tsc --noEmit' }, dependencies: { oxlint: '^1.0.0' }, files: many })).why[0], /Oxlint has it off unless a config turns it on \(checked on 1\.99\.0\)/);
  assert.match(detect(repoWith(t, { scripts: { lint: 'oxlint', typecheck: 'tsc --noEmit' }, dependencies: { oxlint: '^1.0.0' }, files: { ...many, '.oxlintrc.json': '{ "categories": { "restriction": "warn" } }' } })).unknown, /^a config names the `restriction` category/);
  assert.equal(detect(repoWith(t, { scripts: { lint: 'biome lint .', typecheck: 'tsc --noEmit' }, dependencies: { '@biomejs/biome': '^2.0.0' }, files: { ...many, 'biome.json': '{ "linter": { "rules": { "suspicious": { "noExplicitAny": { "level": "error" } } } } }' } })).applies, false);
  assert.equal(detect(repoWith(t, { scripts: { typecheck: 'tsc --noEmit' }, dependencies: {}, files: many })).applies, true);
});

test('a tsconfig that turns off strict, noImplicitAny or strictNullChecks applies, and says which', (t) => {
  for (const name of ['strict', 'noImplicitAny', 'strictNullChecks']) {
    const outcome = detect(repoWith(t, { files: { 'packages/a/tsconfig.json': json({ compilerOptions: { [name]: false } }) } }));
    assert.equal(outcome.applies, true, name);
    assert.equal(outcome.why[0], `\`packages/a/tsconfig.json\` sets \`${name}\` to \`false\`.`);
    assert.equal(outcome.key, 'strict');
  }
  // Comments and a comma before a bracket are allowed in a tsconfig, and a string that looks like a comment is a string.
  const text = '{\n  // for now\n  "compilerOptions": { "outDir": "a//b", /* later */ "strictNullChecks": false, },\n}\n';
  assert.equal(detect(repoWith(t, { files: { 'tsconfig.app.json': text } })).applies, true);
  assert.equal(detect(repoWith(t, { files: { 'tsconfig.json': json({ compilerOptions: { strict: true } }) } })).applies, false);
  assert.equal(detect(repoWith(t, { files: { 'examples/a/tsconfig.json': json({ compilerOptions: { strict: false } }) } })).applies, false);
});

test('both triggers together are one suggestion with both reasons', (t) => {
  const outcome = detect(repoWith(t, { files: { ...warn, 'tsconfig.json': json({ compilerOptions: { strict: false } }) } }));
  assert.equal(outcome.key, 'any-strict');
  assert.equal(outcome.why.length, 3);
});

test('no type check on pull requests, in any workflow, means it does not apply', (t) => {
  const reason = /^no job runs a type check on pull requests, so a type error that a stricter setting finds would not stop anything\. Add that check first/;
  assert.match(because(repoWith(t, { files: warn, jobs: { test: 'npm test' } })), reason);
  assert.match(because(repoWith(t, { files: warn, jobs: { lint: 'npm run lint' } })), reason);
  const pushOnly = repoWith(t, { files: warn });
  write(pushOnly, '.github/workflows/ci.yml', 'on: push\njobs:\n  types:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run typecheck\n');
  commitAll(pushOnly, 'Only on push');
  assert.match(because(pushOnly), reason);
  assert.equal(detect(repoWith(t, { files: warn, jobs: { check: 'npx tsc --noEmit' } })).applies, true);
});

test('workflows that cannot be read are unknown, not a pass and not a refusal', (t) => {
  const broken = repoWith(t, { files: warn, jobs: { test: 'npm test' } });
  write(broken, '.github/workflows/other.yml', 'on: [pull_request\njobs: {\n');
  commitAll(broken, 'Break one');
  assert.match(detect(broken).unknown, /^no job that runs the type check on pull requests was found, and part of the workflows cannot be read: /);
  const called = repoWith(t, { files: warn, jobs: {} });
  write(called, '.github/workflows/ci.yml', 'on: pull_request\njobs:\n  checks:\n    uses: someone/else/.github/workflows/types.yml@v1\n');
  commitAll(called, 'Call another repository');
  assert.match(detect(called).unknown, /cannot be read: `checks`: it calls `someone\/else/);
  const targeted = repoWith(t, { files: warn, jobs: {} });
  write(targeted, '.github/workflows/ci.yml', 'on: pull_request_target\njobs:\n  checks:\n    steps:\n      - run: npm run typecheck\n');
  commitAll(targeted, 'Target');
  assert.match(detect(targeted).unknown, /`\.github\/workflows\/ci\.yml` runs on `pull_request_target`, which this tool does not read/);
});

test('a check that counts any already is a reason not to suggest it', (t) => {
  assert.match(because(repoWith(t, { files: { ...warn, 'scripts/any-ratchet.mjs': '' } })), /^a check already counts `any`: `scripts\/any-ratchet\.mjs`$/);
  assert.match(because(repoWith(t, { files: { ...warn, 'tools/ts-ignore-budget.json': '{}' } })), /`tools\/ts-ignore-budget\.json`$/);
  assert.match(because(repoWith(t, { files: warn, dependencies: { ...eslint, 'type-coverage': '^2.0.0' } })), /`type-coverage`, which counts `any`$/);
  assert.match(because(repoWith(t, { files: { ...warn, '.betterer.ts': "test('no any', () => countAny());\n" } })), /`\.betterer\.ts`, which mentions `any`$/);
  assert.equal(detect(repoWith(t, { files: { ...warn, '.betterer.ts': "test('no console', () => 1);\n" } })).applies, true);
});

test('what cannot be read is unknown', (t) => {
  assert.match(detect(repoWith(t, { files: { 'tsconfig.json': '{ "compilerOptions": ' } })).unknown, /^`tsconfig\.json` could not be parsed$/);
  const broken = repoWith(t, { files: { 'src/a.ts': 'export {};\n' } });
  write(broken, 'package.json', '{ nope');
  commitAll(broken, 'Break the manifest');
  assert.match(detect(broken).unknown, /^the scripts cannot be read: /);
  const none = repoWith(t, {});
  assert.equal(detect(none).applies, false);
});

test('no package.json and no TypeScript are not for this playbook', (t) => {
  const bare = repoWith(t, {});
  git(bare, 'rm', '-q', 'package.json');
  commitAll(bare, 'No manifest');
  assert.equal(because(bare), 'there is no package.json at the root');
  const plain = repoWith(t, { files: warn });
  git(plain, 'rm', '-q', 'tsconfig.json', 'total.ts', 'src/many.ts');
  commitAll(plain, 'No TypeScript');
  assert.equal(because(plain), 'there is no TypeScript: no .ts or .tsx file and no tsconfig');
});

test('suggest waits for require-checks, and --only prints the steps even when the check cannot decide', (t) => {
  assert.deepEqual(noNewAny.after, ['require-checks']);
  const repo = repoWith(t, { files: { 'src/many.ts': lines(50), 'eslint.config.mjs': 'export default [];\n' } });
  const text = formatOnly(suggestOnly(repo, 'no-new-any'));
  assert.match(text, /^# Stop new holes in the types/);
  assert.match(text, /no config sets `@typescript-eslint\/no-explicit-any`/);
  assert.match(text, /## Steps for your coding agent\n\n1\. First find out whether the rule is already on/);
  const results = choose(readFacts(repo), playbooks, true).results;
  assert.equal(results.find(({ name }) => name === 'no-new-any').status, 'unknown');
  assert.equal(cli(repo, 'suggest', '--only', 'no-new-any').status, 0);
});

test('ESLint: the rule that carries the message, the reason for ban-ts-comment, where to put them and how to freeze', (t) => {
  const steps = stepsOf(repoWith(t, { files: { ...warn, 'package.json': json({ name: 'x', scripts: { lint: 'eslint .', typecheck: 'tsc --noEmit' }, devDependencies: { ...eslint, zod: '^4.0.0', valibot: '^1.0.0' } }) } }));
  const [rule, freeze, line] = steps;
  assert.match(rule, /^Turn on the rules that ban `any` and a `@ts-ignore` without a reason\. In `eslint\.config\.mjs`, in the object that covers `\.ts` files with the TypeScript parser, add:/);
  assert.match(rule, /'no-restricted-syntax': \['error', \{ selector: 'TSAnyKeyword', message: "Use unknown and narrow it, or parse the value with zod\." \}\]/);
  assert.match(rule, /'@typescript-eslint\/ban-ts-comment': \['error', \{ 'ts-ignore': 'allow-with-description', 'ts-expect-error': 'allow-with-description', minimumDescriptionLength: 10 \}\]/);
  assert.match(rule, /its text is fixed as "Unexpected any\. Specify a different type" and no option changes it/);
  assert.match(rule, /a later setting replaces an earlier one \(checked on ESLint 10\.17\.0\)/);
  assert.doesNotMatch(rule, /needs the `typescript-eslint` package/);
  assert.match(freeze, /^Run `npm run lint`\./);
  assert.match(freeze, /`teralyst suggest --only freeze-old-problems` prints the steps, and https:\/\/raw\.githubusercontent\.com\/geoff-jiang\/teralyst\/main\/examples\/suppressions-check\.mjs is the check/);
  assert.match(freeze, /The rules to name are `no-restricted-syntax` and `@typescript-eslint\/ban-ts-comment`\. A frozen `no-restricted-syntax` also freezes every other selector that rule holds\./);
  assert.match(line, /^Run `npm run lint`: it must exit 0\. In `AGENTS\.md`, add: do not write `any` or `@ts-ignore`; use `unknown` and narrow it, or parse it with `zod`, which is already installed; do not get past a type error with `as unknown as T`/);
});

test('ESLint without typescript-eslint is told to install it, in the package manager of the repository', (t) => {
  const install = { npm: 'npm install --save-dev', pnpm: 'pnpm add --save-dev', yarn: 'yarn add --dev', bun: 'bun add --dev' };
  const locks = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock', bun: 'bun.lock' };
  for (const [manager, command] of Object.entries(install)) {
    const repo = repoWith(t, { dependencies: { eslint: '^10.0.0' }, files: { 'src/many.ts': lines(50) } });
    git(repo, 'rm', '-q', '-f', 'package-lock.json');
    write(repo, locks[manager], '');
    commitAll(repo, 'Lock file');
    const [rule, , line] = stepsOf(repo);
    assert.match(rule, new RegExp(`needs the \`typescript-eslint\` package, and the config must use its parser: \`${command} typescript-eslint\`\\.`), manager);
    assert.match(line, new RegExp(`^Run \`${manager} run lint\``), manager);
  }
});

test('Oxlint and Biome: the rules by their own names, with what each cannot do', (t) => {
  const oxlint = stepsOf(repoWith(t, { scripts: { lint: 'oxlint', typecheck: 'tsc --noEmit' }, dependencies: { oxlint: '^1.0.0' }, files: { 'src/many.ts': lines(50), '.oxlintrc.json': '{}' } }));
  assert.match(oxlint[0], /In `\.oxlintrc\.json`, under `rules`, add:\n {3}```json\n {3}"typescript\/no-explicit-any": "error",\n {3}"typescript\/ban-ts-comment": \["error", \{ "ts-ignore": "allow-with-description"/);
  assert.match(oxlint[0], /Both are off until a config turns them on, and the `typescript` plugin is on by default \(checked on Oxlint 1\.99\.0\)\. Oxlint prints its own advice for `no-explicit-any`: "Use `unknown` instead", and the text cannot be changed/);
  assert.match(oxlint[0], /Oxlint has no `no-restricted-syntax` \(checked\)/);
  assert.doesNotMatch(oxlint[1], /The rules to name are/);
  const biome = stepsOf(repoWith(t, { scripts: { lint: 'biome lint .', typecheck: 'tsc --noEmit' }, dependencies: { '@biomejs/biome': '^2.0.0' }, files: { 'src/many.ts': lines(50) } }));
  assert.match(biome[0], /In `biome\.json`, which does not exist yet, under `linter\.rules\.suspicious`, set `"noExplicitAny": "error"` and `"noTsIgnore": "error"`\. Both are on as warnings by default \(checked on Biome 2\.6\.12\)/);
  assert.match(biome[0], /Biome has no rule that requires a reason after a directive: `noTsIgnore` bans `@ts-ignore` outright/);
  assert.match(biome[1], /`freeze-old-problems` does not handle Biome/);
});

test('no linter, or a rule that is already at error, skips to strictness', (t) => {
  const none = noNewAny.steps(detect(repoWith(t, { scripts: { typecheck: 'tsc --noEmit' }, dependencies: {}, files: { 'src/many.ts': lines(50), 'tsconfig.json': json({ compilerOptions: { strict: false } }) } })).fill);
  assert.match(none[0], /^No ESLint, Oxlint or Biome runs here, so there is nothing to hold a rule\./);
  const on = stepsOf(repoWith(t, { files: { 'eslint.config.mjs': eslintConfig('error'), 'tsconfig.json': json({ compilerOptions: { strict: false } }) } }));
  assert.match(on[0], /^The rule that bans `any` is already at `error`, so skip to the steps on strictness\.$/);
  assert.match(on[1], /^For strictness, count the errors each package would have\./);
});

test('strictness: each package is counted with the options its tsconfig turns off repeated as flags', (t) => {
  const repo = repoWith(t, {
    files: {
      'eslint.config.mjs': eslintConfig('error'),
      'tsconfig.json': json({ compilerOptions: { strictNullChecks: false } }),
      'packages/api/tsconfig.json': json({ extends: '../../tsconfig.json', compilerOptions: { noImplicitAny: false } }),
      'packages/core/tsconfig.json': json({ compilerOptions: { strict: true } }),
      'packages/[slug] x/tsconfig.json': '{ // none of it\n "compilerOptions": { "strict": false }, }\n',
      'packages/ui/tsconfig.json': json({ extends: '@tsconfig/node22/tsconfig.json' }),
      'packages/solution/tsconfig.json': json({ files: [], references: [{ path: '../api' }] }),
    },
  });
  const [count, edit, list] = stepsOf(repo).slice(1);
  assert.match(count, /`--strict` on the command line does not undo an option that the tsconfig sets to `false` \(checked on TypeScript 6\.0\.3\)/);
  assert.match(count, /npx tsc -p tsconfig\.json --noEmit --pretty false --strict --strictNullChecks \| grep -c 'error TS'/);
  assert.match(count, /npx tsc -p packages\/api\/tsconfig\.json --noEmit --pretty false --strict --noImplicitAny --strictNullChecks \| grep -c 'error TS'/);
  assert.match(count, /npx tsc -p 'packages\/\[slug\] x\/tsconfig\.json' --noEmit --pretty false --strict \| grep -c 'error TS'/);
  assert.match(count, /npx tsc -p packages\/ui\/tsconfig\.json --noEmit --pretty false --strict \| grep -c 'error TS'/);
  assert.doesNotMatch(count, /packages\/core|packages\/solution/);
  assert.match(count, /A tsconfig that extends an installed package could not be read here: run `npx tsc -p <its tsconfig> --showConfig`/);
  assert.match(count, /Choose the package with the fewest errors\.$/);
  assert.match(edit, /set `"strict": true` and delete the lines that set a strict option to `false`\. Run `npx tsc -p <its tsconfig> --noEmit` and fix every error in the code until it prints nothing\. Do not use `!`, `as` or `\/\/ @ts-ignore` to get through/);
  assert.match(edit, /Then run `npm run typecheck`\. If no script or workflow names that tsconfig \(`git grep -n '<its folder>' -- package\.json \.github\/workflows` shows it\), add the command to the type-check script: a strict setting that no job runs holds nothing\./);
  assert.match(edit, /`git grep -c "as unknown as"` on both the base branch and this one: the number must not rise\./);
  assert.match(list, /Create `strict-packages\.json` with the folder you made strict, such as `\["packages\/\[slug\] x"\]`, and copy https:\/\/raw\.githubusercontent\.com\/geoff-jiang\/teralyst\/main\/examples\/strict-packages-check\.mjs to `scripts\/strict-packages-check\.mjs`/);
  assert.match(list, /run: node scripts\/strict-packages-check\.mjs "\$BASE" strict-packages\.json/);
  assert.match(list, /It fails when a folder is removed from the list/);
});

test('the commands follow the package manager, and a long list is cut', (t) => {
  const files = { 'eslint.config.mjs': eslintConfig('error'), ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`packages/p${i}/tsconfig.json`, json({ compilerOptions: { strict: false } })])) };
  const repo = repoWith(t, { files });
  write(repo, 'yarn.lock', '');
  git(repo, 'rm', '-q', '-f', 'package-lock.json');
  commitAll(repo, 'Use Yarn 1');
  const count = stepsOf(repo)[1];
  assert.match(count, /yarn tsc -p packages\/p0\/tsconfig\.json --noEmit/);
  assert.match(count, /Yarn 1 prints a `yarn run v1\.22\.22` line first, which is not an error\./);
  assert.match(count, /3 more have the same form\./);
  assert.equal(count.match(/grep -c/g).length, 8);
});

test('every tsconfig already strict leaves nothing to do about strictness', (t) => {
  const repo = repoWith(t, { files: { ...warn, 'tsconfig.json': json({ compilerOptions: { strict: true } }) } });
  assert.equal(stepsOf(repo).at(-1), 'Every `tsconfig.json` already turns on `strict` (1 of 1), so there is no package to make strict: skip the rest.');
  assert.match(noNewAny.proof(detect(repo).fill), /^Add `export const x: any = 1;` to `src\/many\.ts`/);
  assert.doesNotMatch(noNewAny.proof(detect(repo).fill), /TS18048/);
});

test('the proof: any and a ts-ignore for lint, a possibly undefined value for tsc, and a removal for the list', (t) => {
  const repo = repoWith(t, { files: { ...warn, 'packages/api/tsconfig.json': json({ compilerOptions: { strict: false } }) } });
  const proof = noNewAny.proof(detect(repo).fill);
  assert.match(proof, /^Add `export const x: any = 1;` to `src\/many\.ts` and run `npm run lint`: expected red, with the line of the `any` and the advice in the message\. Then add `\/\/ @ts-ignore` on a line of its own: expected red, because no reason follows it\. Remove both and run it again: expected exit 0\./);
  assert.match(proof, /Once `packages\/api` is strict, add `const length = \(name\?: string\) => name\.length;` to a source file in it and run `npx tsc -p packages\/api\/tsconfig\.json --noEmit`: expected red, with `TS18048: 'name' is possibly 'undefined'`\./);
  assert.match(proof, /remove `packages\/api` from it without committing and run `node scripts\/strict-packages-check\.mjs HEAD strict-packages\.json`: expected red, and green again when the folder is put back\.$/);
});

test('the undo names every file the steps add', (t) => {
  const undo = noNewAny.undo(detect(repoWith(t, { files: { ...warn, 'packages/api/tsconfig.json': json({ compilerOptions: { strict: false } }) } })).fill);
  assert.match(undo, /^Remove the `no-restricted-syntax` selector and the `ban-ts-comment` lines from `eslint\.config\.mjs`, and put back the level of any rule you turned off\./);
  assert.match(undo, /delete the frozen entries \(the undo of `freeze-old-problems` lists them\), and delete the line you added to `AGENTS\.md`\./);
  assert.match(undo, /delete `strict-packages\.json`, `scripts\/strict-packages-check\.mjs` and `\.github\/workflows\/strict-packages-check\.yml`\.$/);
});

test('names from the repository cannot break out of the text they are printed in', (t) => {
  const repo = repoWith(t, { files: { 'eslint.config.mjs': eslintConfig('error'), 'pa`ck`/tsconfig.json': json({ compilerOptions: { strict: false } }), "it's/tsconfig.json": json({ compilerOptions: { strict: false } }) } });
  const text = stepsOf(repo).join('\n');
  assert.match(text, /npx tsc -p 'it'\\''s\/tsconfig\.json' --noEmit/);
  assert.match(text, /npx tsc -p 'pa`ck`\/tsconfig\.json' --noEmit/);
});
