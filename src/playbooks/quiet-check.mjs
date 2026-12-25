import { firstMissing } from '../facts.mjs';
import { example } from '../examples.mjs';
import { isCheck } from '../hook.mjs';
import { block, code, indent } from '../markdown.mjs';
import { isTestScript, scriptsReachedBy } from '../workflow.mjs';

// The scripts that make up the checks. A format check is optional: it never decides whether one command already covers them.
const checks = [
  { kind: 'lint', names: ['lint'], label: 'lint' },
  { kind: 'types', names: ['typecheck', 'type-check', 'check-types'], label: 'type check' },
  { kind: 'tests', names: ['test'], label: 'tests' },
  { kind: 'format', names: ['format:check'], label: 'format check' },
];
const aggregates = ['check', 'verify', 'validate', 'ci'];
const reaches = {
  lint: /\blint(?::[\w-]+)?\b|eslint|oxlint|\bbiome (?:ci|check|lint)\b|stylelint|\bxo\b/,
  types: /\b(?:vue-)?tsc\b|\btsgo\b|svelte-check|astro check|type-?check|check[-:]types/,
  tests: /(?:^|[\s:/])(?:vitest|jest|mocha|ava|uvu|playwright test|cypress run|deno test|node (?:\S+ )*--test|tests?(?::[\w:-]+)?)(?=\s|$)/,
  format: /prettier|format|dprint|oxfmt|\bbiome (?:ci|check|format)\b/,
};
// Hooks, installs and releases are not commands someone runs to check their work.
const notACommand = /^(?:pre|post)|publish|release|deploy|install|prepare/;
const callsTarget = /\b(?:make|just)\s+(?:-\S+\s+)*([A-Za-z][\w-]*)/g;
// A script that only calls the tool with its tasks, such as "turbo run lint", can be one command with the others. The tool then runs them together.
const merging = {
  turbo: { file: 'turbo.json', script: /^(?:(?:npx|pnpm exec|pnpm|yarn) )?turbo(?: run)? ([\w:-]+)$/, command: (tasks) => ['turbo', 'run', ...tasks, '--output-logs=errors-only'] },
  nx: { file: 'nx.json', script: /^(?:(?:npx|pnpm exec|pnpm|yarn) )?nx run-many (?:-t|--targets?)[= ]([\w:,-]+)$/, command: (tasks) => ['nx', 'run-many', `--targets=${tasks.join(',')}`, '--outputStyle=static-failures-only', '--nxBail'] },
};

// Makefile and justfile targets, each as the commands it calls: its dependencies first, then its recipe.
function targetsIn({ files, read }) {
  const targets = new Map();
  for (const path of ['Makefile', 'makefile', 'GNUmakefile', 'justfile', 'Justfile'].filter((file) => files.includes(file))) {
    const runner = /ustfile$/.test(path) ? 'just' : 'make';
    for (const [, name, dependencies, recipe] of read(path).matchAll(/^([A-Za-z][\w-]*)[^:=\n]*:(?!=)([^\n]*)((?:\n[ \t]+.*)*)/gm)) {
      const calls = dependencies.split(/\s+/).filter((word) => /^[A-Za-z][\w-]*$/.test(word)).map((word) => `${runner} ${word}`);
      targets.set(name, { runner, body: `${calls.join('\n')}\n${recipe}` });
    }
  }
  return targets;
}

// The text of a command and of the scripts and targets it calls, and what those call.
function reached(command, scripts, targets, seen = new Set()) {
  const parts = [command];
  for (const name of scriptsReachedBy(command, scripts)) parts.push(name, scripts[name]);
  for (const [, name] of parts.join('\n').matchAll(callsTarget)) {
    if (targets.has(name) && !seen.has(name)) {
      seen.add(name);
      parts.push(reached(targets.get(name).body, scripts, targets, seen));
    }
  }
  return parts.join('\n');
}
const kindsOf = (text) => checks.map(({ kind }) => kind).filter((kind) => reaches[kind].test(text));

// Each line of a code block and each code span in an instruction file is a command someone is told to run.
const commandsIn = (text) => [...text.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g)]
  .flatMap(([, fenced, span]) => (fenced ?? span).split('\n')).map((line) => line.trim().replace(/^\$ /, '')).filter(Boolean);

const readable = (read, path) => {
  try {
    return read(path);
  } catch {
    return undefined;
  }
};

const array = (items) => `[${items.join(', ')}]`;
const json = (items) => items.map((item) => JSON.stringify(item));

export default {
  name: 'quiet-check',
  title: 'One check command with short output',
  cost: 'An hour or two. Trimming can hide the real cause, so always print the log path.',
  after: [],

  detect(facts) {
    const { files, read } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root' };
    if (firstMissing(facts.manifest)) return { unknown: firstMissing(facts.manifest) };
    const scripts = Object.fromEntries(Object.entries(facts.scripts).filter(([, text]) => typeof text === 'string'));
    const found = checks.flatMap(({ kind, names, label }) => {
      const name = names.find((option) => option in scripts && isCheck(option, scripts));
      return name ? [{ kind, label, name, text: scripts[name] }] : [];
    });
    if (found.length < 2) return { applies: false, because: 'package.json has fewer than two of lint, typecheck, test and format:check that can run as a check' };
    const existing = Object.keys(scripts).find((name) => aggregates.includes(name) || name.startsWith('agent:'));
    if (existing) return { applies: false, because: `package.json already has a script named ${code(existing)}` };

    let targets;
    try {
      targets = targetsIn(facts.source);
    } catch {
      return { unknown: 'the Makefile or justfile could not be read, so it is not known whether a target runs the checks' };
    }
    const needed = found.map(({ kind }) => kind).filter((kind) => kind !== 'format');
    const covers = (command) => {
      const kinds = kindsOf(reached(command, scripts, targets));
      return needed.every((kind) => kinds.includes(kind)) && kinds.length >= 2 ? kinds : undefined;
    };
    const list = (kinds) => checks.filter(({ kind }) => kinds.includes(kind)).map(({ label }) => label).join(', ');
    for (const name of Object.keys(scripts).filter((script) => !notACommand.test(script) && isCheck(script, scripts))) {
      const kinds = covers(`${facts.manager} run ${name}`);
      if (kinds) return { applies: false, because: `the script ${code(name)} already runs ${list(kinds)}` };
    }
    for (const [name, { runner }] of targets) {
      const kinds = covers(`${runner} ${name}`);
      if (kinds) return { applies: false, because: `${code(`${runner} ${name}`)} already runs ${list(kinds)}` };
    }
    const instructions = ['AGENTS.md', 'CLAUDE.md'].filter((path) => files.includes(path));
    for (const path of instructions) {
      const text = readable(read, path);
      if (text === undefined) return { unknown: `${path} could not be read, so it is not known whether it names a command that runs the checks` };
      for (const command of commandsIn(text)) {
        const kinds = covers(command);
        if (kinds) return { applies: false, because: `${path} already names ${code(command)}, which runs ${list(kinds)}` };
      }
    }

    const manager = facts.manager;
    const tool = Object.keys(merging).find((name) => files.includes(merging[name].file)
      && found.filter(({ text }) => merging[name].script.test(text)).length > 1);
    const merged = tool && found.filter(({ text }) => merging[tool].script.test(text));
    const steps = found.map(({ kind, name, text }) => {
      const command = [manager, 'run', name];
      // ESLint and Oxlint print warnings that pass. A limit on warnings makes them fail, so then they are shown.
      if (/^(?:eslint|oxlint)\b[^&|;]*$/.test(text) && !/--(?:max|deny)-warnings/.test(text)) command.push(...(manager === 'npm' ? ['--'] : []), '--quiet');
      // A file path added to a chain of commands reaches only the last one, and Turborepo and Nx take no file paths.
      const takesFiles = kind === 'tests' && !/[&|;]|\b(?:turbo|nx)\b/.test(text);
      return { name: kind, command, quiet: command.includes('--quiet'), takesFiles };
    });
    const first = merged && steps.findIndex(({ name }) => merged.some(({ kind }) => kind === name));
    const tasks = merged?.flatMap(({ text }) => merging[tool].script.exec(text)[1].split(','));
    const single = merged && { name: tool, command: merging[tool].command(tasks), takesFiles: false };
    const listed = merged ? steps.filter(({ name }) => !merged.some(({ kind }) => kind === name)) : steps;
    if (single) listed.splice(first, 0, single);
    const path = files.includes('scripts/check.mjs') ? 'scripts/quiet-check.mjs' : 'scripts/check.mjs';
    const compose = files.filter((file) => /(?:^|\/)(?:docker-)?compose[\w.-]*\.ya?ml$/.test(file) && !file.includes('node_modules/')).slice(0, 3);
    const otherTests = Object.keys(scripts).filter((name) => isTestScript(name) && name !== 'test' && !notACommand.test(name)).slice(0, 8);
    const why = [
      `${found.length} checks run as separate scripts: ${found.map(({ name }) => code(`${manager} run ${name}`)).join(', ')}.`,
      'No script, Makefile or justfile target, or command in AGENTS.md or CLAUDE.md runs them together, so an agent has to remember each one, and each prints its whole log.',
    ];
    const testStep = steps.find(({ name }) => name === 'tests');
    const chained = testStep && !testStep.takesFiles ? found.find(({ kind }) => kind === 'tests').text : undefined;
    const fill = { manager, path, found: found.map(({ kind, name }) => ({ kind, name })), steps: listed, tool, tasks, compose, otherTests, instructions, chained };
    return { applies: true, why, key: `separate-${found.map(({ kind }) => kind).join('-')}${tool ? `-${tool}` : ''}`, fill };
  },

  steps({ manager, path, found, steps, tool, tasks, compose, otherTests, instructions, chained }) {
    const run = manager === 'npm' ? 'npm run check --' : `${manager} run check`;
    const call = (step) => {
      const command = json(step.command);
      if (!step.takesFiles) return array(command);
      const withFiles = step.command[0] === 'npm' ? [...command, '"--"', '...files'] : [...command, '...files'];
      return `files.length ? ${array(withFiles)} : ${array(command)}`;
    };
    const listing = steps.map((step) => `  [${JSON.stringify(step.name)}, ${call(step)}],`).join('\n');
    const scripts = found.map(({ name }) => code(`${manager} run ${name}`)).join(', ');
    return [
      `On a clean default branch, do the setup the README or CONTRIBUTING asks for (install from the lockfile, build, generate code, start services). Run each script once and note how long it takes: ${scripts}. Keep the ones that pass. If one fails, run it once more on its own, because a timeout on a busy machine passes alone. If it still fails, leave it out and tell the person which one and what it printed first. Do not fix it in this change: a command that is always red teaches agents to ignore it.`,
      `Copy ${example('quiet-check.mjs')} to ${code(path)}. Edit only the list of steps at the top, so that it is${steps.some(({ takesFiles }) => takesFiles) ? '' : ` (and delete the ${code('files')} line above it, which nothing uses)`}:\n${indent(block(`const steps = [\n${listing}\n];`, 'js'))}\n   Leave out any step that failed in step 1. The script writes each step's full output to ${code('node_modules/.cache/check/<step>.log')}. Check that the folder is ignored with ${code('git check-ignore -v node_modules/.cache/check/lint.log')}. If it prints nothing, change ${code('logs')} to a folder that is, or add one to ${code('.gitignore')}.`,
      `Add ${code(`"check": "node ${path}"`)} to ${code('scripts')} in package.json and run ${code(`${manager} run check`)}. Expected: a line starting ${code('passed:')}, and exit 0. On a failure it prints the step, the log from the first error message on (all of it if the log is 15 lines or fewer), and the log path. Exit 1 means a check failed, and 2 means one could not run, for example a missing command or a timeout. Running it through a package script also puts ${code('node_modules/.bin')} on the PATH.`,
      ...(tool === 'turbo' ? [`${tasks.map((task) => code(task)).join(' and ')} only call Turborepo, so the list runs them as one command, ${code(`turbo run ${tasks.join(' ')} --output-logs=errors-only`)}. With ${code('errors-only')} turbo prints the logs of failed tasks only, and without ${code('--continue')} it stops at the first failed task. If a task failed in step 1, leave it out of that command.`] : []),
      ...(tool === 'nx' ? [`${tasks.map((task) => code(task)).join(' and ')} only call Nx, so the list runs them as one command. ${code('--nxBail')} stops at the first failed task. ${code('--outputStyle=static-failures-only')} collapses passing tasks to one line, but older Nx versions do not have it: run ${code('npx nx run-many --help')}, and if the value is not listed use ${code('--outputStyle=static')}. If a target failed in step 1, leave it out of that command.`] : []),
      ...(chained ? [`The test script is ${code(chained)}, so a file path added to it would not reach the test runner. For the quick path with test files, let the list call the test runner directly when files are given.`] : []),
      ...(steps.some(({ quiet }) => quiet) ? [`${code('--quiet')} on the lint step hides the linter's warnings, so they cannot push the first error out of the excerpt. It does not change which errors are reported.`] : [`If the lint step prints warnings that do not fail it, add the lint tool's flag for errors only to that step. Do not hide warnings if the lint script makes them fail, for example with ${code('--max-warnings')}.`]),
      `Each step gets 10 minutes, then the script kills it and everything it started. Use the times from step 1 and set the default in ${code('minutes')} at the top to about twice the slowest step. ${code('CHECK_TIMEOUT_MINUTES')} overrides it for one run.`,
      `${compose.length ? `The repository has ${compose.map((file) => code(file)).join(', ')}, which suggests that some tests need a database or another service. ` : ''}Leave out of the default run any tests that need a service, and any that take more than a few minutes: an agent without the service sees a failure it cannot fix, and a slow run gets abandoned. ${otherTests.length ? `Other test scripts here: ${otherTests.map((name) => code(name)).join(', ')}. ` : ''}Say what you left out in a comment above the test step and in the pull request.`,
      `${instructions.length ? `In ${instructions.map((file) => code(file)).join(' and ')}, name` : `Create ${code('AGENTS.md')} that names`} ${code(`${manager} run check`)} as the command to run before finishing${steps.some(({ takesFiles }) => takesFiles) ? `, and ${code(`${run} path/to/file.test.ts`)} for one test file` : ''}. Delete the longer instructions it replaces, such as lines that tell the reader to run ${scripts} one by one.`,
    ];
  },

  proof({ manager, found }) {
    const run = manager === 'npm' ? 'npm run check' : `${manager} run check`;
    const plant = { lint: 'a lint error, such as an unused variable', types: 'a type error, such as a string where a number is expected', tests: 'a failing test, by changing an expected value', format: 'a badly formatted line' };
    return `Plant one of these at a time: ${found.map(({ kind }) => plant[kind]).join('; ')}. Run ${code(run)} each time, and undo the change before the next one. Expected: a non-zero exit (${code(`${run}; echo $?`)}), under 60 lines (${code(`${run} | wc -l`)}), and the file and line of the error. With nothing planted: a line starting ${code('passed:')} and exit 0. Then add a step that runs ${code('["slow", ["sleep", "60"]]')} and run ${code(`CHECK_TIMEOUT_MINUTES=0.05 ${run}`)}: it should end in seconds with exit 2, and ${code('ps')} should show nothing it started. Remove the step.`;
  },

  undo({ path, instructions }) {
    return `Delete ${code(path)} and the ${code('check')} script in package.json${instructions.length ? `, and put back the lines you removed from ${instructions.map((file) => code(file)).join(' and ')} with ${code('git checkout -p')}` : ''}. Nothing else changes: the logs are in a git-ignored folder.`;
  },
};
