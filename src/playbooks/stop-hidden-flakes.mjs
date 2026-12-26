import { posix } from 'node:path';
import { example } from '../examples.mjs';
import { firstMissing } from '../facts.mjs';
import { rerunLimits } from '../github.mjs';
import { block, code, indent, shell } from '../markdown.mjs';
import { expandMatrix } from '../workflow.mjs';

const configFile = /^playwright\.config\.[cm]?[jt]s$/;
const jsFiles = ['*.ts', '*.js', '*.mjs', '*.cjs', '*.mts', '*.cts', '*.json', '*.yml', '*.yaml', '*.sh'];
const orchestrator = /\b(?:turbo|nx|lerna)\b|\s(?:-r|--recursive|-ws|--workspaces)\b/;
const packageManager = /\b(?:npm|pnpm|yarn|bun|turbo|nx|lerna)\b/;
const unreadable = /^(?:(?:bash|sh|make|just|task|mise|docker(?:-compose)?)\s|\.\.?\/|node\s+\S+\.m?[jt]s)/;
const execWith = { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' };
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const playwrightTest = /\bplaywright\s+test\b([^&|;"'\n]*)/g;

// Comments are blanked, not removed, so that line numbers stay the same.
const withoutComments = (text) => text.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string ?? match.replace(/[^\n]/g, ' '));

const count = (value) => (value === 'undefined' || value === 'false' ? 0 : /^\d+$/.test(value) ? Number(value) : undefined);

// The retries a value gives on CI, or undefined when only running the config could tell.
function retriesOn(value) {
  if (count(value) !== undefined) return count(value);
  const [, condition, yes, no] = /^(.+?)\?\s*(\w+)\s*:\s*(\w+)$/.exec(value) ?? [];
  if (condition === undefined || count(yes) === undefined || count(no) === undefined) return undefined;
  const ci = /^(!*)\s*(?:\(\s*)?(?:process\.env\.CI|isCI|CI)\s*\)?$/.exec(condition.trimEnd());
  if (ci) return count(ci[1].length % 2 ? no : yes);
  return count(yes) > 0 === count(no) > 0 ? Math.min(count(yes), count(no)) : undefined;
}

// { retries, line } for a config, with retries undefined when it cannot be told.
function readConfig(text) {
  const clean = withoutComments(text);
  const found = [...clean.matchAll(/\bretries\s*:\s*([^,\n]*)/g)].map(({ 0: match, 1: value, index }) => ({ retries: retriesOn(value.trim().replace(/[)};\]\s]+$/, '')), line: clean.slice(0, index).split('\n').length, match }));
  const reporter = clean.match(/\breporter\s*:/);
  const reporterLine = reporter ? clean.slice(0, reporter.index).split('\n').length : undefined;
  const testDir = /\btestDir\s*:\s*['"]([^'"]+)['"]/.exec(clean)?.[1] ?? '.';
  const set = found.find(({ retries }) => retries > 0);
  const inherits = /(?:from|require\()\s*['"]\.{1,2}\/[^'"]*config/i.test(clean);
  const stops = /\bmaxFailures\b/.test(clean);
  if (set) return { ...set, reporterLine, testDir, stops };
  return { retries: found.some(({ retries }) => retries === undefined) || (!found.length && inherits) ? undefined : 0, line: found[0]?.line, match: found[0]?.match, reporterLine, testDir, stops };
}

const selects = (value, dir, name) => {
  const wanted = value.replace(/^\.\//, '').replace(/\/$/, '');
  return wanted === name || wanted === dir || /\*|\.\.\./.test(wanted);
};

// What a line reaches: the line itself, then the scripts it runs in the workspaces it picks, as { line, dir }.
function expand(line, dir, packages, depth = 0) {
  const chosen = [...line.replace(/"[^"]*"|'[^']*'/g, ' ').matchAll(/(?:^|\s)(?:-w|--workspace|-F|--filter|-C|--dir|--cwd|--prefix|workspace)[= ]\s*["']?([^\s"']+)/g)].map(([, value]) => value);
  const picked = packages.filter(({ dir: other, manifest }) => chosen.some((value) => selects(value, other, manifest.name)));
  const here = chosen.length && picked.length === 1 ? picked[0].dir : dir;
  const reached = [{ line, dir: here }];
  if (depth > 3 || !packageManager.test(line)) return reached;
  for (const pkg of packages) {
    for (const [script, body] of Object.entries(pkg.manifest.scripts ?? {})) {
      if (typeof body !== 'string' || !new RegExp(`(?:^|[\\s"'])${escape(script)}(?=$|[\\s"'])`).test(line)) continue;
      const hit = chosen.length ? picked.includes(pkg) : pkg.dir === dir || orchestrator.test(line);
      if (hit) reached.push(...body.split(/\n|&&|\|\||;/).map((part) => part.trim()).filter(Boolean).flatMap((part) => expand(part, pkg.dir, packages, depth + 1)));
    }
  }
  return reached;
}

// Every step of every job a pull request starts, and of the workflows in this repository they call.
function pullRequestSteps(workflows, workflow, trail = [workflow.path]) {
  return Object.entries(workflow.value?.jobs ?? {}).flatMap(([id, job]) => {
    const callee = typeof job?.uses === 'string' && workflows.find(({ path }) => job.uses === `./${path}`);
    if (callee) return trail.includes(callee.path) ? [] : pullRequestSteps(workflows, callee, [...trail, callee.path]);
    return (Array.isArray(job?.steps) ? job.steps : []).map((step) => ({
      file: workflow.path, job: job?.name ?? id, matrix: job?.strategy?.matrix, step, directory: step?.['working-directory'] ?? job?.defaults?.run?.['working-directory'],
    }));
  });
}

// Every place a pull request job starts a runner: { line, dir, file, job, matrix }.
function commandsOf(steps, packages) {
  return steps.flatMap(({ step, directory, matrix, ...where }) => {
    let dir = posix.normalize(directory ?? '.');
    return expandMatrix(typeof step?.run === 'string' ? step.run : '', matrix).split(/\n|&&|\|\||;/).map((part) => part.trim()).filter(Boolean).flatMap((part) => {
      const cd = /^cd\s+["']?([^\s"']+)/.exec(part);
      if (cd) {
        dir = posix.normalize(posix.join(dir, cd[1]));
        return [];
      }
      return expand(part, dir, packages).map((reached) => ({ ...reached, step: part, ...where, matrix: Boolean(matrix) }));
    });
  });
}

// A job can work in a folder with a package.json that the workspace list leaves out, such as apps/examples.
function directoryPackages({ source }, steps, packages) {
  const dirs = [...new Set(steps.map(({ directory }) => posix.normalize(directory ?? '.')))]
    .filter((dir) => !packages.some((pkg) => pkg.dir === dir) && source.files.includes(posix.join(dir, 'package.json')));
  const texts = source.readAll(dirs.map((dir) => posix.join(dir, 'package.json')));
  return dirs.flatMap((dir) => {
    try {
      return [{ dir, manifest: JSON.parse(texts.get(posix.join(dir, 'package.json'))) }];
    } catch {
      return [];
    }
  });
}

const flakeWords = /flak/i;
// Skipping flaky tests, or failing on them, is not reporting them.
const skipping = /--grep-invert\S*(?:\s+\S+)?|--fail-on-flaky-tests|failOnFlakyTests/g;

function reportsFlakes(workflows, packages) {
  for (const workflow of workflows) {
    const jobs = Object.entries(workflow.value?.jobs ?? {});
    const words = [workflow.path, workflow.value?.name, ...jobs.flatMap(([id, job]) => [id, job?.name, ...(Array.isArray(job?.steps) ? job.steps : []).flatMap((step) => [step?.name, step?.uses, String(step?.run ?? '').replace(skipping, '')])])];
    if (words.some((word) => flakeWords.test(String(word ?? '')))) return `${code(workflow.path)} mentions flaky tests`;
  }
  for (const { dir, manifest } of packages) {
    const script = Object.entries(manifest.scripts ?? {}).find(([name, body]) => flakeWords.test(name) || flakeWords.test(String(body).replace(skipping, '')));
    if (script) return `the script ${code(script[0])} in ${code(posix.join(dir, 'package.json'))} mentions flaky tests`;
  }
  return undefined;
}

// Each `playwright test` a pull request job runs, with the retries its config gives on CI.
function playwrightOn(facts, commands) {
  const { files } = facts.source;
  const runs = commands.flatMap(({ line, ...where }) => [...line.matchAll(playwrightTest)].map(([, args]) => ({ args, ...where })));
  const configs = runs.map(({ args, dir }) => {
    const [, path] = /(?:^|\s)(?:-c|--config)[= ]\s*["']?(\S+?)["']?(?=\s|$)/.exec(args) ?? [];
    if (path) return /\$/.test(path) ? undefined : posix.normalize(posix.join(dir, path));
    return files.find((file) => posix.dirname(file) === posix.normalize(dir) && configFile.test(posix.basename(file)));
  });
  const texts = facts.source.readAll([...new Set(configs.filter(Boolean))]);
  const retrying = [];
  const unclear = [];
  runs.forEach((run, index) => {
    const config = configs[index];
    const read = texts.has(config) ? readConfig(texts.get(config)) : {};
    const retries = /--retries[= ]\s*0\b/.test(run.args) ? 0 : read.retries;
    if (retries > 0) retrying.push({ ...run, ...read, config });
    else if (retries === undefined) unclear.push(config ? `${code(config)} sets retries in a way only running it can tell` : `a pull request job runs ${code(`playwright test ${run.args.trim()}`.trim())} and this tool cannot find its config`);
  });
  return { runs, retrying, unclear };
}

// The runner at the start of a command, after variables and a launcher. "echo node_modules/vitest" does not run it.
const starts = (runner) => new RegExp(`^(?:\\w+=\\S+\\s+|cross-env\\s+|dotenv\\s+(?:-\\S+\\s+\\S+\\s+)*--\\s+)*(?:(?:npx|bunx|pnpm|yarn|npm)\\s+(?:exec\\s+|dlx\\s+)?(?:-\\S+\\s+)*|(?:\\./)?node_modules/\\.bin/)?${runner}(?=\\s|$)`);
const used = { playwright: /\bplaywright\s+test\b/, vitest: starts('vitest'), jest: starts('jest') };
const jsonUpload = /blob-report|json/i;

export default {
  name: 'stop-hidden-flakes',
  title: 'Make flaky tests visible, then fix them',
  cost: 'An hour for reporting; fixes vary. Turning on the last step early blocks the team.',
  after: [],

  detect(facts) {
    if (!facts.source.files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root, so no Playwright, Vitest or Jest' };
    const { workflows, packages } = facts;
    const missing = firstMissing(workflows, packages) ?? workflows.find(({ missing: reason }) => reason)?.missing;
    if (missing) return { unknown: missing };
    const reported = reportsFlakes(workflows, packages);
    if (reported) return { applies: false, because: `${reported}, so flaky tests are already reported` };

    const steps = workflows.filter(({ onPullRequest }) => onPullRequest).flatMap((workflow) => pullRequestSteps(workflows, workflow));
    const commands = commandsOf(steps, [...packages, ...directoryPackages(facts, steps, packages)]);
    const runners = Object.keys(used).filter((runner) => commands.some(({ line }) => used[runner].test(line)));
    const blind = commands.some(({ line }) => unreadable.test(line));
    const targeted = workflows.find((workflow) => workflow.targeted);
    if (!runners.length) {
      if (targeted) return { unknown: `${code(targeted.path)} runs on pull_request_target, which this tool does not read, so it is not known whether pull requests run Playwright, Vitest or Jest` };
      return blind ? { unknown: 'a pull request job runs a script this tool cannot read, so it is not known whether it runs Playwright, Vitest or Jest' } : { applies: false, because: 'no pull request job runs Playwright, Vitest or Jest' };
    }

    const playwright = playwrightOn(facts, commands);
    const failing = facts.source.grep('failOnFlakyTests|--fail-on-flaky-tests', ...jsFiles);
    const uploading = steps.some(({ step, file, job }) => /upload-artifact/.test(step?.uses ?? '') && jsonUpload.test(String(step?.with?.path ?? ''))
      && playwright.runs.some((run) => run.file === file && run.job === job));
    const retrying = failing.length || uploading ? [] : playwright.retrying;
    const unclear = [...playwright.unclear, ...(blind && !playwright.runs.length && facts.source.files.some((file) => configFile.test(posix.basename(file))) ? ['a pull request job runs a script this tool cannot read, and the repository has a Playwright config'] : [])];

    const found = facts.reruns();
    if (found.missing) return { unknown: `the recent workflow runs could not be read: ${found.missing}` };
    const { runs, reruns } = found;
    if (runs < rerunLimits.runs) return { applies: false, because: `${runs} pull request ${runs === 1 ? 'run' : 'runs'} of the test workflows in the last ${rerunLimits.days} days, fewer than ${rerunLimits.runs}` };
    const green = reruns.length >= 3;
    if (!retrying.length && !green) {
      if (unclear.length) return { unknown: `${unclear[0]}, so it is not known whether retries hide flaky tests` };
      return { applies: false, because: `no Playwright config that a pull request job runs retries tests without reporting them, and only ${reruns.length} of ${runs} pull request runs in the last ${rerunLimits.days} days passed on a rerun after a failure` };
    }

    const [first] = retrying;
    const why = [
      ...(first ? [`${code(`${first.config}:${first.line}`)} has ${code(first.match.trim())}, so a failed Playwright test runs again and a pass on the retry counts as passed. No step uploads a JSON or blob report or fails on flaky tests.`] : []),
      ...(green ? [`${reruns.length === rerunLimits.confirmed ? `${reruns.length} or more` : reruns.length} of ${runs} pull request runs in the last ${rerunLimits.days} days passed on a later attempt after an earlier attempt of the same run failed, for example ${reruns.slice(0, 3).map(({ url }) => code(url)).join(', ')}. A failed attempt can also be a broken runner, so read its log before blaming a test.`] : []),
    ];
    const manager = facts.manager.missing ? 'npm' : facts.manager;
    const fill = {
      mode: first ? 'retries' : 'reruns',
      retrying: first,
      others: [...new Set(retrying.slice(1).map(({ config }) => config))].filter((config) => config !== first?.config),
      exec: execWith[manager] ?? 'npx',
      uploadRef: steps.map(({ step }) => step?.uses).find((uses) => /^actions\/upload-artifact@/.test(uses ?? '')) ?? 'actions/upload-artifact@v7',
      runner: runners.find((runner) => runner !== 'playwright') ?? 'playwright',
      command: commands.find(({ line }) => used[runners.find((runner) => runner !== 'playwright') ?? 'playwright'].test(line)),
      reruns,
    };
    return { applies: true, why, key: [first && 'playwright-retries', green && 'green-reruns'].filter(Boolean).join('+'), fill };
  },

  steps({ mode, retrying, others, exec, uploadRef, runner, command }) {
    const upload = (name, path) => block(`- uses: ${uploadRef}\n  if: \${{ !cancelled() }}\n  with:\n    name: ${name}\n    path: ${/^[\w./-]+$/.test(path) ? path : JSON.stringify(path)}`, 'yaml');
    const entry = '[{ "test": "<name as the summary shows it>", "owner": "<team or person>", "expires": "YYYY-MM-DD" }]';
    if (mode === 'reruns') {
      const flags = { jest: '--json --outputFile=test-results.json', vitest: '--reporter=default --reporter=json --outputFile.json=test-results.json', playwright: '--reporter=list,json' };
      const inFiles = '.testResults[] | (.assertionResults[] | select(.status == "failed") | "- \\(.fullName)"), (select(.status == "failed" and (.assertionResults | length) == 0) | "- \\(.name) (did not load)")';
      const failed = { jest: inFiles, vitest: inFiles, playwright: '[.. | .specs? // empty | .[] | select(.ok | not) | "- \\(.file) > \\(.title)"] | unique[]' };
      const summary = `- if: \${{ !cancelled() }}\n  run: |\n    echo "## Failed tests, attempt \${{ github.run_attempt }}" >> "$GITHUB_STEP_SUMMARY"\n    jq -r '${failed[runner]}' test-results.json >> "$GITHUB_STEP_SUMMARY"`;
      const loop = runner === 'playwright' ? `${exec} playwright test <file> --repeat-each=30 --retries=0` : `for i in $(seq 30); do ${exec} ${runner}${runner === 'vitest' ? ' run' : ''} <file> || break; done`;
      return [
        `Make each attempt leave a report. In ${code(command.file)}, job ${code(command.job)} runs ${code(command.step)}${command.step === command.line ? '' : `, which reaches ${code(command.line)} in a package script`}. Add ${code(flags[runner])} to ${command.step === command.line ? 'that command' : `${code(command.line)}, in the script or by calling it directly in the job. Flags after ${code('npm test')} are dropped without ${code('--')}`}${runner === 'playwright' ? `, and set ${code('PLAYWRIGHT_JSON_OUTPUT_FILE=test-results.json')} (${code('--reporter')} replaces the reporters in the config)` : ''}, then add steps after it:\n${indent(upload('test-results-${{ github.run_attempt }}', 'test-results.json'))}\n${indent(block(summary, 'yaml'))}\n   Keep the reruns as they are for now. A test listed in an attempt that failed, and green in the attempt that followed, is a flake. ${code('gh run view <run id> --attempt 1 --log-failed')} shows the first attempt of the runs found above.${command.matrix ? '\n   This job uses a matrix, so add a matrix value to the artifact name. Two jobs cannot upload the same name.' : ''}`,
        `Take the test that appears most often in the failed attempts. Reproduce it by running its file alone until it fails:\n${indent(block(loop, 'sh'))}`,
        'Fix the cause. Do not add sleeps, longer timeouts or more retries.',
        `Commit ${code('flaky-quarantine.json')} with the content ${code('[]')}. If the test cannot be fixed now, add it there with an owner and an expiry date, no more than 30 days away:\n${indent(block(entry, 'json'))}\n   The test still runs and its result still shows. The list only records who is responsible.`,
        `Copy ${example('flaky-report.mjs')} to ${code('scripts/flaky-report.mjs')} and add a step that fails when an entry has expired or has no owner: ${code('node scripts/flaky-report.mjs flaky-quarantine.json')}. Do not make it ${code('continue-on-error')}.`,
      ];
    }
    const { config, dir, line, reporterLine, file, job, matrix, stops } = retrying;
    const where = dir === '.' ? '' : `${dir}/`;
    const report = `${where}test-results/results.json`;
    return [
      `Keep the retries at ${code(`${config}:${line}`)}. Add the JSON reporter to the ${code('reporter')} list${reporterLine ? ` at ${code(`${config}:${reporterLine}`)}` : ' of the config'}: ${code("['json', { outputFile: 'test-results/results.json' }]")}. The path is relative to the config, and Playwright empties ${code('test-results')} before a run, so an old report cannot be read by mistake. Then add this step to job ${code(job)} in ${code(file)}, after the step that runs Playwright:\n${indent(upload('playwright-json', report))}${matrix ? '\n   This job uses a matrix, so add a matrix value to the name. Two jobs cannot upload the same name.' : ''}${others.length ? `\n   ${others.map((other) => code(other)).join(', ')} retries too. Do the same there, or leave it out if no pull request depends on it.` : ''}`,
      `Copy ${example('flaky-report.mjs')} to ${code(`${where}flaky-report.mjs`)} and add a step after the upload: ${code(`node ${[`${where}flaky-report.mjs`, `${where}flaky-quarantine.json`, report].map(shell).join(' ')}`)}, with ${code('if: ${{ !cancelled() }}')}. It writes a job summary that lists every test with status ${code('flaky')}. Commit ${code(`${where}flaky-quarantine.json`)} with the content ${code('[]')}.`,
      `After a few days of pull request runs, download the reports (${code('gh run download <run id> --name playwright-json')}) and count the flaky titles. Take the most frequent one and reproduce it:\n${indent(block(`${exec} playwright test <file> --config=${shell(config)} --repeat-each=30 --retries=0`, 'sh'))}\n   ${code('--retries=0')} shows each failure instead of retrying it.${stops ? ` ${code(config)} stops the run after the first failure when ${code('CI')} is set, so do not set ${code('CI')} for this command.` : ''}`,
      'Fix the cause. Do not add sleeps, longer timeouts or more retries.',
      `If it cannot be fixed now, add it to ${code(`${where}flaky-quarantine.json`)} with an owner and an expiry date, no more than 30 days away:\n${indent(block(entry, 'json'))}\n   The test still runs and its result still shows. The summary shows the owner next to it.`,
      `The step from step 2 exits with 1 when an entry has expired or has no owner, so CI fails on it. Do not make that step ${code('continue-on-error')}.`,
      `When the list has been empty for two weeks and the summaries show no flaky test, set ${code('failOnFlakyTests: !!process.env.CI')} in ${code(config)}. Before that every test that passes on a retry would turn the job red.`,
    ];
  },

  proof({ mode, retrying, runner }) {
    if (mode === 'reruns') {
      return `Add a test that fails on the first attempt and passes on the second:\n${block(`${{ vitest: "import { expect, test } from 'vitest';\n\n", playwright: "import { expect, test } from '@playwright/test';\n\n" }[runner] ?? ''}test('flaky proof', () => {\n  expect(process.env.GITHUB_RUN_ATTEMPT ?? '2').not.toBe('1');\n});`, 'js')}\nOpen a draft pull request, wait for the red job, then use "Re-run failed jobs". Expected: attempt 2 is green, and the summary of attempt 1 lists ${code('flaky proof')}. Close the pull request without merging.`;
    }
    const { config, dir, testDir } = retrying;
    const spec = posix.join(dir, testDir, 'flaky-proof.spec.ts');
    return `Add ${code(spec)}:\n${block("import { test, expect } from '@playwright/test';\n\ntest('flaky proof', ({}, testInfo) => {\n  expect(testInfo.retry).toBeGreaterThan(0);\n});", 'ts')}\nRun it with ${code(`CI=true npx playwright test ${posix.basename(spec)} --config=${shell(config)}`)}. Expected: it passes and the output says 1 flaky. Open a draft pull request. Expected: the job summary lists ${code(`${posix.relative(posix.join(dir, testDir), spec)} > flaky proof`)}. Add that name to the quarantine file with an expiry date in the past. Expected: the job is red. Then set a date within the next 30 days and add ${code('failOnFlakyTests: !!process.env.CI')} to the config. Expected: the job is red again, because the test passed only on a retry. Close the pull request without merging.`;
  },

  undo({ mode, retrying }) {
    if (mode === 'reruns') return `Remove the report option, the upload, summary and expiry steps, ${code('scripts/flaky-report.mjs')}, ${code('flaky-quarantine.json')} and the proof test.`;
    const where = retrying.dir === '.' ? '' : `${retrying.dir}/`;
    return `Remove the JSON reporter and the ${code('failOnFlakyTests')} setting from ${code(retrying.config)}, the upload and summary steps from ${code(retrying.file)}, and the files ${code(`${where}flaky-report.mjs`)}, ${code(`${where}flaky-quarantine.json`)} and the proof test.`;
  },
};
