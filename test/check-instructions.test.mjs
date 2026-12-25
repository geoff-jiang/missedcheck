import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import checkInstructions from '../src/playbooks/check-instructions.mjs';
import { commitAll, fixture, git, pullRequestJobs, run, write, writeWorkflow } from './helpers.mjs';

// The baseline repository with a src folder, so that a missing file in it is a rename and not another place.
function project(t) {
  const repo = fixture(t);
  write(repo, 'src/a.ts', '');
  commitAll(repo, 'A source folder');
  return repo;
}
const detect = (repo) => checkInstructions.detect(readFacts(repo));
const script = new URL('../examples/check-instructions.mjs', import.meta.url).pathname;
const lines = (count) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');
const manifest = (repo, scripts, extra = {}) => write(repo, 'package.json', JSON.stringify({ name: 'fixture', scripts, ...extra }));
const dead = (repo, text) => {
  write(repo, 'AGENTS.md', text);
  commitAll(repo, 'Instructions');
  return detect(repo).fill?.dead.map(({ file, line, text: found }) => `${file}:${line} ${found}`) ?? [];
};

test('a repository without instruction files, or with true ones, does not get the playbook', (t) => {
  const repo = fixture(t);
  assert.match(detect(repo).because, /^every path and script the instruction files name exists, and no root file is over 200 lines$/);
  git(repo, 'rm', '-q', 'AGENTS.md');
  commitAll(repo, 'No instructions');
  assert.deepEqual(detect(repo), { applies: false, because: 'the repository has no AGENTS.md, CLAUDE.md or rules file' });
  write(repo, 'templates/AGENTS.md', '`nowhere/at/all.ts`\n');
  commitAll(repo, 'A template is not the team\'s own');
  assert.equal(detect(repo).applies, false);
});

test('a backticked path that no tracked path ends with is dead, and the end of a path is enough', (t) => {
  const repo = fixture(t);
  write(repo, 'packages/web/src/page.tsx', '');
  write(repo, 'docs/guide/setup.md', '');
  assert.deepEqual(dead(repo, [
    'Edit `src/page.tsx` or `web/src/page.tsx:12`, see `docs/guide/` and `guide/setup.md#top`.',
    'Not here: `packages/web/src/old.tsx`, `./docs/guide/gone.md` and `.github/workflows/gone.yml`.',
  ].join('\n')), ['AGENTS.md:2 packages/web/src/old.tsx', 'AGENTS.md:2 ./docs/guide/gone.md', 'AGENTS.md:2 .github/workflows/gone.yml']);
});

test('what is not a file in this repository is left alone', (t) => {
  const repo = fixture(t);
  write(repo, '.gitignore', '.env.local\nbuild/\n');
  write(repo, 'src/a.ts', '');
  assert.deepEqual(dead(repo, [
    '`node_modules/pkg/index.js` `dist/out.js` `@/lib/util.ts` `@scope/pkg/index.ts` `src/**/*.ts` `src/<name>/index.ts` `src/{a,b}.ts` `src/$HOME/a.ts`',
    '`/etc/hosts` `~/.config/tool.json` `https://example.org/a/b.html` `github.com/acme/widgets.git` `src/foo bar.ts` `pnpm test src/a.ts`',
    '`.env.local` `apps/web/.env.local` `build/` `build/out/main.js` `docs-gated/sections/a.mdx` `foo/` `.claude/` `../sibling-repo/a.md` `src` `../` `./` `src/../a.ts` `src//a.ts`',
    'E.g. `src/missing-one.ts`. For example `src/missing-two.ts`. Create `src/missing-three.ts`.',
    '```',
    '`src/inside-a-block.ts`',
    '```',
  ].join('\n')), []);
});

test('a path in a folder that exists but is not there is dead, even when it is a folder', (t) => {
  const repo = fixture(t);
  write(repo, 'src/a.ts', '');
  assert.deepEqual(dead(repo, 'See `src/missing/` and `src/missing.ts`.'), ['AGENTS.md:1 src/missing/', 'AGENTS.md:1 src/missing.ts']);
});

test('the path is read from the folder of a nested instruction file too', (t) => {
  const repo = fixture(t);
  write(repo, 'apps/web/src/page.tsx', '');
  write(repo, 'apps/web/AGENTS.md', '`src/page.tsx` and `src/gone.tsx`\n');
  commitAll(repo, 'Nested');
  assert.deepEqual(detect(repo).fill.dead.map(({ file, line, text }) => `${file}:${line} ${text}`), ['apps/web/AGENTS.md:1 src/gone.tsx']);
});

test('a script that no package.json defines is dead, and a placeholder or install is not a script', (t) => {
  const repo = fixture(t);
  manifest(repo, { test: 'x', 'db:push': 'x' }, { devDependencies: { eslint: '1', '@acme/tool': '1' } });
  assert.deepEqual(dead(repo, [
    'Run `npm run test`, `npm run db:push` and `pnpm run lint`, then `yarn run build:all` or `bun run dev`.',
    'Not scripts: `npm install`, `pnpm add x`, `npm run db:<name>`, `npm run build:*`, `npm run ${NAME}`, `npm run -s`, `pnpm run db:`.',
    'Run `pnpm run old` (e.g. `pnpm run old-two`). Create it with `npm run old-three`.',
    '```sh',
    'npm run in-a-block',
    '```',
    'A dependency\'s program is not a script, but yarn, pnpm and bun run it: `yarn run eslint`, `pnpm run tool`. npm does not: `npm run eslint`.',
  ].join('\n')), ['AGENTS.md:1 pnpm run lint', 'AGENTS.md:1 yarn run build:all', 'AGENTS.md:1 bun run dev', 'AGENTS.md:5 npm run in-a-block', 'AGENTS.md:7 npm run eslint']);
});

test('workspace packages have their own scripts, and a filter finds the package by name or folder', (t) => {
  const repo = fixture(t);
  manifest(repo, { test: 'x' }, { workspaces: ['apps/*'] });
  write(repo, 'apps/web/package.json', JSON.stringify({ name: '@acme/web', scripts: { dev: 'x', build: 'x' } }));
  write(repo, 'apps/api/package.json', JSON.stringify({ name: 'api', scripts: { serve: 'x' } }));
  assert.deepEqual(dead(repo, [
    '`pnpm --filter @acme/web run dev`, `pnpm -F=./apps/web run build`, `yarn workspace api run serve`, `pnpm run serve`.',
    '`pnpm --filter @acme/web run serve`, `yarn workspace api run dev`, `pnpm run nowhere`, `pnpm run lint`.',
    '`pnpm --filter "@acme/*" run nowhere`, `pnpm --filter web... run nowhere`, `pnpm --filter other run nowhere`, `pnpm --filter @acme/web dev`.',
  ].join('\n')), ['AGENTS.md:2 pnpm --filter @acme/web run serve', 'AGENTS.md:2 yarn workspace api run dev', 'AGENTS.md:2 pnpm run lint']);
});

test('a program with another name than its package is not called dead before an install, and is looked up after one', (t) => {
  const repo = fixture(t);
  manifest(repo, { test: 'x' }, { devDependencies: { typescript: '5', '@playwright/test': '1' } });
  const text = 'Run `pnpm run tsc`, `pnpm run playwright test` and `pnpm run gone`.';
  assert.deepEqual(dead(repo, text), []);
  write(repo, 'node_modules/.bin/tsc', '');
  write(repo, 'node_modules/.bin/playwright', '');
  assert.deepEqual(dead(repo, text), ['AGENTS.md:1 pnpm run gone']);
});

test('without a package.json the paths are checked and the scripts are not', (t) => {
  const repo = project(t);
  git(repo, 'rm', '-q', 'package.json', 'package-lock.json');
  assert.deepEqual(dead(repo, '`npm run anything` and `src/gone.ts`'), ['AGENTS.md:1 src/gone.ts']);
});

test('a package.json that cannot be parsed makes it unknown', (t) => {
  const repo = project(t);
  write(repo, 'AGENTS.md', '`npm run gone`');
  write(repo, 'package.json', '{');
  commitAll(repo, 'Broken');
  assert.match(detect(repo).unknown, /^a package\.json could not be read/);
});

test('a root file over 200 lines applies, 200 lines does not, and a nested file is not a root file', (t) => {
  const repo = fixture(t);
  write(repo, 'AGENTS.md', lines(200));
  write(repo, 'apps/web/AGENTS.md', lines(500));
  commitAll(repo, 'Exactly the limit');
  assert.equal(detect(repo).applies, false);
  write(repo, 'AGENTS.md', `${lines(201)}\n`);
  commitAll(repo, 'One over');
  const outcome = detect(repo);
  assert.deepEqual(outcome.fill.long, [{ file: 'AGENTS.md', lines: 201 }]);
  assert.match(outcome.key, /^long-root-file:/);
  assert.deepEqual(outcome.why, ['`AGENTS.md` has 201 lines, over the 200 a root file should stay under.']);
});

test('CLAUDE.md that imports AGENTS.md, or links to it, does not count the text twice', (t) => {
  const repo = fixture(t);
  write(repo, 'AGENTS.md', lines(250));
  write(repo, 'CLAUDE.md', '@AGENTS.md\n');
  commitAll(repo, 'Import');
  assert.deepEqual(detect(repo).fill.long, [{ file: 'AGENTS.md', lines: 250 }]);
  git(repo, 'rm', '-q', 'CLAUDE.md');
  symlinkSync('AGENTS.md', join(repo, 'CLAUDE.md'));
  commitAll(repo, 'Link');
  assert.deepEqual(detect(repo).fill.long, [{ file: 'AGENTS.md', lines: 250 }]);
  git(repo, 'rm', '-q', 'CLAUDE.md');
  write(repo, 'CLAUDE.md', lines(250));
  commitAll(repo, 'Two texts');
  const { fill } = detect(repo);
  assert.deepEqual(fill.long.map(({ file }) => file), ['AGENTS.md', 'CLAUDE.md']);
  assert.equal(fill.twoTexts, true);
});

test('a root file that is a link to a file in another folder counts that file, under the name people open', (t) => {
  const repo = fixture(t);
  write(repo, '.agents/AGENTS.md', `${lines(300)}\n\`gone/a.ts\` \`.agents/AGENTS.md\``);
  git(repo, 'rm', '-q', 'AGENTS.md');
  symlinkSync('.agents/AGENTS.md', join(repo, 'AGENTS.md'));
  commitAll(repo, 'Moved');
  const { fill } = detect(repo);
  assert.deepEqual(fill.long, [{ file: 'AGENTS.md', lines: 301 }]);
  assert.deepEqual(fill.dead, [], 'gone/ is not a folder here, so it is not a rename');
});

test('a check of the instruction files that already runs in CI means no suggestion, and unrelated mentions do not', (t) => {
  const repo = project(t);
  write(repo, 'AGENTS.md', '`src/gone.ts`');
  const ci = (command, extra) => {
    manifest(repo, { test: 'x', 'agents:check': 'node scripts/sync.mjs --check-paths', ...extra });
    writeWorkflow(repo, 'ci.yml', { on: 'pull_request', jobs: { test: { steps: [{ run: command }] } } });
    commitAll(repo, command);
    return detect(repo);
  };
  assert.equal(ci('npm test').applies, true);
  assert.equal(ci("find .changeset -type f ! -name AGENTS.md ! -name README.md").applies, true);
  assert.deepEqual(ci('npm run agents:check'), { applies: false, because: 'a workflow already checks the instruction files' });
  assert.equal(ci('npm run verify', { verify: 'npm run agents:check && npm test' }).applies, false);
  assert.equal(ci('node scripts/check-instructions.mjs').applies, false);
  assert.equal(ci('npx markdownlint-cli2 CLAUDE.md').applies, false);
});

test('a CI system this tool cannot read, or a broken workflow, makes it unknown', (t) => {
  const repo = project(t);
  write(repo, 'AGENTS.md', '`src/gone.ts`');
  write(repo, '.circleci/config.yml', 'version: 2.1\n');
  commitAll(repo, 'CircleCI');
  assert.match(detect(repo).unknown, /CI system this tool cannot read/);
  git(repo, 'rm', '-q', '.circleci/config.yml');
  write(repo, '.github/workflows/broken.yml', 'on: [push\njobs: {');
  commitAll(repo, 'Broken');
  assert.match(detect(repo).unknown, /broken\.yml`: the YAML could not be parsed/);
});

test('the key stays while the evidence does, and changes when a reference does', (t) => {
  const repo = project(t);
  write(repo, 'AGENTS.md', '`src/one.ts`\n');
  commitAll(repo, 'One');
  const first = detect(repo);
  write(repo, 'AGENTS.md', 'A new line first, and more text.\n\n`src/one.ts`\n');
  commitAll(repo, 'Moved down');
  const moved = detect(repo);
  assert.equal(moved.fill.dead[0].line, 3);
  assert.equal(moved.key, first.key);
  write(repo, 'AGENTS.md', '`src/one.ts` `src/two.ts`\n');
  commitAll(repo, 'Two');
  assert.notEqual(detect(repo).key, first.key);
  write(repo, 'AGENTS.md', `${lines(201)}\n\`src/one.ts\`\n`);
  commitAll(repo, 'Long');
  assert.match(detect(repo).key, /^dead-references\+long-root-file:/);
});

test('the steps and the proof use this repository\'s own files, scripts and tool', (t) => {
  const repo = fixture(t);
  write(repo, 'docs/guide.md', '');
  write(repo, 'AGENTS.md', 'Read `docs/guide.md`, not `docs/old.md`.\n');
  write(repo, 'CLAUDE.md', 'Other text.\n');
  write(repo, 'apps/web/AGENTS.md', 'Web rules.\n');
  manifest(repo, { test: 'x', check: 'tsc && lint' }, { packageManager: 'pnpm@9.0.0' });
  write(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
  git(repo, 'rm', '-q', '--cached', 'package-lock.json');
  write(repo, 'apps/web/skills/x/AGENTS.md', 'A copied skill.\n');
  writeWorkflow(repo, 'lint.yml', pullRequestJobs({ lint: 'pnpm run lint' }));
  commitAll(repo, 'Setup');
  const outcome = detect(repo);
  assert.match(outcome.why[0], /^1 reference in the instruction files is dead: 1 path and 0 scripts/);
  assert.equal(outcome.why[1], '`AGENTS.md` line 1: `docs/old.md` matches no tracked file or folder.');
  const steps = checkInstructions.steps(outcome.fill);
  assert.equal(steps.length, 7);
  assert.deepEqual(outcome.fill.job, { file: '.github/workflows/lint.yml', id: 'lint', runs: ['lint'] });
  assert.match(checkInstructions.steps({ ...outcome.fill, checkScript: undefined })[6], /to the `lint` job in `\.github\/workflows\/lint\.yml`, which runs lint\. That job must check out the whole repository/);
  assert.match(steps[0], /- `AGENTS.md` line 1: `docs\/old.md`$/);
  assert.match(steps[2], /`CLAUDE.md` that holds only `@AGENTS.md`.*: `apps\/web`\.$/);
  assert.match(steps[5], /Move what only `CLAUDE.md` says into `AGENTS.md`/);
  assert.match(steps[6], /raw\.githubusercontent\.com\/.*\/examples\/check-instructions\.mjs to `scripts\/check-instructions\.mjs`/);
  assert.match(steps[6], /append `&& pnpm run check:instructions` to `check`, which is now `tsc && lint`\. Make sure a pull request job runs `pnpm run check`\. That job must check out the whole repository/);
  assert.match(steps[1], /^Delete what the code already shows/);
  assert.match(steps[3], /If the rule is off or only a warning here and existing code would fail it, keep the text\.$/);
  assert.equal(checkInstructions.proof(outcome.fill), 'Rename a file that an instruction file mentions: `git mv docs/guide.md docs/guide.md.moved`. Run `node scripts/check-instructions.mjs`. Expected: it fails and names `AGENTS.md:1` and `docs/guide.md`. Then run `git mv docs/guide.md.moved docs/guide.md` and `node scripts/check-instructions.mjs` again. Expected: it passes.');
  assert.match(checkInstructions.undo(), /Revert the pull request/);
});

test('without a check script or a package.json the steps and the proof still name something to run', (t) => {
  const repo = project(t);
  write(repo, 'AGENTS.md', '`src/gone.ts`\n');
  commitAll(repo, 'Dead');
  const { fill } = detect(repo);
  assert.match(checkInstructions.steps(fill).at(-1), /Add `"check:instructions": "node scripts\/check-instructions.mjs"` to `scripts` in package.json\. This repository has no `check` script, so also add a step that runs `npm run check:instructions` to a pull request job\./);
  assert.match(checkInstructions.proof(fill), /^Add a line with a script that does not exist, such as `npm run not-a-script`.*run `node scripts\/check-instructions\.mjs`/);
  git(repo, 'rm', '-q', 'package.json', 'package-lock.json');
  commitAll(repo, 'No package.json');
  const bare = detect(repo).fill;
  assert.match(checkInstructions.steps(bare).at(-1), /Run it in the repository's own check command/);
  assert.match(checkInstructions.proof(bare), /in a folder that does, such as `` `\w+\/not-here\.md` ``/);
  assert.match(checkInstructions.proof(bare), /run `node scripts\/check-instructions\.mjs`/);
});

test('the shipped script does what the proof says: red with file and line, then green', (t) => {
  const repo = fixture(t);
  write(repo, 'docs/guide.md', '');
  write(repo, 'AGENTS.md', 'Intro.\nRead `docs/guide.md`.\n');
  write(repo, 'fixtures/package.json', '{ not json');
  commitAll(repo, 'Instructions');
  const check = () => run(repo, process.execPath, [script]);
  assert.equal(check().status, 0, check().stdout);
  git(repo, 'mv', 'docs/guide.md', 'docs/guide.md.moved');
  const red = check();
  assert.equal(red.status, 1);
  assert.equal(red.stdout, 'AGENTS.md:2: `docs/guide.md` is not a file or folder in this repository\n');
  git(repo, 'mv', 'docs/guide.md.moved', 'docs/guide.md');
  assert.equal(check().status, 0);
  write(repo, 'AGENTS.md', `${lines(205)}\n`);
  assert.equal(check().stdout, 'AGENTS.md: 205 lines, over the 200 a root file should stay under\n');
  git(repo, 'checkout', '-q', 'AGENTS.md');
  symlinkSync('AGENTS.md', join(repo, 'CLAUDE.md'));
  assert.equal(check().status, 0, 'a link to AGENTS.md is not read as a second file');
});

test('the step goes into the workflow that has the lint job, not into the one that calls it', (t) => {
  const repo = project(t);
  write(repo, 'AGENTS.md', '`src/gone.ts`');
  writeWorkflow(repo, 'all.yml', { on: 'pull_request', jobs: { lint: { uses: './.github/workflows/lint.yml' } } });
  writeWorkflow(repo, 'lint.yml', { on: { workflow_call: null }, jobs: { lint: { steps: [{ run: 'npm run lint' }] } } });
  commitAll(repo, 'Called lint');
  assert.deepEqual(detect(repo).fill.job, { file: '.github/workflows/lint.yml', id: 'lint', runs: ['lint'] });
});

test('a script of a folder that is no workspace exists, for the playbook and for the script', (t) => {
  const repo = project(t);
  write(repo, 'apps/web/package.json', JSON.stringify({ scripts: { dev: 'vite' } }));
  assert.deepEqual(dead(repo, 'Run `cd apps/web && npm run dev`.\n'), []);
  assert.deepEqual(dead(repo, 'Run `cd apps/web && npm run deploy`.\n'), ['AGENTS.md:1 npm run deploy']);
  git(repo, 'rm', '-q', 'package.json', 'apps/web/package.json');
  commitAll(repo, 'No manifest');
  assert.match(detect(repo).because, /^every path the instruction files name exists \(there is no package\.json to compare scripts with\)/);
});

test('the script also checks when it is run through a symlink', (t) => {
  const repo = project(t);
  dead(repo, 'See `src/gone.ts`.\n');
  symlinkSync(script, join(repo, 'check.mjs'));
  assert.equal(run(repo, process.execPath, ['check.mjs']).status, 1);
});
