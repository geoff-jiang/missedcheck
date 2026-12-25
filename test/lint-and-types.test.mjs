import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import lintAndTypes from '../src/playbooks/lint-and-types.mjs';
import { commitAll, fixture, git, pullRequestJobs, write, writeWorkflow } from './helpers.mjs';

// The fixture without its TypeScript, with `count` source files of one kind.
function repoWith(t, { scripts = { test: 'node --test' }, dependencies = {}, files = {}, extension = 'js', count = 20 } = {}) {
  const repo = fixture(t);
  git(repo, 'rm', '-q', 'total.ts', 'total.test.mjs', 'tsconfig.json');
  write(repo, 'package.json', JSON.stringify({ name: 'x', type: 'module', scripts, devDependencies: dependencies }));
  for (let index = 0; index < count; index += 1) write(repo, `src/file${index}.${extension}`, 'export {};\n');
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}
const detect = (repo) => lintAndTypes.detect(readFacts(repo));
const withLint = { oxlint: '1.99.0' };

test('plain JavaScript without a linter applies, and asks for no type check', (t) => {
  const outcome = detect(repoWith(t));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'no-linter');
  assert.match(outcome.why[0], /^No linter was found for 20 source files/);
  const steps = lintAndTypes.steps(outcome.fill);
  assert.match(steps[0], /npm install --save-dev --save-exact oxlint/);
  assert.match(steps[1], /out of the script in step 3,/);
  assert.match(steps[2], /^Add to the scripts in `package\.json`: `"lint": "oxlint --deny-warnings"`\. /);
  assert.match(steps.at(-1), /^Optional, for plain JavaScript/);
  assert.doesNotMatch(lintAndTypes.proof(outcome.fill), /typecheck/);
});

test('TypeScript without a type check applies, also when it has a linter', (t) => {
  const both = detect(repoWith(t, { extension: 'ts' }));
  assert.equal(both.key, 'no-linter-no-type-check');
  assert.match(lintAndTypes.steps(both.fill)[1], /out of the script in step 5,/);
  assert.match(lintAndTypes.steps(both.fill)[4], /^Add to the scripts/);
  const outcome = detect(repoWith(t, { extension: 'ts', dependencies: withLint, scripts: { build: 'vite build' } }));
  assert.equal(outcome.key, 'no-type-check');
  assert.match(outcome.why[0], /^20 TypeScript files have no type check/);
  assert.match(lintAndTypes.steps(outcome.fill)[0], /^Install TypeScript with/);
});

test('a type check is found in a script, a workflow or a framework build', (t) => {
  for (const command of ['tsc --noEmit', 'vue-tsc -b', 'next build', 'nest build']) {
    assert.equal(detect(repoWith(t, { extension: 'ts', dependencies: withLint, scripts: { build: command } })).applies, false, command);
  }
  const repo = repoWith(t, { extension: 'ts', dependencies: withLint, scripts: {} });
  writeWorkflow(repo, 'types.yml', pullRequestJobs({ types: 'npx tsc -p .' }));
  commitAll(repo, 'Check types');
  assert.equal(detect(repo).applies, false);
});

test('any linter counts, and declaration files are not TypeScript to check', (t) => {
  for (const dependencies of [{ eslint: '10.0.0' }, { '@biomejs/biome': '2.0.0' }, { xo: '1.0.0' }, { standard: '17.0.0' }]) assert.equal(detect(repoWith(t, { dependencies })).applies, false);
  assert.match(detect(repoWith(t, { dependencies: withLint, files: { 'src/types.d.ts': 'export {};\n' } })).because, /^a linter was found, and there is no TypeScript$/);
});

test('the steps name the pull request job that already runs tests', (t) => {
  const repo = repoWith(t);
  assert.match(lintAndTypes.steps(detect(repo).fill).join('\n'), /No pull request job that runs tests was found/);
  writeWorkflow(repo, 'ci.yml', pullRequestJobs({ verify: 'npm test' }));
  commitAll(repo, 'Test pull requests');
  assert.match(lintAndTypes.steps(detect(repo).fill).join('\n'), /Run it in the job `verify` of `\.github\/workflows\/ci\.yml`/);
});

test('a small repository does not apply, and what cannot be read is unknown', (t) => {
  assert.match(detect(repoWith(t, { count: 19 })).because, /^there are 19 source files, and the trigger is 20$/);
  // Built files that are committed are not source.
  assert.match(detect(repoWith(t, { count: 19, files: { 'build/a.js': '', 'packages/x/dist/b.js': '' } })).because, /^there are 19 source files/);
  assert.match(detect(repoWith(t, { files: { 'package.json': '{' } })).unknown, /^the scripts cannot be read/);
  assert.match(detect(repoWith(t, { files: { '.github/workflows/broken.yml': 'a: [\n' } })).unknown, /the workflows cannot be read$/);
});
