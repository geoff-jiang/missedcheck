import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { parse } from 'yaml';
import { addPullRequestTrigger, inspectWorkflow, isTestScript } from './workflow.mjs';

export const instructionFile = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$|^\.github\/copilot-instructions\.md$|^\.cursorrules$|^\.cursor\/rules\//;
const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/;

export const otherCi = /^(?:\.circleci\/config\.ya?ml|\.travis\.yml|\.gitlab-ci\.yml|azure-pipelines\.ya?ml|bitrise\.yml|Jenkinsfile|\.buildkite\/|\.woodpecker(?:\/|\.ya?ml$)|\.drone\.yml|\.cirrus\.yml)/;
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
  return { revision: source.revision, workflows, patchCandidates };
}

function choose({ workflows, patchCandidates }, requested) {
  if (requested) {
    const workflow = workflows.find(({ path }) => path === requested || basename(path) === requested);
    if (!workflow) throw new Error(`${requested} is not a workflow at this revision`);
    if (workflow.status === 'present') return undefined;
    if (!['candidate', 'unclear', 'covered'].includes(workflow.status)) {
      throw new Error(`${workflow.path} cannot be patched: ${workflow.reasons.join('; ') || 'no package test script was found in it'}\n"patch --create" writes a separate workflow for pull requests.`);
    }
    return workflow.path;
  }
  if (patchCandidates.length === 1) return patchCandidates[0];
  const open = patchCandidates.length
    ? patchCandidates
    : workflows.filter(({ status }) => status === 'unclear').map(({ path }) => path);
  if (open.length) {
    const why = (path) => workflows.find((workflow) => workflow.path === path).reasons.join('; ');
    throw new NeedsChoice(`Choose a workflow with --workflow <path>:\n${open.map((path) => `  ${path}${why(path) ? `: ${why(path)}` : ''}`).join('\n')}`);
  }
  if (workflows.some(({ status }) => status === 'present')) return undefined;
  const refused = workflows.filter(({ status, tests }) => status === 'unsupported' && tests.length).map(({ path, reasons }) => `  ${path}: ${reasons.join('; ')}\n`).join('');
  throw new NeedsChoice(`${refused ? `These workflows run the tests, but cannot be extended:\n${refused}` : 'No push workflow running a package test script was found, so there is nothing to extend. '}If nothing tests pull requests, "patch --create" writes a new workflow.`);
}

/**
 * @param {string} directory
 * @param {{ ref?: string, workflow?: string }} [options]
 * @returns {{ patch: string, doubts?: string[] }} the doubts are what would have been asked, had the workflow not been named
 */
export function createPatch(directory, { ref = 'HEAD', workflow } = {}) {
  const report = audit(directory, ref);
  const path = choose(report, workflow);
  if (!path) return { patch: '' };
  const before = openRevision(directory, report.revision).read(path);
  const patch = createTwoFilesPatch(`a/${path}`, `b/${path}`, before, addPullRequestTrigger(before), '', '', {
    headerOptions: FILE_HEADERS_ONLY,
  });
  return { patch, doubts: report.workflows.find((each) => each.path === path).reasons };
}
