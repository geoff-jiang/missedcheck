import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { parse } from 'yaml';
import { hookCommandLine, isCheck, recommendHooks } from './hook.mjs';
import { addPullRequestTrigger, inspectWorkflow, isTestScript, pullRequestCommands } from './workflow.mjs';

export const instructionFile = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$|^\.github\/copilot-instructions\.md$|^\.cursorrules$|^\.cursor\/rules\//;
const hookFile = /^\.husky\/[^_./][^/]*$|^\.githooks\/|^\.?lefthook\.ya?ml$|^\.pre-commit-config\.yaml$|^\.cursor\/hooks\.json$|^\.codex\/hooks\.json$/;
const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/;

export const otherCi = /^(?:\.circleci\/config\.ya?ml|\.travis\.yml|\.gitlab-ci\.yml|azure-pipelines\.ya?ml|bitrise\.yml|Jenkinsfile|\.buildkite\/|\.woodpecker(?:\/|\.ya?ml$)|\.drone\.yml|\.cirrus\.yml)/;
export const localChecks = [
  { names: ['lint', 'lint:check', 'lint:ci', 'lint:all'], covers: /\blint\b|eslint|oxlint|\bbiome (?:ci|check|lint)\b|\bxo\b|\bstandard\b/i },
  { names: ['typecheck', 'type-check', 'check-types', 'check:types', 'types:check', 'typecheck:all'], covers: /type-?check|check[-:]types|\b(?:vue-)?tsc\b|\btsgo\b|svelte-check|astro check|\btypes?\b/i },
  { names: ['format:check', 'format-check', 'check:format', 'check-format', 'fmt:check', 'prettier:check'], covers: /format|\bfmt\b|prettier|\bbiome (?:ci|check|format)\b|\blint\b/i },
];

// Checks people can run locally that no pull request runs, or undefined when it cannot be sure.
export function findSkippedChecks({ files, read }, scripts, workflows) {
  if (!workflows.length || files.some((path) => otherCi.test(path))) return undefined;
  // The other patch already puts a "candidate" or "unclear" workflow on pull requests.
  const commands = workflows.map(({ path, status }) => pullRequestCommands(read(path), scripts, ['candidate', 'unclear'].includes(status)));
  if (commands.includes(undefined)) return undefined;
  const text = commands.join('\n');
  return localChecks.filter(({ covers }) => !covers.test(text))
    .map(({ names }) => names.find((name) => scripts[name] && isCheck(name, scripts))).filter(Boolean);
}

const unknowns = [
  'GitHub merge requirements are not visible from a checkout, so a check that runs may still not block merging.',
  'Checks and hooks were read, not run. This audit is not evidence that they pass or block.',
];

const workspaceLayout = 'the repository is a multi-package workspace';

export class NeedsChoice extends Error {}

export function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function openRevision(directory, ref) {
  let root;
  try {
    root = git(directory, 'rev-parse', '--show-toplevel').replace(/\n$/, '');
  } catch {
    throw new Error(`${directory} is not a Git checkout`);
  }
  let revision;
  try {
    revision = git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`).trim();
  } catch {
    throw new Error(`${ref} is not a commit in this checkout`);
  }
  const files = git(root, 'ls-tree', '-r', '-z', '--name-only', revision).split('\0').filter(Boolean);
  return { root, revision, files, read: (path) => git(root, 'cat-file', 'blob', `${revision}:${path}`) };
}

export function readPackage({ files, read }) {
  if (!files.includes('package.json')) throw new Error('no package.json at the root of this revision');
  try {
    const manifest = JSON.parse(read('package.json'));
    return { ...manifest, scripts: manifest.scripts ?? {} };
  } catch {
    throw new Error('package.json could not be parsed');
  }
}

export const lockfileOf = { npm: ['package-lock.json', 'npm-shrinkwrap.json'], pnpm: ['pnpm-lock.yaml'], yarn: ['yarn.lock'], bun: ['bun.lock', 'bun.lockb'] };

// Yarn 2 and later, whose commands differ from Yarn 1.
export const isBerry = ({ files, read }) => files.includes('yarn.lock') && read('yarn.lock').includes('__metadata:');

export function packageManagerOf({ files }, { packageManager }) {
  const declared = packageManager?.split('@')[0];
  const locked = Object.keys(lockfileOf).filter((name) => lockfileOf[name].some((path) => files.includes(path)));
  // The lockfile shows what the repository really installs with, even when package.json names another tool.
  if (lockfileOf[declared] && (locked.includes(declared) || locked.length !== 1)) return declared;
  return ['pnpm', 'yarn', 'bun'].find((name) => locked.includes(name)) ?? 'npm';
}

function layoutReasons({ files, read }, manifest) {
  const reasons = [];
  const pnpmWorkspace = files.includes('pnpm-workspace.yaml') && parse(read('pnpm-workspace.yaml'))?.packages;
  if (manifest.workspaces || pnpmWorkspace) reasons.push(workspaceLayout);
  return reasons;
}

export function missingScripts(text, scripts) {
  const mentioned = [...text.matchAll(/\b(?:npm|pnpm|yarn|bun) run ([\w:-]+)/g)].map(([, name]) => name);
  return [...new Set(mentioned)].filter((name) => !(name in scripts));
}

function buildQuestions({ workflows, patchCandidates, instructions, locks, uncovered, source, scripts, workspace }) {
  const questions = [];
  if (patchCandidates.length > 1) {
    questions.push({ files: patchCandidates, question: 'Which workflow should also run on pull requests?' });
  }
  for (const { path, status, reasons, uncertain } of workflows) {
    if (status === 'unclear') {
      questions.push({ files: [path], question: `Should this workflow run on pull requests? It needs a decision because ${reasons.join('; ')}.` });
    } else if (status === 'present' && uncertain) {
      questions.push({ files: [path], question: `Does this check cover every pull request you expect? Note that ${reasons.join('; ')}.` });
    }
  }
  // With tests already on pull requests, scripts CI leaves out are usually deliberate.
  if (uncovered.length && !workflows.some(({ status }) => status === 'present')) {
    const unread = workflows.filter(({ unreadCommands }) => unreadCommands.length);
    questions.push(unread.length
      ? { files: ['package.json', ...unread.map(({ path }) => path)], question: `Does CI run these test scripts: ${uncovered.join(', ')}? This tool could not tell what ${[...new Set(unread.flatMap(({ unreadCommands }) => unreadCommands))].join(', ')} run.` }
      : { files: ['package.json'], question: `No workflow was seen running these test scripts: ${uncovered.join(', ')}. Should CI run them? "patch --create" writes a pull request workflow for \`test\`.` });
  }
  if (locks.length > 1) {
    questions.push({ files: locks, question: 'Which package manager is current? More than one lockfile is committed.' });
  }
  for (const path of workspace ? [] : instructions.filter((file) => !file.includes('/'))) {
    const missing = missingScripts(source.read(path), scripts);
    if (missing.length) {
      questions.push({ files: [path, 'package.json'], question: `The instructions mention scripts that package.json does not define: ${missing.join(', ')}. Which is right?` });
    }
  }
  return questions;
}

export function audit(directory, ref = 'HEAD') {
  const source = openRevision(directory, ref);
  const manifest = readPackage(source);
  const { scripts } = manifest;
  const { files, read } = source;
  const layout = layoutReasons(source, manifest);

  const workflows = files.filter((path) => workflowFile.test(path))
    .map((path) => ({ path, ...inspectWorkflow(read(path), scripts) }));
  const scriptsIn = (list) => new Set(list.flatMap(({ tests }) => tests.flatMap((entry) => entry.scripts)));
  const testScripts = Object.keys(scripts).filter(isTestScript);
  const covered = scriptsIn(workflows);
  // "test:coverage" and "test:ci" are usually the same suite as "test".
  const sameSuite = ['test:coverage', 'test:cov', 'test:ci'].some((name) => covered.has(name));
  const uncovered = testScripts.filter((name) => !covered.has(name) && !(name === 'test' && sameSuite));
  const onPullRequests = scriptsIn(workflows.filter(({ status }) => status === 'present'));

  for (const workflow of workflows) {
    if (workflow.status !== 'candidate' && workflow.status !== 'unclear') continue;
    if ([...scriptsIn([workflow])].every((name) => onPullRequests.has(name))) {
      workflow.status = 'covered';
      workflow.reasons.push('another workflow already runs the same test scripts on pull requests');
      continue;
    }
    const extra = [...layout];
    const unread = workflows.filter(({ events, unreadCommands }) => events.includes('pull_request') && unreadCommands.length);
    if (unread.length) extra.push(`tests may already run on pull requests in ${unread.map(({ path }) => path).join(', ')}`);
    const everyPush = workflows.filter((other) => other.status === 'unsupported' && other.testsEveryBranch);
    if (everyPush.length) extra.push(`tests already run on every push in ${everyPush.map(({ path }) => path).join(', ')}`);
    if (uncovered.length) extra.push(`package.json has test scripts no workflow runs: ${uncovered.join(', ')}`);
    if (extra.length) {
      workflow.status = 'unclear';
      workflow.reasons.push(...extra);
    }
  }

  const patchCandidates = workflows.filter(({ status }) => status === 'candidate').map(({ path }) => path);
  const instructions = files.filter((path) => instructionFile.test(path));
  const locks = files.filter((path) => Object.values(lockfileOf).flat().includes(path));
  const hooks = files.filter((path) => hookFile.test(path)
    || (path === '.claude/settings.json' && read(path).includes('"hooks"')));

  const recommendations = recommendHooks(source, manifest);
  const skippedChecks = findSkippedChecks(source, scripts, workflows);
  return {
    revision: source.revision,
    package: { path: 'package.json', name: manifest.name, packageManager: manifest.packageManager, lockfiles: locks, testScripts },
    instructions,
    hooks,
    workflows,
    patchCandidates,
    questions: buildQuestions({ workflows, patchCandidates, instructions, locks, uncovered, source, scripts, workspace: layout.includes(workspaceLayout) }),
    hookRecommendations: { ...recommendations, run: hookCommandLine(recommendations) },
    skippedChecks: skippedChecks ?? [],
    skippedChecksKnown: skippedChecks !== undefined,
    unknowns,
  };
}

function choose({ workflows, patchCandidates }, requested) {
  if (requested) {
    const workflow = workflows.find(({ path }) => path === requested || basename(path) === requested);
    if (!workflow) throw new Error(`${requested} is not a workflow at this revision`);
    if (workflow.status === 'present') return undefined;
    if (!['candidate', 'unclear', 'covered'].includes(workflow.status)) {
      throw new Error(`${workflow.path} cannot be patched: ${workflow.reasons.join('; ') || 'no package test script was found in it'}`);
    }
    return workflow.path;
  }
  if (patchCandidates.length === 1) return patchCandidates[0];
  const open = patchCandidates.length
    ? patchCandidates
    : workflows.filter(({ status }) => status === 'unclear').map(({ path }) => path);
  if (open.length) {
    throw new NeedsChoice(`Choose a workflow with --workflow <path>. Run "advice" for the open questions.\n${open.map((path) => `  ${path}`).join('\n')}`);
  }
  if (workflows.some(({ status }) => status === 'present')) return undefined;
  throw new NeedsChoice('No push workflow running a package test script was found, so there is nothing to extend. If nothing tests pull requests, "patch --create" writes a new workflow.');
}

export function createPatch(directory, { ref = 'HEAD', workflow } = {}) {
  const report = audit(directory, ref);
  const path = choose(report, workflow);
  if (!path) return '';
  const before = openRevision(directory, report.revision).read(path);
  return createTwoFilesPatch(`a/${path}`, `b/${path}`, before, addPullRequestTrigger(before), '', '', {
    headerOptions: FILE_HEADERS_ONLY,
  });
}
