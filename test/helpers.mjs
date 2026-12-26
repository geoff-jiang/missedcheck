import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';

const binary = fileURLToPath(new URL('../bin/teralyst.mjs', import.meta.url));
export const workflow = '.github/workflows/check.yml';
export const testWorkflow = `name: Check
on:
  push:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm test
`;

// Without this, a nested `node --test` skips its files and always passes.
const { NODE_TEST_CONTEXT, ...environment } = process.env;

export function run(cwd, command, args, input, extraEnvironment = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...environment, CI: 'true', ...extraEnvironment },
    input,
  });
  if (result.error) throw result.error;
  return result;
}

export function git(repo, ...args) {
  const result = run(repo, 'git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args]);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function write(repo, path, text) {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

export function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), 'teralyst-fixture-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  // Git tidies up in the background after a commit, which can write into the folder while it is being deleted.
  git(repo, 'config', 'maintenance.auto', 'false');
  git(repo, 'config', 'user.name', 'Verification Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  write(repo, 'AGENTS.md', '# Instructions\n\nRun npm test before you finish.\n');
  write(repo, 'package.json', JSON.stringify({
    name: 'verification-fixture',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --experimental-strip-types --test total.test.mjs' },
  }));
  write(repo, 'package-lock.json', JSON.stringify({
    name: 'verification-fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: { '': { name: 'verification-fixture', version: '1.0.0' } },
  }));
  write(repo, 'tsconfig.json', '{}\n');
  write(repo, 'total.ts', 'export const total = (a: number, b: number) => a + b;\n');
  write(repo, 'total.test.mjs', `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { total } from './total.ts';
test('adds the two amounts', () => assert.equal(total(2, 3), 5));
`);
  write(repo, workflow, testWorkflow);
  write(repo, '.github/workflows/size.yml', `name: Size
on: pull_request
jobs:
  size:
    runs-on: ubuntu-latest
    steps:
      - run: echo size
`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Fixture baseline');
  return repo;
}

export function cli(repo, ...args) {
  return run(repo, process.execPath, [binary, ...args]);
}

export function cliWith(repo, extraEnvironment, ...args) {
  return run(repo, process.execPath, [binary, ...args], undefined, extraEnvironment);
}

// Stages and commits everything, optionally at a given date.
export function commitAll(repo, message, date) {
  git(repo, 'add', '-A');
  const environmentDate = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {};
  const result = run(repo, 'git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-qm', message, '--allow-empty'], undefined, environmentDate);
  assert.equal(result.status, 0, result.stderr);
  return git(repo, 'rev-parse', 'HEAD');
}

// Writes a workflow file from a plain object.
export function writeWorkflow(repo, file, workflow) {
  write(repo, `.github/workflows/${file}`, stringify({ name: file, ...workflow }));
}

// A pull request workflow whose jobs run one command each: { test: 'npm test', lint: 'npm run lint' }.
export const pullRequestJobs = (commands, extra = {}) => ({
  on: extra.on ?? 'pull_request',
  jobs: Object.fromEntries(Object.entries(commands).map(([id, command]) => [id, { 'runs-on': 'ubuntu-latest', steps: [{ run: command }], ...extra[id] }])),
});

// A repo that tests on pull requests, with `pullRequestJobs` in .github/workflows/ci.yml in place of the push-only check workflow.
export function pullRequestFixture(t, commands = { test: 'npm test' }, extra) {
  const repo = fixture(t);
  git(repo, 'rm', '-q', workflow);
  writeWorkflow(repo, 'ci.yml', pullRequestJobs(commands, extra));
  commitAll(repo, 'Test pull requests');
  return repo;
}

const denied = (message) => new Error(`gh could not read them: ${message}`);
const notOffered = 'Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)';

// Answers the way GitHub does, for facts({ github }). Every call is kept in `requests`.
// required: { classic: ['name'], rules: ['name'], from: { ruleset_id, ruleset_source, ruleset_source_type } }, or 'refused', or 'not offered' (private repository, free plan).
// pullRequests: [{ number, mergedAt, author, files: [{ path, additions, deletions }], filesTotal, createdAt, reviewNodes: [{ state, submittedAt, author }], outside: ['a check from outside GitHub Actions'], ... }]
// issues: [{ playbook, key, state: 'open' | 'closed', reason: 'completed' | 'not_planned' }], the ones Teralyst opened. artifacts: [{ name, expired, size_in_bytes, expires_at }].
// rulesets: [{ id, name }], and label: whether the `teralyst` label exists. run: the conclusion of every Actions run, or null when there is none.
export function fakeGitHub({ branch = 'main', required = {}, pullRequests = [], issues = [], artifacts = [], rulesets = [], label = false, run = 'failure' } = {}) {
  const requests = [];
  const node = (pr) => ({
    title: 'A change', body: '', updatedAt: pr.mergedAt, ...pr,
    author: { login: pr.author ?? 'someone', __typename: pr.bot ? 'Bot' : 'User' }, mergedBy: { login: pr.mergedBy ?? 'maintainer' },
    reviews: { nodes: pr.reviewNodes ?? (pr.reviewers ?? []).map((login) => ({ author: { login } })) },
    commits: { nodes: [{ commit: { statusCheckRollup: pr.checks ? { state: pr.checks, contexts: { nodes: (pr.outside ?? []).map((context) => ({ context })) } } : null } }] },
    files: { totalCount: pr.filesTotal ?? (pr.files ?? []).length, nodes: pr.files ?? [] },
  });
  return {
    owner: 'acme',
    name: 'widgets',
    requests,
    rest(path) {
      requests.push(path);
      if (path === 'repos/acme/widgets') return { default_branch: branch, private: required === 'not offered' };
      if (path.startsWith('repos/acme/widgets/issues?labels=teralyst')) {
        if (!path.endsWith('page=1')) return [];
        return issues.map(({ playbook, key, state = 'open', reason }, index) => ({
          number: index + 1, html_url: `https://github.com/acme/widgets/issues/${index + 1}`, state, state_reason: reason ?? null, labels: [{ name: 'teralyst' }],
          body: `<!-- teralyst ${JSON.stringify({ playbook, key })} -->`,
        }));
      }
      if (run && /^repos\/acme\/widgets\/actions\/runs\/\d+$/.test(path)) return { conclusion: run };
      if (path.startsWith('repos/acme/widgets/actions/artifacts?name=')) return { artifacts: artifacts.filter(({ name }) => name === decodeURIComponent(/name=([^&]*)/.exec(path)[1])) };
      if (required === 'refused') throw denied('Resource not accessible (HTTP 403)');
      if (path.startsWith('repos/acme/widgets/rulesets?')) return rulesets;
      if (path === 'repos/acme/widgets/labels/teralyst') {
        if (label) return { name: 'teralyst' };
        throw denied('Not Found (HTTP 404)');
      }
      if (path === `repos/acme/widgets/branches/${branch}`) return { name: branch, protection: { enabled: Boolean(required.classic), required_status_checks: { contexts: required.classic ?? [] } } };
      if (required === 'not offered') throw denied(notOffered);
      if (path === `repos/acme/widgets/rules/branches/${branch}`) {
        return [{ type: 'deletion' }, ...(required.rules ? [{ type: 'required_status_checks', parameters: { required_status_checks: required.rules.map((context) => ({ context })) }, ruleset_id: 99, ruleset_source: 'acme/widgets', ruleset_source_type: 'Repository', ...required.from }] : [])];
      }
      throw denied(`Not Found (HTTP 404) for ${path}`);
    },
    graphql(query, { after } = {}) {
      requests.push(`graphql after=${after ?? ''}`);
      const ordered = pullRequests.map(node).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const start = Number(after ?? 0);
      const nodes = ordered.slice(start, start + 50);
      return { pullRequests: { nodes, pageInfo: { hasNextPage: start + 50 < ordered.length, endCursor: String(start + 50) } } };
    },
  };
}

export const sha = (digit) => digit.repeat(40);
const hours = (n) => new Date(Date.UTC(2026, 0, 1, n)).toISOString();

// A changed file as GitHub lists it for a pull request.
export const changedFile = (filename, lines = 1, extra = {}) => ({
  filename, status: 'modified', additions: lines, deletions: 0, changes: lines, patch: `@@ -1 +1,${lines + 1} @@\n${'+x\n'.repeat(lines)}`, ...extra,
});

// A review by `login`. `at` is the hour it was submitted, which decides which of a person's reviews is the latest.
export const review = (login, state = 'APPROVED', { at = 1, id = at, commit = sha('1'), type = 'User' } = {}) => ({
  id, state, commit_id: commit, submitted_at: hours(at), user: { login, type },
});

export const proofArtifact = (area, extra = {}) => ({
  name: `teralyst-proof-${area.replaceAll('/', '-')}`, expired: false, size_in_bytes: 900, expires_at: '2099-01-01T00:00:00Z', workflow_run: { head_sha: sha('1') }, ...extra,
});

export const rulesText = (rules) => JSON.stringify(rules);

// Answers the way GitHub does for a repository, acme/widgets, and its pull requests. Every call is kept in `requests`, and every status posted in `statuses`.
//   rules: the text of teralyst.json on the default branch, or null when there is none. access: { login: 'write' } for the people a review can name.
//   artifacts, fail ('reviews', 'people', 'artifacts', 'rules', 'statuses' or 'pull 7'), required: names of required checks, mergeQueue, plan: 'free' for a private repository without rules.
//   pulls: each { number, files, reviews, commits, author, head, base, headRepo, title, state, merged, changedFiles, commitCount, moved, peopleHead }.
//   moved: the head is another commit when the pull request is read the second time.
export function fakeRepository({
  rules = null, access = {}, artifacts = [], fail = [], branch = 'main', required = [], mergeQueue = false, plan, pulls = [],
} = {}) {
  const requests = [];
  const statuses = [];
  const refused = (what) => new Error(`gh could not read them: ${what} (HTTP 403)`);
  const page = (items, path) => {
    const number = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
    return items.slice((number - 1) * 100, number * 100);
  };
  const all = pulls.map((options) => ({
    number: 7, files: [], reviews: [], commits: [{ authors: ['alice'], committer: 'alice' }], author: 'alice', head: sha('1'), base: branch, headRepo: 1, title: 'A change', state: 'open', merged: false, reads: 0, ...options,
  }));
  const json = (pull) => ({
    number: pull.number, title: pull.title, state: pull.state, merged: pull.merged, user: { login: pull.author }, base: { ref: pull.base }, head: { sha: pull.head, repo: pull.headRepo ? { id: pull.headRepo } : null },
    changed_files: pull.changedFiles ?? pull.files.length, commits: pull.commitCount ?? pull.commits.length,
  });
  const repo = 'repos/acme/widgets';
  return {
    owner: 'acme',
    name: 'widgets',
    requests,
    statuses,
    rest(path, ...extra) {
      requests.push(path);
      const [route, query = ''] = path.split('?');
      if (extra[0] === '--method') {
        if (fail.includes('statuses')) throw refused('Resource not accessible');
        const fields = Object.fromEntries(extra.filter((_, index) => extra[index - 1] === '-f').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
        statuses.push({ sha: route.split('/').at(-1), ...fields });
        return {};
      }
      if (route === repo) return { default_branch: branch };
      if (route === `${repo}/contents/teralyst.json`) {
        if (fail.includes('rules')) throw refused('Server Error');
        if (rules === null) throw new Error('gh could not read them: Not Found (HTTP 404)');
        return { type: 'file', encoding: 'base64', content: Buffer.from(rules).toString('base64') };
      }
      if (route === `${repo}/pulls`) return page(all.filter((pull) => pull.state === 'open' && pull.base === decodeURIComponent(/base=([^&]*)/.exec(query)?.[1] ?? pull.base)).map(json), path);
      const found = /^repos\/acme\/widgets\/pulls\/(\d+)(\/.*)?$/.exec(route);
      const pull = found && all.find(({ number }) => number === Number(found[1]));
      if (found && !pull) throw new Error('gh could not read them: Not Found (HTTP 404)');
      if (pull && !found[2]) {
        if (fail.includes(`pull ${pull.number}`) && pull.reads > 0) throw refused('Resource not accessible');
        pull.reads += 1;
        return { ...json(pull), head: { ...json(pull).head, sha: pull.moved && pull.reads > 1 ? sha('2') : pull.head } };
      }
      if (pull && found[2] === '/files') return page(pull.files, path);
      if (pull && found[2] === '/reviews') {
        if (fail.includes('reviews')) throw refused('Resource not accessible');
        return page(pull.reviews, path);
      }
      if (route === `${repo}/actions/artifacts`) {
        if (fail.includes('artifacts')) throw refused('Resource not accessible');
        const named = artifacts.filter(({ name }) => name === decodeURIComponent(/name=([^&]*)/.exec(query)[1]));
        return { total_count: named.length, artifacts: page(named, path) };
      }
      if (route === `${repo}/branches/${branch}`) return { name: branch, protection: { enabled: required.length > 0, required_status_checks: { contexts: required } } };
      if (route === `${repo}/rules/branches/${branch}`) {
        if (plan === 'free') throw new Error('gh could not read them: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)');
        return [...(mergeQueue ? [{ type: 'merge_queue' }] : []), ...(required.length ? [{ type: 'required_status_checks', parameters: { required_status_checks: required.map((context) => ({ context })) } }] : [])];
      }
      const who = /^repos\/acme\/widgets\/collaborators\/([^/]+)\/permission$/.exec(route)?.[1];
      if (who) {
        if (!(decodeURIComponent(who) in access)) throw refused('Must have push access to view collaborator permission.');
        return { permission: access[decodeURIComponent(who)] };
      }
      throw new Error(`gh could not read them: Not Found (HTTP 404) for ${path}`);
    },
    graphql(query, { after } = {}) {
      requests.push(`graphql after=${after ?? ''}`);
      if (fail.includes('people')) throw refused('Resource not accessible');
      const pull = all.find(({ number }) => number === Number(/pullRequest\(number: (\d+)\)/.exec(query)[1]));
      const start = Number(after ?? 0);
      const login = (who) => (who ? { user: { login: who } } : { user: null });
      return {
        pullRequest: {
          headRefOid: pull.peopleHead ?? pull.head,
          commits: {
            pageInfo: { hasNextPage: start + 50 < pull.commits.length, endCursor: String(start + 50) },
            nodes: pull.commits.slice(start, start + 50).map(({ authors, committer }) => ({ commit: { authors: { pageInfo: { hasNextPage: false }, nodes: authors.map(login) }, committer: login(committer) } })),
          },
        },
      };
    },
  };
}

// One pull request, number 7, with the repository options and the pull request options in one object.
export function fakePullRequest({ rules, access, artifacts, fail, branch, required, mergeQueue, plan, ...pull } = {}) {
  return fakeRepository({ rules, access, artifacts, fail, branch, required, mergeQueue, plan, pulls: [pull] });
}

// Puts a `gh` on the PATH that answers from fakeGitHub(options), so the command line can be run without the network.
// Returns the environment to pass to cliWith. The repo needs an origin remote on github.com.
// `make` names another stand-in from this file, such as fakePullRequest.
export function fakeGh(t, options, make = 'fakeGitHub') {
  const directory = mkdtempSync(join(tmpdir(), 'teralyst-gh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'answers.json'), JSON.stringify(options));
  writeFileSync(join(directory, 'shim.mjs'), `import { readFileSync } from 'node:fs';
import { ${make} as fake } from ${JSON.stringify(import.meta.url)};
const github = fake(JSON.parse(readFileSync(${JSON.stringify(join(directory, 'answers.json'))}, 'utf8')));
const [, ...args] = process.argv.slice(2);
try {
  if (args[0] === 'graphql') {
    const variables = Object.fromEntries(args.filter((_, index) => args[index - 1] === '-f').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
    process.stdout.write(JSON.stringify({ data: { repository: github.graphql(variables.query, variables) } }));
  } else process.stdout.write(JSON.stringify(github.rest(...args)));
} catch (error) {
  process.stderr.write(error.message.replace(/^gh could not read them: /, '') + '\\n');
  process.exit(1);
}
`);
  writeFileSync(join(directory, 'gh'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(directory, 'shim.mjs'))} "$@"\n`, { mode: 0o755 });
  return { PATH: `${directory}:${process.env.PATH}` };
}

export function addOrigin(repo) {
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
}

// Days are counted back from one moment, so that "13 days" and "15 days" are exact.
export const base = Math.floor(Date.now() / 1000) * 1000;
export const at = (days) => new Date(base - days * 864e5).toISOString();

// A change merged by squashing: one commit with the pull request number in its title.
export function squash(repo, title, files, days) {
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  return commitAll(repo, title, at(days));
}

// A pull request merged with a merge commit, as GitHub makes it: the branch commits are older, and the title is in the message.
export function mergeBranch(repo, number, title, commits, days) {
  const main = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(repo, 'checkout', '-q', '-b', `pr-${number}`);
  commits.forEach(({ files, message = `Work on #${number}` }, index) => squash(repo, message, files, days + commits.length - index));
  git(repo, 'checkout', '-q', main);
  const merged = run(repo, 'git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '-q', '-m', `Merge pull request #${number} from acme/pr-${number}`, '-m', title, `pr-${number}`], undefined, { GIT_AUTHOR_DATE: at(days), GIT_COMMITTER_DATE: at(days) });
  assert.equal(merged.status, 0, merged.stderr);
}
