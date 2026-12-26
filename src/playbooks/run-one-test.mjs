import { instructionFile } from '../audit.mjs';
import { firstMissing, isOwn } from '../facts.mjs';
import { isTestFile } from '../../examples/weakened-checks.mjs';
import { block, code, indent, shell } from '../markdown.mjs';
import { run } from './ban-pattern.mjs';
import { commandsIn } from './quiet-check.mjs';

const minimumFiles = 20;
const minimumSeconds = 60;
const testRunner = /(?:^|\s)(node(?=\s(?:\S+\s)*--test(?:\s|$))|bun(?=\stest\b)|vitest|jest|mocha|ava)(?=\s|$)/;
const testScriptFile = /[._-](?:test|spec)\.[cm]?[jt]sx?$/;
// A command, not only a path, that runs a part: a test file, a placeholder for one, or a filter by name.
const runsOne = /(?<![\w./-])(?:--test|test(?::[\w:-]+)?|vitest|jest|mocha|ava)(?=\s).*(?:[._-](?:test|spec)\.|[<[{][^<[{>\]}]*(?:file|path|name|pattern)|path\/to|\s(?:-t|--testNamePattern|--test-name-pattern|--testPathPatterns?|--grep)\b)/i;
// Tests that reach real services or start a browser are not what an agent runs after an edit.
const reachesOut = /live|e2e|end-to-end|integration|smoke|browser|playwright|cypress/i;
const takesValue = /^(?:--import|--require|-r|--loader|--experimental-loader|--config|-c|--project|--root|--env-file)$/;

// The command of a script with its flags, and one file in place of its files. Words that are not flags are paths or patterns.
function forOneFile(segment, runner, manager, file) {
  const words = segment.trim().split(/\s+/);
  const at = words.indexOf(runner);
  const kept = words.slice(0, at + 1);
  if (runner === 'vitest') kept.push('run');
  if (runner === 'bun') kept.push('test');
  words.slice(at + 1).forEach((word, index, rest) => {
    if ((word.startsWith('-') && !/^--(?:watch|coverage)/.test(word)) || takesValue.test(rest[index - 1] ?? '')) kept.push(word);
  });
  const start = kept.findIndex((word) => !/^\w+=/.test(word));
  const command = kept.slice(start);
  return [...kept.slice(0, start), ...(/^(?:node|bun)$/.test(command[0]) ? command : run(manager, ...command)), shell(file)].join(' ');
}

export default {
  name: 'run-one-test',
  title: 'Tell agents how to run one test file',
  cost: '15 minutes. Running one file misses what the change breaks elsewhere, so CI must still run them all.',
  after: ['require-checks'],

  detect(facts) {
    const { files, read } = facts.source;
    const instructions = ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path));
    if (!instructions) return { applies: false, because: 'there is no AGENTS.md or CLAUDE.md at the root to put the command in' };
    const tests = files.filter((path) => isOwn(path) && isTestFile(path) && testScriptFile.test(path));
    if (tests.length < minimumFiles) return { applies: false, because: `there are ${tests.length} test files, and the trigger is ${minimumFiles}` };
    for (const path of files.filter((file) => instructionFile.test(file)).slice(0, 50)) {
      let text;
      try {
        text = read(path);
      } catch {
        return { unknown: `${code(path)} could not be read, so it is not known whether it names a command that runs one test file` };
      }
      const command = commandsIn(text).find((line) => runsOne.test(line));
      if (command) return { applies: false, because: `${code(path)} already names a command that runs a part of the tests: ${code(command.slice(0, 100))}` };
    }
    const unreadable = firstMissing(facts.manifest, facts.packages);
    if (unreadable) return { unknown: `the scripts cannot be read: ${unreadable}` };
    const times = facts.testTimes();
    if (times.missing) return { unknown: `how long the tests take on GitHub cannot be read: ${times.missing}` };
    if (!times.length) return { unknown: 'no pull request run with a test step that passed was found, so it is not known how long the tests take' };
    const slowest = times.toSorted((a, b) => b.median - a.median)[0];
    if (slowest.median < minimumSeconds) return { applies: false, because: `the tests take ${Math.round(slowest.median)} seconds on GitHub (median of ${slowest.runs} runs), and the trigger is ${minimumSeconds}` };

    const { packages, manager } = facts;
    const [found] = packages.flatMap(({ dir, manifest }) => Object.entries(manifest.missing ? {} : manifest.scripts ?? {}).flatMap(([script, text]) => {
      if (typeof text !== 'string' || !/test/.test(script) || reachesOut.test(`${script} ${text}`)) return [];
      return text.split(/&&|\|\||;/).flatMap((segment) => {
        const runner = testRunner.exec(segment)?.[1];
        const file = tests.find((path) => !reachesOut.test(path) && (dir === '.' || path.startsWith(`${dir}/`)));
        return runner && file ? [{ dir, script, command: forOneFile(segment, runner, manager, dir === '.' ? file : file.slice(dir.length + 1)) }] : [];
      });
    }));
    return {
      applies: true,
      why: [
        `The longest test step found took ${Math.round(slowest.median)} seconds on GitHub (median of the last ${slowest.runs} pull request runs of ${code(slowest.path)} that passed). Steps that start tests through a script of their own may be missing from this. A laptop that runs other work can take longer.`,
        `${tests.length} test files, and no instruction file names a command that runs one of them.`,
        'The reasoning is that an agent that knows only the full command runs it after every edit, or stops running tests. How often that happens here was not measured.',
      ],
      key: 'no-single-test-command',
      fill: { instructions, manager, seconds: Math.round(slowest.median), found },
    };
  },

  steps({ instructions, manager, seconds, found }) {
    const command = found?.command ?? '<the command you found>';
    const where = found && found.dir !== '.' ? `, from ${code(found.dir)}` : '';
    const lines = `While editing, run the test file you touched${where ? ` (from ${found.dir})` : ''}:\n\n    ${command.replace(/\S+$/, found ? '<path to the test file>' : '$&')}\n\nCI runs the full suite on every pull request.`;
    return [
      found
        ? `Run ${code(command)}${where}. It was made from the script ${code(found.script)} by keeping its flags and naming one file, and nothing ran it yet. It must run that file only: read the number of tests it prints. If it runs more, or does not start, correct it. Commands that only pass the file on, such as ${code(`${manager} test -- <file>`)}, run every file when the script already names a pattern.`
        : `Find the command that runs one test file here. The scripts name no runner that this tool knows. Run it, and read the number of tests it prints: it must be that file only.`,
      'Time that command and the full suite on your machine, once each, and put both numbers in the pull request.',
      `Add to ${code(instructions)}, with the command that worked:\n${indent(block(lines))}`,
      `Check that a pull request job runs the full suite and is required (${code('teralyst suggest --only require-checks')} says so). Without that, the rest of the tests may never run.`,
      `List the five slowest test files, from the times the test runner prints, and what makes each slow. Do not fix them in this change. Propose the ones that a shared setup or fewer started programs would fix, and let a person choose. ${seconds} seconds on GitHub is the number to compare with later.`,
    ];
  },

  proof({ found }) {
    return `Break one line of code that the test file covers, and run ${found ? code(found.command) : 'the new command'}${found && found.dir !== '.' ? ` from ${code(found.dir)}` : ''}: expected a failure that names a test in that file. Put the line back and run it again: expected a pass, in a small part of the time of the full suite. Then ask a new agent session to fix a small bug, and see which test command it runs. One session is a sign, not proof.`;
  },

  undo({ instructions }) {
    return `Remove the lines from ${code(instructions)}. Nothing else was changed.`;
  },
};
