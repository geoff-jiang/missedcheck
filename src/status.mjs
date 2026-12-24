import { posix } from 'node:path';
import { audit, git, instructionFile, localChecks, missingScripts, openRevision, otherCi, packageManagerOf, readPackage } from './audit.mjs';
import { testWorkflow } from './create.mjs';
import { choicesPath, findNew, readChoices } from './choices.mjs';
import { gh, gitHubRepository, openGitHub } from './history.mjs';
import { availableCommands, command as self } from './hook.mjs';
import { scriptsReachedBy } from './workflow.mjs';

const pass = (name, reason) => ({ status: 'pass', name, reason });
const fail = (name, reason, fix) => ({ status: 'FAIL', name, reason, fix });
const unknown = (name, reason, fix) => ({ status: 'unknown', name, reason, fix });
const some = (names, limit = 6) => names.slice(0, limit).join(', ') + (names.length > limit ? ` and ${names.length - limit} more` : '');

const lastMergedQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(last: 1, states: MERGED) { nodes { number commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
  }
}`;

// What only GitHub knows. Each part is { missing } when it cannot be read.
export function readGitHub(root) {
  let repository;
  let branch;
  let lastMerged;
  try {
    repository = gitHubRepository(root);
    const { defaultBranchRef, pullRequests } = openGitHub(root)(lastMergedQuery);
    branch = defaultBranchRef.name;
    const [latest] = pullRequests.nodes;
    lastMerged = latest ? { number: latest.number, state: latest.commits.nodes[0]?.commit.statusCheckRollup?.state } : { missing: 'no pull request has been merged yet' };
  } catch (error) {
    return { required: { missing: error.message }, lastMerged: { missing: error.message } };
  }
  const path = `repos/${repository.owner}/${repository.name}`;
  try {
    const classic = gh(`${path}/branches/${encodeURIComponent(branch)}`).protection?.required_status_checks?.contexts ?? [];
    let rules = [];
    try {
      rules = gh(`${path}/rules/branches/${encodeURIComponent(branch)}`);
    } catch (error) {
      if (!/upgrade to github/i.test(error.message)) throw error;
      return { required: { unavailable: true, branch }, lastMerged };
    }
    const checks = rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
    return { required: { branch, names: [...new Set([...classic, ...checks])] }, lastMerged };
  } catch (error) {
    return { required: { missing: error.message }, lastMerged };
  }
}

function finishHook({ files, read }, { hookRecommendations }) {
  const name = 'Claude runs your checks before finishing';
  const fix = hookRecommendations.run ? `${hookRecommendations.run} > hook.patch` : 'Add a check first, such as a "test" script in package.json.';
  if (!files.includes('.claude/settings.json')) return fail(name, 'no finish hook is committed', fix);
  let settings;
  try {
    settings = JSON.parse(read('.claude/settings.json'));
  } catch {
    return fail(name, '.claude/settings.json is not valid JSON', 'Fix .claude/settings.json.');
  }
  if (settings.disableAllHooks) return fail(name, '.claude/settings.json turns all hooks off', 'Remove "disableAllHooks" from .claude/settings.json.');
  const commands = [settings.hooks?.Stop ?? []].flat().flatMap((group) => group?.hooks ?? []).map(({ command }) => command ?? '');
  if (commands.some((command) => command.includes('.claude/hooks/missedcheck.mjs'))) {
    return files.includes('.claude/hooks/missedcheck.mjs') ? pass(name, 'the missedcheck hook is installed')
      : fail(name, 'the settings point to a hook script that is not committed', fix);
  }
  return commands.length ? unknown(name, 'another finish hook exists, and this tool cannot tell whether it blocks', 'Make a check fail, ask Claude to finish, and see whether it is sent back.')
    : fail(name, 'no finish hook is committed', fix);
}

function pullRequestTests({ files }, { workflows, package: { testScripts }, patchCandidates }) {
  const name = 'Pull requests run your tests';
  const present = workflows.filter(({ status }) => status === 'present');
  const certain = present.find(({ uncertain, reasons }) => !uncertain && !reasons.length);
  if (certain) return pass(name, certain.path);
  if (present.length) return unknown(name, `in ${present[0].path}, ${present[0].reasons.join('; ')}`, `Check that ${present[0].path} tests every pull request you expect.`);
  const outside = files.find((path) => otherCi.test(path));
  if (outside) return unknown(name, `${outside} may run them, and this tool only reads GitHub Actions`, 'Open a recent pull request and check that tests ran.');
  const unread = workflows.find(({ status, events }) => status === 'unknown' && events.includes('pull_request'));
  if (unread) return unknown(name, `cannot tell what ${unread.unreadCommands[0]} runs in ${unread.path}`, `Check that ${unread.path} runs your tests.`);
  if (!testScripts.length) return fail(name, 'package.json has no test script', 'Add a first test and a "test" script.');
  const pushed = workflows.find(({ status, testsEveryBranch }) => testsEveryBranch && ['candidate', 'unclear'].includes(status));
  const existing = workflows.find(({ status }) => ['candidate', 'unclear'].includes(status));
  const command = patchCandidates.length === 1 ? `${self} patch > ci.patch`
    : existing ? `${self} patch --workflow ${existing.path} > ci.patch` : `${self} patch --create > ci.patch`;
  return fail(name, pushed ? `${pushed.path} tests every push, but not pull requests from forks` : 'no workflow does', command);
}

function mergeBlocking({ required }, tests, { workflows }) {
  const name = 'A failing check blocks merging';
  if (required.missing) return unknown(name, required.missing, 'Sign in with "gh auth login", then run this again.');
  if (required.unavailable) return fail(name, 'this GitHub plan does not offer it for private repositories', 'Make the repository public, upgrade the plan, or agree never to merge a failing pull request.');
  const jobs = workflows.filter(({ status }) => status === 'present').flatMap(({ testJobNames }) => testJobNames ?? []);
  const matches = (check) => jobs.some((job) => check === job || check.startsWith(`${job} (`) || (job.includes('${{') && job.split('${{')[0].trim() && check.startsWith(job.split('${{')[0])));
  const matched = required.names.find(matches);
  if (matched) return pass(name, `"${matched}" is required on ${required.branch}`);
  if (required.names.length) return unknown(name, `${required.branch} requires ${some(required.names)}, and this tool cannot tell whether that includes your tests`, 'Check that one of the required checks runs your tests.');
  return fail(name, `${required.branch} requires no checks`, tests.status === 'FAIL' ? 'Make pull requests run your tests first.' : 'Require the test check for the default branch, in the repository settings under Rules.');
}

function freshClone({ lastMerged }, tests) {
  const name = 'The checks pass on a fresh clone';
  if (tests.status !== 'pass') return unknown(name, 'pull requests are not known to run them', 'Make pull requests run your tests first.');
  if (lastMerged.missing) return unknown(name, lastMerged.missing, 'Open a pull request and check that it passes.');
  if (lastMerged.state === 'SUCCESS') return pass(name, `they passed on GitHub in the last merged pull request, #${lastMerged.number}`);
  return ['FAILURE', 'ERROR'].includes(lastMerged.state) ? fail(name, `a check failed on the last merged pull request, #${lastMerged.number}`, `Find out why pull request #${lastMerged.number} failed.`)
    : unknown(name, `no finished checks were found on the last merged pull request, #${lastMerged.number}`, 'Open a pull request and check that it passes.');
}

function safety(source, report, github) {
  const tests = pullRequestTests(source, report);
  const items = [finishHook(source, report), tests];
  if (tests.status !== 'FAIL') {
    const name = 'Pull requests run your other checks';
    const { skippedChecks, skippedChecksKnown } = report;
    if (!skippedChecksKnown) items.push(unknown(name, 'part of a workflow cannot be read', 'Check that lint, type and format checks run on pull requests.'));
    else if (skippedChecks.length) items.push(fail(name, `they skip ${skippedChecks.join(', ')}`, `${self} patch --create ${skippedChecks.map((script) => `--run ${script}`).join(' ')} > checks.patch`));
    else items.push(pass(name, 'no lint, type or format script is skipped'));
  }
  return [...items, freshClone(github, tests), mergeBlocking(github, tests, report)];
}

// Copies used as data, not instructions for this repository.
export const sample = /(?:^|\/)(?:node_modules|vendor|fixtures?|__fixtures__|__tests__|tests?|templates?|examples?)\//;
const claudeFile = /(?:^|\/)CLAUDE\.md$/;
const agentsFile = /(?:^|\/)AGENTS\.md$/;

export function readInstructions({ files, read }) {
  const known = new Set(files);
  const texts = new Map();
  const text = (path) => {
    if (!texts.has(path)) texts.set(path, read(path));
    return texts.get(path);
  };
  const imports = (path) => {
    const near = (target) => posix.normalize(posix.join(posix.dirname(path), target));
    // Git stores a symbolic link as the path it points to.
    if (known.has(near(text(path).trim()))) return [near(text(path).trim())];
    const prose = text(path).replace(/```[\s\S]*?```|`[^`\n]*`/g, '');
    return [...prose.matchAll(/(?:^|\s)@([\w./-]+)/g)].map(([, target]) => near(target.replace(/\.$/, ''))).filter((target) => known.has(target));
  };
  const loaded = (path, seen = new Set()) => {
    if (seen.has(path)) return seen;
    seen.add(path);
    for (const target of imports(path)) loaded(target, seen);
    return seen;
  };
  const all = files.filter((path) => instructionFile.test(path) && !sample.test(path));
  const claude = all.filter((path) => claudeFile.test(path));
  const rootClaude = claude.filter((path) => path === 'CLAUDE.md' || path === '.claude/CLAUDE.md');
  const imported = new Set(claude.flatMap((path) => [...loaded(path)]));
  const rootFiles = [...new Set((rootClaude.length ? rootClaude : all.filter((path) => path === 'AGENTS.md')).flatMap((path) => [...loaded(path)]))];
  // Seen in a live session: see docs/evidence/instruction-loading.md.
  const neverLoaded = all.filter((path) => agentsFile.test(path) && !imported.has(path)
    && (rootClaude.length || claude.includes(path.replace(/AGENTS\.md$/, 'CLAUDE.md'))));
  return { all, rootFiles, neverLoaded, words: rootFiles.flatMap((path) => text(path).split(/\s+/).filter(Boolean)).length };
}

// shortcut: one fixed limit, revisit when real repositories show where agents start to miss rules
const tooManyWords = 1000;

function instructions(source, scripts, workspace) {
  const { all, rootFiles, neverLoaded, words } = readInstructions(source);
  if (!all.length) return [fail('Agents are told how to check their work', 'there is no AGENTS.md or CLAUDE.md', 'Add a short AGENTS.md with the check command and any unusual rules.')];
  const items = [];
  const files = rootFiles.join(' + ');
  if (words) {
    items.push(words > tooManyWords
      ? fail('Instructions are short', `every session loads ${words.toLocaleString('en-US')} words from ${files}`, 'Shorten the root instructions. Aim for under 300 words.')
      : pass('Instructions are short', `every session loads ${words} words from ${files}`));
  }
  if (!workspace) {
    const missing = [...new Set(all.filter((path) => !path.includes('/')).flatMap((path) => missingScripts(source.read(path), scripts)))];
    items.push(missing.length ? fail('Instructions match the repo', `they mention scripts that do not exist: ${some(missing)}`, `Correct or remove these scripts in the instructions: ${missing.join(', ')}.`)
      : pass('Instructions match the repo', 'every package script they mention exists'));
  }
  if (all.some((path) => agentsFile.test(path))) {
    items.push(neverLoaded.length ? fail('Claude loads every AGENTS.md', `a CLAUDE.md stops it loading ${some(neverLoaded, 3)}`, `Next to each one, add a CLAUDE.md that contains "@AGENTS.md": ${some(neverLoaded, 20)}.`)
      : pass('Claude loads every AGENTS.md', 'no CLAUDE.md hides one'));
  }
  return items;
}

function oneCommand(source, manifest, { hookRecommendations: { finish: [best] } }) {
  const name = 'One command runs every check';
  if (!best) return fail(name, 'no check command was found', 'Add a "verify" script that runs your types, lint, format and tests.');
  const { scripts } = manifest;
  if (best.commands.length > 1) return fail(name, `they are separate: ${best.commands.join(', ')}`, `Add a "verify" script that runs ${best.commands.join(' && ')}.`);
  const [command] = best.commands;
  const found = availableCommands(source, scripts, packageManagerOf(source, manifest)).find((option) => option.command === command);
  const text = found.recipe ?? [command, ...[...scriptsReachedBy(command, scripts)].flatMap((script) => [script, scripts[script]])].join('\n');
  const left = localChecks.filter(({ names, covers }) => names.some((script) => scripts[script]) && !covers.test(text)).map(({ names }) => names.find((script) => scripts[script]));
  if (!left.length) return pass(name, command);
  return found.recipe ? unknown(name, `cannot tell whether ${command} includes ${left.join(', ')}`, `Check that ${command} runs ${left.join(', ')}.`)
    : fail(name, `${command} leaves out ${left.join(', ')}`, `Make one command run ${command} and ${left.join(', ')}.`);
}

// Names that point to an account or service, so the project cannot fully run without them.
const service = /(?:KEY|SECRET|TOKEN|PASSWORD|DSN|_UR[IL])$|DATABASE/;
const provided = /^(?:ACTIONS_|GITHUB_|VERCEL_|npm_)|(?:DEBUG|PREVIEW)/;
const notApp = /(?:^|\/)(?:\.?legacy|deprecated|archived?|node_modules|tests?|__tests__|e2e|scripts?|bench\w*|fixtures?|examples?|docs?|dist|build|vendor)\/|\.(?:test|spec|config)\.|\.min\.js$/;
const codeFiles = ['js', 'cjs', 'mjs', 'jsx', 'ts', 'cts', 'mts', 'tsx', 'vue', 'svelte', 'astro'].map((extension) => `*.${extension}`);
const envSample = /(?:^|\/)\.env\.(?:example|sample|template|dist)$|(?:^|\/)\.env-(?:example|sample)$|(?:^|\/)(?:example|sample)\.env$/;
const envFile = /(?:^|\/)\.env(?:\.[\w-]+)?$/;
const secretLine = /^\s*(?:export\s+)?(\w*(?:SECRET|TOKEN|PASSWORD|PRIVATE|API_?KEY)\w*)\s*=\s*["']?([^\s"'#]{12,})/gmi;
const placeholder = /your|example|change|replace|placeholder|dummy|secret_?here|xxx|\*\*\*|[<${]|^(.)\1+$/i;

function serviceVariables({ root, revision }) {
  let found;
  try {
    found = git(root, 'grep', '-IoE', '(process|import\\.meta)\\.env(\\.|\\[.)[A-Z][A-Z0-9_]*', revision, '--', ...codeFiles);
  } catch {
    return [];
  }
  const names = found.split('\n').filter(Boolean).map((entry) => entry.slice(revision.length + 1).split(':'))
    .filter(([path]) => !notApp.test(path)).map(([, match]) => match.match(/[A-Z][A-Z0-9_]*$/)[0]);
  return [...new Set(names)].filter((name) => service.test(name) && !provided.test(name)).sort();
}

export const realSecrets = (text) => [...text.matchAll(secretLine)]
  .filter(([, key, value]) => !/PUBLIC|PUBLISHABLE/i.test(key) && !placeholder.test(value)).map(([, key]) => key);

function secrets({ files, read }, usesServices) {
  const name = 'Secrets stay out of Git';
  const leaked = files.filter((path) => envFile.test(path) && !envSample.test(path) && !sample.test(path) && realSecrets(read(path)).length);
  if (leaked.length) return fail(name, `${some(leaked)} looks like it holds a real secret`, `Ask the owner to replace the secrets in ${some(leaked)}, then remove the file from Git. Removing it alone is not enough, because it stays in the history.`);
  const ignored = files.includes('.gitignore') && /^\/?(?:\*\*\/)?(?:\.env(?:\*|\.\*)?|\*\.env)\s*$/m.test(read('.gitignore'));
  if (ignored) return pass(name, '.gitignore covers .env');
  return usesServices ? fail(name, '.gitignore does not cover .env', 'Add ".env" to .gitignore.') : pass(name, 'no committed secrets were found');
}

function repeatable(source, manifest) {
  const { files, read } = source;
  const items = [];
  let locked = true;
  let installs;
  try {
    // The workflow writer already knows when a fresh install would not be repeatable.
    installs = testWorkflow(source, manifest).match(/run: (npm ci|\w+ install --\S+)/)?.[1];
    items.push(pass('Dependencies are locked', installs ? 'a lockfile is committed' : 'there is nothing to install'));
  } catch (error) {
    locked = false;
    items.push(fail('Dependencies are locked', 'a fresh install may get different versions', error.message));
  }
  const manager = packageManagerOf(source, manifest);
  const declaredManager = manifest.packageManager?.split('@')[0];
  if (declaredManager && declaredManager !== manager) {
    items.push(fail('One package manager is used', `package.json names ${declaredManager}, but the committed lockfile is for ${manager}`, `Remove "packageManager" from package.json, or set it to the ${manager} version you use. Check what CI and deployment install with first.`));
  }
  const nodeFile = ['.nvmrc', '.node-version', '.tool-versions', 'mise.toml', '.mise.toml'].find((path) => files.includes(path));
  const declared = nodeFile ?? (manifest.volta?.node || manifest.engines?.node || manifest.devEngines?.runtime ? 'package.json' : undefined);
  items.push(declared ? pass('The Node version is declared', declared) : fail('The Node version is declared', 'no file says which version to use', 'Add a .nvmrc with the version you use, or the current LTS version from nodejs.org.'));

  const guides = files.filter((path) => /^(?:README|CONTRIBUTING|AGENTS|CLAUDE)(?:\.\w+)?$/i.test(path) || /^\.github\/CONTRIBUTING\.md$/i.test(path));
  const guideText = guides.map(read).join('\n');
  const setup = availableCommands(source, manifest.scripts, manager).find(({ name }) => /^(?:setup|bootstrap)$/.test(name));
  if (setup || locked) items.push(pass('Setup is one command', setup?.command ?? installs ?? 'there is nothing to install'));

  const names = serviceVariables(source);
  const listed = files.filter((path) => envSample.test(path)).map(read).join('\n') + guideText;
  const unlisted = names.filter((variable) => !new RegExp(`\\b${variable}\\b`).test(listed));
  const library = !manifest.private && Boolean(manifest.main || manifest.exports || manifest.module || manifest.bin);
  if (names.length && !library) {
    items.push(unlisted.length ? fail('Keys and service addresses are listed', `the code reads ${some(unlisted)}, and no example file names ${unlisted.length > 1 ? 'them' : 'it'}`, `Add these names to .env.example, without real values: ${some(unlisted, 20)}.`)
      : pass('Keys and service addresses are listed', `all ${names.length} are`));
  }
  return { items, secrets: secrets(source, names.length > 0 && !library) };
}

export function readStatus(directory, ref = 'HEAD', askGitHub = readGitHub) {
  const report = audit(directory, ref);
  const source = openRevision(directory, report.revision);
  const choices = readChoices(source);
  const manifest = readPackage(source);
  const { items: setup, secrets: secretsItem } = repeatable(source, manifest);
  const workspace = Boolean(manifest.workspaces) || source.files.includes('pnpm-workspace.yaml');
  const command = oneCommand(source, manifest, report);
  const blocking = safety(source, report, askGitHub(source.root));
  const guidance = instructions(source, manifest.scripts, workspace);
  const sections = { safety: [command, ...blocking, secretsItem], agents: [...guidance, ...setup] };
  // A hook or workflow needs a check to run, so that comes first.
  const all = [secretsItem, command, ...blocking, ...guidance, ...setup];
  const next = all.find(({ status }) => status === 'FAIL') ?? all.find(({ status }) => status === 'unknown');
  const isProtected = sections.safety.every(({ status }) => status === 'pass');
  return { revision: report.revision, protected: isProtected, sections, new: findNew(source, manifest, choices), areas: choices?.areas.length ?? 0, next };
}

const line = ({ status, name, reason }) => `  ${status.padEnd(8)} ${name}: ${reason}\n`;

function formatNew({ folders, packages, scripts, areas, unreadable }) {
  const lines = [
    ...folders.map(({ folder, files, tested }) => `${folder}/ (${files} ${files === 1 ? 'file' : 'files'}, ${tested ? 'has tests' : 'no tests'})`),
    ...packages.map((path) => `${path} is a new package`),
    ...(scripts.length ? [`new scripts: ${some(scripts)}`] : []),
    ...areas.map(({ path, risk, reason }) => `${path}${risk ? ` (${risk})` : ''}: ${reason}`),
    ...unreadable.map((commit) => `cannot compare with ${commit}, because that commit is not in this checkout`),
  ];
  return `NEW SINCE LAST REVIEW
${lines.map((text) => `  ${text}\n`).join('')}
  Paste this to your agent:
  "Look only at what is new: ${[...folders.map(({ folder }) => folder), ...packages, ...areas.map(({ path }) => path)].join(', ') || 'the changes since the last review'}. Say which
  parts could lose money, data or access if they broke, and recommend tests for those. Ask me
  what correct means before writing them. Then set "reviewedAt" in ${choicesPath} to the
  latest commit on the default branch, and update the risky areas."

`;
}

export function formatStatus({ revision, protected: isProtected, sections, new: added, areas, next }) {
  return `Commit ${revision.slice(0, 7)}. Uncommitted changes are not included.

SAFETY: ${isProtected ? 'protected' : 'not protected yet'}
${sections.safety.map(line).join('')}
AGENT-FRIENDLINESS
${sections.agents.map(line).join('')}
${added ? formatNew(added) : ''}${next ? `NEXT: ${next.name}\n  ${next.fix.trim()}` : areas ? `NEXT: nothing to fix. ${areas} risky ${areas === 1 ? 'area is' : 'areas are'} recorded in ${choicesPath}.`
    : `NEXT: test your riskiest code. Give your agent the output of:\n  ${self} handoff risks`}
`;
}
