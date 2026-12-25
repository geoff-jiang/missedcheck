import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { parse } from 'yaml';
import { isCode, isTestFile, silencersAdded, sourceStays } from '../examples/weakened-checks.mjs';
import { git, openRevision, packageManagerOf, readPackage } from './audit.mjs';
import { checksQuery, connect, outsideChecks, readOwnerReview, readPullRequests, readRequired, readReruns, readTestTimes } from './github.mjs';
import { readReviewComments } from './history.mjs';
import { code, plain } from './markdown.mjs';
import { eventMap, expandMatrix, runsTests, scriptsReachedBy } from './workflow.mjs';

// Vendored, generated, example, demo, fixture and template files are copies and output, not the team's own work.
const notOwn = /(?:^|\/)(?:node_modules|vendor|third_party|dist|generated|__generated__|fixtures?|__fixtures__|examples?|demos?|templates?)\/|\.(?:gen|generated|min)\.|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;
export const isOwn = (path) => !notOwn.test(path);

// A script that a playbook asks a team to copy. A copy counts as in use only when a workflow, a package script or another script names it.
// Tests and documents that name it do not run it. Returns { path, usedBy }, or undefined without a copy. It throws when the repository cannot be searched.
export function copiedScript({ files, grep: search }, name) {
  const path = files.find((file) => isOwn(file) && (file === name || file.endsWith(`/${name}`)));
  if (!path) return undefined;
  const named = search(name.replaceAll('.', String.raw`\.`), '.').find((hit) => hit.path !== path && isOwn(hit.path) && !isTestFile(hit.path) && !/\.(?:mdx?|txt|rst|adoc)$/i.test(hit.path));
  return { path, usedBy: named?.path };
}

export const bot = /\[bot\]|-bot@|^(?:renovate|dependabot|greenkeeper)/i;
const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/;
// What a command or script checks. quiet-check reads scripts with the same patterns.
export const kinds = {
  tests: /(?:^|[\s:/])(?:vitest|jest|mocha|ava|uvu|playwright test|cypress run|deno test|node (?:\S+ )*--test|tests?(?::[\w:-]+)?)(?=\s|$)/,
  types: /\b(?:vue-)?tsc\b|\btsgo\b|svelte-check|astro check|type-?check|check[-:]types/,
  lint: /\blint(?::[\w-]+)?\b|eslint|oxlint|\bbiome (?:ci|check|lint)\b|stylelint|\bxo\b/,
};
const installing = /\b(?:install|add)\b|\bnpm ci\b/;
// Commands that prepare a job, look at something or report, and so check nothing themselves. `if`, `VAR=x`, `(` and the like can come before one, and `VAR=$(` before the command it runs.
const preparing = new RegExp(`^(?:(?:if|elif|then|else|do|while|until|!|sudo|time)\\s+|\\w+=(?:"(?:[^"$]|\\$(?!\\())*"|'[^']*'|(?:\\$\\{\\{[^}]*\\}\\}|(?!\\$\\{\\{)[^\\s"'(])*)(?:\\s+|$)|\\w+="?\\$\\(|[({]\\s*)*(?:$|[-[)}:]|(?:${[
  'if|then|else|do|fi|done|for|case|esac|exit|true|false|test|set|unset|export|read|sleep|echo|printf|cat|cd|ls|pwd|mkdir|rm|cp|mv|ln|touch|chmod|chown|date|command|which|find|grep|sed|awk|jq|sort|head|tail|tee|cut|tr|wc|diff|curl|wget|tar|zip|unzip|sha256sum|systemctl|sysctl',
  'git|gh|corepack\\s+(?:enable|prepare|use)|node\\s+(?:-p|--print)|nvm|rustup|pip3?|apt|apt-get|brew|(?:npm|pnpm|yarn|bun)\\s+(?:i|audit|cache|config|set|get|pack|publish|version|view|list|ls|dedupe|fetch|store)|yarn(?:\\s+--?\\S+)*\\s*$|\\w+\\s+(?:-v|--version)',
].join('|')})(?=[\\s)]|$))`);
// An action may check something when its name says so. shortcut: an action with another name is taken to check nothing, read its action.yml when one is missed.
const checkingAction = /\b(?:tests?|(?!commitlint)\w*lint(?:er)?|typecheck|cypress|playwright|pre-commit|jest|vitest|pytest|mypy|pyright|ruff|tox|nox)\b/i;

const lazy = (compute) => {
  let result;
  return () => (result ??= attempt(compute));
};

function attempt(compute) {
  try {
    return compute();
  } catch (error) {
    return { missing: plain(error.message).slice(0, 300) };
  }
}

// The first reason among facts that could not be read, or undefined.
export const firstMissing = (...facts) => facts.find((fact) => fact?.missing)?.missing;

// Many `revision:path` names in one process, as { name -> text }. A name that is not a file is left out.
export function readBlobs(root, names) {
  const found = new Map();
  const wanted = names.filter((name) => !/[\n\r]/.test(name));
  if (!wanted.length) return found;
  const out = execFileSync('git', ['-C', root, 'cat-file', '--batch'], {
    input: wanted.map((name) => `${name}\n`).join(''), maxBuffer: 1024 ** 3, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let at = 0;
  for (const name of wanted) {
    const end = out.indexOf('\n', at);
    const [, type, size] = out.toString('utf8', at, end).split(' ');
    at = end + 1;
    // "<name> missing" has no content after it.
    if (size === undefined) continue;
    if (type === 'blob') found.set(name, out.toString('utf8', at, at + Number(size)));
    at += Number(size) + 1;
  }
  return found;
}

// Many files of one revision, as { path -> text }. A path that is not in the revision is left out.
function readAll({ root, revision }, paths) {
  const blobs = readBlobs(root, paths.map((path) => `${revision}:${path}`));
  return new Map(paths.filter((path) => blobs.has(`${revision}:${path}`)).map((path) => [path, blobs.get(`${revision}:${path}`)]));
}

function grep({ root, revision }, pattern, pathspecs) {
  let out;
  try {
    // -P, because \b and \s in an -E pattern match nothing on macOS.
    out = git(root, 'grep', '-I', '-n', '-z', '-P', '--no-color', '-e', pattern, revision, '--', ...pathspecs);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  const hits = [];
  for (const [, path, line, text] of out.matchAll(/([^\0\n]+)\0(\d+)\0([^\n]*)\n?/g)) {
    const file = path.slice(revision.length + 1);
    if (isOwn(file)) hits.push({ path: file, line: Number(line), text });
  }
  return hits;
}

const globToRegExp = (glob) => new RegExp(`^${glob.replace(/^\.\//, '').replace(/\/$/, '').split('**').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*')}$`);

function readPackages(source, manifest) {
  const { files, read } = source;
  const globs = [manifest.workspaces?.packages ?? manifest.workspaces ?? []].flat().filter((glob) => typeof glob === 'string');
  if (files.includes('pnpm-workspace.yaml')) globs.push(...(parse(read('pnpm-workspace.yaml'))?.packages ?? []));
  const include = globs.filter((glob) => !glob.startsWith('!')).map(globToRegExp);
  const exclude = globs.filter((glob) => glob.startsWith('!')).map((glob) => globToRegExp(glob.slice(1)));
  const dirs = files.filter((path) => path.endsWith('/package.json') && isOwn(path)).map((path) => posix.dirname(path))
    .filter((dir) => include.some((pattern) => pattern.test(dir)) && !exclude.some((pattern) => pattern.test(dir)));
  const texts = readAll(source, dirs.map((dir) => `${dir}/package.json`));
  return [{ dir: '.', manifest }, ...dirs.map((dir) => {
    try {
      return { dir, manifest: { scripts: {}, ...JSON.parse(texts.get(`${dir}/package.json`)) } };
    } catch {
      return { dir, manifest: { missing: `${code(`${dir}/package.json`)} could not be parsed` } };
    }
  })];
}

const prepares = (command) => (installing.test(command) && !/^(?:make|just|task)\s/.test(command)) || command.split('|').every((part) => preparing.test(part.trim()));
const commandsOf = (run, matrix) => (typeof run === 'string' ? expandMatrix(run, matrix).replace(/\\\r?\n/g, ' ').split(/\n|&&|\|\||;/) : [])
  .map((command) => command.trim()).filter((command) => command && !command.startsWith('#'));

function runsOf(command, scripts) {
  if (prepares(command)) return [];
  const reached = [...scriptsReachedBy(command, scripts)];
  const text = [command, ...reached.flatMap((name) => [name, scripts[name]])];
  const found = Object.entries(kinds).filter(([, pattern]) => text.some((part) => pattern.test(part))).map(([kind]) => kind);
  return !found.includes('tests') && runsTests(command, scripts) ? ['tests', ...found] : found;
}

// The steps of a job, with those of the composite actions of this repository in place of the steps that use them. Actions such as nick-fields/retry are given the command they run.
function stepsOf(steps, actions, depth = 0) {
  return (Array.isArray(steps) ? steps : []).flatMap((step) => {
    const action = /^\.\.?\//.test(step?.uses ?? '') && depth < 5 ? actions.get(posix.normalize(step.uses).replace(/\/$/, '')) : undefined;
    return action ? stepsOf(action, actions, depth + 1) : [{ ...step, run: step?.run ?? step?.with?.run ?? step?.with?.command }];
  });
}

// What a job runs that nobody here knows, so that "it runs no tests" cannot be said. A script of package.json is known by its name and its text, but a name such as `ci` says too little.
function unsureOf(steps, commands, scripts) {
  const known = (script) => script && !/^(?:ci|check|verify|validate|all|unit|e2e|coverage)$/.test(script);
  const strange = commands.filter((each) => !prepares(each) && !runsOf(each, scripts).length && !known([...scriptsReachedBy(each, scripts)][0]));
  // Lines are split without a shell parser, so some are the rest of a string. One that starts like a command says more.
  const command = strange.find((each) => /^[\w./]/.test(each)) ?? strange[0];
  const action = steps.map((step) => String(step?.uses ?? '').split('@')[0]).find((uses) => /^\.\.?\//.test(uses) || checkingAction.test(uses));
  const found = command ? `runs ${code(command.length > 60 ? `${command.slice(0, 60)}…` : command)}` : action && `uses the action ${code(action)}`;
  return found && `it ${found}, which this tool does not know`;
}

// Why a pull request may run a check that was not seen here. "No job runs the tests" can be said only when this is empty.
export const unseen = (workflows) => [
  ...workflows.filter(({ missing }) => missing).map(({ missing }) => missing),
  ...workflows.filter(({ targeted }) => targeted).map(({ path }) => `${code(path)} runs on ${code('pull_request_target')}, which this tool does not read`),
  ...workflows.filter(({ onPullRequest }) => onPullRequest).flatMap(({ jobs }) => jobs).filter(({ unreadable, unsure }) => unreadable ?? unsure).map(({ name, unreadable, unsure }) => `${code(name)}: ${unreadable ?? unsure}`),
];

// A job as GitHub shows it. A call to a workflow in this repository becomes that workflow's jobs, named "caller / job".
function readJobs(value, scripts, workflows, actions, trail = []) {
  return Object.entries(value?.jobs ?? {}).flatMap(([id, job]) => {
    const name = typeof job?.name === 'string' ? job.name : id;
    const needs = [job?.needs ?? []].flat();
    const base = { id, top: id, name, needs, matrix: Boolean(job?.strategy?.matrix), conditional: job?.if !== undefined, condition: String(job?.if ?? ''), commands: [], runs: [] };
    if (typeof job?.uses !== 'string') {
      const steps = stepsOf(job?.steps, actions);
      const commands = steps.flatMap(({ run }) => commandsOf(run, job.strategy?.matrix));
      return [{ ...base, commands, runs: [...new Set(commands.flatMap((command) => runsOf(command, scripts)))], unsure: unsureOf(steps, commands, scripts) }];
    }
    const path = /^\.\/(\.github\/workflows\/[^/@]+\.ya?ml)$/.exec(job.uses)?.[1];
    if (!path || !workflows.has(path) || trail.includes(path)) return [{ ...base, unreadable: `it calls ${code(job.uses)}, which this tool cannot read` }];
    return readJobs(workflows.get(path), scripts, workflows, actions, [...trail, path]).map((called) => ({
      ...called, id: `${id}/${called.id}`, top: id, name: `${name} / ${called.name}`, needs: [...needs, ...called.needs.map((need) => `${id}/${need}`)],
      matrix: called.matrix || base.matrix, conditional: called.conditional || base.conditional,
    }));
  });
}

// The steps of a workflow that run tests, by the name GitHub shows. Browser tests are left out: they are slow for other reasons.
function testStepNames(value, scripts) {
  return Object.values(value?.jobs ?? {}).flatMap((job) => (Array.isArray(job?.steps) ? job.steps : [])).flatMap((step) => {
    if (installing.test(step?.run) || !commandsOf(step?.run).some((each) => runsOf(each, scripts).includes('tests'))) return [];
    const reached = [step.run, ...[...scriptsReachedBy(step.run, scripts)].map((name) => scripts[name])].join('\n');
    return /playwright|cypress/.test(reached) ? [] : [step.name ?? `Run ${step.run.trim().split('\n')[0]}`];
  });
}

// Whether a workflow runs on pull requests as they change, and into which branches. One that runs when a pull request closes is a release job, not a check.
function pullRequestTrigger(events) {
  const { types, branches, 'branches-ignore': ignored } = events.pull_request ?? {};
  const list = (value) => [value ?? []].flat().map(String);
  const matches = (globs, branch) => globs.reduce((found, glob) => (glob.startsWith('!') ? found && !globToRegExp(glob.slice(1)).test(branch) : found || globToRegExp(glob).test(branch)), false);
  return {
    onPullRequest: 'pull_request' in events && (!types || list(types).includes('synchronize')),
    into: (branch) => (branches ? matches(list(branches), branch) : !matches(list(ignored), branch)),
  };
}

function readWorkflows(source, scripts) {
  const paths = source.files.filter((path) => workflowFile.test(path));
  const texts = readAll(source, paths);
  const values = new Map();
  const broken = new Map();
  for (const path of paths) {
    try {
      values.set(path, parse(texts.get(path)) ?? {});
    } catch {
      broken.set(path, 'the YAML could not be parsed');
    }
  }
  const actions = new Map();
  for (const [path, text] of readAll(source, source.files.filter((file) => /(?:^|\/)action\.ya?ml$/.test(file)))) {
    try {
      const steps = parse(text)?.runs?.steps;
      if (steps) actions.set(posix.dirname(path), steps);
    } catch { /* an action that cannot be parsed stays a step this tool does not know */ }
  }
  return paths.map((path) => {
    if (broken.has(path)) return { path, missing: `${code(path)}: ${broken.get(path)}`, onPullRequest: false, jobs: [] };
    const value = values.get(path);
    const events = eventMap(value.on);
    const { paths: only, 'paths-ignore': ignored } = events.pull_request ?? {};
    const jobs = readJobs(value, scripts, values, actions);
    // Bots such as labelers run on pull_request_target too. One that runs checks, or calls other workflows of this repository, may be the pull request checks.
    const targeted = 'pull_request_target' in events && (jobs.some(({ runs }) => runs.length) || Object.values(value.jobs ?? {}).some((job) => /^\.\/\.github\/workflows\//.test(job?.uses ?? '')));
    return { path, value, ...pullRequestTrigger(events), targeted, filtered: Boolean(only || ignored), jobs };
  });
}

function readCommits({ root, revision }) {
  if (git(root, 'rev-parse', '--is-shallow-repository').trim() === 'true') throw new Error('this is a shallow clone, so its history is incomplete');
  const log = git(root, '-c', 'core.quotePath=false', 'log', '--first-parent', '-m', '--no-renames', '--since=90.days.ago', '--numstat', '--format=%x01%H%x02%an%x02%ae%x02%cI%x02%s', revision);
  return log.split('\x01').slice(1).flatMap((entry) => {
    const [header, ...lines] = entry.split('\n');
    const [sha, name, email, date, ...subject] = header.split('\x02');
    if (bot.test(`${name} ${email}`)) return [];
    const files = lines.filter((line) => line.includes('\t') && !line.endsWith('"')).map((line) => line.split('\t'))
      .filter(([, , path]) => isOwn(path)).map(([added, deleted, path]) => ({ path, added: Number(added) || 0, deleted: Number(deleted) || 0 }));
    return [{ sha, subject: subject.join('\x02'), author: email, date, files }];
  });
}

// Git's -G takes extended regular expressions: this finds the commits whose patch mentions what silencersAdded then counts.
const silencerLines = String.raw`\.(skip|only|fixme)[.[:alnum:]_]*[[:space:]]*\(|x(it|test|describe|context|specify)[.[:alnum:]_]*[[:space:]]*\(|fdescribe|(eslint|oxlint)-disable|biome-ignore|@ts-(ignore|expect-error|nocheck)`;
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Commits of the last 90 days that add a net new skip or silencer, or delete a test file while the code it tests stays and the test did not move.
// { total: commits looked at, found: [{ sha, subject, date, kinds, deleted }] }
function readWeakenings({ root, revision }) {
  if (git(root, 'rev-parse', '--is-shallow-repository').trim() === 'true') throw new Error('this is a shallow clone, so its history is incomplete');
  const list = (...args) => git(root, '-c', 'core.quotePath=false', 'log', '--first-parent', '-m', '--no-renames', '--since=90.days.ago', ...args, revision);
  const tree = new Set(git(root, 'ls-tree', '-r', '-z', '--name-only', revision).split('\0').filter(Boolean));
  const withSilencer = new Set(list('-G', silencerLines, '--format=%H').split('\n').filter(Boolean));
  const commits = list('--name-status', '--format=%x01%H%x02%an%x02%ae%x02%s').split('\x01').slice(1).flatMap((entry) => {
    const [header, ...lines] = entry.split('\n');
    const [sha, name, email, ...subject] = header.split('\x02');
    if (bot.test(`${name} ${email}`)) return [];
    const changes = lines.filter((line) => line.includes('\t') && !line.endsWith('"')).map((line) => line.split('\t')).filter(([, path]) => isOwn(path));
    return [{ sha, subject: subject.join('\x02'), changes }];
  });
  const found = [];
  for (const { sha, subject, changes } of commits) {
    const stem = (path) => path.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
    const added = changes.filter(([status, path]) => status === 'A' && isTestFile(path)).map(([, path]) => stem(path));
    const deleted = changes.filter(([status, path]) => status === 'D' && isTestFile(path) && !added.includes(stem(path)) && sourceStays(path, tree)).map(([, path]) => path);
    const kinds = [];
    if (withSilencer.has(sha)) {
      const parent = git(root, 'rev-list', '--parents', '-n', '1', sha).trim().split(' ')[1] ?? emptyTree;
      const patch = git(root, '-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--text', '--no-renames', parent, sha);
      for (const part of patch.split(/^diff --git /m).slice(1)) {
        const path = /^\+\+\+ b\/(.+)$/m.exec(part)?.[1];
        const hunks = part.search(/^@@/m);
        if (path && hunks >= 0 && isOwn(path) && isCode(path)) kinds.push(...silencersAdded(part.slice(hunks), path).map(({ kind }) => kind));
      }
    }
    if (kinds.length || deleted.length) found.push({ sha, subject, kinds: [...new Set(kinds)], deleted });
  }
  return { total: commits.length, found };
}

// What can be read about a revision, each fact only when first asked for and then once.
// Anything that cannot be read is { missing: 'reason' }. A stand-in for GitHub can be passed as `github`.
/**
 * @param {string} directory
 * @param {{ ref?: string, github?: any }} [options]
 */
export function readFacts(directory, { ref = 'HEAD', github } = {}) {
  const opened = openRevision(directory, ref);
  const source = { ...opened, grep: (pattern, ...pathspecs) => grep(opened, pattern, pathspecs), readAll: (paths) => readAll(opened, paths) };
  const api = lazy(() => github ?? connect(opened.root));
  const manifest = lazy(() => readPackage(source));
  const scripts = () => manifest().scripts ?? manifest();
  const workflows = lazy(() => readWorkflows(source, manifest().scripts ?? {}));
  const packages = lazy(() => (manifest().missing ? manifest() : readPackages(source, manifest())));
  const needGitHub = (read) => lazy(() => {
    if (api().missing) return api();
    return read(api());
  });
  return {
    source,
    github: api,
    get manifest() { return manifest(); },
    get scripts() { return scripts(); },
    get manager() { return manifest().missing ? manifest() : packageManagerOf(source, manifest()); },
    get packages() { return packages(); },
    get workflows() { return workflows(); },
    commits: lazy(() => readCommits(source)),
    weakenings: lazy(() => readWeakenings(source)),
    required: needGitHub((connection) => readRequired(connection.rest, connection, connection.rest(`repos/${connection.owner}/${connection.name}`).default_branch)),
    // Pull request runs of the workflows that run tests, and those that passed on a later attempt after an earlier one failed.
    reruns: needGitHub((connection) => {
      if (workflows().missing) return workflows();
      const paths = new Set(workflows().filter(({ onPullRequest, jobs }) => onPullRequest && jobs.some(({ runs }) => runs.includes('tests'))).map(({ path }) => path));
      return readReruns(connection.rest, connection, paths);
    }),
    // How long tests take in pull request runs: [{ path, runs, median }], in seconds.
    testTimes: needGitHub((connection) => {
      if (workflows().missing) return workflows();
      const wanted = workflows().filter(({ onPullRequest, value }) => onPullRequest && value).map(({ path, value }) => ({ path, steps: testStepNames(value, manifest().scripts ?? {}) })).filter(({ steps }) => steps.length);
      return readTestTimes(connection.rest, connection, wanted);
    }),
    // Checks on the newest merged pull requests that come from outside GitHub Actions: { names, of: pull requests looked at }.
    outsideChecks: needGitHub((connection) => {
      const { nodes } = connection.graphql(checksQuery).pullRequests;
      return { names: outsideChecks(nodes), of: nodes.length };
    }),
    reviewComments: needGitHub((connection) => readReviewComments(connection.graphql)),
    ownerReview: needGitHub((connection) => readOwnerReview(connection.rest, connection, connection.rest(`repos/${connection.owner}/${connection.name}`).default_branch)),
    pullRequests: needGitHub((connection) => readPullRequests(connection.graphql).map((pr) => ({ ...pr, files: pr.files.filter(({ path }) => isOwn(path)) }))),
    // The same pull requests with every file, because the size limit of the lane check counts files that `pullRequests` leaves out as copies.
    pullRequestSizes: needGitHub((connection) => readPullRequests(connection.graphql)),
  };
}
