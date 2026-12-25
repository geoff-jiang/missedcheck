import { posix } from 'node:path';
import { firstMissing, isOwn } from '../facts.mjs';
import { block, code, indent, shell } from '../markdown.mjs';

const names = { eslint: 'ESLint', oxlint: 'Oxlint', biome: 'Biome' };
const runner = { npm: ['npx'], pnpm: ['pnpm', 'exec'], yarn: ['yarn'], bun: ['bunx'] };
const configFile = {
  eslint: /(?:^|\/)(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.(?:js|cjs|json|ya?ml))?)$/,
  oxlint: /(?:^|\/)\.oxlintrc\.jsonc?$/,
  biome: /(?:^|\/)biome\.jsonc?$/,
};
const defaultConfig = { eslint: 'eslint.config.mjs', oxlint: '.oxlintrc.json', biome: 'biome.json' };
const dependency = { eslint: /^(?:eslint|typescript-eslint|@typescript-eslint\/(?:eslint-plugin|parser))$/, oxlint: /^oxlint$/, biome: /^@biomejs\/biome$/ };
const command = { eslint: /(?:^|[\s;&|])eslint(?=\s|$)/, oxlint: /(?:^|[\s;&|])oxlint(?=\s|$)/, biome: /(?:^|[\s;&|])biome\s+(?:lint|check|ci)(?=\s|$)/ };
const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
const notSource = /\.d\.ts$|[._-](?:test|spec)\.|\.config\.|(?:^|\/)(?:__tests__|tests?|e2e|spec|samples?)\//;

const packageJson = (dir) => (dir === '.' ? 'package.json' : `${dir}/package.json`);
const run = (manager, ...words) => [...(runner[manager] ?? runner.npm), ...words];

// Which of the three linters the repository uses, with the file that shows it: a config file, a dependency, or a command in a script or workflow job.
function linters(facts, packages, workflows) {
  const { files } = facts.source;
  const found = new Map();
  const commands = [
    ...packages.flatMap(({ dir, manifest }) => (manifest.missing ? [] : Object.entries(manifest.scripts ?? {}).filter(([, text]) => typeof text === 'string').map(([script, text]) => ({ text, dir, script })))),
    ...workflows.flatMap(({ jobs }) => jobs.flatMap(({ commands: list }) => list.map((text) => ({ text, dir: '.' })))),
  ];
  for (const tool of Object.keys(names)) {
    const config = files.filter((path) => isOwn(path) && configFile[tool].test(path)).sort((a, b) => a.length - b.length)[0];
    const owner = packages.find(({ manifest }) => !manifest.missing && (Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).some((name) => dependency[tool].test(name)) || (tool === 'eslint' && manifest.eslintConfig)));
    const used = commands.filter(({ text }) => command[tool].test(text));
    // A config file alone does not show that the tool runs: a repository can keep one and lint some other way.
    if (config || owner || used.length) found.set(tool, { config, dir: owner?.dir ?? (config?.replace(/\/?[^/]*$/, '') || '.'), used, run: Boolean(owner || used.length) });
  }
  return found;
}

// The first source file of the repository that a rule would read, for the proof and for where the examples are linted.
function pickSource(files) {
  const own = files.filter((path) => isOwn(path) && sourceFile.test(path) && !notSource.test(path));
  return own.find((path) => /(?:^|\/)(?:src|app|lib)\//.test(path)) ?? own.find((path) => path.includes('/')) ?? own[0];
}

// The lint command of the repository: its own script when it has one, and otherwise the tool's.
// The script named lint counts even when its text does not name the tool, as with `lerna run lint`.
function lintCommand(manager, tool, packages, used, dir) {
  const scripts = packages.find((entry) => entry.dir === dir)?.manifest.scripts ?? {};
  // A script that fixes files is not one to run just to look.
  const looks = (text) => typeof text === 'string' && !/--(?:fix|write|suppress)\b|\s--fix-/.test(text);
  const named = Object.keys(scripts).filter((name) => /^lint(?::|$)/.test(name) && looks(scripts[name])).sort((a, b) => Number(b === 'lint') - Number(a === 'lint') || a.length - b.length)[0];
  const script = named ?? used.filter(({ script: name, text, dir: where }) => name && where === dir && looks(text)).map(({ script: name }) => name)[0];
  if (script) return { text: `${manager} run ${shell(script)}`, script };
  const bare = tool === 'biome' ? ['biome', 'lint'] : [tool];
  return { text: [...run(manager, ...bare), '.'].join(' ') };
}

// One example file, as the repository's test runner for the linter would run it.
function exampleTest(tool, config, words, place) {
  const header = `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n`;
  const cases = `
const BAD = '<code with the banned pattern>\\n';
const GOOD = '<the same, done the right way>\\n';
const MESSAGE = '<a piece of the message that only this rule prints>';

test('the banned pattern is an error that says what to use', async () => {
  assert.ok(said(await lint(BAD)), 'no error with the message');
});
test('the right way passes', async () => {
  assert.ok(!said(await lint(GOOD)), 'the rule reports the right way');
});
`;
  if (tool === 'eslint') {
    return `${header}import { ESLint } from 'eslint';

const lint = async (text) => (await new ESLint().lintText(text, { filePath: ${JSON.stringify(place)} })).flatMap(({ messages }) => messages);
const said = (found) => found.some(({ severity, message }) => severity === 2 && message.includes(MESSAGE));
${cases}`;
  }
  const args = tool === 'oxlint' ? [...words, '-c', config] : [...words, '--config-path=.'];
  return `${header}import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The text goes to a folder outside the repository, so that no ignore setting of the repository skips it.
function lint(text) {
  const folder = mkdtempSync(join(tmpdir(), 'lint-example-'));
  try {
    const file = join(folder, ${JSON.stringify(posix.basename(place))});
    writeFileSync(file, text);
    const [program, ...rest] = ${JSON.stringify([...args, '<file>'])};
    const result = spawnSync(program, rest.map((word) => (word === '<file>' ? file : word)), { encoding: 'utf8' });
    return { status: result.status, output: \`\${result.stdout}\${result.stderr}\` };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
const said = ({ status, output }) => status === 1 && output.includes(MESSAGE);
${cases.replace('await lint(BAD)', 'lint(BAD)').replace('await lint(GOOD)', 'lint(GOOD)').replaceAll('async () =>', '() =>')}`;
}

export default {
  name: 'ban-pattern',
  title: 'Turn a repeated review comment into a rule',
  cost: 'An hour or two. Too many rules annoy people: retire a rule that is mostly suppressed.',
  after: [],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root, and the tools these steps use (ESLint, Oxlint, Biome) are installed with it' };
    const unreadable = firstMissing(facts.manifest, facts.packages);
    if (unreadable) return { unknown: `the scripts cannot be read: ${unreadable}` };
    const { packages, manager } = facts;
    const workflowsRead = Array.isArray(facts.workflows) && !facts.workflows.some(({ missing }) => missing);
    const found = linters(facts, packages, workflowsRead ? facts.workflows : []);
    if (!found.size) {
      if (!workflowsRead) return { unknown: 'no ESLint, Oxlint or Biome was found in the files and scripts, and the workflows cannot be read' };
      return { applies: false, because: 'no ESLint, Oxlint or Biome was found, so there is no linter to hold the rule. Add one first' };
    }
    const running = [...found.entries()].filter(([, { run: runs }]) => runs);
    if (!running.length) return { unknown: `a config file for ${[...found.keys()].map((name) => names[name]).join(' and ')} exists (${[...found.values()].map(({ config }) => code(config)).join(', ')}), but no dependency, script or workflow command runs it, so it is not known how lint runs` };
    const [tool, { config, dir, used }] = running[0];
    const place = pickSource(files);
    const lint = lintCommand(manager, tool, packages, used, dir);
    return {
      applies: false,
      because: `an agent raises this one, not ${code('suggest')}: when someone corrects it on something a tool could catch, or when ${code('history')} shows 3 or more human comments, from 2 or more pull requests, that ask for the same thing. Matching comments by words found only noise, so it takes judgment`,
      fill: {
        manager,
        tool,
        others: running.map(([name]) => name).filter((name) => name !== tool),
        config: config ?? defaultConfig[tool],
        configExists: Boolean(config),
        dir,
        lint: lint.text,
        place: place ?? 'src/index.ts',
        source: place,
        folder: files.map((path) => /^(?:scripts?|tools)(?=\/)/.exec(path)?.[0]).find(Boolean) ?? 'scripts',
        instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
      },
    };
  },

  steps({ manager, tool, others, config, configExists, dir, lint, place, folder, instructions }) {
    const name = names[tool];
    const from = dir === '.' ? '' : ` Run the commands of these steps from ${code(dir)}.`;
    const bare = tool === 'biome' ? run(manager, 'biome') : run(manager, tool);
    const check = `${folder}/lint-rules.check.mjs`;
    const configNote = configExists ? code(config) : `${code(config)}, which does not exist yet`;
    const banner = manager === 'yarn' ? ` Yarn 1 prints a ${code('yarn run v1.22.22')} line before the output, so write ${code(`yarn --silent ${tool}`)} when you pipe it into another command.` : '';
    const existing = {
      eslint: `Run ${code(`${bare.join(' ')} --print-config <a source file>`)}: its ${code('rules')} list is what is on for that file (checked on ESLint 10.17.0). Search it, and the plugins in ${configNote}, for the identifier.${banner}`,
      oxlint: `Run ${code(`${bare.join(' ')} --print-config`)}: its ${code('rules')} list is what is on (checked on Oxlint 1.99.0). Search it, and ${configNote}, for the identifier.${banner}`,
      biome: `Read ${configNote}, and the rule list at https://biomejs.dev/linter/rules/ for a rule on the identifier.`,
    }[tool];
    const mechanism = {
      eslint: `In ${configNote}, add ${code('no-restricted-imports')} for a module (${code('paths')}) or a folder (${code('patterns')}), or ${code('no-restricted-syntax')} with an ${code('selector')} for anything else, or ${code('no-restricted-properties')} or ${code('no-restricted-globals')}. Each takes a ${code('message')}, which ESLint prints (checked on ESLint 10.17.0). ${name} keeps one setting for a rule: a later config object that sets ${code('no-restricted-syntax')} replaces the selectors of an earlier one (checked on ESLint 10.17.0), so add to the existing list instead of a second entry.`,
      oxlint: `In ${configNote}, add ${code('no-restricted-imports')} with a ${code('message')}: Oxlint prints it as the ${code('help')} line (checked on Oxlint 1.99.0). Oxlint 1.99.0 has no ${code('no-restricted-syntax')}, ${code('no-restricted-globals')} or ${code('no-restricted-properties')} (its rule list shows them as not implemented). For a pattern that is not an import, use an ast-grep rule, below.`,
      biome: `In ${configNote}, add ${code('style/noRestrictedImports')} with ${code('options.paths')} mapping a module to its message (checked on Biome 2.6.12). For anything else, a GritQL plugin: a ${code('.grit')} file listed under ${code('plugins')}, with ${code('register_diagnostic(span = $x, message = "...", severity = "error")')} (checked on Biome 2.6.12: it printed the message and exited 1).`,
    }[tool];
    const astGrep = `Last, when nothing above says it, an ast-grep rule. Add ${code('sgconfig.yml')} with ${code('ruleDirs: [rules]')} and ${code('rules/<id>.yml')} with ${code('id')}, ${code('language')}, ${code('severity: error')}, a ${code('message')} and ${code('rule: { pattern: ... }')}, install ${code('@ast-grep/cli')} as a dev dependency, and run ${code(`${run(manager, 'ast-grep').join(' ').replace(/^(npx|bunx) /, '$1 --no-install ')} scan`)} (the npm package named ${code('ast-grep')} is another program): it exits 1 on an error (checked on ast-grep 0.51.4). Add that command where lint runs. A rule written as code for ${name} is the other last resort: it costs the most to keep.`;
    const test = exampleTest(tool, config, tool === 'biome' ? [...run(manager, 'biome', 'lint')] : [...run(manager, tool)], place);
    const freeze = tool === 'biome'
      ? `If the rule reports old uses, fix them in this change when there are few. For many, ${code('freeze-old-problems')} does not handle Biome, which suppresses with comments in the code (${code(`${bare.join(' ')} lint --suppress --reason "<why>"`)}): set the rule to ${code('warn')} until they are fixed, and do not suppress more than you must.`
      : `Run ${code(lint)} with the rule at ${code('error')} to see the old uses. If there are few, fix them in this change. If there are many, freeze them with ${code('teralyst suggest --only freeze-old-problems')}, which prints the steps for ${name}, and its check ${code('suppressions-check.mjs')}. ${tool === 'eslint' ? `${code('--suppress-rule no-restricted-syntax')} freezes every selector of that rule, also the ones that were there before.` : ''}`.trim();
    return [
      `Read every linked comment. If they do not ask for one rule that a tool can decide, stop and tell the person that you decline: do not build a rule for a matter of taste.${from}`,
      `Look for a rule that is already installed and covers the identifier. ${existing} If there is one, turn it on instead of writing another.`,
      `If not, use the narrowest tool of ${name}, and a custom rule or ast-grep last. ${mechanism} ${astGrep}${others.length ? ` The repository also uses ${others.map((other) => names[other]).join(' and ')}: put the rule in the one that reads the files with the pattern.` : ''}`,
      `Write the message as three parts: what is wrong, what to use instead, and one file that does it right, by its path.`,
      `Add one failing and one passing example, as a test. Create ${code(check)} if it is not there, and add a case for the rule (fill in the three constants):\n${indent(block(test, 'js'))}\n   Add the script ${code(`"lint-rules": "node --test ${shell(check)}"`)} to ${code('package.json')}, run ${code(`${manager} run lint-rules`)}, and add it to the CI step that runs ${code(lint)}. It must fail while the rule is off. The new file is under the same lint as the rest: run ${code(lint)} again and fix what it says about it. ${tool === 'eslint' ? `${code('lintText')} takes the text in place of the file ${code(place)}, which must exist: a file that is not in the project breaks rules that read types (checked on a repository with ${code('parserOptions.project')}). The config object that sets the rule must match it.` : `It runs ${name} on a file outside the repository, with ${code(config)}.`}`,
      freeze,
      `Set the rule to ${code('error')} and run ${code(lint)}: it must exit 0. Then delete the same advice from ${code(instructions)} (${code(`grep -n "<a word of the advice>" ${shell(instructions)}`)} finds it), because a rule that fails the build says it better and a second copy goes stale.`,
    ];
  },

  proof({ lint, source, place }) {
    return `On a new branch with everything committed, add the banned pattern to ${source ? code(source) : 'a source file'}. Run ${code(lint)}: expected a failure (a script that wraps the linter may exit with another number than 1), with the rule's id and the message that says what to use instead. Remove the pattern and run it again: expected exit 0. Do the same in the example test: ${code('lint-rules')} must fail with the rule off and pass with it on, which shows that the example can fail.`;
  },

  undo({ tool, config, folder, instructions }) {
    return `Remove the rule from ${code(config)}${tool === 'biome' ? ' (and its .grit file)' : ''}, its case from ${code(`${folder}/lint-rules.check.mjs`)} (delete the file and the ${code('lint-rules')} script with the last case, and take the command out of the CI step), and the entries it froze (${code('freeze-old-problems')} lists them in its own undo). Put back the advice you deleted from ${code(instructions)}, if the rule was the only copy. Nothing else is left.`;
  },
};
