import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { decide, formatOpened, issueFor, openIssue, readIssues, weeklyWorkflow } from '../src/issues.mjs';
import { addOrigin, cli, cliWith, commitAll, fakeGh, fixture, git, pullRequestFixture, run, write } from './helpers.mjs';

const candidate = (name, key = 'k', extra = {}) => ({
  name, title: `Do ${name}`, status: 'applies', waitingFor: [], key, why: ['It is missing.'], steps: ['One.', 'Two.'], proof: 'Run it.', undo: 'Revert it.', cost: 'An hour.', ...extra,
});
const result = (...results) => ({ revision: 'abcdef1234567890', suggestion: results[0], results });

// GitHub's issues and labels, as far as Teralyst uses them. It answers two issues a page, and ignores the label filter, so the code has to check.
function fakeRepo({ labels = ['teralyst'], issues = [], dropLabels = false, unreadable = false } = {}) {
  const store = { labels: new Set(labels), issues: [], requests: [] };
  const add = ({ state = 'open', reason = null, label = true, pull = false, ...issue }) => {
    const number = store.issues.length + 1;
    store.issues.push({ number, state, state_reason: reason, html_url: `https://github.com/acme/widgets/issues/${number}`, title: '', body: '', ...(pull ? { pull_request: {} } : {}), labels: label ? [{ name: 'teralyst' }] : [], ...issue });
    return store.issues.at(-1);
  };
  issues.forEach(add);
  return {
    owner: 'acme',
    name: 'widgets',
    store,
    add,
    close: (number, reason) => Object.assign(store.issues[number - 1], { state: 'closed', state_reason: reason }),
    rest(path, ...args) {
      store.requests.push([path, ...args]);
      const fields = Object.fromEntries(args.flatMap((arg, index) => (args[index - 1] === '-f' ? [[arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]] : [])));
      if (path.startsWith('repos/acme/widgets/issues?')) {
        if (unreadable) throw new Error('gh could not read them: Server Error (HTTP 500)');
        const page = Number(/&page=(\d+)/.exec(path)[1]);
        return store.issues.slice((page - 1) * 2, page * 2);
      }
      if (path === 'repos/acme/widgets/labels/teralyst') {
        if (!store.labels.has('teralyst')) throw new Error('gh could not read them: Not Found (HTTP 404)');
        return { name: 'teralyst' };
      }
      if (path === 'repos/acme/widgets/labels') {
        store.labels.add(fields.name);
        return { name: fields.name };
      }
      if (path === 'repos/acme/widgets/issues') {
        const { title, body } = fields;
        const made = add({ title, body, label: store.labels.has(fields['labels[]']) && !dropLabels });
        return { number: made.number, html_url: made.html_url, labels: made.labels };
      }
      throw new Error(`gh could not read them: Not Found (HTTP 404) for ${path}`);
    },
  };
}

const created = (repo) => repo.store.requests.filter(([path, method]) => path === 'repos/acme/widgets/issues' && method === '--method');
const marked = (name, key) => `<!-- teralyst ${JSON.stringify({ playbook: name, key })} -->\nbody`;

test('the first run opens one issue, with the label and a marker, and writes nothing else', () => {
  const repo = fakeRepo();
  const done = openIssue(repo, result(candidate('a'), candidate('b')));
  assert.equal(done.opened.number, 1);
  assert.equal(repo.store.issues.length, 1);
  assert.equal(created(repo).length, 1);
  const [issue] = repo.store.issues;
  assert.equal(issue.title, 'Do a');
  assert.match(issue.body, /^<!-- teralyst \{"playbook":"a","key":"k"\} -->\n/);
  assert.deepEqual(issue.labels, [{ name: 'teralyst' }]);
  assert.deepEqual(readIssues(repo.rest, repo).map(({ playbook, key, open }) => [playbook, key, open]), [['a', 'k', true]]);
  assert.match(formatOpened(done), /^Opened #1: https:\/\/github.com\/acme\/widgets\/issues\/1\n$/);
});

test('each later run opens one more, until three are open', () => {
  const repo = fakeRepo();
  const all = result(...['a', 'b', 'c', 'd'].map((name) => candidate(name)));
  const names = [1, 2, 3, 4, 5].map(() => openIssue(repo, all).opened?.title);
  assert.deepEqual(names, ['Do a', 'Do b', 'Do c', undefined, undefined]);
  assert.match(openIssue(repo, all).notes[0], /^3 suggestions are already open/);
  repo.close(1, 'completed');
  assert.equal(openIssue(repo, all).opened.title, 'Do a (stopped working)');
});

test('an issue that is still open is not opened again, and the next suggestion goes first', () => {
  const repo = fakeRepo({ issues: [{ body: marked('a', 'k') }] });
  const done = openIssue(repo, result(candidate('a'), candidate('b')));
  assert.equal(done.opened.title, 'Do b');
  assert.deepEqual(done.notes, ['`a` is already open in #1.']);
  assert.equal(openIssue(fakeRepo({ issues: [{ body: marked('a', 'other') }] }), result(candidate('a'))).opened, undefined);
});

test('closed as not planned is a no until the evidence key changes, and then the next playbook is tried', () => {
  const repo = fakeRepo({ issues: [{ body: marked('a', 'k'), state: 'closed', reason: 'not_planned' }] });
  const done = openIssue(repo, result(candidate('a'), candidate('b')));
  assert.equal(done.opened.title, 'Do b');
  assert.match(done.notes[0], /`a` was closed as not planned in #1/);
  assert.equal(openIssue(repo, result(candidate('a'))).opened, undefined);
  assert.equal(openIssue(repo, result(candidate('a', 'changed'))).opened.title, 'Do a');
});

test('closed as completed and applying again opens a new issue that says so, and a decline of it still holds', () => {
  const repo = fakeRepo({ issues: [{ body: marked('a', 'k'), state: 'closed', reason: 'completed' }] });
  const done = openIssue(repo, result(candidate('a')));
  assert.equal(done.opened.title, 'Do a (stopped working)');
  assert.match(repo.store.issues[1].body, /\*\*This stopped working\.\*\* #1 was closed as done/);
  repo.close(2, 'not_planned');
  assert.equal(openIssue(repo, result(candidate('a'))).opened, undefined);
  repo.close(1, null);
  assert.equal(decide(readIssues(repo.rest, repo), [candidate('a')]).pick, undefined);
});

test('a suggestion that no longer applies, or has to wait, is left alone, and nobody is closed or edited', () => {
  const repo = fakeRepo({ issues: [{ body: marked('a', 'k') }] });
  const done = openIssue(repo, result(candidate('a', 'k', { status: 'does-not-apply' }), candidate('b', 'k', { waitingFor: ['a'] }), { name: 'c', status: 'unknown' }));
  assert.equal(done.opened, undefined);
  assert.match(formatOpened(done, 'Nothing to suggest'), /^Opened nothing\.\n\nNothing to suggest$/);
  assert.deepEqual(repo.store.requests.filter(([, method]) => method === '--method'), []);
  assert.equal(repo.store.issues[0].state, 'open');
});

test('an issue is believed only with the label and the marker, and a pull request never', () => {
  const repo = fakeRepo({ issues: [
    { body: marked('a', 'k'), label: false, state: 'closed', reason: 'not_planned' },
    { body: 'no marker here', state: 'closed', reason: 'not_planned' },
    { body: marked('a', 'k'), pull: true, state: 'closed', reason: 'not_planned' },
    { body: 'text <!-- teralyst {"playbook":"a" -->', state: 'closed', reason: 'not_planned' },
    { body: '<!-- teralyst not json -->', state: 'closed', reason: 'not_planned' },
    { body: '<!-- teralyst {"playbook":"a","key":7} -->', state: 'closed', reason: 'not_planned' },
    { body: null, state: 'closed', reason: 'not_planned' },
  ] });
  assert.deepEqual(readIssues(repo.rest, repo), []);
  assert.equal(openIssue(repo, result(candidate('a'))).opened.number, 8);
});

test('every page of issues is read', () => {
  const repo = fakeRepo({ issues: Array.from({ length: 5 }, (_, index) => ({ body: marked(`p${index}`, 'k'), state: 'closed', reason: 'not_planned' })) });
  assert.equal(readIssues(repo.rest, repo).length, 5);
  assert.equal(openIssue(repo, result(candidate('p4'), candidate('x'))).opened.title, 'Do x');
});

test('when the issues cannot be read, nothing is written at all', () => {
  const repo = fakeRepo({ unreadable: true, labels: [] });
  assert.throws(() => openIssue(repo, result(candidate('a'))), /^Error: Nothing was opened, because Server Error \(HTTP 500\)$/);
  assert.deepEqual(repo.store.requests.filter(([, method]) => method === '--method'), []);
  assert.equal(repo.store.labels.size, 0);
});

test('a label that does not exist yet is created first, and one that is not applied is reported', () => {
  const repo = fakeRepo({ labels: [] });
  assert.equal(openIssue(repo, result(candidate('a'))).opened.number, 1);
  assert.deepEqual([...repo.store.labels], ['teralyst']);
  assert.ok(repo.store.requests.find(([path]) => path === 'repos/acme/widgets/labels').some((arg) => /^description=Opened by Teralyst/.test(arg)));
  assert.equal(repo.store.issues[0].labels.length, 1);

  const refused = fakeRepo({ dropLabels: true });
  assert.throws(() => openIssue(refused, result(candidate('a'))), /#1 was opened without the teralyst label, so the next run cannot find it/);
});

test('two runs at nearly the same time open one issue, because the issues are read after the slow part', () => {
  const repo = fakeRepo();
  const first = result(candidate('a'));
  const second = result(candidate('a'));
  // Both finished reading the repository before either wrote.
  assert.equal(openIssue(repo, first).opened.number, 1);
  assert.equal(openIssue(repo, second).opened, undefined);
  assert.equal(repo.store.issues.length, 1);
});

test('the issue holds the whole suggestion, and text from the repository stays quiet and in its place', () => {
  const { title, body } = issueFor(result(), candidate('a', 'k', {
    why: ['`@octocat` and @octocat and mail@example.com and @acme/team.'],
    steps: ['Ask @octocat.\n   ```json\n   {"owner": "@octocat"}\n   ```'],
  }));
  assert.equal(title, 'Do a');
  assert.match(body, /^<!-- teralyst .*-->\nFound by Teralyst's weekly check of revision `abcdef1`\./);
  for (const heading of ['Why it applies here', 'Steps for your coding agent', 'How to prove it works', 'How to undo it', 'Cost and risk']) assert.match(body, new RegExp(`^## ${heading}$`, 'm'));
  assert.match(body, /- `@octocat` and @\u200boctocat and mail@example.com and @\u200bacme\/team\./);
  assert.match(body, /Ask @\u200boctocat\.\n {3}```json\n {3}\{"owner": "@octocat"\}/);
  assert.doesNotMatch(body, /private|\/home\//);
});

test('a key cannot close the marker, and a second marker in the body is never read', () => {
  const key = '--> <!-- teralyst {"playbook":"x","key":"y"} -->';
  const { body } = issueFor(result(), candidate('a', key));
  const repo = fakeRepo({ issues: [{ body, state: 'closed', reason: 'not_planned' }] });
  assert.deepEqual(readIssues(repo.rest, repo).map(({ playbook, key: read }) => [playbook, read]), [['a', key]]);
});

test('a body over the limit is cut at a line, inside no code block, and says so', () => {
  const lines = Array.from({ length: 5000 }, (_, index) => `   "job-${index}": "${'é'.repeat(10)}",`).join('\n');
  const { body } = issueFor(result(), candidate('a', 'k', { steps: [`Write it:\n   \`\`\`json\n${lines}\n   \`\`\``] }));
  assert.ok(Buffer.byteLength(body) <= 60200, Buffer.byteLength(body));
  assert.match(body, /\n```\n\nThe rest was cut to fit GitHub's length limit\. Run `teralyst suggest` for all of it\.$/);
  assert.match(body, /^<!-- teralyst /);
});

test('the command line refuses to open anything when GitHub cannot list the issues', (t) => {
  const repo = pullRequestFixture(t);
  addOrigin(repo);
  const env = fakeGh(t, { required: { classic: [] } });
  const done = cliWith(repo, env, 'suggest', '--open');
  assert.equal(done.status, 1);
  assert.match(done.stderr, /^Nothing was opened, because Not Found \(HTTP 404\)/);
  assert.equal(done.stdout, '');
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('--open, --workflow and --pin are refused where they make no sense', (t) => {
  const repo = fixture(t);
  const refused = (...args) => cli(repo, ...args);
  assert.match(refused('suggest', '--open', '--workflow').stderr, /either --open or --workflow/);
  assert.match(refused('suggest', '--open', '--json').stderr, /cannot be combined/);
  assert.match(refused('suggest', '--workflow', '--all').stderr, /cannot be combined/);
  assert.match(refused('suggest', '--pin', 'a'.repeat(40)).stderr, /--pin only applies to suggest --workflow/);
  assert.match(refused('suggest', '--workflow', '--pin', 'abc').stderr, /--pin takes a full 40-character commit sha/);
  assert.equal(refused('suggest', '--workflow', '--pin', 'abc').status, 2);
  assert.match(refused('status', '--open').stderr, /--open only applies to suggest/);
  assert.match(refused('hook', '--workflow', 'x').stderr, /--workflow only applies to patch, suggest and check/);
  assert.match(refused('patch', '--workflow').stderr, /--workflow <value>' argument missing/);
});

const commits = (extra = {}) => (path) => {
  const [, repository, ref] = /^repos\/(.+)\/commits\/(.+)$/.exec(path);
  return { sha: extra[`${repository}@${ref}`] ?? `${[...`${repository}@${ref}`].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 16 ** 8, 7).toString(16).padStart(8, '0')}`.repeat(5) };
};

test('the weekly workflow is a patch with a schedule, a manual trigger, least permissions and everything pinned', (t) => {
  const repo = fixture(t);
  const pin = 'c'.repeat(40);
  const { patch, version } = weeklyWorkflow(repo, { pin, rest: commits() });
  assert.equal(version, pin);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(run(repo, 'git', ['apply', '--check', '-'], patch).status, 0);
  const text = patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).map((line) => line.slice(1)).join('\n');
  const workflow = parse(text);
  assert.deepEqual(Object.keys(workflow.on), ['schedule', 'workflow_dispatch']);
  assert.match(workflow.on.schedule[0].cron, /^\d+ \d+ \* \* \d$/);
  assert.deepEqual(workflow.permissions, { contents: 'read', issues: 'write', 'pull-requests': 'read', checks: 'read', statuses: 'read', actions: 'read' });
  assert.deepEqual(workflow.concurrency, { group: 'teralyst', 'cancel-in-progress': false });
  const steps = workflow.jobs.suggest.steps;
  assert.equal(steps[0].with['fetch-depth'], 0);
  assert.equal(steps[0].with['persist-credentials'], false);
  for (const { uses } of steps.filter((step) => step.uses)) assert.match(uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
  assert.match(text, /uses: actions\/checkout@[0-9a-f]{40} # v7\n/);
  assert.match(steps[2].run, new RegExp(`^npm install --ignore-scripts --prefix "\\$RUNNER_TEMP/teralyst" github:geoff-jiang/teralyst#${pin}$`));
  assert.equal(steps[3].run, '"$RUNNER_TEMP/teralyst/node_modules/.bin/teralyst" suggest --open');
  assert.deepEqual(steps[3].env, { GH_TOKEN: '${{ github.token }}' });
  assert.equal(steps.filter((step) => /\$\{\{/.test(step.run ?? '')).length, 0);
  assert.equal(git(repo, 'ls-files', '.github/workflows/teralyst.yml'), '');
});

test('without --pin the newest commit of Teralyst is used, an action the repository already pins keeps its pin, and an existing workflow is left alone', (t) => {
  const repo = fixture(t);
  const newest = 'd'.repeat(40);
  const ours = 'e'.repeat(40);
  write(repo, '.github/workflows/old.yml', `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${ours} # v6\n`);
  commitAll(repo, 'Pin checkout');
  const asked = [];
  const { patch, version } = weeklyWorkflow(repo, { rest: (path) => { asked.push(path); return commits({ 'geoff-jiang/teralyst@HEAD': newest })(path); } });
  assert.equal(version, newest);
  assert.match(patch, new RegExp(`\\+      - uses: actions/checkout@${ours} # v6\\n`));
  assert.match(patch, /\+      - uses: actions\/setup-node@[0-9a-f]{40} # v7\n/);
  assert.deepEqual(asked, ['repos/geoff-jiang/teralyst/commits/HEAD', 'repos/actions/setup-node/commits/v7']);

  write(repo, '.github/workflows/teralyst.yml', 'name: Mine\n');
  commitAll(repo, 'Already there');
  assert.equal(weeklyWorkflow(repo, { rest: () => assert.fail('no request') }).patch, '');
});
