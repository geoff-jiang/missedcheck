import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import reviewRules from '../src/playbooks/review-rules.mjs';
import { commitAll, fakeGitHub, fixture, write } from './helpers.mjs';

const said = (body, extra = {}) => ({ author: { login: 'maintainer', __typename: 'User' }, authorAssociation: 'MEMBER', body: '', comments: { nodes: [{ body, path: 'a.js' }] }, ...extra });
// `each` reviews on each of `count` pull requests.
const reviewed = (count, each = 2, extra = {}) => fakeGitHub({ pullRequests: Array.from({ length: count }, (_, index) => ({
  number: index + 1, mergedAt: new Date().toISOString(), reviewNodes: Array.from({ length: each }, () => said('Compute the price on the server, please.', extra)),
})) });
function repoWith(t, files = {}) {
  const repo = fixture(t);
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}
const detect = (repo, github = reviewed(5)) => reviewRules.detect(readFacts(repo, { github }));

test('ten human comments in five pull requests and no rules: it applies and repeats no comment', (t) => {
  const outcome = detect(repoWith(t));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'no-review-rules');
  assert.match(outcome.why[0], /^People who contributed to the project wrote 10 review comments in 5 of the last 5 pull requests/);
  const text = JSON.stringify([outcome, reviewRules.steps(outcome.fill), reviewRules.proof(outcome.fill), reviewRules.undo(outcome.fill)]);
  assert.doesNotMatch(text, /Compute the price on the server, please/);
  assert.match(text, /Write `REVIEW\.md` at the root/);
});

test('too few comments, too few pull requests, bots and outsiders do not apply', (t) => {
  const repo = repoWith(t);
  assert.match(detect(repo, reviewed(4, 5)).because, /wrote 20 review comments in 4 of the last 4 pull requests/);
  assert.match(detect(repo, reviewed(9, 1)).because, /wrote 9 review comments in 9/);
  assert.equal(detect(repo, reviewed(5, 2, { author: { login: 'helper', __typename: 'Bot' } })).applies, false);
  assert.equal(detect(repo, reviewed(5, 2, { authorAssociation: 'NONE' })).applies, false);
});

test('a file that review tools read, or a review section, means it does not apply', (t) => {
  for (const path of ['REVIEW.md', '.cursor/BUGBOT.md', '.coderabbit.yaml']) assert.match(detect(repoWith(t, { [path]: 'x\n' })).because, /already holds rules for reviews/, path);
  assert.match(detect(repoWith(t, { 'AGENTS.md': '# Agents\n\n## Code Review Rules\n\n- One\n' })).because, /`AGENTS\.md` already has a section about reviews/);
});

test('a standards file counts only when something names it', (t) => {
  const standards = { 'docs/CODING_STANDARDS.md': '# Standards\n' };
  const outcome = detect(repoWith(t, standards), fakeGitHub({}));
  assert.equal(outcome.key, 'rules-not-named');
  assert.match(outcome.why[0], /^`docs\/CODING_STANDARDS\.md` exists, but `AGENTS\.md` does not name it/);
  assert.match(reviewRules.steps(outcome.fill)[2], /^Update `docs\/CODING_STANDARDS\.md`/);
  assert.match(detect(repoWith(t, { ...standards, 'AGENTS.md': 'Read docs/CODING_STANDARDS.md in a review.\n' })).because, /^`docs\/CODING_STANDARDS\.md` holds the rules, and `AGENTS\.md` names it$/);
});

test('review comments that cannot be read are unknown', (t) => {
  assert.match(reviewRules.detect(readFacts(repoWith(t))).unknown, /^the review comments could not be read/);
});
