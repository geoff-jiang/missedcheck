import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { code } from './markdown.mjs';

// "npm test" needs no "run". pnpm, Yarn and Bun allow that for every script.
const scriptCall = /(?:^|&&|\|\||;|\s)(?:(?:npm|pnpm|yarn|bun|nub)\s+(?:(?:run|run-script)\s+["']?(\/\^?[\w:.-]+\*?\/|[\w:.-]+)|(test[\w:.-]*))|(?:pnpm|yarn|bun|nub)\s+(\w[\w:.-]*))/gm;
const parallelScripts = /(?:^|\s)(?:run-[ps]|npm-run-all)\s+([^&|;\n]+)/gm;
const testRunner = /(?:^|\s)(vitest|jest|mocha|uvu|playwright test|node (?:-\S+ )*--test|deno test)(?=\s|$)/m;
const installs = /\b(?:add|install|i)\b/;
const unreadRunner = /^(?:(?:pnpm|yarn|npx|bunx)\s+)?(?:just|make|task|mise|turbo|nx|moon)\s/;
const scriptRunner = /^(?:\w+=\S+\s+)*(?:\.\.?\/|(?:node|npm|pnpm|yarn|bun|npx|bunx|nub|deno|bash|sh)\s)/;
// npm's placeholder, or a runner that waits for edits.
export const neverPasses = /no test specified|--watch(?:All)?(?!\S*=false)\b|\b(?:vitest|jest) watch\b/;
// Logging in to a container registry is how a workflow that pushes images starts. `push: true` of an action is read as `--push`.
const sensitiveStep = /publish|deploy|release|gh-pages|changesets\/action|wrangler-action|(?<!@)\bvercel\b|twine upload|s3 sync|--push\b|(?:docker|podman|compose)(?:\/login-action| login| push)|\bgit\b[^;&|\n]*\spush(?![\w.-])|lerna version/i;
// Actions that only prepare or report. Any other one can use the token of the workflow without naming it.
const harmlessAction = /^(?:actions\/(?:checkout|cache|upload-artifact|download-artifact)|(?:actions|docker|browser-actions)\/setup-[\w-]+|pnpm\/action-setup|oven-sh\/setup-bun|denoland\/setup-deno|ruby\/setup-ruby|astral-sh\/setup-uv|jdx\/mise-action|step-security\/harden-runner|dorny\/paths-filter|tj-actions\/changed-files|codecov\/codecov-action|coverallsapp\/github-action|cypress-io\/github-action)(?:\/[\w./-]+)?@/;
const hostedRunner = /^(?:ubuntu|windows|macos)-(?:latest|slim|\d[\d.]*)(?:-(?:arm|intel|large|xlarge|vs\d+))?$/i;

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
    const values = matrixValues(matrix, key).filter((value) => typeof value === 'string');
    return values.length ? values.map((value) => line.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (match, name) => (name === key ? value : match))) : [line];
  }).join('\n');
}

export function runsOnEveryBranch(events) {
  const { branches, tags, 'tags-ignore': tagsIgnore, ...filters } = events.push ?? {};
  return 'push' in events && !Object.keys(filters).length
    && (branches ? asList(branches).includes('**') && !branches.some((name) => name.startsWith('!')) : !tags && !tagsIgnore);
}

export function eventMap(on) {
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((event) => [event, null]));
  return on ?? {};
}

const grantsWrite = (permissions) =>
  permissions === 'write-all' || Object.values(permissions ?? {}).includes('write');

const asList = (value) => (Array.isArray(value) ? value : []);

const matrixValues = (matrix, key) => [...asList(matrix?.[key]), ...asList(matrix?.include).map((entry) => entry?.[key])];

// The runners a job asks for, with those its matrix lists. A group of runners stays an object, whose name nobody here knows.
const runnersOf = (job) => [job?.['runs-on'] ?? []].flat().flatMap((label) => {
  const listed = matrixValues(job.strategy?.matrix, /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(label)?.[1]).filter(Boolean).flat();
  return listed.length ? listed : [label];
}).map((label) => (typeof label === 'string' ? label : JSON.stringify(label)));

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
  /** @type {any} */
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
  const access = new Set();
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
      if (step.if !== undefined) reasons.add(`the test step in job ${code(id)} is conditional`);
      if (step['continue-on-error']) reasons.add(`the test step in job ${code(id)} is allowed to fail`);
      if (step['working-directory']) reasons.add(`the test step in job ${code(id)} runs in another directory`);
      if (/\||\bset \+e\b/.test(step.run)) reasons.add(`the shell command in job ${code(id)} may hide a test failure`);
    }
    if (!jobRunsTests) continue;
    if (job.if !== undefined) reasons.add(`job ${code(id)} is conditional`);
    if (job['continue-on-error']) reasons.add(`job ${code(id)} is allowed to fail`);
  }
  if (!result.tests.length) {
    if (result.unreadCommands.length) result.status = 'unknown';
    return result;
  }

  result.testJobNames = testJobNames(value.jobs, result.tests.map(({ job }) => job));
  const jobs = Object.values(value.jobs);
  // GitHub ignores case in an expression, and a line break in one is a space.
  const whole = JSON.stringify(value).replace(/\\[nrt]/g, ' ');
  if (grantsWrite(value.permissions) || jobs.some((job) => grantsWrite(job?.permissions))) {
    access.add('it grants write permissions');
  }
  if (jobs.some((job) => job?.secrets) || /\bsecrets\s*(?:\.\s*(?!GITHUB_TOKEN\b)\w|\[|\))/i.test(whole)) {
    access.add('it uses repository secrets, which pull requests from forks do not receive');
  }
  const strange = jobs.flatMap(runnersOf).find((runner) => !hostedRunner.test(runner));
  if (/self-hosted/i.test(JSON.stringify(jobs.map((job) => [job?.['runs-on'], job?.strategy?.matrix])))) {
    access.add('it uses a self-hosted runner, which would execute pull-request code');
  } else if (strange) risks.add(`it runs on ${code(strange)}, which may be a machine of your own that would execute pull-request code`);
  const publishes = jobs.some((job) => job?.environment || sensitiveStep.test(job?.uses) || asList(job?.steps).some((step) => {
    const run = expandMatrix(String(step?.run ?? ''), job.strategy?.matrix);
    return [run, step?.uses, step?.with?.push && '--push', ...[...scriptsReachedBy(run, scripts)].map((name) => scripts[name])].some((part) => sensitiveStep.test(part));
  }));
  if (publishes) risks.add('it appears to publish, deploy, or release');
  // Without `permissions`, the token of a workflow may be allowed to write.
  const open = value.permissions ? [] : jobs.filter((job) => job && !job.permissions);
  if (open.length && /\bGITHUB_TOKEN\b|\bgithub\s*(?:\.\s*token\b|\[\s*'token')|toJSON\(\s*github\s*\)/i.test(whole)) (publishes ? access : risks).add('it uses its token, which may be allowed to write');
  const unknown = open.flatMap((job) => [job.uses, ...asList(job.steps).map((step) => step?.uses)]).find((uses) => typeof uses === 'string' && !harmlessAction.test(uses));
  if (unknown) risks.add(`it uses ${code(unknown)}, which this tool does not know, and its token may be allowed to write`);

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
  } else if (access.size) {
    // What each step does with that access cannot be told from its text, so no step is judged.
    result.status = 'unsupported';
    for (const each of [...access, ...risks]) reasons.add(each);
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
  /** @type {any} */
  const on = document.get('on', true);
  if (isScalar(on)) return splice(text, on.range[0], on.range[1], `[${text.slice(...on.range)}, pull_request]`);
  if (isSeq(on) && on.flow) {
    const end = /** @type {any} */ (on.items.at(-1)).range[1];
    return splice(text, end, end, ', pull_request');
  }
  if (isSeq(on)) {
    const dash = text.lastIndexOf('-', /** @type {any} */ (on.items[0]).range[0]);
    return splice(text, dash, dash, `- pull_request${newline(text)}${indentAt(text, dash)}`);
  }
  if (!isMap(on)) return text;

  /** @type {any} */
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
