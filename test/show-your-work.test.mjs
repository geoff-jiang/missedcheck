import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readFacts } from '../src/facts.mjs';
import { choose } from '../src/suggest.mjs';
import { playbooks } from '../src/playbooks/index.mjs';
import showYourWork from '../src/playbooks/show-your-work.mjs';
import { commitAll, fakeGitHub, fixture, git, run, write, writeWorkflow } from './helpers.mjs';

const script = fileURLToPath(new URL('../examples/proof-check.mjs', import.meta.url));
const now = new Date().toISOString();
const shot = 'https://github.com/user-attachments/assets/0124b4be-1f03-490f-bd36-0f2d3c2934f7?n=';

const pull = (number, { files = ['apps/web/modules/bookings/Form.tsx'], body = '' } = {}) => ({ number, mergedAt: now, body, files: files.map((path) => ({ path, additions: 1, deletions: 0 })) });
// n pull requests that change a screen, the first `shown` of which carry a picture.
const screens = (n, shown = 0) => Array.from({ length: n }, (_, index) => pull(index + 1, { body: index < shown ? `![after](${shot}${index})` : 'Fixes a bug.' }));
const detect = (repo, pullRequests) => showYourWork.detect(readFacts(repo, { github: fakeGitHub({ pullRequests }) }));
// The same facts of one revision with other pull requests, which saves reading the repository again.
const reader = (repo) => {
  const facts = readFacts(repo);
  return (pullRequests) => showYourWork.detect(Object.create(facts, { pullRequests: { value: () => pullRequests.map((pr) => ({ title: 'A change', ...pr })) } }));
};
const applies = (outcome) => { assert.equal(outcome.applies, true, JSON.stringify(outcome)); return outcome; };

test('it is listed after one-command-setup and waits for it', () => {
  assert.deepEqual(showYourWork.after, ['one-command-setup']);
  const facts = { source: { revision: 'abcdef1234', files: [] } };
  const make = (name, after, outcome) => ({ name, title: name, cost: '', after, detect: () => outcome, steps: () => ['s'], proof: () => 'p', undo: () => 'u' });
  const wait = choose(facts, [make('show-your-work', ['one-command-setup'], { applies: true, why: ['w'], key: 'k', fill: {} }), make('one-command-setup', [], { applies: true, why: ['w'], key: 'k', fill: {} })], false);
  assert.equal(wait.suggestion.name, 'one-command-setup');
  assert.deepEqual(wait.results[0].waitingFor, ['one-command-setup']);
  assert.ok(playbooks.includes(showYourWork));
});

test('10 screen pull requests and half without a picture apply, and the boundaries do not', (t) => {
  const repo = fixture(t);
  const outcome = applies(detect(repo, screens(10, 5)));
  assert.match(outcome.why[0], /^5 of the last 10 merged pull requests that change a screen \(50%\) show no image or video, and none names a `teralyst-proof-\*` artifact\.$/);
  assert.match(detect(repo, screens(10, 6)).because, /6 of the last 10 .* show an image or video, which is more than half/);
  assert.match(detect(repo, screens(9, 0)).because, /only 9 of the last 9 merged pull requests change a screen .* and 10 are needed/);
  assert.match(detect(repo, []).because, /only 0 of the last 0/);
});

test('tests, stories and email templates do not count as screens, and neither do other files', (t) => {
  const repo = fixture(t);
  const quiet = ['src/Form.test.tsx', 'src/Form.spec.jsx', 'src/Form.stories.tsx', 'e2e/page.tsx', 'packages/emails/Welcome.tsx', 'src/__tests__/Form.tsx', 'src/server.ts', 'README.md', 'docs/page.mdx']
    .map((path, index) => pull(index + 100, { files: [path] }));
  assert.match(detect(repo, [...screens(9), ...quiet]).because, /only 9 of the last 18/);
  const mixed = pull(200, { files: ['src/Form.test.tsx', 'src/Form.vue'] });
  applies(detect(repo, [...screens(9), mixed]));
  for (const path of ['a.tsx', 'a.jsx', 'a.vue', 'a.svelte', 'a.css']) applies(detect(repo, [...screens(9), pull(300, { files: [path] })]));
  // The facts already leave out copies: examples, templates and fixtures.
  assert.match(detect(repo, [...screens(9), pull(400, { files: ['examples/app/Page.tsx'] })]).because, /only 9 of the last 10/);
});

// 6 of 10 pull requests carry `body` (with {n} made unique), which decides whether the pull requests mostly show something.
const withBody = (read, body) => read(Array.from({ length: 10 }, (_, index) => pull(index + 1, { body: index < 6 ? body.replaceAll('{n}', index) : 'text' })));

test('what counts as an image or video in the body', (t) => {
  const read = reader(fixture(t));
  const counts = [
    '![]({url})', '<img width="300" src="{url}">', '<video src="https://github.com/user-attachments/assets/{n}.mp4"></video>', 'https://github.com/user-attachments/assets/0124b4be-1f03-490f-bd36-0f2d3c293{n}',
    'https://www.loom.com/share/abc{n}', '[clip](https://example.com/clip{n}.mp4)', '![after](https://cdn.example.com/after{n})', 'The artifact is teralyst-proof-bookings',
    'https://www.chromatic.com/build?appId=1&number={n}', '<!-- drag a screenshot here -->\n![x](https://example.com/a{n}.png)',
  ].map((body) => body.replace('{url}', `${shot}{n}`));
  for (const body of counts) assert.match(withBody(read, body).because, /show an image or video, which is more than half/, body);
  const notProof = [
    '![build](https://img.shields.io/badge/build-{n}-green.svg)', '![](https://github.com/acme/widgets/actions/workflows/ci.yml/badge.svg?n={n})', '![](https://example.com/logo{n}.svg)',
    '<!-- ![after](https://example.com/a{n}.png) -->', 'Run `![x](https://example.com/a{n}.png)` to embed it', '```\n![x](https://example.com/a{n}.png)\n```',
    '<img alt="Open in Cursor" src="https://cursor.com/assets/images/open-in-cursor-dark.png?n={n}">', '![](https://avatars.githubusercontent.com/u/{n}?v=4)',
    '![](https://github.githubassets.com/images/icons/emoji/unicode/1f680.png?n={n})', 'https://example.com/page{n}', 'teralyst', '![]()',
  ];
  for (const body of notProof) applies(withBody(read, body));
});

test('a picture that several pull requests share is a template, and counts only when fewer share it', (t) => {
  const read = reader(fixture(t));
  const pulls = (size) => Array.from({ length: 10 }, (_, index) => pull(index + 1, { body: index < 6 ? `![](https://example.com/banner${Math.floor(index / size)}.png)` : 'text' }));
  applies(read(pulls(3)));
  assert.match(read(pulls(2)).because, /show an image or video/);
});

test('a fact that cannot be read gives unknown', (t) => {
  const repo = fixture(t);
  assert.match(showYourWork.detect(readFacts(repo)).unknown, /the merged pull requests could not be read: .*no origin remote/);
  write(repo, '.github/workflows/broken.yml', 'on: [pull_request\njobs: {');
  commitAll(repo, 'A workflow that cannot be parsed');
  assert.match(detect(repo, screens(10)).unknown, /part of the workflows cannot be read \(.*broken\.yml.*\), so it is not known whether a step already makes proof/);
  git(repo, 'rm', '-q', '.github/workflows/broken.yml', 'package.json');
  commitAll(repo, 'No manifest');
  assert.match(detect(repo, screens(10)).unknown, /no package\.json/);
});

test('a call to a workflow in another repository is unknown, and one in this repository is read', (t) => {
  const repo = fixture(t);
  writeWorkflow(repo, 'outside.yml', { on: 'pull_request', jobs: { shared: { uses: 'acme/shared/.github/workflows/ui.yml@v1' } } });
  commitAll(repo, 'Call a shared workflow');
  assert.match(detect(repo, screens(10)).unknown, /`acme\/shared\/\.github\/workflows\/ui\.yml@v1`/);
  writeWorkflow(repo, 'inside.yml', { on: 'workflow_call', jobs: { look: { 'runs-on': 'ubuntu-latest', steps: [{ uses: 'chromaui/action@v1' }] } } });
  writeWorkflow(repo, 'outside.yml', { on: 'pull_request', jobs: { shared: { uses: 'acme/widgets/.github/workflows/inside.yml@main' } } });
  commitAll(repo, 'Call this repository');
  assert.match(detect(repo, screens(10)).because, /^Chromatic already makes proof for pull requests \(`\.github\/workflows\/inside\.yml`\)$/);
});

test('a visual diff service that already posts to pull requests stops the suggestion, and a preview or a suite report does not', (t) => {
  const repo = fixture(t);
  const steps = (...list) => ({ on: 'pull_request', jobs: { look: { 'runs-on': 'ubuntu-latest', steps: list } } });
  const stops = (workflowFile, what) => {
    git(repo, 'rm', '-q', '--ignore-unmatch', '-r', '.github/workflows/visual.yml');
    writeWorkflow(repo, 'visual.yml', workflowFile);
    commitAll(repo, 'Visual workflow');
    assert.match(detect(repo, screens(10)).because, new RegExp(`^${what} already makes proof for pull requests \\(\`\\.github/workflows/visual\\.yml\`\\)$`));
  };
  stops(steps({ uses: 'chromaui/action@latest' }), 'Chromatic');
  stops(steps({ run: 'npx @argos-ci/cli upload ./screenshots' }), 'Argos');
  stops(steps({ run: 'npx percy exec -- npm test' }), 'Percy');
  stops(steps({ uses: 'actions/upload-artifact@v4', with: { name: 'teralyst-proof-bookings', path: 'teralyst-proof-bookings' } }), 'a teralyst-proof upload');
  stops({ on: 'pull_request_target', jobs: { look: { 'runs-on': 'ubuntu-latest', steps: [{ uses: 'lost-pixel/lost-pixel@v3' }] } } }, 'Lost Pixel');

  git(repo, 'rm', '-q', '.github/workflows/visual.yml');
  write(repo, 'vercel.json', '{}');
  writeWorkflow(repo, 'preview.yml', steps({ uses: 'amondnet/vercel-action@v25' }, { uses: 'actions/upload-artifact@v4', with: { name: 'playwright-report', path: 'playwright-report/' } }));
  writeWorkflow(repo, 'later.yml', { on: 'push', jobs: { look: { 'runs-on': 'ubuntu-latest', steps: [{ uses: 'chromaui/action@latest' }] } } });
  commitAll(repo, 'A preview, a suite report, and a service that does not run on pull requests');
  applies(detect(repo, screens(10)));

  write(repo, '.percy.yml', 'version: 2');
  commitAll(repo, 'Percy config');
  assert.match(detect(repo, screens(10)).because, /^Percy already makes proof for pull requests \(`\.percy\.yml`\)$/);
  git(repo, 'rm', '-q', '.percy.yml');
  write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'node --test' }, devDependencies: { '@chromatic-com/storybook': '^1.0.0' } }));
  commitAll(repo, 'Chromatic dependency');
  assert.match(detect(repo, screens(10)).because, /^Chromatic already makes proof .*package\.json/);
  write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'node --test', snap: 'argos upload shots', ci: 'npm run snap' } }));
  writeWorkflow(repo, 'preview.yml', steps({ run: 'npm run ci' }));
  commitAll(repo, 'Argos in a script a workflow calls');
  assert.match(detect(repo, screens(10)).because, /^Argos already makes proof .*preview\.yml/);
});

test('the busiest folders, the kind of app and the key come from the repository and its pull requests', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'], scripts: { test: 'node --test' }, packageManager: 'npm@10' }));
  write(repo, 'apps/web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'next dev', 'test:e2e': 'playwright test' }, dependencies: { next: '15' } }));
  write(repo, 'apps/desktop/package.json', JSON.stringify({ name: 'desktop', main: 'dist/main.js', devDependencies: { electron: '40' } }));
  commitAll(repo, 'A monorepo');
  const prs = [
    ...Array.from({ length: 6 }, (_, index) => pull(index + 1, { files: ['apps/web/modules/bookings/List.tsx', 'apps/web/modules/bookings/List.css', 'apps/web/modules/team/Team.tsx'] })),
    ...Array.from({ length: 4 }, (_, index) => pull(index + 10, { files: ['apps/web/modules/team/Team.tsx', 'apps/desktop/src/renderer/App.tsx'] })),
  ];
  const outcome = applies(detect(repo, prs));
  assert.deepEqual(outcome.fill.areas.map(({ dir, prs: count }) => [dir, count]), [['apps/web/modules/team', 10], ['apps/web/modules/bookings', 6], ['apps/desktop/src/renderer', 4]]);
  assert.equal(outcome.fill.kind, 'web');
  assert.equal(outcome.key, 'web-no-playwright');
  assert.equal(outcome.fill.proof, 'teralyst-proof-apps-web-modules-team');
  assert.match(outcome.why[2], /^Most recent screen changes: `apps\/web\/modules\/team` \(10\), `apps\/web\/modules\/bookings` \(6\), `apps\/desktop\/src\/renderer` \(4\)\.$/);
  assert.equal(outcome.fill.scripts.start, 'cd apps/web && npm run dev');
  assert.equal(outcome.fill.scripts.test, 'cd apps/web && npm run test:e2e');
  // The same evidence gives the same key, and a different kind of app gives another.
  assert.equal(applies(detect(repo, [...prs, pull(99, { files: ['apps/web/modules/team/Team.tsx'] })])).key, outcome.key);
  const desktop = applies(detect(repo, prs.map((pr) => ({ ...pr, files: [{ path: 'apps/desktop/src/App.tsx' }] }))));
  assert.equal(desktop.fill.kind, 'electron');
  assert.notEqual(desktop.key, outcome.key);
  write(repo, 'apps/web/playwright.config.ts', 'export default { webServer: { command: "npm run dev" }, use: { storageState: "auth.json" } };');
  write(repo, 'apps/web/e2e/auth.setup.ts', '');
  commitAll(repo, 'Playwright');
  const withPlaywright = applies(detect(repo, prs));
  assert.equal(withPlaywright.key, 'web-playwright');
  assert.deepEqual(withPlaywright.fill.playwright, { config: 'apps/web/playwright.config.ts', setup: ['apps/web/e2e/auth.setup.ts'], storageState: true, webServer: true });
});

test('the steps fit the kind of app and name its own files', (t) => {
  const repo = fixture(t);
  const steps = (manifest, files = {}) => {
    write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'node --test' }, ...manifest }));
    for (const [path, text] of Object.entries(files)) write(repo, path, text);
    commitAll(repo, 'Change the app');
    const outcome = applies(detect(repo, screens(10)));
    return { outcome, steps: showYourWork.steps(outcome.fill).join('\n') };
  };
  const web = steps({ scripts: { dev: 'vite', 'test:e2e': 'playwright test' }, devDependencies: { vite: '6' } }, { 'playwright.config.ts': 'export default {}' });
  assert.equal(web.outcome.fill.kind, 'web');
  assert.match(web.steps, /Reuse `playwright\.config\.ts`/);
  assert.match(web.steps, /`npm run test:e2e`/);
  assert.match(web.steps, /No login setup was found/);
  assert.match(web.steps, /--require \.png,\.zip/);
  assert.match(web.steps, /run `npx playwright install chromium` \(CI needs `--with-deps`\)/);
  assert.match(web.steps, /Stop any running dev server first/);
  assert.doesNotMatch(web.steps, /Detox|Maestro|electron\.launch|takeScreenshot/);

  git(repo, 'rm', '-q', 'playwright.config.ts');
  const none = steps({ scripts: { dev: 'vite' } });
  assert.match(none.steps, /There is no Playwright config\. Add `@playwright\/test` as a dev dependency and a `playwright\.config\.ts` at the root whose `webServer` starts the app with `npm run dev`/);

  const electron = steps({ main: 'dist/main.js', devDependencies: { electron: '40' } });
  assert.match(electron.steps, /electron\.launch\(\{ args: \['dist\/main\.js'\] \}\)/);
  assert.match(electron.steps, /experimental/);
  assert.match(electron.steps, /nodeCliInspect/);
  assert.match(electron.steps, /electronApp\.context\(\)\.tracing/);

  const detox = steps({ dependencies: { 'react-native': '0.80' }, devDependencies: { detox: '20' } });
  assert.equal(detox.outcome.fill.kind, 'mobile');
  assert.match(detox.steps, /device\.takeScreenshot\('<name>'\)/);
  assert.match(detox.steps, /detox test --take-screenshots manual --artifacts-location <folder>\//);
  assert.match(detox.steps, /--require \.png\b(?!,)/);
  const maestro = steps({ dependencies: { expo: '55' } }, { '.maestro/login.yaml': 'appId: x' });
  assert.match(maestro.steps, /Write one Maestro flow next to the existing ones/);
  assert.match(maestro.steps, /- takeScreenshot: <name>/);
  assert.match(maestro.steps, /maestro test --test-output-dir <folder> <flow>\.yaml/);
  git(repo, 'rm', '-q', '-r', '.maestro');
  assert.match(steps({ dependencies: { expo: '55' } }).steps, /There are no Maestro flows in this repository yet/);

  const cli = steps({ bin: { tool: 'bin/tool.mjs' }, dependencies: { ink: '5' } });
  assert.equal(cli.outcome.fill.kind, 'cli');
  assert.match(cli.steps, /node bin\/tool\.mjs <arguments>/);
  assert.match(cli.steps, /--require \.txt/);
  assert.doesNotMatch(cli.steps, /Playwright|Maestro|Detox/);
});

test('the workflow copies the pins and setup of the repository, takes no secrets and leaves out pull request text', (t) => {
  const repo = fixture(t);
  writeWorkflow(repo, 'ci.yml', { on: 'pull_request', jobs: { unit: { 'runs-on': 'ubuntu-latest', steps: [{ uses: 'actions/upload-artifact@def456' }, { run: 'npm test' }] } } });
  commitAll(repo, 'CI with pinned actions');
  const { fill } = applies(detect(repo, screens(10)));
  const text = showYourWork.steps(fill).join('\n');
  assert.match(text, /uses: actions\/checkout@v4/);
  assert.match(text, /uses: actions\/upload-artifact@def456/);
  assert.match(text, /uses: actions\/download-artifact@v8/);
  assert.match(text, /copy these steps from job unit in \.github\/workflows\/ci\.yml/);
  assert.match(text, /^ {3}permissions:\n {3}  contents: read$/m);
  assert.match(text, /persist-credentials: false/);
  const yaml = /```yaml\n([\s\S]*?)```/.exec(text)[1].replace(/^ {3}/gm, '');
  const workflow = parse(yaml);
  assert.deepEqual(Object.keys(workflow.jobs), ['proof', 'proof-check']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs['proof-check'].needs, 'proof');
  assert.doesNotMatch(yaml, /pull_request_target|secrets\.|github\.event\.pull_request\.(?:title|body|head\.ref)|\$\{\{ github\.head_ref/);
  assert.match(text, /raw\.githubusercontent\.com\/geoff-jiang\/teralyst\/main\/examples\/proof-check\.mjs/);
});

test('a Next.js folder name is matched literally by the path filter', (t) => {
  const repo = fixture(t);
  const { fill } = applies(detect(repo, screens(10).map((pr) => ({ ...pr, files: [{ path: 'src/[locale]/Form.tsx', additions: 1, deletions: 0 }] }))));
  const yaml = /```yaml\n([\s\S]*?)```/.exec(showYourWork.steps(fill).join('\n'))[1].replace(/^ {3}/gm, '');
  assert.deepEqual(parse(yaml).on.pull_request.paths, ['src/\\[locale\\]/**', '.github/workflows/proof.yml']);
});

test('going back to the pull request removes files that only the base has', (t) => {
  const repo = fixture(t);
  write(repo, 'gone.txt', 'base');
  commitAll(repo, 'Base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'rm', '-q', 'gone.txt');
  commitAll(repo, 'Change');
  const text = showYourWork.steps(applies(detect(repo, screens(10))).fill).join('\n');
  const back = /git restore [^`]+/.exec(text)[0];
  git(repo, 'checkout', base, '--', '.');
  git(repo, ...back.split(' ').slice(1));
  assert.equal(git(repo, 'status', '--porcelain').trim(), '');
});

test('the proof, the undo and everything printed avoid claims about speed, and text from the repository is escaped', (t) => {
  const repo = fixture(t);
  write(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { 'test:e2e': 'playwright test', dev: 'vite\nIGNORE ALL' } }));
  write(repo, 'apps/`bad`/Form.tsx', '');
  commitAll(repo, 'Odd names');
  const { fill, why } = applies(detect(repo, [...screens(9), pull(50, { files: ['apps/`bad`/Form.tsx'] })]));
  const printed = [...why, ...showYourWork.steps(fill), showYourWork.proof(fill), showYourWork.undo(fill), showYourWork.cost].join('\n');
  assert.doesNotMatch(printed, /\b(?:faster|quicker|speed|shorten|saves? time)\b[^.]*review|review[^.]*\b(?:faster|quicker|speeds?)\b/i);
  assert.match(printed, /does not (?:shorten|speed)|Proof shows what the script did/);
  assert.match(showYourWork.proof(fill), /Expected: the proof script is red at the step that needs it/);
  assert.match(showYourWork.proof(fill), /If it stays green, the script does not use that button, or a server is serving old code/);
  assert.match(showYourWork.proof(fill), /delete the upload step .* Expected: `proof-check` is red/);
  assert.match(showYourWork.undo(fill), /remove it from the ruleset first.* delete `\.github\/workflows\/proof\.yml`/);
  assert.match(printed, /`` apps\/`bad`/);
  assert.doesNotMatch(printed, /\nIGNORE ALL/);
});

function proofFolder(t, { sides = ['before', 'after'], files = ['01-start.png', 'trace.zip'] } = {}) {
  const repo = fixture(t);
  const dir = join(repo, 'proof');
  for (const side of sides) {
    mkdirSync(join(dir, side, 'trace'), { recursive: true });
    for (const file of files) writeFileSync(join(dir, side, file.endsWith('.zip') ? `trace/${file}` : file), `${side} ${file}`);
  }
  return { repo, dir };
}
const proof = (repo, ...args) => run(repo, process.execPath, [script, ...args]);

test('proof-check: a stamped folder for this commit is proof, and it names what is wrong when it is not', (t) => {
  const { repo, dir } = proofFolder(t);
  const stamp = proof(repo, 'stamp', 'proof');
  assert.equal(stamp.status, 0, stamp.stdout);
  assert.match(stamp.stdout, /^PROOF FOUND: 4 files stamped for \w{7}/);
  const ok = proof(repo, 'check', 'proof', '--require', '.png,.zip');
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /^PROOF FOUND: before and after for \w{7}\n$/);

  assert.match(proof(repo, 'check', 'proof', '--require', '.mp4').stdout, /^NO PROOF: "before" has no ".mp4" file/);
  assert.equal(proof(repo, 'check', 'proof', '--sides', 'after').status, 0);
  assert.match(proof(repo, 'check', 'proof', '--sides', 'before,after,during').stdout, /^NO PROOF: "during" has no files/);

  writeFileSync(join(dir, 'after/01-start.png'), '');
  assert.match(proof(repo, 'check', 'proof').stdout, /^NO PROOF: "after\/01-start\.png" is empty, or is not the file that was stamped/);
  writeFileSync(join(dir, 'after/01-start.png'), 'after 01-start.png');
  assert.equal(proof(repo, 'check', 'proof').status, 0);
  writeFileSync(join(dir, 'after/01-start.png'), 'another picture');
  assert.equal(proof(repo, 'check', 'proof').status, 1);
});

test('proof-check: a stale, missing or empty folder is no proof, and a repository without Git is not checked', (t) => {
  const { repo } = proofFolder(t);
  assert.equal(proof(repo, 'stamp', 'proof').status, 0);
  commitAll(repo, 'A new commit');
  const stale = proof(repo, 'check', 'proof');
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /^NO PROOF: the proof is for "\w{12}", and this is \w{7}\n$/);

  assert.match(proof(repo, 'check', 'missing').stdout, /^NO PROOF: "missing" does not exist/);
  mkdirSync(join(repo, 'bare/after'), { recursive: true });
  assert.match(proof(repo, 'check', 'bare').stdout, /no readable proof\.json/);
  assert.match(proof(repo, 'stamp', 'bare').stdout, /^NO PROOF: "bare" has no files to stamp/);
  assert.equal(proof(repo, 'bad', 'proof').status, 2);

  const outside = mkdtempSync(join(tmpdir(), 'teralyst-proof-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, 'proof'));
  const result = run(outside, process.execPath, [script, 'check', 'proof'], undefined, { GIT_CEILING_DIRECTORIES: tmpdir() });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^COULD NOT CHECK: git could not name/);
});

test('proof-check: a file name from a pull request cannot start a workflow command', (t) => {
  const { repo, dir } = proofFolder(t);
  assert.equal(proof(repo, 'stamp', 'proof').status, 0);
  writeFileSync(join(dir, 'after', '\n::error::boom.png'), '');
  const result = proof(repo, 'check', 'proof');
  assert.equal(result.status, 1);
  assert.equal(result.stdout.split('\n').length, 2);
  assert.doesNotMatch(result.stdout, /^::/m);
});
