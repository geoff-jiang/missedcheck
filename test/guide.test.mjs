import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHandoff, readGuide, readInstructions } from '../src/guide.mjs';
import { handoffs } from '../src/handoffs.mjs';
import { openRevision } from '../src/audit.mjs';
import { cli, fixture, git, testWorkflow, workflow, write } from './helpers.mjs';

const read = (repo) => readGuide(repo, 'HEAD');
const commit = (repo) => {
  git(repo, 'add', '--all');
  git(repo, 'commit', '-qm', 'Change');
};

function matureRepo(t) {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'app', private: true, scripts: { test: 'node --test', lint: 'biome check', verify: 'npm run lint && npm test' }, devDependencies: { '@biomejs/biome': '2.0.0' } }));
  write(repo, workflow, testWorkflow.replace('push:', 'pull_request:').replace('npm test', 'npm run verify'));
  commit(repo);
  return repo;
}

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

test('a broken teralyst.json is explained by handoff', (t) => {
  const repo = fixture(t);
  write(repo, 'teralyst.json', '{');
  commit(repo);
  assert.throws(() => read(repo), /not valid JSON/);
});

test('the instructions that load in every session count the files they import', (t) => {
  const repo = fixture(t);
  write(repo, 'CLAUDE.md', '@AGENTS.md\n');
  write(repo, 'AGENTS.md', `${'word '.repeat(1100)}`);
  write(repo, 'billing/AGENTS.md', 'Round per line.\n');
  write(repo, 'templates/app/AGENTS.md', 'A template.\n');
  commit(repo);
  const { rootFiles, words, neverLoaded } = readInstructions(openRevision(repo, 'HEAD'));
  assert.deepEqual(rootFiles, ['CLAUDE.md', 'AGENTS.md']);
  assert.equal(words, 1101);
  assert.deepEqual(neverLoaded, ['billing/AGENTS.md']);
});
