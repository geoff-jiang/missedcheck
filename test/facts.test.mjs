import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { firstMissing, isOwn, readFacts } from '../src/facts.mjs';
import { block, code, plain, shell } from '../src/markdown.mjs';
import { commitAll, fakeGitHub, fixture, git, pullRequestJobs, write, writeWorkflow } from './helpers.mjs';

const daysAgo = (days) => new Date(Date.now() - days * 864e5).toISOString();

test('the manifest, scripts and manager come from the revision, and each is read once', (t) => {
  const repo = fixture(t);
  const facts = readFacts(repo);
  assert.equal(facts.manifest.name, 'verification-fixture');
  assert.deepEqual(Object.keys(facts.scripts), ['test']);
  assert.equal(facts.manager, 'npm');
  assert.equal(facts.manifest, facts.manifest);
  assert.equal(facts.workflows, facts.workflows);
  assert.equal(facts.source.revision, git(repo, 'rev-parse', 'HEAD'));
});

test('a fact that cannot be read is { missing }, and the rest still work', (t) => {
  const repo = fixture(t);
  git(repo, 'rm', '-q', 'package.json');
  commitAll(repo, 'No manifest');
  const facts = readFacts(repo);
  assert.deepEqual(facts.manifest, { missing: 'no package.json at the root of this revision' });
  assert.deepEqual(facts.scripts, facts.manifest);
  assert.deepEqual(facts.packages, facts.manifest);
  assert.equal(facts.workflows.length, 2);
  assert.match(facts.required().missing, /no origin remote/);
  assert.equal(facts.pullRequests().missing, facts.required().missing);
  assert.equal(firstMissing(facts.workflows, facts.manifest), facts.manifest.missing);
  assert.equal(firstMissing(facts.workflows), undefined);
});

test('workflows list their jobs, what each runs, and whether they run on pull requests', (t) => {
  const repo = fixture(t);
  writeWorkflow(repo, 'ci.yml', pullRequestJobs({ test: 'npm ci && npm test -- --run', types: 'npx tsc --noEmit', lint: 'pnpm exec eslint .', build: 'npm run build', setup: 'npm install vitest' }, { on: { pull_request: { paths: ['src/**'] } } }));
  commitAll(repo, 'Workflows');
  const { workflows } = readFacts(repo);
  const ci = workflows.find(({ path }) => path.endsWith('/ci.yml'));
  assert.equal(ci.onPullRequest, true);
  assert.equal(ci.filtered, true);
  assert.deepEqual(ci.jobs.map(({ id, runs }) => [id, runs]), [['test', ['tests']], ['types', ['types']], ['lint', ['lint']], ['build', []], ['setup', []]]);
  assert.equal(ci.value.name, 'ci.yml');
  assert.equal(workflows.find(({ path }) => path.endsWith('/check.yml')).onPullRequest, false);
});

test('a script a job calls counts for what it runs', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { check: 'npm run lint && npm run typecheck', lint: 'eslint .', typecheck: 'tsc', 'test:unit': 'vitest run' } }));
  writeWorkflow(repo, 'ci.yml', pullRequestJobs({ a: 'npm run check', b: 'npm run test:unit' }));
  commitAll(repo, 'Scripts');
  const jobs = readFacts(repo).workflows.find(({ path }) => path.endsWith('/ci.yml')).jobs;
  assert.deepEqual(jobs.map(({ runs }) => runs.sort()), [['lint', 'types'], ['tests']]);
});

test('packages list every workspace, root first, and leave out examples and unlisted folders', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'root', workspaces: ['apps/*', 'libs/**'] }));
  write(repo, 'apps/web/package.json', '{"name":"web","scripts":{"test":"vitest"}}');
  write(repo, 'libs/a/b/package.json', '{"name":"b"}');
  write(repo, 'apps/broken/package.json', '{');
  write(repo, 'examples/demo/package.json', '{"name":"demo"}');
  write(repo, 'tools/package.json', '{"name":"tools"}');
  commitAll(repo, 'Workspaces');
  const { packages } = readFacts(repo);
  assert.deepEqual(packages.map(({ dir }) => dir), ['.', 'apps/broken', 'apps/web', 'libs/a/b']);
  assert.deepEqual(packages.find(({ dir }) => dir === 'apps/web').manifest.scripts, { test: 'vitest' });
  assert.deepEqual(packages.find(({ dir }) => dir === 'apps/broken').manifest, { missing: '`apps/broken/package.json` could not be parsed' });

  write(repo, 'package.json', JSON.stringify({ name: 'root' }));
  write(repo, 'pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n  - '!apps/broken'\n");
  commitAll(repo, 'pnpm');
  assert.deepEqual(readFacts(repo).packages.map(({ dir }) => dir), ['.', 'apps/web']);
});

test('grep finds lines in the revision with one process, and leaves out vendored files', (t) => {
  const repo = fixture(t);
  write(repo, 'src/a.ts', 'one\nTODO: a\n');
  write(repo, 'vendor/b.ts', 'TODO: b\n');
  write(repo, 'docs/c file.md', 'x\nx\nTODO: c: d\n');
  commitAll(repo, 'Files');
  write(repo, 'src/a.ts', 'uncommitted TODO\n');
  const { source } = readFacts(repo);
  assert.deepEqual(source.grep('TODO'), [{ path: 'docs/c file.md', line: 3, text: 'TODO: c: d' }, { path: 'src/a.ts', line: 2, text: 'TODO: a' }]);
  assert.deepEqual(source.grep('TODO', 'src'), [{ path: 'src/a.ts', line: 2, text: 'TODO: a' }]);
  assert.equal(source.grep('\\bTODO\\b').length, 2);
  assert.deepEqual(source.grep('nothing like this'), []);
  assert.deepEqual([...source.readAll(['src/a.ts', 'missing.txt', 'docs/c file.md']).keys()], ['src/a.ts', 'docs/c file.md']);
});

test('commits are the first parent in the last 90 days, without bots and vendored files', (t) => {
  const repo = fixture(t);
  write(repo, 'old.txt', 'old\n');
  commitAll(repo, 'Too old', daysAgo(120));
  write(repo, 'src/a.ts', 'a\nb\n');
  write(repo, 'vendor/x.js', 'x\n');
  write(repo, 'yarn.lock', 'x\n');
  commitAll(repo, 'Add a', daysAgo(10));
  write(repo, 'src/bot.ts', 'bot\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=dependabot[bot]', '-c', 'user.email=49699333+dependabot[bot]@users.noreply.github.com', 'commit', '-qm', 'Bump');
  git(repo, 'switch', '-qc', 'side');
  write(repo, 'side.ts', 's\n');
  commitAll(repo, 'On a side branch', daysAgo(5));
  git(repo, 'switch', '-q', '-');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
  const commits = readFacts(repo).commits();
  assert.deepEqual(commits.map(({ subject }) => subject), ['Merge side', 'Add a']);
  assert.deepEqual(commits[0].files, [{ path: 'side.ts', added: 1, deleted: 0 }]);
  assert.deepEqual(commits[1].files, [{ path: 'src/a.ts', added: 2, deleted: 0 }]);
  assert.equal(commits[1].author, 'fixture@example.invalid');
  assert.match(commits[1].sha, /^[0-9a-f]{40}$/);
});

test('a shallow clone has no commit facts, because its history is incomplete', (t) => {
  const repo = fixture(t);
  commitAll(repo, 'Second');
  const clone = `${repo}-clone`;
  git(repo, 'clone', '-q', '--depth', '1', `file://${repo}`, clone);
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  assert.match(readFacts(clone).commits().missing, /shallow clone/);
});

test('recent pull requests are the newest 60 without bots, with every file marked when there are too many', (t) => {
  const repo = fixture(t);
  const human = (number, days) => ({ number, mergedAt: daysAgo(days), author: 'dev', files: [{ path: 'src/a.ts', additions: 1, deletions: 0 }, { path: 'vendor/x.js', additions: 1, deletions: 0 }] });
  const pullRequests = [
    ...Array.from({ length: 70 }, (_, index) => human(index + 1, 1 + index * 0.5)),
    { number: 200, mergedAt: daysAgo(0.1), author: 'renovate', bot: true },
    { number: 201, mergedAt: daysAgo(0.2), author: 'x[bot]' },
    human(300, 120),
    { ...human(400, 2), filesTotal: 250, mergedBy: 'lead', reviewers: ['a', 'b'], checks: 'FAILURE' },
  ];
  const github = fakeGitHub({ pullRequests });
  const found = readFacts(repo, { github }).pullRequests();
  assert.equal(found.length, 60);
  assert.ok(!found.some(({ number }) => [200, 201, 300].includes(number)));
  assert.ok(found.every(({ mergedAt }, index) => index === 0 || mergedAt <= found[index - 1].mergedAt));
  assert.deepEqual(found[0].files, [{ path: 'src/a.ts', additions: 1, deletions: 0 }]);
  const big = found.find(({ number }) => number === 400);
  assert.deepEqual([big.truncated, big.filesTotal, big.mergedBy, big.reviewers, big.checks], [true, 250, 'lead', ['a', 'b'], 'FAILURE']);
  assert.equal(found.find(({ number }) => number === 1).truncated, false);
  assert.deepEqual(github.requests.filter((request) => request.startsWith('graphql')), ['graphql after=', 'graphql after=50']);
});

test('an old pull request that got a comment after it merged does not push a newer one out', (t) => {
  const repo = fixture(t);
  const recent = Array.from({ length: 60 }, (_, index) => ({ number: index + 1, mergedAt: daysAgo(1 + index / 3), author: 'dev' }));
  const commented = Array.from({ length: 10 }, (_, index) => ({ number: 100 + index, mergedAt: daysAgo(80 + index), updatedAt: daysAgo(0.01), author: 'dev' }));
  const github = fakeGitHub({ pullRequests: [...recent, ...commented] });
  assert.deepEqual(readFacts(repo, { github }).pullRequests().map(({ number }) => number), recent.map(({ number }) => number));
  assert.equal(github.requests.filter((request) => request.startsWith('graphql')).length, 2);
});

test('a repository with few recent pull requests stops at 90 days and does not page on', (t) => {
  const repo = fixture(t);
  const github = fakeGitHub({ pullRequests: [{ number: 1, mergedAt: daysAgo(5), author: 'dev' }, { number: 2, mergedAt: daysAgo(95), author: 'dev' }] });
  assert.deepEqual(readFacts(repo, { github }).pullRequests().map(({ number }) => number), [1]);
  assert.equal(github.requests.filter((request) => request.startsWith('graphql')).length, 1);
});

test('required checks read both classic protection and rulesets, once', (t) => {
  const repo = fixture(t);
  const github = fakeGitHub({ branch: 'trunk', required: { classic: ['a', 'b'], rules: ['b', 'c'] } });
  const facts = readFacts(repo, { github });
  assert.deepEqual(facts.required(), { branch: 'trunk', names: ['a', 'b', 'c'] });
  facts.required();
  assert.equal(github.requests.length, 3);
  assert.deepEqual(readFacts(repo, { github: fakeGitHub({ required: 'not offered' }) }).required(), { unavailable: true, branch: 'main' });
  assert.match(readFacts(repo, { github: fakeGitHub({ required: 'refused' }) }).required().missing, /HTTP 403/);
});

test('files that are not the team\'s own work are recognised', () => {
  for (const path of ['node_modules/a/index.js', 'apps/web/vendor/x.js', 'src/__generated__/types.ts', 'src/api.generated.ts', 'dist/a.js', 'examples/app/a.ts', 'test/fixtures/a.json', 'templates/x.ts', 'package-lock.json', 'apps/web/pnpm-lock.yaml', 'public/app.min.js']) {
    assert.equal(isOwn(path), false, path);
  }
  for (const path of ['src/a.ts', 'src/example.ts', 'test/a.test.ts', 'src/distance.ts', '.github/workflows/ci.yml']) assert.equal(isOwn(path), true, path);
});

test('text from outside is kept in its line, its code span and its block', () => {
  assert.equal(plain('a *b* [c](d) `e`\n<f> | g'), 'a \\*b\\* \\[c\\](d) \\`e\\` \\<f\\> \\| g');
  assert.equal(code('a'), '`a`');
  assert.equal(code('a`b\nc'), '``a`b c``');
  assert.equal(code('`a`'), '`` `a` ``');
  assert.equal(block('x ```` y', 'json'), '`````json\nx ```` y\n`````');
});

test('a workspace of 300 packages is read with a few Git processes, not one per file', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'big', workspaces: ['packages/*'] }));
  for (let index = 0; index < 300; index += 1) {
    write(repo, `packages/p${index}/package.json`, JSON.stringify({ name: `p${index}`, scripts: { test: 'vitest' } }));
    for (let file = 0; file < 2; file += 1) write(repo, `packages/p${index}/src/f${file}.ts`, `export const a${file} = ${index};\n`);
  }
  commitAll(repo, 'Many files');
  const trace = join(repo, '.git', 'trace');
  process.env.GIT_TRACE = trace;
  t.after(() => delete process.env.GIT_TRACE);
  const facts = readFacts(repo);
  assert.equal(facts.packages.length, 301);
  assert.equal(facts.source.grep('export const a1').length, 300);
  assert.equal(facts.commits().length, 2);
  const processes = readFileSync(trace, 'utf8').match(/trace: built-in: git/g).length;
  assert.ok(processes < 20, `${processes} Git processes`);
});

test('a path is quoted for a shell when it needs to be', () => {
  assert.equal(shell('packages/web/a-b.ts'), 'packages/web/a-b.ts');
  assert.equal(shell('app/[locale]/(shop)/page.tsx'), "'app/[locale]/(shop)/page.tsx'");
  assert.equal(shell("it's; rm -rf"), "'it'\\''s; rm -rf'");
});

test('a path that starts with a dash is not read as an option', () => {
  assert.equal(shell('-x/a.md'), './-x/a.md');
  assert.equal(shell('-x y'), "'./-x y'");
});
