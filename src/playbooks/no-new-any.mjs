import { posix } from 'node:path';
import { parseConfig, strictness } from '../../examples/strict-packages-check.mjs';
import { isTestFile } from '../../examples/weakened-checks.mjs';
import { example } from '../examples.mjs';
import { isBerry } from '../audit.mjs';
import { firstMissing, isOwn, kinds } from '../facts.mjs';
import { block, code, indent, shell } from '../markdown.mjs';

const minimumHits = 50;
const runner = { npm: ['npx'], pnpm: ['pnpm', 'exec'], yarn: ['yarn'], bun: ['bunx'] };
const add = { npm: 'npm install --save-dev', pnpm: 'pnpm add --save-dev', yarn: 'yarn add --dev', bun: 'bun add --dev' };
const configFile = {
  eslint: /(?:^|\/)(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.(?:js|cjs|json|ya?ml))?)$/,
  oxlint: /(?:^|\/)\.oxlintrc\.jsonc?$/,
  biome: /(?:^|\/)biome\.jsonc?$/,
};
const defaultConfig = { eslint: 'eslint.config.mjs', oxlint: '.oxlintrc.json', biome: 'biome.json' };
const dependency = { eslint: /^(?:eslint|typescript-eslint|@typescript-eslint\/(?:eslint-plugin|parser))$/, oxlint: /^oxlint$/, biome: /^@biomejs\/biome$/ };
const command = { eslint: /(?:^|[\s;&|])eslint(?=\s|$)/, oxlint: /(?:^|[\s;&|])oxlint(?=\s|$)/, biome: /(?:^|[\s;&|])biome\s+(?:lint|check|ci)(?=\s|$)/ };
const tsconfigFile = /(?:^|\/)tsconfig(?:\.[\w.-]+)?\.json$/;
const typescriptEslintPackage = /^(?:typescript-eslint|@typescript-eslint\/eslint-plugin)$/;
const schemaLibraries = ['zod', 'valibot', 'arktype', 'yup', 'superstruct', 'io-ts', 'runtypes', '@sinclair/typebox', '@effect/schema'];
const ratchetFile = /(?:^|\/)[^/]*(?:(?:any|ts-?ignore)[^/]*(?:ratchet|baseline|budget|count)|(?:ratchet|baseline|budget|count)[^/]*(?:any|ts-?ignore))[^/]*\.(?:[cm]?[jt]s|json|ya?ml|sh)$/i;
const ratchetDependency = /^type-coverage$/;
const betterer = /(?:^|\/)\.betterer(?:\.[\w-]+)?\.[cm]?[jt]s$/;
const checkerFile = 'strict-packages-check.mjs';
const listFile = 'strict-packages.json';
const workflowFile = '.github/workflows/strict-packages-check.yml';

const dependenciesOf = (packages) => packages.flatMap(({ manifest }) => (manifest.missing ? [] : Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })));
const run = (manager, ...words) => [...(runner[manager] ?? runner.npm), ...words];
// An explicit `any`, as a type: after a colon, inside angle brackets, in a union, an intersection or an argument list, and after `as`.
const explicitAny = /(?:[:<|&,(]\s*|\bas\s+)any\b/;
const ruleLevel = /(?:no-explicit-any|noExplicitAny)["']?\s*:\s*(?:\[\s*|\{\s*["']?level["']?\s*:\s*)?["']?(error|warn|warning|info|off|[012])\b/g;
const withTypeScript = /(?<!\.d)\.(?:[cm]?ts|tsx)$/;

// The lines of source that are not tests, with an explicit `any` or a `@ts-ignore`. A mention in a comment or in a doc block is not a type.
function countAny(source) {
  const hits = source.grep(String.raw`(?:[:<|&,(]\s*|\bas\s+)any\b|@ts-ignore`, '*.ts', '*.tsx', '*.mts', '*.cts');
  return hits.filter(({ path, text }) => withTypeScript.test(path) && !isTestFile(path)
    && (/@ts-ignore/.test(text) || (!/^\s*\*/.test(text) && explicitAny.test(text.replace(/\/\*.*?\*\/|\/\/.*$/g, ''))))).length;
}

function linters(facts, packages, workflows) {
  const { files } = facts.source;
  const commands = [
    ...packages.flatMap(({ manifest }) => (manifest.missing ? [] : Object.values(manifest.scripts ?? {}).filter((text) => typeof text === 'string'))),
    ...workflows.flatMap(({ jobs }) => jobs.flatMap(({ commands: list }) => list)),
  ];
  const installed = dependenciesOf(packages);
  const eslintConfig = packages.some(({ manifest }) => !manifest.missing && manifest.eslintConfig);
  const found = {};
  for (const tool of Object.keys(configFile)) {
    const config = files.filter((path) => isOwn(path) && configFile[tool].test(path)).sort((a, b) => a.length - b.length)[0];
    // A config file alone does not show that the tool runs.
    const runs = installed.some((name) => dependency[tool].test(name)) || commands.some((text) => command[tool].test(text)) || (tool === 'eslint' && eslintConfig);
    if (config || runs) found[tool] = { config, runs };
  }
  return found;
}

// Whether the rule that bans `any` is at error. A statement in a config wins. Without one, the tool's own default decides, and a preset of typescript-eslint cannot be read from a file.
function ruleStatus(facts, packages, found) {
  const { files, readAll } = facts.source;
  const paths = files.filter((path) => isOwn(path) && Object.values(configFile).some((pattern) => pattern.test(path)));
  const texts = readAll(paths);
  const levels = [];
  for (const [path, text] of texts) {
    for (const [, level] of text.matchAll(ruleLevel)) levels.push({ path, level });
    if (/\bTSAnyKeyword\b/.test(text)) levels.push({ path, level: 'error' });
  }
  const loose = levels.find(({ level }) => !/^(?:error|2)$/.test(level));
  if (loose) return { error: false, said: `${code(loose.path)} sets it to ${code(loose.level)}` };
  if (levels.length) return { error: true };
  const tool = ['eslint', 'oxlint', 'biome'].find((name) => found[name]?.runs);
  if (tool === 'biome') return { error: false, said: 'Biome ships it as a warning (checked on 2.6.12) and no config says otherwise' };
  // The rule is in the restriction category (checked on 1.99.0), which a config can turn on as a whole.
  if (tool === 'oxlint' && [...texts].some(([path, text]) => configFile.oxlint.test(path) && /\brestriction\b/.test(text))) return { unknown: `a config names the ${code('restriction')} category, which holds the Oxlint rule that bans ${code('any')}. Run ${code('oxlint --print-config')}: the rule is on when its ${code('rules')} list it` };
  if (tool === 'oxlint') return { error: false, said: 'Oxlint has it off unless a config turns it on (checked on 1.99.0) and no config does' };
  const preset = dependenciesOf(packages).some((name) => typescriptEslintPackage.test(name));
  if (tool === 'eslint' && preset) return { unknown: `no config sets ${code('@typescript-eslint/no-explicit-any')}, and a preset of typescript-eslint may turn it on. Run ${code('eslint --print-config <a .ts file>')}: the rule is on when its ${code('rules')} list it, and off when they do not` };
  return { error: false, said: tool ? 'ESLint has the rule only through typescript-eslint, which is not installed' : 'no linter runs here' };
}

// Where a tsconfig that is not a solution file stands: whether strict is on, the strict options it turns off, and what could not be read.
function readTsconfigs(facts, packages) {
  const { files, readAll, read } = facts.source;
  // A tsconfig inside a test folder belongs to a fixture of a test, not to the code that is shipped.
  const paths = files.filter((path) => isOwn(path) && !isTestFile(path) && tsconfigFile.test(path));
  const texts = readAll(paths);
  const folders = new Map(packages.filter(({ manifest }) => typeof manifest.name === 'string').map(({ dir, manifest }) => [manifest.name, dir]));
  const own = [];
  const broken = [];
  for (const path of paths) {
    try {
      const config = parseConfig(texts.get(path));
      own.push({ path, options: config.compilerOptions ?? {}, solution: Array.isArray(config.files) && !config.files.length });
    } catch {
      broken.push(path);
    }
  }
  const readText = (path) => (files.includes(path) ? read(path) : undefined);
  const candidates = own.filter(({ path, solution }) => posix.basename(path) === 'tsconfig.json' && !solution).map(({ path }) => {
    try {
      const { strict, off, unread } = strictness(readText, path, folders);
      return { path, dir: posix.dirname(path), strict, off, unread };
    } catch {
      return { path, dir: posix.dirname(path), strict: false, off: [], unread: ['a file it extends'] };
    }
  });
  return { own, broken, candidates };
}

// The lint command of the repository: its script named lint, and otherwise the tool's own command.
function lintCommand(manager, tool, packages) {
  const scripts = packages.find(({ dir }) => dir === '.')?.manifest.scripts ?? {};
  const looks = (text) => typeof text === 'string' && !/--(?:fix|write|suppress)\b|\s--fix-/.test(text);
  const named = Object.keys(scripts).filter((name) => /^lint(?::|$)/.test(name) && looks(scripts[name])).sort((a, b) => Number(b === 'lint') - Number(a === 'lint') || a.length - b.length)[0];
  if (named) return `${manager} run ${shell(named)}`;
  return [...run(manager, ...(tool === 'biome' ? ['biome', 'lint'] : [tool])), '.'].join(' ');
}

// The script that only type checks: one command of tsc with --noEmit for the whole project, or a script named for it. A build that also runs tsc is not one.
function typeCheckCommand(manager, packages) {
  const scripts = packages.find(({ dir }) => dir === '.')?.manifest.scripts ?? {};
  const single = /^\s*(?:(?:npx|pnpm exec|yarn)\s+)?(?:tsc|vue-tsc|tsgo)\b(?![^&;|]*\s(?:-p|--project)\b)[^&;|]*--noEmit\b[^&;|]*$/;
  const named = Object.keys(scripts).find((name) => typeof scripts[name] === 'string' && !/--watch|\s-w\b/.test(scripts[name])
    && (single.test(scripts[name]) || (/type-?check|check[-:]?types/.test(name) && kinds.types.test(scripts[name]))));
  return named ? `${manager} run ${shell(named)}` : [...run(manager, 'tsc'), '--noEmit'].join(' ');
}

function pickSource(files) {
  const own = files.filter((path) => isOwn(path) && withTypeScript.test(path) && !isTestFile(path) && !/\.config\.|(?:^|\/)(?:samples?|stories)\//.test(path));
  return own.find((path) => /(?:^|\/)(?:src|app|lib)\//.test(path)) ?? own.find((path) => path.includes('/')) ?? own[0];
}

const list = (items) => items.map((item) => code(item)).join(', ');

export default {
  name: 'no-new-any',
  title: 'Stop new holes in the types',
  cost: 'Two hours for the rule, and about a day for each package that becomes strict. An agent may switch to `as unknown as T` to get past a type error: watch for it.',
  after: ['require-checks'],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root' };
    const unreadable = firstMissing(facts.manifest, facts.packages);
    if (unreadable) return { unknown: `the scripts cannot be read: ${unreadable}` };
    const { packages, workflows, manager } = facts;
    if (!files.some((path) => isOwn(path) && (withTypeScript.test(path) || tsconfigFile.test(path)))) return { applies: false, because: 'there is no TypeScript: no .ts or .tsx file and no tsconfig' };

    const { own, broken, candidates } = readTsconfigs(facts, packages);
    const loose = own.flatMap(({ path, options }) => ['strict', 'noImplicitAny', 'strictNullChecks'].filter((name) => options[name] === false).map((name) => ({ path, name })));
    let hits;
    try {
      hits = countAny(facts.source);
    } catch (error) {
      hits = { missing: error.message };
    }
    const found = linters(facts, packages, Array.isArray(workflows) ? workflows.filter(({ missing }) => !missing) : []);
    const many = typeof hits === 'number' && hits >= minimumHits;
    const status = ruleStatus(facts, packages, found);
    const byAny = many && status.error === false;
    const tool = ['eslint', 'oxlint', 'biome'].find((name) => found[name]?.runs);
    const source = pickSource(files);
    const names = dependenciesOf(packages);
    const folder = files.map((path) => /^(?:scripts?|tools)(?=\/)/.exec(path)?.[0]).find(Boolean) ?? 'scripts';
    const weak = candidates.filter(({ strict, off }) => !strict || off.length);
    const fill = {
      manager, berry: isBerry(facts.source), tool, config: found[tool]?.config, defaultConfig: defaultConfig[tool], ruleOn: status.error === true, ruleUnknown: status.unknown,
      lint: tool ? lintCommand(manager, tool, packages) : undefined, typecheck: typeCheckCommand(manager, packages), source: source ?? 'src/index.ts',
      typescriptEslint: names.some((name) => typescriptEslintPackage.test(name)), schema: schemaLibraries.find((name) => names.includes(name)),
      packages: weak.map(({ path, dir, strict, off, unread }) => ({ path, dir, strict, off, unread: unread.length > 0 })), done: candidates.length - weak.length,
      checker: `${folder}/${checkerFile}`, instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
    };

    if (!loose.length && !byAny) {
      const blind = [...broken.map((path) => `${code(path)} could not be parsed`), hits.missing && `the source could not be searched: ${hits.missing}`, many && status.unknown].filter(Boolean);
      if (blind.length) return { unknown: blind.join('; '), fill };
      return { applies: false, because: `${hits} ${hits === 1 ? 'line' : 'lines'} of source that is not test code ${hits === 1 ? 'has' : 'have'} an explicit ${code('any')} or ${code('@ts-ignore')}, ${many ? `and the rule that bans ${code('any')} is at ${code('error')}` : `fewer than ${minimumHits}`}, and no tsconfig sets ${code('strict')}, ${code('noImplicitAny')} or ${code('strictNullChecks')} to ${code('false')}` };
    }

    const ratchet = [
      ...files.filter((path) => isOwn(path) && ratchetFile.test(path)).map((path) => code(path)),
      ...dependenciesOf(packages).filter((name) => ratchetDependency.test(name)).map((name) => `${code(name)}, which counts ${code('any')}`),
      ...[...facts.source.readAll(files.filter((path) => isOwn(path) && betterer.test(path)))].filter(([, text]) => /\bany\b|ts-ignore|no-explicit-any/.test(text)).map(([path]) => `${code(path)}, which mentions ${code('any')}`),
    ];
    if (ratchet.length) return { applies: false, because: `a check already counts ${code('any')}: ${ratchet[0]}` };

    if (firstMissing(workflows)) return { unknown: `no type check can be looked for: ${firstMissing(workflows)}` };
    const jobs = workflows.filter(({ onPullRequest }) => onPullRequest).flatMap(({ jobs: each }) => each);
    if (!jobs.some(({ runs }) => runs.includes('types'))) {
      const blind = [...workflows.filter(({ missing }) => missing).map(({ missing }) => missing), ...workflows.filter(({ targeted }) => targeted).map(({ path }) => `${code(path)} runs on ${code('pull_request_target')}, which this tool does not read`), ...jobs.filter(({ unreadable }) => unreadable).map(({ name, unreadable }) => `${code(name)}: ${unreadable}`)];
      if (blind.length) return { unknown: `no job that runs the type check on pull requests was found, and part of the workflows cannot be read: ${blind[0]}` };
      return { applies: false, because: 'no job runs a type check on pull requests, so a type error that a stricter setting finds would not stop anything. Add that check first (`require-checks` describes how to require it)' };
    }

    const why = [
      ...(byAny ? [`${hits} lines of source that is not test code have an explicit ${code('any')} or ${code('@ts-ignore')}, and the rule that bans ${code('any')} is not at ${code('error')}: ${status.said}.`] : []),
      ...loose.slice(0, 3).map(({ path, name }) => `${code(path)} sets ${code(name)} to ${code('false')}.`),
      'An agent copies the nearby code and reaches for `any` first, because it makes a type error vanish and hides the next ones too.',
    ];
    return { applies: true, why, key: `${byAny ? 'any' : ''}${byAny && loose.length ? '-' : ''}${loose.length ? 'strict' : ''}`, fill };
  },

  steps({ manager, berry, tool, config, defaultConfig: fresh, ruleOn, ruleUnknown, lint, typecheck, source, typescriptEslint, schema, packages, done, checker, instructions }) {
    const where = config ? code(config) : `${code(fresh ?? 'the linter config')}, which does not exist yet`;
    const instead = `use ${code('unknown')} and narrow it${schema ? `, or parse it with ${code(schema)}, which is already installed` : ', or parse it with a schema library'}`;
    const tsc = run(manager, 'tsc').join(' ');
    const message = `Use unknown and narrow it${schema ? `, or parse the value with ${schema}` : ''}.`;
    const rules = {
      eslint: `In ${where}, in the object that covers ${code('.ts')} files with the TypeScript parser, add:\n${indent(block(`rules: {\n  'no-restricted-syntax': ['error', { selector: 'TSAnyKeyword', message: ${JSON.stringify(message)} }],\n  '@typescript-eslint/ban-ts-comment': ['error', { 'ts-ignore': 'allow-with-description', 'ts-expect-error': 'allow-with-description', minimumDescriptionLength: 10 }],\n},`, 'js'))}\n   ${typescriptEslint ? '' : `${code('ban-ts-comment')} needs the ${code('typescript-eslint')} package, and the config must use its parser: ${code(`${add[manager] ?? add.npm} typescript-eslint`)}. `}${code('@typescript-eslint/no-explicit-any')} reports the same ${code('any')} keyword (checked: same line and column), but its text is fixed as "Unexpected any. Specify a different type" and no option changes it, so ${code('no-restricted-syntax')} with the selector ${code('TSAnyKeyword')} is what carries the advice. If the config already sets ${code('no-restricted-syntax')}, add the selector to that list: a later setting replaces an earlier one (checked on ESLint 10.17.0). If it sets ${code('no-explicit-any')} to ${code("'error'")}, set that to ${code("'off'")} so that each ${code('any')} is reported once. ${code('ban-ts-comment')} with ${code("'allow-with-description'")} lets ${code('@ts-ignore')} and ${code('@ts-expect-error')} stay when a reason of 10 characters or more follows them (checked on typescript-eslint 8.77.0).`,
      oxlint: `In ${where}, under ${code('rules')}, add:\n${indent(block('"typescript/no-explicit-any": "error",\n"typescript/ban-ts-comment": ["error", { "ts-ignore": "allow-with-description", "ts-expect-error": "allow-with-description", "minimumDescriptionLength": 10 }]', 'json'))}\n   Both are off until a config turns them on, and the ${code('typescript')} plugin is on by default (checked on Oxlint 1.99.0). Oxlint prints its own advice for ${code('no-explicit-any')}: "Use \`unknown\` instead", and the text cannot be changed, so the line for the instructions file below carries the rest. Oxlint has no ${code('no-restricted-syntax')} (checked), so there is no other way to add a message.`,
      biome: `In ${where}, under ${code('linter.rules.suspicious')}, set ${code('"noExplicitAny": "error"')} and ${code('"noTsIgnore": "error"')}. Both are on as warnings by default (checked on Biome 2.6.12). Its message already says to use ${code('unknown')} and narrow it, and cannot be changed. Biome has no rule that requires a reason after a directive: ${code('noTsIgnore')} bans ${code('@ts-ignore')} outright, and ${code('@ts-expect-error')} stays allowed without one.`,
    }[tool];
    const freeze = tool === 'biome'
      ? `Run ${code(lint)}. If it reports few cases, fix them in this change. For many, ${code('freeze-old-problems')} does not handle Biome, which suppresses with comments in the code (${code('biome lint --suppress')} writes them): if you use them, say so in the pull request, because they stay and nothing counts them.`
      : `Run ${code(lint)}. If the rules report few cases, fix them in this change. If they report many, freeze them: ${code('teralyst suggest --only freeze-old-problems')} prints the steps, and ${example('suppressions-check.mjs')} is the check that counts them and fails when a count rises.${tool === 'eslint' ? ` The rules to name are ${code('no-restricted-syntax')} and ${code('@typescript-eslint/ban-ts-comment')}. A frozen ${code('no-restricted-syntax')} also freezes every other selector that rule holds.` : ''}`;
    const front = !tool
      ? [`No ESLint, Oxlint or Biome runs here, so there is nothing to hold a rule. Do the strictness steps below, and add a linter in its own pull request if you want the rule.`]
      : ruleOn
        ? [`The rule that bans ${code('any')} is already at ${code('error')}, so skip to the steps on strictness.`]
        : [
          `${ruleUnknown ? `First find out whether the rule is already on: ${ruleUnknown}. If it is at ${code('error')}, skip to the steps on strictness. ` : ''}Turn on the rules that ban ${code('any')} and a ${code('@ts-ignore')} without a reason. ${rules}`,
          freeze,
          `Run ${code(lint)}: it must exit 0. In ${code(instructions)}, add: do not write ${code('any')} or ${code('@ts-ignore')}; ${instead}; do not get past a type error with ${code('as unknown as T')} or a trailing ${code('!')}, because that hides the same mistake and ${code('git grep -n "as unknown as"')} lists it.`,
        ];
    const count = (entry) => `${[tsc, '-p', shell(entry.path), '--noEmit', '--pretty', 'false', '--strict', ...entry.off.map((name) => `--${name}`)].join(' ')} | grep -c 'error TS'`;
    const shown = packages.slice(0, 8);
    const strictness = !packages.length
      ? [`Every ${code('tsconfig.json')} already turns on ${code('strict')} (${done} of ${done}), so there is no package to make strict: skip the rest.`]
      : [
        `For strictness, count the errors each package would have. ${code('--strict')} on the command line does not undo an option that the tsconfig sets to ${code('false')} (checked on TypeScript 6.0.3), so each such option is repeated as a flag. A line that prints ${code('0')} means that package can be made strict with no change to its code:\n${indent(block(shown.map(count).join('\n'), 'sh'))}\n   ${packages.length > shown.length ? `${packages.length - shown.length} more have the same form. ` : ''}${manager === 'yarn' && !berry ? `Yarn 1 prints a ${code('yarn run v1.22.22')} line first, which is not an error. ` : ''}${shown.some(({ unread }) => unread) ? `A tsconfig that extends an installed package could not be read here: run ${code(`${tsc} -p <its tsconfig> --showConfig`)} and add a flag for each strict option it sets to ${code('false')}. ` : ''}Choose the package with the fewest errors.`,
        `In that package's ${code('tsconfig.json')}, set ${code('"strict": true')} and delete the lines that set a strict option to ${code('false')}. Run ${code(`${tsc} -p <its tsconfig> --noEmit`)} and fix every error in the code until it prints nothing. Do not use ${code('!')}, ${code('as')} or ${code('// @ts-ignore')} to get through: narrow the value, or parse it${schema ? ` with ${code(schema)}` : ''}. Before you open the pull request, run ${code('git grep -c "as unknown as"')} on both the base branch and this one: the number must not rise. Then run ${code(typecheck)}. If no script or workflow names that tsconfig (${code("git grep -n '<its folder>' -- package.json .github/workflows")} shows it), add the command to the type-check script: a strict setting that no job runs holds nothing.`,
        `List the strict packages and keep them from being removed. Create ${code(listFile)} with the folder you made strict, such as ${code(JSON.stringify([shown[0].dir]))}, and copy ${example(checkerFile)} to ${code(checker)}. Add ${code(workflowFile)}:\n${indent(block(`name: strict-packages-check\non: pull_request\npermissions:\n  contents: read\njobs:\n  strict-packages-check:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n          persist-credentials: false\n      - run: node ${checker} "$BASE" ${listFile}\n        env:\n          BASE: \${{ github.event.pull_request.base.sha }}`, 'yaml'))}\n   The script needs only Node and Git. It fails when a folder is removed from the list, and when a listed folder has no ${code('tsconfig.json')} that turns on ${code('strict')} with none of its options set to ${code('false')}. It follows ${code('extends')} into packages of this repository. A folder that extends an installed package needs its own ${code('"strict": true')}, and is "could not check" without it. If the default branch requires checks, add ${code('strict-packages-check')}; ${code('require-checks')} describes how. Do one package per pull request, and add each to the list in its own.`,
      ];
    return [...front, ...strictness];
  },

  proof({ manager, lint, tool, ruleOn, source, packages, checker }) {
    const tsc = run(manager, 'tsc').join(' ');
    const [first] = packages;
    const lintProof = !tool || ruleOn ? '' : `Add ${code('export const x: any = 1;')} to ${code(source)} and run ${code(lint)}: expected red, with the line of the ${code('any')}${tool === 'eslint' ? ' and the advice in the message' : ''}. Then add ${code('// @ts-ignore')} on a line of its own: expected red, because no reason follows it. Remove both and run it again: expected exit 0.`;
    const strictProof = first ? `Once ${code(first.dir)} is strict, add ${code('const length = (name?: string) => name.length;')} to a source file in it and run ${code(`${tsc} -p ${shell(posix.join(first.dir, 'tsconfig.json'))} --noEmit`)}: expected red, with ${code("TS18048: 'name' is possibly 'undefined'")}. Remove the line. Then, with ${code(listFile)} committed, remove ${code(first.dir)} from it without committing and run ${code(`node ${shell(checker)} HEAD ${listFile}`)}: expected red, and green again when the folder is put back.` : '';
    return [lintProof, strictProof].filter(Boolean).join(' ') || 'There is nothing to prove: the rule is at error and every tsconfig is strict.';
  },

  undo({ tool, config, ruleOn, packages, checker, instructions }) {
    const rules = !tool || ruleOn ? [] : [`Remove the ${tool === 'eslint' ? `${code('no-restricted-syntax')} selector and the ${code('ban-ts-comment')} lines` : 'two rules'} from ${config ? code(config) : 'the linter config'}, and put back the level of any rule you turned off. If you froze old cases, delete the frozen entries (the undo of ${code('freeze-old-problems')} lists them), and delete the line you added to ${code(instructions)}.`];
    const strict = packages.length ? [`Put ${code('strict')} and its options back in each ${code('tsconfig.json')} you changed, and delete ${code(listFile)}, ${code(checker)} and ${code(workflowFile)}.`] : [];
    return [...rules, ...strict].join(' ') || 'Nothing was changed.';
  },
};
