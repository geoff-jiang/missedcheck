import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatRemove, readRemove } from '../src/remove.mjs';
import { cli, commitAll, fakeGitHub, fixture, git, run, write } from './helpers.mjs';

const github = (extra) => fakeGitHub({ required: { classic: ['teralyst/lane'] }, rulesets: [{ id: 7, name: 'Require the lane check' }, { id: 8, name: 'Something else' }], label: true, ...extra });
const read = (repo, api = github()) => readRemove(repo, { github: api });
const titles = (result) => result.sections.map(({ title }) => title);

// A repository with every part that Teralyst can put there.
function everything(t) {
  const repo = fixture(t);
  const hook = cli(repo, 'hook', '--finish', 'npm test');
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(run(repo, 'git', ['apply', '-'], hook.stdout).status, 0);
  for (const path of ['teralyst-lane', 'teralyst-review', 'teralyst']) write(repo, `.github/workflows/${path}.yml`, `name: ${path}\non: workflow_dispatch\njobs: {}\n`);
  write(repo, 'teralyst.json', JSON.stringify({ areas: [{ path: 'docs', lane: 'checks' }], adopted: [{ playbook: 'smaller-prs', area: 'docs', provenBy: 'x' }, { playbook: 'not-a-playbook', area: 'docs', provenBy: 'x' }] }));
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  copyFileSync(new URL('../examples/size-check.mjs', import.meta.url), join(repo, 'scripts/size-check.mjs'));
  write(repo, 'AGENTS.md', '# Instructions\n\nRun npm test.\n\nWhen someone corrects you on something a tool could catch, propose the check in the same pull request.\n');
  write(repo, '.agents/skills/teralyst/SKILL.md', '---\nname: teralyst\n---\n');
  commitAll(repo, 'Install everything');
  return repo;
}

test('it lists every part, and puts the rule that requires the check before the workflow that posts it', (t) => {
  const result = read(everything(t));
  assert.deepEqual(titles(result), ['The rule that requires the check', 'Workflows', 'The finish hook, which sends the agent back when its checks fail', 'A line added to the agent instructions', 'The lanes', 'The label', 'The skill', "Playbooks the team adopted, which are the team's"]);
  const text = formatRemove(result);
  assert.match(text, /The ruleset `Require the lane check` requires `teralyst\/lane`\. Delete it: `gh api --method DELETE repos\/acme\/widgets\/rulesets\/7`/);
  assert.doesNotMatch(text, /rulesets\/8|Something else/);
  assert.match(text, /Branch protection of `main` requires `teralyst\/lane`/);
  for (const path of ['teralyst-lane.yml', 'teralyst-review.yml', 'teralyst.yml']) assert.match(text, new RegExp(`\`git rm \\.github/workflows/${path.replace('.', '\\.')}\``));
  assert.match(text, /`git rm \.claude\/hooks\/teralyst\.mjs`/);
  assert.match(text, /The entries in `\.claude\/settings\.json` that run `\.claude\/hooks\/teralyst\.mjs`/);
  assert.match(text, /`git rm teralyst\.json`/);
  assert.match(text, /`gh label delete teralyst --repo acme\/widgets`/);
  assert.match(text, /`npx skills remove teralyst`/);
  assert.match(text, /`smaller-prs`, with the copied script `scripts\/size-check\.mjs`\. `teralyst suggest --only smaller-prs` prints its undo/);
  assert.doesNotMatch(text, /not-a-playbook/);
  assert.match(text, /It deletes nothing/);
  assert.ok(text.indexOf('The rule that requires') < text.indexOf('## 2. Workflows'));
});

test('it deletes nothing', (t) => {
  const repo = everything(t);
  const before = git(repo, 'ls-files') + readFileSync(join(repo, 'teralyst.json'), 'utf8');
  const run = cli(repo, 'remove');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^# Remove Teralyst/);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'ls-files') + readFileSync(join(repo, 'teralyst.json'), 'utf8'), before);
});

test('after each part is taken out as it says, nothing of Teralyst is left', (t) => {
  const repo = everything(t);
  const gone = fakeGitHub({ required: { classic: ['test'] } });
  git(repo, 'rm', '-q', '-r', '.github/workflows/teralyst-lane.yml', '.github/workflows/teralyst-review.yml', '.github/workflows/teralyst.yml', '.claude/hooks/teralyst.mjs', 'teralyst.json', '.agents/skills/teralyst/SKILL.md');
  const settings = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8'));
  settings.hooks = {};
  write(repo, '.claude/settings.json', JSON.stringify(settings));
  write(repo, 'AGENTS.md', '# Instructions\n\nRun npm test.\n');
  commitAll(repo, 'Take it out');
  const left = read(repo, gone);
  assert.deepEqual(titles(left), ['Playbooks the team adopted, which are the team\'s']);
  assert.deepEqual(left.sections[0].items.map(({ what }) => what.slice(0, 13)), ['`smaller-prs`']);
  git(repo, 'rm', '-q', 'scripts/size-check.mjs');
  commitAll(repo, 'Take the copy out too');
  const nothing = read(repo, gone);
  assert.equal(nothing.nothing, true);
  assert.match(formatRemove(nothing), /Nothing of Teralyst was found at this revision/);
});

test('a repository that never had Teralyst says so, and GitHub that cannot be read is said, not guessed', (t) => {
  const repo = fixture(t);
  const refused = read(repo, fakeGitHub({ required: 'refused' }));
  assert.equal(refused.nothing, true);
  assert.deepEqual(refused.unread.map((part) => part.replace(/\(.*\)/, '()')), ['GitHub: the rulesets ()', 'GitHub: the branch protection ()', 'GitHub: the label ()']);
  assert.match(formatRemove(refused), /## Not read[\s\S]*Check these by hand/);
  const offline = readRemove(repo);
  assert.match(offline.unread[0], /^GitHub \(this checkout has no origin remote\)/);
});

test('a workflow that is there, with nothing readable from GitHub, still says to remove the requirement first', (t) => {
  const repo = fixture(t);
  write(repo, '.github/workflows/teralyst-lane.yml', 'name: lane\non: workflow_dispatch\njobs: {}\n');
  commitAll(repo, 'Lane');
  const result = readRemove(repo);
  assert.deepEqual(titles(result), ['The rule that requires the check', 'Workflows']);
  assert.match(result.sections[0].note, /A required check that never reports blocks every pull request/);
});

test('names from the repository stay inside their line', (t) => {
  const repo = fixture(t);
  write(repo, 'a`b\n## Heading/skills/teralyst/SKILL.md', 'x');
  commitAll(repo, 'Odd');
  const text = formatRemove(read(repo, fakeGitHub()));
  assert.doesNotMatch(text, /\n## Heading/);
});

test('a folder that is not a checkout is an error that prints nothing', (t) => {
  const repo = fixture(t);
  rmSync(join(repo, '.git'), { recursive: true, force: true });
  const result = cli(repo, 'remove');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /is not a Git checkout/);
});

test('a ruleset with another name, or of the organization, that requires the check is found', (t) => {
  const repo = fixture(t);
  write(repo, '.github/workflows/teralyst-lane.yml', 'name: lane\non: workflow_dispatch\njobs: {}\n');
  commitAll(repo, 'Lane');
  const text = (required) => formatRemove(read(repo, fakeGitHub({ required, rulesets: [{ id: 99, name: 'Lane gate (imported)' }] })));
  assert.match(text({ rules: ['teralyst/lane'] }), /The ruleset 99 of `acme\/widgets` requires `teralyst\/lane`\. It may require more than this[\s\S]*Do this first/);
  assert.match(text({ rules: ['teralyst/lane'], from: { ruleset_source: 'acme', ruleset_source_type: 'Organization' } }), /of `acme` requires `teralyst\/lane`\. It covers more than this repository/);
  assert.match(text({ rules: ['test'] }), /GitHub shows no ruleset or branch protection that requires/);
});
