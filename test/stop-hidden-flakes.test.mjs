import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFacts } from '../src/facts.mjs';
import { rerunLimits } from '../src/github.mjs';
import playbook from '../src/playbooks/stop-hidden-flakes.mjs';
import { formatSuggestion, suggest } from '../src/suggest.mjs';
import { commitAll, git, pullRequestFixture, run, write, writeWorkflow } from './helpers.mjs';

const report = fileURLToPath(new URL('../examples/flaky-report.mjs', import.meta.url));
const ci = '.github/workflows/ci.yml';

// Answers the way GitHub does for workflow runs. `runs` lists runs after the 50 plain ones; `attempts` gives the conclusion of an earlier attempt: { id: { 1: 'failure' } }.
function runsOf({ runs = [], plain = 50, attempts = {} } = {}) {
  const requests = [];
  const all = [...Array.from({ length: plain }, (_, index) => ({ id: 1000 + index, run_attempt: 1, conclusion: 'success', path: ci })), ...runs]
    .map((item) => ({ path: ci, run_attempt: 1, conclusion: 'success', html_url: `https://github.com/acme/widgets/actions/runs/${item.id}`, ...item }));
  return {
    owner: 'acme',
    name: 'widgets',
    requests,
    rest(path) {
      requests.push(path);
      const [, id, attempt] = /\/runs\/(\d+)\/attempts\/(\d+)$/.exec(path) ?? [];
      if (id) return { conclusion: attempts[id]?.[attempt] ?? 'success' };
      const [, file, page] = /\/workflows\/([^/]+)\/runs\?.*&page=(\d+)$/.exec(path);
      assert.match(path, /event=pull_request&created=%3E%3D\d{4}-\d\d-\d\dT[\d:]+Z&per_page=100/);
      const own = all.filter((run) => run.path.endsWith(`/${file}`));
      return { total_count: own.length, workflow_runs: own.slice((page - 1) * 100, page * 100) };
    },
  };
}

const detect = (repo, options) => playbook.detect(readFacts(repo, { github: runsOf(options) }));
// `count` runs that turned green on attempt 2 after attempt 1 failed.
const flakes = (count) => ({ runs: Array.from({ length: count }, (_, index) => ({ id: index + 1, run_attempt: 2 })), attempts: Object.fromEntries(Array.from({ length: count }, (_, index) => [index + 1, { 1: 'failure' }])) });

function playwrightRepo(t, { config = 'retries: process.env.CI ? 2 : 0,', command = 'npx playwright test', extra } = {}) {
  const repo = pullRequestFixture(t, { e2e: command }, extra);
  write(repo, 'playwright.config.ts', `import { defineConfig } from '@playwright/test';\nexport default defineConfig({\n  testDir: './e2e',\n  ${config}\n});\n`);
  commitAll(repo, 'Playwright');
  return repo;
}

test('a config that retries on CI applies, and the steps name its file, line and job', (t) => {
  const repo = playwrightRepo(t);
  const outcome = detect(repo);
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'playwright-retries');
  assert.match(outcome.why[0], /`playwright\.config\.ts:4` has `retries: process\.env\.CI \? 2 : 0`/);
  const steps = playbook.steps(outcome.fill).join('\n');
  assert.match(steps, /job `e2e` in `\.github\/workflows\/ci\.yml`/);
  assert.match(steps, /failOnFlakyTests: !!process\.env\.CI/);
  assert.match(steps, /npx playwright test <file> --config=playwright\.config\.ts --repeat-each=30 --retries=0/);
  assert.match(steps, /raw\.githubusercontent\.com\/geoff-jiang\/teralyst\/main\/examples\/flaky-report\.mjs/);
  assert.match(playbook.proof(outcome.fill), /Add `e2e\/flaky-proof\.spec\.ts`[\s\S]*lists `flaky-proof\.spec\.ts > flaky proof`/);
  assert.doesNotMatch(steps, /stops the run after the first failure/);
  write(repo, 'playwright.config.ts', 'export default { retries: 2, maxFailures: process.env.CI ? 1 : undefined };\n');
  commitAll(repo, 'Stop on the first failure');
  assert.match(playbook.steps(detect(repo).fill).join('\n'), /stops the run after the first failure when `CI` is set, so do not set `CI` for this command/);
});

test('retries are read as text: the value on CI decides, and comments do not count', (t) => {
  const cases = [
    ['retries: 1,', true], ['retries: 0,', false], ['retries: process.env.CI ? 0 : 2,', false], ['retries: !process.env.CI ? 0 : 3,', true],
    ['retries: process.env.CI ? 2 : undefined,', true], ['retries: !!process.env.CI ? 1 : 0,', true], ['// retries: 2,', false], ['/* retries: 2, */', false],
    ['retries: process.env.RETRIES ? 2 : 0,', 'unknown'], ['retries: Number(process.env.RETRIES),', 'unknown'], ['retries: isFlaky ? 2 : 3,', true], ['', false],
  ];
  for (const [config, expected] of cases) {
    const repo = playwrightRepo(t, { config });
    const outcome = detect(repo);
    assert.equal(outcome.unknown ? 'unknown' : outcome.applies, expected, config);
  }
});

test('a config that takes its retries from another file is unknown, not zero', (t) => {
  const repo = playwrightRepo(t, { config: '' });
  write(repo, 'playwright.config.ts', "import base from './playwright.base.config';\nexport default { ...base };\n");
  commitAll(repo, 'Inherit');
  assert.match(detect(repo).unknown, /`playwright\.config\.ts` sets retries in a way only running it can tell/);
});

test('only configs that a pull request job runs count', (t) => {
  const repo = playwrightRepo(t, { config: 'retries: 0,' });
  write(repo, 'playwright.nightly.config.ts', 'export default { retries: 3 };\n');
  commitAll(repo, 'Nightly config');
  assert.equal(detect(repo).applies, false);
  writeWorkflow(repo, 'nightly.yml', { on: 'schedule', jobs: { e2e: { steps: [{ run: 'npx playwright test -c playwright.nightly.config.ts' }] } } });
  commitAll(repo, 'Nightly');
  assert.equal(detect(repo).applies, false);
  writeWorkflow(repo, 'ci.yml', { on: 'pull_request', jobs: { e2e: { steps: [{ run: 'npx playwright test -c playwright.nightly.config.ts' }] } } });
  commitAll(repo, 'Run it on pull requests');
  assert.match(detect(repo).why[0], /`playwright\.nightly\.config\.ts:1`/);
});

test('a script, a workspace and a working directory lead to the config that is run', (t) => {
  const repo = pullRequestFixture(t, { e2e: 'pnpm --filter @acme/web test:e2e', other: 'pnpm --filter @acme/docs test:e2e' });
  write(repo, 'package.json', JSON.stringify({ name: 'root', scripts: { test: 'vitest run' }, workspaces: ['apps/*'] }));
  write(repo, 'apps/web/package.json', JSON.stringify({ name: '@acme/web', scripts: { 'test:e2e': 'pnpm run pw:run', 'pw:run': 'playwright test' } }));
  write(repo, 'apps/docs/package.json', JSON.stringify({ name: '@acme/docs', scripts: { 'test:e2e': 'playwright test -c e2e.config.ts' } }));
  write(repo, 'apps/web/playwright.config.ts', 'export default { retries: 2 };\n');
  write(repo, 'apps/docs/e2e.config.ts', 'export default { retries: 0 };\n');
  commitAll(repo, 'Workspaces');
  const outcome = detect(repo);
  assert.equal(outcome.fill.retrying.config, 'apps/web/playwright.config.ts');
  assert.deepEqual(outcome.fill.others, []);
  writeWorkflow(repo, 'ci.yml', { on: 'pull_request', jobs: { e2e: { defaults: { run: { 'working-directory': 'apps/web' } }, steps: [{ run: 'npx playwright test' }] } } });
  commitAll(repo, 'Working directory');
  assert.equal(detect(repo).fill.retrying.config, 'apps/web/playwright.config.ts');
});

test('a workflow that a pull request workflow calls is read, and its job and file are named', (t) => {
  const repo = playwrightRepo(t, { command: 'echo hi' });
  writeWorkflow(repo, 'ci.yml', { on: 'pull_request', jobs: { e2e: { uses: './.github/workflows/e2e.yml' } } });
  writeWorkflow(repo, 'e2e.yml', { on: { workflow_call: null }, jobs: { run: { name: 'Run E2E', steps: [{ run: 'npx playwright test' }] } } });
  commitAll(repo, 'Reusable');
  const { fill } = detect(repo);
  assert.deepEqual([fill.retrying.file, fill.retrying.job], ['.github/workflows/e2e.yml', 'Run E2E']);
});

test('a setting that fails on flaky tests, or an uploaded JSON or blob report, ends trigger 1', (t) => {
  for (const [path, text] of [['playwright.config.ts', 'export default { retries: 2, failOnFlakyTests: !!process.env.CI };\n'], ['package.json', JSON.stringify({ scripts: { test: 'playwright test --fail-on-flaky-tests' } })]]) {
    const repo = playwrightRepo(t);
    write(repo, path, text);
    commitAll(repo, 'Fail on flaky');
    assert.match(detect(repo).because, /no Playwright config that a pull request job runs retries tests without reporting them/, path);
  }
  for (const path of ['blob-report', 'results/report.json']) {
    const repo = playwrightRepo(t, { extra: { e2e: { steps: [{ run: 'npx playwright test' }, { uses: 'actions/upload-artifact@v4', with: { name: 'r', path } }] } } });
    assert.equal(detect(repo).applies, false, path);
  }
  const elsewhere = playwrightRepo(t);
  writeWorkflow(elsewhere, 'bench.yml', { on: 'pull_request', jobs: { bench: { steps: [{ run: 'npm run bench' }, { uses: 'actions/upload-artifact@v4', with: { name: 'b', path: 'bench.json' } }] } } });
  commitAll(elsewhere, 'Another job uploads JSON');
  assert.equal(detect(elsewhere).applies, true);
});

test('a workflow or script that already reports flaky tests means no suggestion, but skipping them does not', (t) => {
  const repo = playwrightRepo(t);
  writeWorkflow(repo, 'flaky-report.yml', { on: 'schedule', jobs: { report: { steps: [{ run: 'echo hi' }] } } });
  commitAll(repo, 'Report');
  assert.match(detect(repo).because, /`\.github\/workflows\/flaky-report\.yml` mentions flaky tests, so flaky tests are already reported/);
  const named = playwrightRepo(t, { extra: { e2e: { steps: [{ name: 'Summarise flaky tests', run: 'npx playwright test' }] } } });
  assert.match(detect(named).because, /already reported/);
  const script = playwrightRepo(t);
  write(script, 'package.json', JSON.stringify({ scripts: { 'report:flaky': 'node scripts/report.js' } }));
  commitAll(script, 'Script');
  assert.match(detect(script).because, /the script `report:flaky` in `package\.json` mentions flaky tests/);
  const skipping = playwrightRepo(t, { command: 'npx playwright test --grep-invert @flaky' });
  assert.equal(detect(skipping).applies, true);
});

test('fewer than 50 runs of the test workflows in 14 days is no suggestion, however many retries', (t) => {
  const repo = playwrightRepo(t);
  const github = runsOf({ plain: 49 });
  assert.match(playbook.detect(readFacts(repo, { github })).because, /^49 pull request runs of the test workflows in the last 14 days, fewer than 50$/);
  assert.equal(github.requests.length, 1);
  assert.equal(detect(repo, { plain: 50 }).applies, true);
  // Runs of workflows that run no tests do not count.
  assert.match(detect(repo, { plain: 40, runs: Array.from({ length: 20 }, (_, index) => ({ id: index + 1, path: '.github/workflows/size.yml' })) }).because, /^40 pull request runs/);
});

test('three runs that passed on a later attempt after a failure apply, for Vitest or Jest alone', (t) => {
  const repo = pullRequestFixture(t, { test: 'npx vitest run' });
  assert.equal(detect(repo, flakes(2)).applies, false);
  const outcome = detect(repo, flakes(3));
  assert.equal(outcome.key, 'green-reruns');
  assert.match(outcome.why[0], /^3 of 53 pull request runs in the last 14 days passed on a later attempt after an earlier attempt of the same run failed, for example `https:\/\/github\.com\/acme\/widgets\/actions\/runs\/1`/);
  const text = [...playbook.steps(outcome.fill), playbook.proof(outcome.fill), playbook.undo(outcome.fill)].join('\n');
  assert.match(text, /npx vitest run <file> \|\| break/);
  assert.match(text, /--reporter=json --outputFile\.json=test-results\.json/);
  assert.match(text, /GITHUB_RUN_ATTEMPT/);
  assert.doesNotMatch(text, /playwright|failOnFlakyTests/i);
  // The runner is in a package script, so the workflow does not hold the line the flags go on.
  const script = pullRequestFixture(t, { test: 'npm test' });
  write(script, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'vitest run' }, devDependencies: { vitest: '3' } }));
  commitAll(script, 'Vitest in a script');
  assert.match(playbook.steps(detect(script, flakes(3)).fill)[0], /runs `npm test`, which reaches `vitest run` in a package script/);
  const jest = pullRequestFixture(t, { test: 'npx jest' });
  assert.match(playbook.steps(detect(jest, flakes(3)).fill).join('\n'), /--json --outputFile=test-results\.json/);
});

test('a rerun counts only when it passed on a later attempt after an earlier attempt failed', (t) => {
  const repo = pullRequestFixture(t, { test: 'npx vitest run' });
  const runs = [{ id: 1, run_attempt: 2 }, { id: 2, run_attempt: 2 }, { id: 3, run_attempt: 2, conclusion: 'failure' }, { id: 4, run_attempt: 1 }, { id: 5, run_attempt: 2, path: '.github/workflows/size.yml' }, { id: 6, run_attempt: 3 }, { id: 7, run_attempt: 2 }];
  const attempts = { 1: { 1: 'cancelled' }, 2: { 1: 'success' }, 3: { 1: 'failure' }, 4: { 1: 'failure' }, 5: { 1: 'failure' }, 6: { 2: 'cancelled', 1: 'failure' }, 7: { 1: 'timed_out' } };
  assert.equal(detect(repo, { runs, attempts }).applies, false);
  attempts[1] = { 1: 'failure' };
  attempts[2] = { 1: 'failure' };
  assert.equal(detect(repo, { runs, attempts }).applies, true);
});

test('reading the runs asks GitHub for a bounded number of pages and attempts', (t) => {
  const repo = pullRequestFixture(t, { test: 'npx vitest run' });
  const many = Array.from({ length: 700 }, (_, index) => ({ id: index + 1, run_attempt: 3 }));
  const github = runsOf({ runs: many });
  assert.equal(playbook.detect(readFacts(repo, { github })).applies, false);
  assert.equal(github.requests.length, rerunLimits.pages + rerunLimits.checked * 2);
  const confirmed = runsOf({ ...flakes(8) });
  assert.equal(playbook.detect(readFacts(repo, { github: confirmed })).applies, true);
  assert.equal(confirmed.requests.length, 1 + rerunLimits.confirmed);
  assert.equal(detect(repo, flakes(8)).why[0].match(/^(\d+ or more)/)[1], '5 or more');
});

test('runs are counted over the first five workflows that run tests, and at most three pages of each are read', (t) => {
  const repo = pullRequestFixture(t, { test: 'npx vitest run' });
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) writeWorkflow(repo, `${id}.yml`, { on: 'pull_request', jobs: { test: { steps: [{ run: 'npx vitest run' }] } } });
  commitAll(repo, 'Seven workflows that test');
  const github = runsOf({ plain: 0 });
  assert.equal(playbook.detect(readFacts(repo, { github })).applies, false);
  assert.equal(github.requests.length, rerunLimits.workflows);
  const split = pullRequestFixture(t, { test: 'npx vitest run' });
  writeWorkflow(split, 'more.yml', { on: 'pull_request', jobs: { test: { steps: [{ run: 'npx jest' }] } } });
  commitAll(split, 'A second workflow that tests');
  const both = runsOf({ plain: 30, runs: Array.from({ length: 30 }, (_, index) => ({ id: index + 1, path: '.github/workflows/more.yml' })) });
  assert.equal(playbook.detect(readFacts(split, { github: both })).applies, false);
  assert.deepEqual(both.requests.map((path) => /workflows\/([^/]+)\//.exec(path)[1]), ['ci.yml', 'more.yml']);
  assert.match(playbook.detect(readFacts(split, { github: runsOf({ ...flakes(3), plain: 60 }) })).key, /green-reruns/);
});

test('the key names the evidence, and stays while only the counts change', (t) => {
  const repo = playwrightRepo(t);
  const key = (options) => detect(repo, options).key;
  assert.equal(key(), 'playwright-retries');
  assert.equal(key(flakes(1)), 'playwright-retries');
  assert.equal(key({ plain: 300 }), 'playwright-retries');
  assert.equal(key(flakes(3)), 'playwright-retries+green-reruns');
  assert.equal(key(flakes(5)), 'playwright-retries+green-reruns');
  const other = pullRequestFixture(t, { test: 'npx vitest run' });
  assert.equal(detect(other, flakes(3)).key, 'green-reruns');
  assert.equal(detect(other, flakes(4)).key, 'green-reruns');
});

test('the steps ask for a Playwright setting only where Playwright retries', (t) => {
  const both = playwrightRepo(t, { command: 'npx playwright test && npx vitest run' });
  const outcome = detect(both, flakes(3));
  assert.equal(outcome.fill.mode, 'retries');
  assert.match(playbook.steps(outcome.fill).join('\n'), /failOnFlakyTests/);
  const none = playwrightRepo(t, { config: 'retries: 0,' });
  assert.equal(detect(none).applies, false);
  const rerun = detect(none, flakes(3));
  assert.equal(rerun.fill.mode, 'reruns');
  assert.match(playbook.proof(rerun.fill), /import \{ expect, test \} from '@playwright\/test'/);
  assert.match(playbook.steps(rerun.fill).join('\n'), /PLAYWRIGHT_JSON_OUTPUT_FILE/);
  assert.doesNotMatch(playbook.steps(rerun.fill).join('\n'), /failOnFlakyTests/);
});

test('without Playwright, Vitest or Jest in a pull request job it does not apply, and what cannot be read is unknown', (t) => {
  assert.match(detect(pullRequestFixture(t, { lint: 'npm run lint' })).because, /no pull request job runs Playwright, Vitest or Jest/);
  assert.match(detect(pullRequestFixture(t, { test: 'make test' })).unknown, /script this tool cannot read/);
  assert.match(detect(pullRequestFixture(t, { test: 'echo node_modules/vitest' })).because, /no pull request job runs/);
  const bare = pullRequestFixture(t);
  git(bare, 'rm', '-q', 'package.json');
  commitAll(bare, 'No package.json');
  assert.match(detect(bare).because, /^there is no package\.json at the root/);
  const target = pullRequestFixture(t);
  writeWorkflow(target, 'ci.yml', { on: 'pull_request_target', jobs: { checks: { uses: './.github/workflows/unit.yml' } } });
  commitAll(target, 'Checks from pull_request_target');
  assert.match(detect(target).unknown, /`\.github\/workflows\/ci\.yml` runs on pull_request_target/);
  const repo = playwrightRepo(t);
  const refused = { ...runsOf(), rest: () => { throw new Error('gh could not read them: Resource not accessible (HTTP 403)'); } };
  assert.match(playbook.detect(readFacts(repo, { github: refused })).unknown, /^the recent workflow runs could not be read: gh could not read them/);
  assert.match(playbook.detect(readFacts(repo)).unknown, /no origin remote/);
  write(repo, '.github/workflows/broken.yml', 'on: [pull_request\njobs: {');
  commitAll(repo, 'Broken');
  assert.match(detect(repo).unknown, /broken\.yml`: the YAML could not be parsed/);
});

test('text from the repository stays inside its line in the printed suggestion', (t) => {
  const repo = playwrightRepo(t, { extra: { e2e: { name: 'bad`\n# Heading ```', steps: [{ run: 'npx playwright test' }] } } });
  const text = formatSuggestion(suggest(repo, { github: runsOf() }));
  assert.deepEqual(text.split('\n').filter((line) => /^#{1,3} /.test(line)), ['# Make flaky tests visible, then fix them', '## Why it applies here', '## Steps for your coding agent', '## How to prove it works', '## How to undo it', '## Cost and risk']);
});

function reportFor(t, tests, list) {
  const directory = mkdtempSync(join(tmpdir(), 'teralyst-report-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spec = (title, file, status, error) => ({ title, file, tests: [{ projectName: 'chromium', status, results: [{ retry: 0, status: 'failed', error: error && { message: error } }, { retry: 1, status: 'passed' }] }] });
  writeFileSync(join(directory, 'report.json'), JSON.stringify({ suites: [{ title: 'login.spec.ts', file: 'login.spec.ts', specs: [spec('opens', 'login.spec.ts', 'expected')], suites: [{ title: 'form', file: 'login.spec.ts', specs: tests.map(([title, status, error]) => spec(title, 'login.spec.ts', status, error)) }] }] }));
  writeFileSync(join(directory, 'list.json'), JSON.stringify(list));
  const summary = join(directory, 'summary.md');
  return { report: join(directory, 'report.json'), list: join(directory, 'list.json'), summary, run: (...args) => run(directory, process.execPath, [report, ...args], undefined, { GITHUB_STEP_SUMMARY: summary }) };
}

const soon = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

test('the report script lists flaky tests with their owner and exits 0', (t) => {
  const { report: file, list, summary, run: go } = reportFor(t, [['submits', 'flaky', '\u001b[31mTimeout | waiting\u001b[39m'], ['closes', 'unexpected'], ['clears', 'flaky']], [{ test: 'login.spec.ts > form > submits', owner: '@team', expires: soon(20) }]);
  const result = go(list, file);
  assert.equal(result.status, 0, result.stderr);
  const text = readFileSync(summary, 'utf8');
  assert.match(text, /## Flaky tests: 2/);
  assert.match(text, new RegExp(`\\| login\\.spec\\.ts > form > submits \\| chromium \\| 2 \\| @team until ${soon(20)} \\| Timeout \\\\\\| waiting \\|`));
  assert.match(text, /\| login\.spec\.ts > form > clears \| chromium \| 2 \| none \|/);
  assert.doesNotMatch(text, /closes|opens|\u001b/);
});

test('an expired, incomplete or too long quarantine entry fails the job, with or without a report', (t) => {
  const { report: file, list, run: go } = reportFor(t, [['submits', 'flaky']], [{ test: 'a', owner: '@team', expires: '2000-01-01' }, { test: 'b', expires: '2999-01-01' }, { test: 'c', owner: '@x', expires: 'soon' }, { test: 'd', owner: '@x', expires: soon(30) }, { test: 'e', owner: '@x', expires: '2099-01-01' }]);
  for (const args of [[list, file], [list]]) {
    const result = go(...args);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::Quarantine entry for a is expired/);
    assert.match(result.stdout, /::error::Quarantine entry for b is incomplete/);
    assert.match(result.stdout, /::error::Quarantine entry for c is incomplete/);
    assert.match(result.stdout, /::error::Quarantine entry for e is more than 30 days long/);
    assert.doesNotMatch(result.stdout, /entry for d/);
  }
});

test('the report script without a list, or without a readable report', (t) => {
  const { report: file, list, run: go } = reportFor(t, [['submits', 'flaky']], []);
  assert.equal(go(list, file).status, 0);
  const gone = go('missing.json', file);
  assert.equal(gone.status, 2);
  assert.match(gone.stderr, /Cannot read the quarantine list missing\.json/);
  const result = go(list, 'missing-report.json');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Cannot read the Playwright report missing-report\.json/);
});

test('the summary of a failed attempt also names a file that did not load', { skip: spawnSync('jq', ['--version']).status !== 0 }, () => {
  const text = playbook.steps({ mode: 'reruns', runner: 'vitest', exec: 'npx', uploadRef: 'actions/upload-artifact@v4', command: { file: 'ci.yml', job: 'test', step: 'npx vitest run', line: 'npx vitest run' } })[0];
  const filter = /jq -r '([^']+)'/.exec(text)[1];
  const report = { testResults: [{ name: 'a.test.ts', status: 'failed', assertionResults: [] }, { name: 'b.test.ts', status: 'failed', assertionResults: [{ status: 'failed', fullName: 'b fails' }, { status: 'passed', fullName: 'b passes' }] }, { name: 'c.test.ts', status: 'passed', assertionResults: [] }] };
  assert.equal(run('.', 'jq', ['-r', filter], JSON.stringify(report)).stdout, '- a.test.ts (did not load)\n- b fails\n');
});
