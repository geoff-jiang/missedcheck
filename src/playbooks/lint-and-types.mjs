import { firstMissing, isOwn, kinds } from '../facts.mjs';
import { isTestFile } from '../../examples/weakened-checks.mjs';
import { block, code, indent } from '../markdown.mjs';
import { linters, run } from './ban-pattern.mjs';

const minimumFiles = 20;
const sourceFile = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const typedFile = /(?<!\.d)\.(?:[cm]?ts|tsx)$/;
// Some repositories commit what their build makes.
const built = /(?:^|\/)(?:build|dist|out)\//;
// These build with a type check of their own. Vite, esbuild and tsup do not.
const checksTypes = /\b(?:next|nest|ng) build\b/;
const otherLinter = /^(?:xo|standard|tslint|@antfu\/eslint-config|ultracite)$|^eslint-config-/;
const install = { npm: 'npm install --save-dev --save-exact', pnpm: 'pnpm add --save-dev --save-exact', yarn: 'yarn add --dev --exact', bun: 'bun add --dev --exact' };

export default {
  name: 'lint-and-types',
  title: 'Add a linter and a type check',
  cost: 'An hour for a small repository. The first run can report many old problems, and most are not bugs.',
  after: [],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root' };
    const unreadable = firstMissing(facts.manifest, facts.packages);
    if (unreadable) return { unknown: `the scripts cannot be read: ${unreadable}` };
    const { packages, manager } = facts;
    const source = files.filter((path) => isOwn(path) && sourceFile.test(path) && !built.test(path) && !isTestFile(path));
    if (source.length < minimumFiles) return { applies: false, because: `there are ${source.length} source files, and the trigger is ${minimumFiles}` };

    const workflowsRead = Array.isArray(facts.workflows) && !facts.workflows.some(({ missing }) => missing);
    const workflows = workflowsRead ? facts.workflows : [];
    const manifests = packages.filter(({ manifest }) => !manifest.missing).map(({ manifest }) => manifest);
    const commands = [...manifests.flatMap((manifest) => Object.entries(manifest.scripts ?? {}).flat()), ...workflows.flatMap(({ jobs }) => jobs.flatMap((job) => job.commands))].filter((text) => typeof text === 'string');
    const dependencies = manifests.flatMap((manifest) => Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }));

    const linted = linters(facts, packages, workflows).size > 0 || commands.some((text) => kinds.lint.test(text)) || dependencies.some((name) => otherLinter.test(name));
    const typed = source.filter((path) => typedFile.test(path));
    const checked = commands.some((text) => kinds.types.test(text) || checksTypes.test(text));
    const needLint = !linted;
    const needTypes = typed.length > 0 && !checked;
    if (!needLint && !needTypes) return { applies: false, because: typed.length ? 'a linter and a type check were found' : 'a linter was found, and there is no TypeScript' };
    if (!workflowsRead) return { unknown: 'no linter or type check was found in the files and scripts, and the workflows cannot be read' };
    if (packages.some(({ manifest }) => manifest.missing)) return { unknown: 'the package.json of a workspace cannot be read, so it is not known whether it has a linter or a type check' };
    const testJob = workflows.filter(({ onPullRequest }) => onPullRequest).flatMap(({ path, jobs }) => jobs.filter(({ runs }) => runs.includes('tests')).map(({ name }) => ({ path, name })))[0];
    return {
      applies: true,
      why: [
        ...(needLint ? [`No linter was found for ${source.length} source files: no ESLint, Oxlint or Biome in the packages, scripts or workflows.`] : []),
        ...(needTypes ? [`${typed.length} TypeScript files have no type check: no script or workflow runs ${code('tsc')}. Vite, esbuild and test runners remove types without checking them.`] : []),
        'The reasoning is that these find a misspelled option or an unused name in seconds, before a person looks. They do not find wrong logic. Teralyst has not measured how many bugs they would have caught here.',
      ],
      key: [...(needLint ? ['no-linter'] : []), ...(needTypes ? ['no-type-check'] : [])].join('-'),
      fill: { manager, needLint, needTypes, typescript: typed.length > 0, installed: dependencies.includes('typescript'), config: files.includes('tsconfig.json'), workspaces: packages.length > 1, testJob },
    };
  },

  steps({ manager, needLint, needTypes, typescript, installed, config, workspaces, testJob }) {
    const add = install[manager] ?? install.npm;
    const oxlint = run(manager, 'oxlint').join(' ');
    const tsc = run(manager, 'tsc').join(' ');
    const rules = JSON.stringify({ categories: { correctness: 'error' } }, null, 2);
    const scripts = [...(needLint ? ['"lint": "oxlint --deny-warnings"'] : []), ...(needTypes ? ['"typecheck": "tsc --noEmit"'] : [])];
    const names = [...(needLint ? ['lint'] : []), ...(needTypes ? ['typecheck'] : [])];
    return [
      ...(needLint ? [
        `Install Oxlint with ${code(`${add} oxlint`)}. It is one development dependency and needs no plugins. If the team knows ESLint or Biome better, use that: the steps are the same with its own commands. Add ${code('.oxlintrc.json')} with only the rules that point at mistakes:\n${indent(block(rules, 'json'))}`,
        `Run ${code(oxlint)} and read what it reports. Oxlint skips what Git ignores. When built or copied files are committed, list their folders in ${code('ignorePatterns')} in ${code('.oxlintrc.json')} first, or they drown the rest. Fix it when there is little. Turn a rule off, with the reason in the pull request, when it reports what the team does on purpose. If one rule reports 50 or more, set it to ${code('"warn"')}, leave ${code('--deny-warnings')} out of the script in step ${needTypes ? 5 : 3}, and do ${code('teralyst suggest --only freeze-old-problems')} next. Do not add style rules now.`,
      ] : []),
      ...(needTypes ? [
        `${installed ? 'TypeScript is installed.' : `Install TypeScript with ${code(`${add} typescript`)}.`} ${config ? `Run ${code(`${tsc} --noEmit`)}. If ${code('tsconfig.json')} only lists ${code('references')}, run ${code(`${tsc} -b`)} instead and use it below.` : `There is no ${code('tsconfig.json')} at the root. ${workspaces ? 'Run the check in each workspace that has one, and' : 'Add one, and'} read what ${code('include')} covers.`} Check with ${code(`${tsc} --noEmit --listFilesOnly`)} that it reads your source files: a config that includes nothing also passes.`,
        'Fix the errors when there are few. When there are many, start with the folders or workspaces that are clean, and say in the pull request what is not checked yet. Do not silence errors in bulk with `any` or `@ts-ignore`.',
      ] : []),
      `Add to the scripts in ${code('package.json')}: ${scripts.map(code).join(' and ')}. Run ${names.map((name) => code(`${manager} run ${name}`)).join(' and ')}: expected exit 0.`,
      testJob
        ? `Run ${names.length > 1 ? 'them' : 'it'} in the job ${code(testJob.name)} of ${code(testJob.path)}, after the install step and before the tests, so that no new job has to be made required.`
        : `Run ${names.length > 1 ? 'them' : 'it'} on pull requests. No pull request job that runs tests was found, so look at the workflows first, and then do ${code('teralyst suggest --only require-checks')}.`,
      ...(!typescript ? [`Optional, for plain JavaScript: TypeScript can check it without a rewrite. Install ${code('typescript')} and the types of your runtime (such as ${code('@types/node')}), and set ${code('allowJs')}, ${code('checkJs')}, ${code('noEmit')} and ${code('"strict": false')} in ${code('tsconfig.json')}. Count the errors before you decide. Teralyst did this for its own code: about 75 errors, nearly all option objects that nothing described, and a misspelled option now fails.`] : []),
    ];
  },

  proof({ manager, needLint, needTypes }) {
    return [
      'On a new branch with everything committed.',
      ...(needLint ? [`Add a line with ${code('debugger;')} to a source file and run ${code(`${manager} run lint`)}: expected a failure that names the file and ${code('no-debugger')}.`] : []),
      ...(needTypes ? [`Add ${code("export const wrong: number = 'text';")} to a TypeScript source file and run ${code(`${manager} run typecheck`)}: expected a failure that names the file and ${code('TS2322')}.`] : []),
      'Push it as a pull request and see the job fail. Take the lines out: expected green. Close the pull request without merging it.',
    ].join(' ');
  },

  undo({ needLint, needTypes }) {
    const parts = [...(needLint ? [`the script ${code('lint')}, ${code('.oxlintrc.json')} and the dependency ${code('oxlint')}`] : []), ...(needTypes ? [`the script ${code('typecheck')}, and ${code('typescript')} and ${code('tsconfig.json')} if this change added them`] : [])];
    return `Take the steps out of the workflow first. Then remove ${parts.join(', and ')}.`;
  },
};
