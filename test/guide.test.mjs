import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGuide, formatHandoff, readGuide } from '../src/guide.mjs';
import { handoffs } from '../src/handoffs.mjs';
import { formatStatus, readStatus } from '../src/old-status.mjs';
import { cli, fixture, git, run, testWorkflow, workflow, write } from './helpers.mjs';

const github = { required: { branch: 'main', names: [] }, lastMerged: { missing: 'none yet' } };
const read = (repo) => readGuide(repo, 'HEAD', () => github);
// The status of the old start, which `teralyst status` no longer prints.
const oldStatus = (repo) => readStatus(repo, 'HEAD', () => github);
const commit = (repo) => {
  git(repo, 'add', '--all');
  git(repo, 'commit', '-qm', 'Change');
  return git(repo, 'rev-parse', 'HEAD');
};
const manifest = (repo, scripts, devDependencies = {}) => write(repo, 'package.json', JSON.stringify({ name: 'app', private: true, scripts, devDependencies }));

function matureRepo(t) {
  const repo = fixture(t);
  manifest(repo, { test: 'node --experimental-strip-types --test', lint: 'biome check', typecheck: 'tsc --noEmit', verify: 'npm run lint && npm run typecheck && npm test' }, { '@biomejs/biome': '2.0.0' });
  write(repo, workflow, testWorkflow.replace('push:', 'pull_request:').replace('npm test', 'npm run verify'));
  write(repo, '.nvmrc', '24\n');
  commit(repo);
  return repo;
}

test('the recommended level follows what is missing', (t) => {
  const repo = matureRepo(t);
  assert.equal(read(repo).recommended, 1);
  assert.deepEqual(read(repo).report.hookRecommendations.finish[0].commands, ['npm run verify']);
  write(repo, workflow, testWorkflow);
  commit(repo);
  assert.equal(read(repo).recommended, 2);
  manifest(repo, { lint: 'biome check' }, { '@biomejs/biome': '2.0.0' });
  commit(repo);
  const guide = read(repo);
  assert.equal(guide.recommended, 3);
  assert.deepEqual(guide.gaps, ['tests', 'types']);
  const text = formatGuide(guide);
  assert.match(text, /Vitest/);
  assert.match(text, /tsc --noEmit/);
  assert.doesNotMatch(text, /Prettier/);
});

test('an empty JavaScript project is offered checks and keeps its language', (t) => {
  const repo = fixture(t);
  git(repo, 'rm', '-rq', '.');
  write(repo, 'package.json', '{"name":"empty"}');
  write(repo, 'index.js', 'export const one = 1;\n');
  commit(repo);
  assert.deepEqual(read(repo).gaps, ['tests', 'lint', 'format']);
  const start = cli(repo, 'start');
  assert.equal(start.status, 0, start.stderr);
  assert.equal(start.stdout, cli(repo, 'start').stdout);
  assert.match(start.stdout, /I recommend level 3, because .* no tests\./);
  assert.match(start.stdout, /"yes to all"/);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('tests and tools inside workspace packages count', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'], scripts: {} }));
  write(repo, 'packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'vitest run', typecheck: 'tsc' }, devDependencies: { eslint: '9.0.0', prettier: '3.0.0' } }));
  commit(repo);
  assert.deepEqual(read(repo).gaps, []);
});

test('answers are not asked for again, and a finished repository gets no invented work', (t) => {
  const repo = matureRepo(t);
  assert.match(formatGuide(read(repo)), /Ask once[\s\S]*How much should I set up/);
  write(repo, 'teralyst.json', JSON.stringify({ level: 1, oldProblems: 'block-new', comments: 'none' }));
  commit(repo);
  const answered = formatGuide(read(repo));
  assert.doesNotMatch(answered, /How much should I set up|old problems now/);
  assert.doesNotMatch(answered, /handoff comments/);
  assert.match(answered, /already answered/);

  const { run: hook } = read(repo).report.hookRecommendations;
  const patch = run(repo, 'sh', ['-c', `${hook.replace('teralyst', `"${process.execPath}" "${new URL('../bin/teralyst.mjs', import.meta.url).pathname}"`)} | git apply`]);
  assert.equal(patch.status, 0, patch.stderr);
  commit(repo);
  const done = formatGuide(read(repo));
  assert.match(done, /do not invent work/);
  assert.doesNotMatch(done, /teralyst\.json is missing/);
  assert.match(done, /Block merging, only after a yes/);
  assert.doesNotMatch(done, /Set up what they chose/);
});

test('status lists what is new since the last review, and only that', (t) => {
  const repo = matureRepo(t);
  write(repo, 'src/tax.js', 'export const rate = 0.05;\n'.repeat(40));
  const reviewedAt = commit(repo);
  write(repo, 'teralyst.json', JSON.stringify({ level: 1, reviewedAt, areas: [{ path: 'src/tax.js', risk: 'wrong totals', reviewedAt }] }));
  commit(repo);
  assert.equal(read(repo).status.new, undefined);

  write(repo, 'src/billing/cards/charge.js', 'export const charge = 1;\n');
  write(repo, 'src/billing/refund.js', 'export const refund = 1;\n');
  write(repo, 'src/tax.js', 'export const rate = 0.07;\n'.repeat(40));
  commit(repo);
  const stdout = formatStatus(oldStatus(repo));
  assert.match(stdout, /src\/billing\/ \(2 files, no tests\)/);
  assert.match(stdout, /src\/tax\.js \(wrong totals\): 80 lines changed/);
  assert.match(stdout, /Look only at what is new: src\/billing, src\/tax\.js/);
  assert.doesNotMatch(stdout, /src\/billing\/cards/);

  write(repo, 'teralyst.json', JSON.stringify({ reviewedAt: 'abcdef1234567890' }));
  commit(repo);
  assert.match(formatStatus(oldStatus(repo)), /cannot compare with abcdef1234567890/);
});

test('a broken choices file is explained', (t) => {
  const repo = fixture(t);
  for (const [text, message] of [
    ['{', /not valid JSON/], ['[]', /must hold an object/], ['{"level":9}', /"level" must be one of 1, 2, 3, 4/],
    ['{"comments":"some"}', /none, noise, all/], ['{"areas":[{}]}', /needs a "path"/], ['{"reviewedAt":"--output=x"}', /must be a commit/],
  ]) {
    write(repo, 'teralyst.json', text);
    commit(repo);
    assert.throws(() => oldStatus(repo), message);
  }
});

test('every handoff prints, and the ones about comments follow the choice', (t) => {
  const repo = matureRepo(t);
  for (const name of Object.keys(handoffs)) assert.match(formatHandoff(name, read(repo)), /^# .+\n\n.{80}/s);
  assert.match(formatHandoff('comments', read(repo)), /Keep every comment that says why/);
  write(repo, 'teralyst.json', '{"comments":"all"}');
  commit(repo);
  assert.match(formatHandoff('comments', read(repo)), /Remove every comment\. Always keep licence notices/);
  assert.match(formatHandoff('failing', read(repo)), /`npm run verify`/);
  const unknown = cli(repo, 'handoff', 'everything');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /risks, failing, instructions/);
  assert.equal(cli(repo, 'handoff', 'risks').status, 0);
});

test('the committed lockfile decides the package manager, and a disagreement is reported', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'app', private: true, packageManager: 'pnpm@10.11.0', scripts: { lint: 'eslint src' }, devDependencies: { eslint: '9.0.0' } }));
  write(repo, 'package-lock.json', '{}');
  commit(repo);
  const text = formatGuide(read(repo));
  assert.match(text, /package\.json names pnpm, but the committed lockfile is for npm/);
  assert.match(text, /hook --finish 'npm run lint'/);
  assert.match(text, /pass +Dependencies are locked/);
});

test('level 2 is not called done when the workflow is unclear', (t) => {
  const repo = matureRepo(t);
  assert.match(formatGuide(read(repo)), /Level 2.* Already done\./);
  write(repo, workflow, testWorkflow.replace('push:', 'pull_request:').replace('- run: npm test', "- run: npm run verify\n        if: github.actor != 'someone'"));
  commit(repo);
  const text = formatGuide(read(repo));
  assert.match(text, /Level 2.*could not tell/);
  assert.doesNotMatch(text, /Level 2.* Already done/);
});
