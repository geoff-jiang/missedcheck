import { isMap, isScalar, isSeq, parseDocument } from 'yaml';

// "npm test" needs no "run". pnpm, Yarn and Bun allow that for every script.
const scriptCall = /(?:^|&&|\|\||;|\s)(?:(?:npm|pnpm|yarn|bun|nub)\s+(?:(?:run|run-script)\s+["']?(\/\^?[\w:.-]+\*?\/|[\w:.-]+)|(test[\w:.-]*))|(?:pnpm|yarn|bun|nub)\s+(\w[\w:.-]*))/gm;
const parallelScripts = /(?:^|\s)(?:run-[ps]|npm-run-all)\s+([^&|;\n]+)/gm;
const testRunner = /(?:^|\s)(vitest|jest|mocha|uvu|playwright test|node (?:-\S+ )*--test|deno test)(?=\s|$)/m;
const installs = /\b(?:add|install|i)\b/;
const unreadRunner = /^(?:(?:pnpm|yarn|npx|bunx)\s+)?(?:just|make|task|mise|turbo|nx|moon)\s/;
const scriptRunner = /^(?:\w+=\S+\s+)*(?:\.\.?\/|(?:node|npm|pnpm|yarn|bun|npx|bunx|nub|deno|bash|sh)\s)/;
// npm's placeholder, or a runner that waits for edits.
export const neverPasses = /no test specified|--watch(?:All)?(?!\S*=false)\b|\b(?:vitest|jest) watch\b/;
const sensitiveStep = /publish|deploy|release/i;

export const isTestScript = (name) => /^test(?:$|[:-])/.test(name) && !/watch|debug|ui$/.test(name);

// "test:" comes from a matrix, "test:*" from run-p, and "/^test:.*/" from pnpm.
function matchingScripts(name, scripts) {
  if (typeof scripts[name] === 'string') return [name];
  const prefix = name.match(/^\/?\^?([\w:-]*:)(?:\.?\*\/?)?$/)?.[1];
  return prefix ? Object.keys(scripts).filter((script) => script.startsWith(prefix)) : [];
}

export function scriptsReachedBy(command, scripts, seen = new Set()) {
  const called = [...command.matchAll(scriptCall)].map(([, explicit, test, shorthand]) => explicit ?? test ?? shorthand);
  for (const [, names] of command.matchAll(parallelScripts)) called.push(...names.split(/\s+/).map((name) => name.replace(/["']/g, '')));
  // Package managers run "pretest" and "posttest" around "test".
  const names = called.flatMap((entry) => matchingScripts(entry, scripts))
    .flatMap((name) => [name, ...[`pre${name}`, `post${name}`].filter((hook) => scripts[hook])]);
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    scriptsReachedBy(scripts[name], scripts, seen);
  }
  return seen;
}

const runnerIn = (line) => (installs.test(line) ? undefined : line.match(testRunner)?.[1].replace(/^node .*/, 'node --test'));

export const runsTests = (command, scripts) =>
  [command, ...[...scriptsReachedBy(command, scripts)].map((name) => scripts[name])].some((text) => runnerIn(text));

// Test scripts a workflow step runs, and the commands that look like tests but cannot be read.
function readStep(run, scripts) {
  const tests = new Set();
  const unread = [];
  for (const line of run.replace(/\\\r?\n/g, ' ').split('\n').map((text) => text.trim())) {
    if (!line || line.startsWith('#')) continue;
    const reached = [...scriptsReachedBy(line, scripts)].filter(isTestScript);
    const runner = runnerIn(line);
    const sameRunner = runner ? Object.keys(scripts).filter((name) => isTestScript(name) && runnerIn(scripts[name]) === runner) : [];
    if (reached.length || runner) for (const name of reached.length ? reached : sameRunner.length ? sameRunner : [runner]) tests.add(name);
    else {
      const command = line.split(/&&|\|\||[;|]/).map((part) => part.trim())
        .find((part) => unreadRunner.test(part) || (/\btests?\b/i.test(part) && !installs.test(part) && scriptRunner.test(part)));
      if (command) unread.push(command.replace(/^(?:\w+=\S+\s+)+/, '').split(/\s+/).slice(0, 3).map((word) => (word.startsWith('-') ? word.replace(/=.*/, '') : word)).join(' '));
    }
  }
  return { tests: [...tests], unread };
}

// "npm run ${{ matrix.task }}" becomes one line per task the matrix lists.
export function expandMatrix(run, matrix) {
  return run.split('\n').flatMap((line) => {
    const key = line.match(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/)?.[1];
    const values = [...asList(matrix?.[key]), ...asList(matrix?.include).map((entry) => entry?.[key])].filter((value) => typeof value === 'string');
    return values.length ? values.map((value) => line.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (match, name) => (name === key ? value : match))) : [line];
  }).join('\n');
}

function runsOnEveryBranch(events) {
  const { branches, tags, 'tags-ignore': tagsIgnore, ...filters } = events.push ?? {};
  return 'push' in events && !Object.keys(filters).length
    && (branches ? asList(branches).includes('**') && !branches.some((name) => name.startsWith('!')) : !tags && !tagsIgnore);
}

// Everything a workflow runs on pull requests, or undefined when part of it cannot be read.
export function pullRequestCommands(text, scripts, anyEvent = false) {
  let value;
  try {
    ({ value } = parse(text));
  } catch {
    return undefined;
  }
  const events = eventMap(value.on);
  const onPullRequests = anyEvent || 'pull_request' in events || runsOnEveryBranch(events);
  if (!onPullRequests && !('pull_request_target' in events)) return '';
  // Unreadable pull_request_target workflows are almost always bots, such as a CLA check.
  const unreadable = onPullRequests ? undefined : '';
  const parts = [];
  for (const job of Object.values(value.jobs ?? {})) {
    if (typeof job?.uses === 'string') return unreadable;
    for (const step of asList(job?.steps)) {
      if (/^\.\//.test(step?.uses ?? '')) return unreadable;
      const run = expandMatrix(typeof step?.run === 'string' ? step.run : '', job.strategy?.matrix);
      if (run.split(/\n|&&|;/).some((line) => unreadRunner.test(line.trim())) || /\$\{\{\s*matrix\./.test(run)) return unreadable;
      parts.push(step?.name ?? '', step?.uses ?? '', run, ...[...scriptsReachedBy(run, scripts)].flatMap((name) => [name, scripts[name]]));
    }
  }
  return parts.join('\n');
}

export function eventMap(on) {
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((event) => [event, null]));
  return on ?? {};
}

const grantsWrite = (permissions) =>
  permissions === 'write-all' || Object.values(permissions ?? {}).includes('write');

const asList = (value) => (Array.isArray(value) ? value : []);

function parse(text) {
  const document = parseDocument(text);
  if (document.errors.length) throw new Error('the YAML could not be parsed');
  return { document, value: document.toJS() ?? {} };
}

// The jobs that run tests, and the jobs that wait for them, as GitHub shows them.
function testJobNames(jobs, ids) {
  const found = new Set(ids);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const [id, job] of Object.entries(jobs)) if ([job?.needs ?? []].flat().some((needed) => found.has(needed))) found.add(id);
  }
  return [...found].map((id) => jobs[id]?.name ?? id);
}

export function inspectWorkflow(text, scripts) {
  const result = { status: 'no-tests', events: [], tests: [], unreadCommands: [], reasons: [] };
  let value;
  try {
    ({ value } = parse(text));
  } catch {
    return { ...result, status: 'unsupported', reasons: ['the YAML could not be parsed'] };
  }

  const events = eventMap(value.on);
  const reasons = new Set();
  const risks = new Set();
  result.events = Object.keys(events);

  for (const [id, job] of Object.entries(value.jobs ?? {})) {
    const steps = asList(job?.steps);
    let jobRunsTests = false;
    if (typeof job?.uses === 'string') result.unreadCommands.push(`reusable workflow ${job.uses}`);
    for (const step of steps) {
      if (typeof step?.run !== 'string') continue;
      const { tests: testScripts, unread } = readStep(expandMatrix(step.run, job.strategy?.matrix), scripts);
      result.unreadCommands.push(...unread);
      if (!testScripts.length) continue;
      jobRunsTests = true;
      result.tests.push({ job: id, scripts: testScripts });
      if (step.if !== undefined) reasons.add(`the test step in job \`${id}\` is conditional`);
      if (step['continue-on-error']) reasons.add(`the test step in job \`${id}\` is allowed to fail`);
      if (step['working-directory']) reasons.add(`the test step in job \`${id}\` runs in another directory`);
      if (/\||\bset \+e\b/.test(step.run)) reasons.add(`the shell command in job \`${id}\` may hide a test failure`);
    }
    if (!jobRunsTests) continue;
    if (job.if !== undefined) reasons.add(`job \`${id}\` is conditional`);
    if (job['continue-on-error']) reasons.add(`job \`${id}\` is allowed to fail`);
  }
  if (!result.tests.length) {
    if (result.unreadCommands.length) result.status = 'unknown';
    return result;
  }

  result.testJobNames = testJobNames(value.jobs, result.tests.map(({ job }) => job));
  const jobs = Object.values(value.jobs);
  if (grantsWrite(value.permissions) || jobs.some((job) => grantsWrite(job?.permissions))) {
    risks.add('it grants write permissions');
  }
  if (/\bsecrets\b(?!\.GITHUB_TOKEN\b)/.test(JSON.stringify(value))) {
    risks.add('it uses repository secrets, which pull requests from forks do not receive');
  }
  if (jobs.some((job) => JSON.stringify(job?.['runs-on'] ?? '').includes('self-hosted'))) {
    risks.add('it uses a self-hosted runner, which would execute pull-request code');
  }
  if (jobs.some((job) => job?.environment || asList(job?.steps).some((step) =>
    sensitiveStep.test(`${step?.run ?? ''} ${step?.uses ?? ''}`)))) {
    risks.add('it appears to publish, deploy, or release');
  }

  result.testsEveryBranch = runsOnEveryBranch(events);

  if ('pull_request' in events) {
    result.status = 'present';
    result.uncertain = reasons.size > 0;
    const { types, ...filters } = events.pull_request ?? {};
    // Testing only pull requests into the main branch is the usual setup.
    if (asList(filters.branches).some((name) => ['main', 'master', '*', '**'].includes(name))) delete filters.branches;
    if (types && !['opened', 'synchronize'].every((type) => asList(types).includes(type))) filters.types = types;
    if (Object.keys(filters).length) reasons.add(`its pull_request trigger is limited by ${Object.keys(filters).join(', ')}`);
  } else if (!('push' in events)) {
    result.status = 'unsupported';
    reasons.add('it runs tests but has no push trigger');
  } else if (events.push && ('tags' in events.push || 'tags-ignore' in events.push)
    && !('branches' in events.push || 'branches-ignore' in events.push)) {
    result.status = 'unsupported';
    reasons.add('its push trigger only covers tags');
  } else if (risks.has('it appears to publish, deploy, or release') && risks.size > 1) {
    result.status = 'unsupported';
    reasons.add('it is a release workflow');
  } else {
    for (const risk of risks) reasons.add(risk);
    if ('pull_request_target' in events) reasons.add('it already runs on pull_request_target');
    if ('workflow_call' in events) reasons.add('another workflow may already call it for pull requests');
    result.status = reasons.size ? 'unclear' : 'candidate';
  }
  result.reasons = [...reasons];
  return result;
}

function insertTrigger(text, document) {
  const on = document.get('on', true);
  if (isScalar(on)) return splice(text, on.range[0], on.range[1], `[${text.slice(...on.range)}, pull_request]`);
  if (isSeq(on) && on.flow) {
    const end = on.items.at(-1).range[1];
    return splice(text, end, end, ', pull_request');
  }
  if (isSeq(on)) {
    const dash = text.lastIndexOf('-', on.items[0].range[0]);
    return splice(text, dash, dash, `- pull_request${newline(text)}${indentAt(text, dash)}`);
  }
  if (!isMap(on)) return text;

  const push = on.items.find((pair) => String(pair.key) === 'push');
  const start = push.key.range[0];
  if (on.flow) return splice(text, start, start, 'pull_request: null, ');
  let end = push.value?.range?.[1] ?? push.key.range[1];
  if (text[end - 1] === '\n') end -= 1;
  const lineEnd = text.indexOf('\n', end);
  const at = lineEnd === -1 ? text.length : lineEnd + 1;
  return splice(text, at, at, `${indentAt(text, start)}pull_request:${newline(text)}`);
}

const splice = (text, start, end, insert) => text.slice(0, start) + insert + text.slice(end);
const newline = (text) => (text.includes('\r\n') ? '\r\n' : '\n');
const indentAt = (text, offset) => text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);

export function addPullRequestTrigger(text) {
  const { document, value } = parse(text);
  const updated = insertTrigger(text, document);

  const expected = { ...value, on: { ...eventMap(value.on), pull_request: null } };
  let actual;
  try {
    actual = parse(updated).value;
  } catch {
    actual = {};
  }
  if (canonical({ ...actual, on: eventMap(actual.on) }) !== canonical(expected)) {
    throw new Error('this trigger layout cannot be edited safely; add pull_request by hand');
  }
  return updated;
}

const canonical = (value) => JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
    : item);
