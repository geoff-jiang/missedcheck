import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import guard from '../src/playbooks/guard-one-way-doors.mjs';
import { formatSuggestion, suggest } from '../src/suggest.mjs';
import { commitAll, fakeGitHub, fixture, git, write } from './helpers.mjs';

const today = new Date().toISOString();
const twoPeople = [{ number: 1, mergedAt: today, author: 'ann', mergedBy: 'ann', reviewers: ['bo'] }];
const upgrade = new Error('gh could not read them: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)');
const refusal = (status) => new Error(`gh could not read them: Not Found (HTTP ${status})`);

// GitHub as it answers about code owner review. rules: the rules on main. classic: required_pull_request_reviews, if readable.
function github({ rules = [], classic, marked = false, plan, pullRequests = twoPeople, bots = [] } = {}) {
  const base = fakeGitHub({ pullRequests });
  return {
    ...base,
    rest(path) {
      if (path.endsWith('/rules/branches/main')) {
        if (plan === 'private') throw upgrade;
        if (plan === 'refused') throw new Error('gh could not read them: Resource not accessible (HTTP 403)');
        return rules;
      }
      if (path.endsWith('/branches/main/protection')) {
        if (!classic) throw refusal(404);
        return { required_pull_request_reviews: classic };
      }
      if (path.endsWith('/branches/main')) return { protected: marked };
      return base.rest(path);
    },
    graphql(...args) {
      const { pullRequests: found } = base.graphql(...args);
      const typed = (who) => (who && { ...who, __typename: bots.includes(who.login) ? 'Bot' : 'User' });
      return { pullRequests: { ...found, nodes: found.nodes.map((pr) => ({ ...pr, mergedBy: typed(pr.mergedBy), reviews: { nodes: pr.reviews.nodes.map(({ author }) => ({ author: typed(author) })) } })) } };
    },
  };
}

const ownerRule = (required) => [{ type: 'pull_request', parameters: { required_approving_review_count: 1, require_code_owner_review: required } }];
const detect = (repo, options) => guard.detect(readFacts(repo, { github: github(options) }));
const patterns = (outcome, which = 'open') => outcome.fill[which].map(({ pattern }) => pattern);

// The fixture's own workflows count as doors, so start from a repository without them.
function repoWith(t, files = {}) {
  const repo = fixture(t);
  git(repo, 'rm', '-qr', '.github');
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Files');
  return repo;
}

test('a repository without migrations, workflows, auth, billing, infrastructure or schema files does not apply, with no GitHub needed', (t) => {
  const repo = repoWith(t, { 'src/index.ts': 'x' });
  assert.match(guard.detect(readFacts(repo)).because, /^no migrations, workflows, auth/);
});

test('doors are real folders and files, and docs, tests, screens, translations and vendored copies are left out', (t) => {
  const repo = repoWith(t, {
    'packages/db/migrations/001_users.sql': 'x', 'packages/db/migrations/002_users.sql': 'x', 'packages/db/migrations/meta/_journal.json': '{}',
    'db/migrate/20240101_add.rb': 'x',
    'apps/api/auth/session.ts': 'x', 'apps/web/components/auth/Login.tsx': 'x', 'apps/web/auth/Login.tsx': 'x', 'docs/auth/guide.md': 'x',
    'locales/auth/en.json': '{}', 'apps/api/auth/session.test.ts': 'x', 'vendor/lib/migrations/001.sql': 'x',
    'src/billing/invoice.ts': 'x', 'src/billing/invoice.spec.ts': 'x',
    'terraform/main.tf': 'x', 'terraform/README.md': 'x', 'k8s/deploy.yaml': 'x', 'deploy/aws/db.tf': 'x', 'src/infrastructure/mappers/user.ts': 'x',
    'api/openapi.yaml': 'x', 'proto/a.proto': 'x', 'proto/b.proto': 'x', 'src/author/names.ts': 'x', 'app/api/orgs/[orgId]/billing/route.ts': 'x', 'app/my auth/auth/a.ts': 'x',
    '.github/workflows/ci.yml': 'on: push', '.github/workflows/README.md': 'x',
  });
  const outcome = detect(repo);
  assert.deepEqual(outcome.fill.doors.map(({ kind, pattern, files }) => [kind, pattern, files.length]), [
    ['migrations', '/packages/db/migrations/', 2], ['migrations', '/db/migrate/', 1],
    ['workflows', '/.github/workflows/', 1],
    ['auth', '/app/*/auth/', 1], ['auth', '/apps/api/auth/', 1],
    ['billing', '/app/api/orgs/*/billing/', 1], ['billing', '/src/billing/', 1],
    ['infrastructure', '/deploy/aws/', 1], ['infrastructure', '/k8s/', 1], ['infrastructure', '/terraform/', 1],
    ['schema', '/proto/*.proto', 2], ['schema', '/api/openapi.yaml', 1],
  ]);
});

test('CODEOWNERS follows GitHub: last match wins, folders, ** and *, an empty line removes owners, and the first file found is the one used', (t) => {
  const owners = `# comments and blank lines are skipped

/packages/db/migrations/ @acme/data   # inline comment
**/auth/**              @acme/security
**/workflows/           @acme/ci
/.github/workflows/
/terraform              @acme/ops
docs/*                  @acme/writers
/db/*                   @acme/data
src/billing/            @acme/money
`;
  const repo = repoWith(t, {
    'CODEOWNERS': '*.ts @root-file-is-ignored\n', '.github/CODEOWNERS': owners,
    'packages/db/migrations/001.sql': 'x', 'apps/api/auth/session.ts': 'x', '.github/workflows/ci.yml': 'on: push',
    'terraform/main.tf': 'x', 'db/migrate/1.rb': 'x', 'src/billing/invoice.ts': 'x',
  });
  const outcome = detect(repo, { rules: ownerRule(false) });
  assert.equal(outcome.fill.location, '.github/CODEOWNERS');
  assert.deepEqual(outcome.fill.others, ['CODEOWNERS']);
  // The empty /.github/workflows/ line takes the owners away from the line before it. docs/* and /db/* stop at the first level.
  assert.deepEqual(patterns(outcome), ['/db/migrate/', '/.github/workflows/']);
  assert.equal(outcome.fill.doors.length, 6);
});

test('an invalid line is skipped, like GitHub does, and a catch-all line owns everything', (t) => {
  const repo = repoWith(t, { '.github/CODEOWNERS': '/migrations/ nobody\n!/k8s/ @acme/x\n/proto/[ab].proto @acme/y\n', 'migrations/1.sql': 'x', 'k8s/a.yaml': 'x', 'proto/a.proto': 'x' });
  assert.deepEqual(patterns(detect(repo)), ['/migrations/', '/k8s/', '/proto/*.proto']);
  write(repo, '.github/CODEOWNERS', '/migrations/ nobody\n*  @acme/all\r\n');
  commitAll(repo, 'Catch-all');
  const outcome = detect(repo);
  assert.deepEqual(patterns(outcome), []);
  assert.equal(outcome.key, 'owned, owner review off');
});

test('no owners: it applies, and the key, the why and the steps use the real folders with counts', (t) => {
  const repo = repoWith(t, { 'prisma/migrations/1.sql': 'x', 'prisma/migrations/2.sql': 'x', 'server/auth/session.ts': 'x', '.github/workflows/ci.yml': 'on: push' });
  const outcome = detect(repo);
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'unowned migrations workflows auth, owner review off');
  assert.match(outcome.why[0], /^4 files that are hard to undo have no owner because the repository has no CODEOWNERS file: `\/prisma\/migrations\/` \(2 files\), `\/\.github\/workflows\/` \(1 file\), `\/server\/auth\/` \(1 file\)\.$/);
  assert.match(outcome.why[1], /`main` does not require code owner review/);
  assert.match(outcome.why[2], /^2 people merged or reviewed in the last 1 merged pull requests/);
  const steps = guard.steps(outcome.fill);
  assert.equal(steps.length, 4);
  assert.match(steps[0], /- `\/prisma\/migrations\/` \(2 files\), migrations\n/);
  assert.match(steps[0], /`ann` \(1\), `bo` \(1\)/);
  assert.match(steps[1], /There is no CODEOWNERS file, so create `\.github\/CODEOWNERS`/);
  assert.match(steps[1], /\/prisma\/migrations\/ @owner\n\s+\/\.github\/workflows\/ @owner\n\s+\/server\/auth\/ @owner\n/);
  assert.match(steps[1], /\/\.github\/CODEOWNERS @owner\n\s+\/teralyst\.json @owner/);
  assert.match(steps[2], /"require_code_owner_review": true/);
  assert.match(steps[2], /"include": \[\s+"refs\/heads\/main"/);
  assert.match(steps[3], /Create `\.github\/pull_request_template\.md`/);
  assert.match(guard.proof(outcome.fill), /`-- check` to `prisma\/migrations\/2\.sql`.*mark it ready.*BLOCKED/);
  assert.match(guard.undo(outcome.fill), /gh api --method DELETE repos\/\{owner\}\/\{repo\}\/rulesets\/<id>/);
});

test('the key stays while the evidence is the same and changes when it is not', (t) => {
  const repo = repoWith(t, { 'prisma/migrations/1.sql': 'x' });
  const before = detect(repo).key;
  write(repo, 'prisma/migrations/2.sql', 'x');
  commitAll(repo, 'One more migration');
  assert.equal(detect(repo).key, before);
  write(repo, 'server/billing/charge.ts', 'x');
  commitAll(repo, 'Billing');
  assert.notEqual(detect(repo).key, before);
  assert.notEqual(detect(repo, { rules: ownerRule(true) }).key, before);
});

test('every path owned but no rule asks for the owner: it applies, and a rule that does asks nothing more', (t) => {
  const repo = repoWith(t, { '.github/CODEOWNERS': '/migrations/ @acme/data\n/terraform/ @acme/ops\n', 'migrations/1.sql': 'x', 'terraform/a.tf': 'x' });
  const outcome = detect(repo, { rules: ownerRule(false) });
  assert.equal(outcome.key, 'owned, owner review off');
  assert.match(outcome.why[0], /^Every hard-to-undo path has an owner in `\.github\/CODEOWNERS`/);
  assert.match(guard.steps(outcome.fill)[2], /ticks "Require review from Code Owners" in the existing rule/);
  assert.match(guard.steps(detect(repo).fill)[2], /No rule on `main` asks for reviews yet/);
  assert.match(detect(repo, { rules: ownerRule(true) }).because, /every hard-to-undo path has an owner in `\.github\/CODEOWNERS`, and `main` requires code owner review/);
  assert.match(detect(repo, { classic: { require_code_owner_reviews: true } }).because, /requires code owner review/);
  assert.equal(detect(repo, { classic: { require_code_owner_reviews: false } }).applies, true);
});

test('paths without an owner still apply when code owner review is already required, and the step says nothing is left for the admin', (t) => {
  const repo = repoWith(t, { '.github/CODEOWNERS': '/migrations/ @acme/data\n', 'migrations/1.sql': 'x', 'terraform/a.tf': 'x' });
  const outcome = detect(repo, { rules: ownerRule(true) });
  assert.equal(outcome.key, 'unowned infrastructure');
  assert.deepEqual(patterns(outcome), ['/terraform/']);
  assert.match(guard.steps(outcome.fill)[2], /already requires code owner review/);
  assert.doesNotMatch(guard.undo(outcome.fill), /ruleset/);
});

test('fewer than 2 people who merged or reviewed does not apply, and bots do not count', (t) => {
  const repo = repoWith(t, { 'migrations/1.sql': 'x' });
  for (const pullRequests of [[], [{ number: 1, mergedAt: today, author: 'ann', mergedBy: 'ann', reviewers: ['ann'] }]]) {
    assert.match(detect(repo, { pullRequests }).because, /^fewer than 2 people merged or reviewed a pull request in the last 90 days/);
  }
  const withBot = [{ number: 1, mergedAt: today, author: 'ann', mergedBy: 'ann', reviewers: ['robot'] }];
  assert.equal(detect(repo, { pullRequests: withBot, bots: ['robot'] }).applies, false);
  assert.equal(detect(repo, { pullRequests: withBot }).applies, true);
  const old = [{ number: 1, mergedAt: new Date(Date.now() - 100 * 864e5).toISOString(), author: 'ann', mergedBy: 'ann', reviewers: ['bo'] }];
  assert.equal(detect(repo, { pullRequests: old }).applies, false);
});

test('a private repository on a plan without branch rules does not apply, and says why', (t) => {
  const repo = repoWith(t, { 'migrations/1.sql': 'x' });
  assert.match(detect(repo, { plan: 'private' }).because, /does not offer code owners or branch rules for a private repository on this plan/);
});

test('what cannot be read is unknown, never a suggestion', (t) => {
  const repo = repoWith(t, { 'migrations/1.sql': 'x' });
  assert.match(guard.detect(readFacts(repo)).unknown, /who merged or reviewed pull requests could not be read: this checkout has no origin remote/);
  assert.match(detect(repo, { plan: 'refused' }).unknown, /^the branch rules could not be read: gh could not read them: Resource not accessible/);
  // The workflow token cannot read classic branch protection, so a protected branch with no rule that asks is not a "no".
  const blind = detect(repo, { marked: true, rules: [{ type: 'deletion' }] });
  assert.equal(blind.key, 'unowned migrations, owner review unknown');
  assert.match(blind.why[1], /protected, and this tool cannot read whether that protection requires code owner review/);
  assert.match(guard.steps(blind.fill)[2], /could not read the classic branch protection on `main`.*import this ruleset/s);
  assert.equal(detect(repo, { marked: true, rules: ownerRule(true) }).key, 'unowned migrations');
  write(repo, '.github/CODEOWNERS', '*  @acme/all\n');
  commitAll(repo, 'Owned');
  assert.match(detect(repo, { marked: true }).unknown, /cannot read the classic branch protection.*Administration permission/);
  assert.equal(detect(repo, { marked: false }).key, 'owned, owner review off');
});

test('the pull request template: kept and added to, or already asking, or created', (t) => {
  const repo = repoWith(t, { 'migrations/1.sql': 'x', '.github/PULL_REQUEST_TEMPLATE.md': '## What\n' });
  assert.match(guard.steps(detect(repo).fill)[3], /^Add to `\.github\/PULL_REQUEST_TEMPLATE\.md`, after the lines it has and without changing them:\n\s+```md\n\s+- \[ \] Is this a one-way or two-way door\?\n\s+- \[ \] How do we undo it\?/);
  write(repo, '.github/PULL_REQUEST_TEMPLATE.md', '- [ ] One-way or two-way door?\n');
  commitAll(repo, 'The question is there');
  assert.match(guard.steps(detect(repo).fill)[3], /already asks about one-way and two-way doors, so leave it alone/);
});

test('an existing CODEOWNERS file in another place is named, and text from the repository stays inside its code span', (t) => {
  const repo = repoWith(t, { 'CODEOWNERS': '*.md @acme/docs\n', 'docs/CODEOWNERS': '*.ts @acme/ts\n', 'ops/`x`/terraform/a.tf': 'x' });
  const outcome = detect(repo);
  const steps = guard.steps(outcome.fill);
  assert.match(steps[1], /^Edit `CODEOWNERS`, which is the file GitHub uses\. `docs\/CODEOWNERS` will be ignored/);
  assert.match(steps[0], /`\/ops\/`x`\/terraform\/`/);
});

test('suggest prints the whole playbook, and nothing is changed', (t) => {
  const repo = repoWith(t, { 'migrations/1.sql': 'x' });
  const result = suggest(repo, { all: true, github: github() });
  const text = formatSuggestion({ ...result, suggestion: result.results.find(({ name }) => name === 'guard-one-way-doors') });
  assert.match(text, /^# Send hard-to-undo changes to a named person\n/);
  assert.deepEqual(text.split('\n').filter((line) => /^## /.test(line)), ['## Why it applies here', '## Steps for your coding agent', '## How to prove it works', '## How to undo it', '## Cost and risk']);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});
