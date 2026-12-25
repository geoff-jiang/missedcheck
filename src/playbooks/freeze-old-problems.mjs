import { firstMissing, isOwn } from '../facts.mjs';
import { example } from '../examples.mjs';
import { block, code, indent, shell } from '../markdown.mjs';

const minimumWarnings = 50;
const checkerFile = 'suppressions-check.mjs';
const workflowFile = '.github/workflows/suppressions-check.yml';
const names = { eslint: 'ESLint', oxlint: 'Oxlint' };
const suppressionFile = { eslint: 'eslint-suppressions.json', oxlint: 'oxlint-suppressions.json' };
const runner = { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' };
const configFile = {
  eslint: /(?:^|\/)(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.(?:js|cjs|json|ya?ml))?)$/,
  oxlint: /(?:^|\/)(?:\.oxlintrc\.jsonc?|oxlint\.config\.m?ts)$/,
  biome: /(?:^|\/)biome\.jsonc?$/,
};
const dependency = { eslint: /^(?:eslint|typescript-eslint|@typescript-eslint\/(?:eslint-plugin|parser))$/, oxlint: /^oxlint$/, biome: /^@biomejs\/biome$/ };
// The variables, the runner and the tool, then the rest of one command: `CI=1 npx eslint . --ext .ts`.
const invocation = /^(?:cross-env\s+)?((?:[A-Za-z_]\w*=\S*\s+)*)(?:(?:npx|pnpm exec|yarn(?: run)?|bunx)\s+)?(eslint|oxlint)(?=\s|$)(.*)$/;
const separators = /&&|\|\||;|\||\n/;
// Flags that put old problems in a file, and tools that count them.
const freezing = /--(?:suppress-all|suppress-rule|suppressions-location|prune-suppressions)\b/;
const ratchetDependency = /^(?:betterer|@betterer\/cli|eslint-seatbelt)$/;
const ratchetFile = /(?:^|\/)(?:suppressions-check\.mjs|(?:[^/]*ratchet[^/]*|[^/]*(?:lint|warning)[^/]*(?:baseline|budget)[^/]*|[^/]*(?:baseline|budget)[^/]*(?:lint|warning)[^/]*|\.betterer[^/]*)\.(?:[cm]?[jt]s|json|ya?ml|sh))$/i;
// Commands that do not lint, or that rewrite files.
const notLinting = /--(?:fix|fix-dry-run|print-config|version|help|init)\b|\s-[hv]\b/;

const packageJson = (dir) => (dir === '.' ? 'package.json' : `${dir}/package.json`);

// Every command that package.json scripts and workflow jobs run, split at && and the like, with what it is.
function commandsIn(packages, workflows) {
  const scripts = packages.flatMap(({ dir, manifest }) => (manifest.missing ? [] : Object.entries(manifest.scripts ?? {})
    .filter(([, text]) => typeof text === 'string').map(([script, text]) => ({ text, dir, script, where: `the script ${code(script)} in ${code(packageJson(dir))}` }))));
  const jobs = workflows.flatMap(({ path, jobs: list }) => list.flatMap(({ commands }) => commands.map((text) => ({ text, dir: '.', where: code(path) }))));
  return [...scripts, ...jobs].flatMap((source) => source.text.split(separators).map((segment) => {
    const [, env, tool, rest] = invocation.exec(segment.trim()) ?? [];
    // Oxlint's --deny-warnings fails on the first one.
    const limit = /--deny-warnings\b/.test(segment) ? '0' : /--max-warnings(?:=|\s+)(-?\d+)/.exec(segment)?.[1];
    return { ...source, whole: source.text, env, tool, rest, limit: limit === undefined || Number(limit) < 0 ? undefined : Number(limit) };
  }));
}

// What the repository uses of each linter: the first file or package that shows it.
function linters(packages, files, commands) {
  const found = {};
  const note = (tool, evidence) => { found[tool] ??= evidence; };
  for (const tool of Object.keys(dependency)) {
    const config = files.find((path) => configFile[tool].test(path) && isOwn(path));
    if (config) note(tool, code(config));
    for (const { dir, manifest } of packages) {
      if (manifest.missing) continue;
      if (Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).some((name) => dependency[tool].test(name))) note(tool, code(packageJson(dir)));
      if (tool === 'eslint' && manifest.eslintConfig) note(tool, code(packageJson(dir)));
    }
  }
  for (const { tool } of commands) if (tool) note(tool, 'a lint command');
  if (commands.some(({ whole }) => /(?:^|[\s;&|])biome\s/.test(whole))) note('biome', 'a lint command');
  return found;
}

// What to print for one tool: where it runs and what it is, without the flags that would hide or change the report.
function toolFill(name, runs, packages, files, manager) {
  const rank = ({ dir, script }) => (dir === '.' ? 0 : 10) + (script === 'lint' ? 0 : script?.startsWith('lint') ? 1 : script ? 2 : 3);
  const [first] = runs.filter(({ tool, rest }) => tool === name && !notLinting.test(rest)).sort((a, b) => rank(a) - rank(b));
  const dir = first?.dir ?? '.';
  const rest = (first?.rest ?? ' .').replace(/\s+--(?:quiet|deny-warnings)\b/g, '').replace(/\s+--max-warnings(?:=|\s+)-?\d+/g, '').replace(/\s+(?:-f|--format)(?:=|\s+)\S+/g, '');
  const manifests = packages.filter((entry) => !entry.manifest.missing);
  const own = manifests.find((entry) => entry.dir === dir)?.manifest;
  return {
    name,
    bare: `${runner[manager] ?? 'npx'} ${name}`,
    command: `${first?.env ?? ''}${runner[manager] ?? 'npx'} ${name}${rest}`.replace(/\s+/g, ' ').trim(),
    script: first?.script,
    dir,
    config: files.find((path) => configFile[name].test(path) && isOwn(path)) ?? (name === 'eslint' && own?.eslintConfig ? packageJson(dir) : undefined),
    file: dir === '.' ? suppressionFile[name] : `${dir}/${suppressionFile[name]}`,
    range: [own, ...manifests.map((entry) => entry.manifest)].map((manifest) => ({ ...manifest?.dependencies, ...manifest?.devDependencies })[name]).find(Boolean),
  };
}

// The repository's own lint script when it has one, and otherwise the tool's command.
const lintOf = (manager, { script, command }) => (script ? `${manager} run ${shell(script)}` : command);

export default {
  name: 'freeze-old-problems',
  title: 'Block new problems without fixing the old ones first',
  cost: 'Two hours. The suppressions file can cause merge conflicts, and a fix has to remove its own entry in the same pull request.',
  after: [],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root' };
    const unreadable = firstMissing(facts.manifest, facts.packages);
    if (unreadable) return { unknown: `the scripts cannot be read: ${unreadable}` };
    const { packages, workflows, manager } = facts;
    const workflowsRead = Array.isArray(workflows) && !workflows.some(({ missing }) => missing);
    const commands = commandsIn(packages, workflowsRead ? workflows : []);
    const blind = !workflowsRead || packages.some(({ manifest }) => manifest.missing);
    const found = linters(packages, files, commands);

    if (!found.eslint && !found.oxlint) {
      if (blind) return { unknown: 'part of the scripts or workflows cannot be read, so it is not known which linter runs' };
      return { applies: false, because: found.biome ? 'the only linter is Biome, which suppresses with comments in the code (`biome lint --suppress`), not with a file of counts that can only go down' : 'no ESLint or Oxlint was found' };
    }

    const existing = files.find((path) => isOwn(path) && /(?:^|\/)(?:eslint|oxlint)-suppressions\.json$/.test(path));
    if (existing) return { applies: false, because: `${code(existing)} already holds old problems` };
    const used = commands.find(({ whole }) => freezing.test(whole));
    if (used) return { applies: false, because: `${used.where} already freezes old problems with ${code(freezing.exec(used.whole)[0])}` };
    const ratchet = files.find((path) => isOwn(path) && ratchetFile.test(path));
    if (ratchet) return { applies: false, because: `${code(ratchet)} looks like a check that counts old problems` };
    const tool = packages.flatMap(({ manifest }) => (manifest.missing ? [] : Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }))).find((name) => ratchetDependency.test(name));
    if (tool) return { applies: false, because: `${code(tool)} is installed and counts old problems` };

    const limits = commands.filter(({ tool, limit }) => tool && limit !== undefined);
    const high = [...limits].sort((a, b) => b.limit - a.limit)[0];
    // The tool whose limit was found comes first, because its steps are the ones printed in full.
    const order = ['eslint', 'oxlint'].filter((name) => found[name]).sort((a, b) => Number(b === high?.tool) - Number(a === high?.tool));
    const folder = files.map((path) => /^(?:scripts?|tools)(?=\/)/.exec(path)?.[0]).find(Boolean) ?? 'scripts';
    const fill = (limit) => ({
      manager, limit, tools: order.map((name) => toolFill(name, commands, packages, files, manager)),
      checker: `${folder}/${checkerFile}`, instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
    });
    if (high && high.limit >= minimumWarnings) {
      return {
        applies: true,
        why: [
          `${high.where} lets lint pass with up to ${high.limit} warnings (${code(`--max-warnings ${high.limit}`)}), so ${names[order[0]]} warnings can pile up and nobody has to fix them.`,
          `That is a ceiling, not a count: step 3 counts the warnings per rule and stops if no rule has ${minimumWarnings} or more. The reasoning is that agents copy nearby code, so a warning nobody acts on teaches them that it is fine. No measured effect of freezing old problems is known.`,
        ],
        key: `max-warnings-${order.join('-')}`,
        fill: fill({ value: high.limit, where: high.where }),
      };
    }
    const everyRunLimited = commands.filter(({ tool, rest }) => tool && !notLinting.test(rest)).every(({ limit }) => limit !== undefined);
    if (high && everyRunLimited && !blind) {
      return { applies: false, because: `every lint command has a limit on warnings, and the highest is ${high.limit} (${high.where}), so no rule can have ${minimumWarnings}` };
    }
    return {
      unknown: `the number of warnings is in no committed file, and counting it takes one lint run, which Teralyst never does. ${names[order[0]]} is used (${found[order[0]]}) and no lint command has ${code(`--max-warnings ${minimumWarnings}`)} or more`,
      fill: fill(undefined),
    };
  },

  steps({ manager, tools, limit, checker, instructions }) {
    const [main, other] = tools;
    const oxlint = main.name === 'oxlint';
    const tool = names[main.name];
    const run = (...args) => `${main.command} ${args.join(' ')}`;
    const lint = lintOf(manager, main);
    const files = tools.map(({ file }) => shell(file)).join(' ');
    const from = main.dir === '.' ? '' : ` Run the ${tool} commands in these steps from ${code(main.dir)}, which holds ${code(main.script ? packageJson(main.dir) : main.file)}.`;
    const config = main.config ? code(main.config) : `the ${tool} config`;
    const version = oxlint
      ? `Check the version: ${code(`${main.bare} --version`)}. Bulk suppressions came in Oxlint 1.64.0 (1.63.0 refuses the flags, checked). They are not in ${code('oxlint --help')} or the Oxlint documentation: the maintainers took them out on purpose to keep room for breaking changes (https://github.com/oxc-project/oxc/pull/22328). Pin the exact version in ${code('package.json')}, and read the release notes before upgrading it. If the version is older than 1.64.0, stop and tell the person: upgrading is its own change.`
      : `Check the version: ${code(`${main.bare} --version`)}. ESLint has had ${code('--suppress-rule')} since 9.24.0 (9.23.0 refuses it, checked)${main.range ? `, and ${code(packageJson(main.dir))} asks for ${code(main.range)}` : ''}. If the version is older, stop and tell the person: upgrading ESLint is its own change.`;
    const count = limit
      ? `${limit.where} allows ${limit.value} warnings in all, which is a ceiling and does not show that one rule has ${minimumWarnings}.`
      : `No committed file says how many warnings there are, so this count is the first evidence.`;
    const unused = oxlint
      ? `Oxlint exits 1 with "There are suppressions that do not occur anymore" (checked on 1.99.0). Run ${code(run('--prune-suppressions'))} in the same pull request.`
      : `ESLint exits 2 with "There are suppressions left that do not occur anymore" (checked on 10.17.0). Run ${code(run('--prune-suppressions'))} in the same pull request. Do not add ${code('--pass-on-unpruned-suppressions')} to the lint command: it hides that message, and the count would then stay where it is until someone remembers.`;
    const stays = ' If a warning of the rule is left, another part of the config sets it there, such as an override or a nested config: set it to error there too, and run the suppress command again.';
    const job = `jobs:
  suppressions-check:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false
      - run: node ${checker} "$BASE" ${files}
        env:
          BASE: \${{ github.event.pull_request.base.sha }}`;
    return [
      `Copy ${example(checkerFile)} to ${code(checker)}. It needs only Node and Git, and writes no files. If step 3 says to stop, delete it again.${from}`,
      version,
      `Run ${code(lint)} and check that it exits 0. If it fails, stop and tell the person.${oxlint ? ' Oxlint has no way to suppress one rule, so step 5 would bury every other error too.' : ''} Then count the warnings per rule, with the flags that hide warnings removed: ${code(run('-f', 'json'))} piped into ${code(`node ${checker} --count`)}. ${count} If no rule has ${minimumWarnings} or more warnings, delete ${code(checker)} and tell the person that this playbook does not fit.`,
      `Pick one rule from the list. Prefer one that reviewers have already asked for in pull request comments (${code('npx github:geoff-jiang/teralyst history')} lists them) and whose cases need thought. If the rule has an automatic fix, apply the fix and do not freeze it. If two rules fit equally, ask the person.${oxlint ? ` Oxlint prints a rule as ${code('plugin(rule)')}, and the config calls it ${code('plugin/rule')}. A rule printed as ${code('eslint(rule)')} is ${code('rule')} there.` : ''}`,
      oxlint
        ? `In ${config}, set the rule to ${code('"error"')}. Run ${code(run('--suppress-all'))}. Oxlint has no ${code('--suppress-rule')} (checked on 1.99.0), so this suppresses every rule at error: step 3 made sure that is only the one you chose. Open ${code(main.file)}. If it names another rule, delete the file, put the config back with ${code('git restore')}, and stop. Then run ${code(lint)} again: it must exit 0 and show no warning of this rule.${stays}`
        : `In ${config}, set the rule to ${code("'error'")}, after any preset that sets it, so that the last setting wins. Run ${code(run('--suppress-rule', '<rule>'))}. ESLint suppresses only rules at error: with the rule at warn it writes an empty ${code('{}')} file and suppresses nothing (checked on 10.17.0). Then run ${code(lint)} again: it must exit 0 and show no warning of this rule, and ${code('git status --short')} must show only the config and ${code(main.file)}.${stays}`,
      `Commit the config change and ${code(main.file)} together. From here on, nobody runs the suppress command again.`,
      `Add ${code(workflowFile)}. It checks out the whole history, because it compares with where the branch started, installs nothing and runs no code from the pull request except the copied script. It runs on ${code('pull_request')}, never ${code('pull_request_target')}:\n${indent(block(`name: Suppressions check
on: pull_request
permissions:
  contents: read
${job}`, 'yaml'))}\n   The script fails when a count rises, when a rule or a file entry is new, and when it cannot read a file. A file that git sees as renamed keeps its counts, and a count that falls passes. A pull request that adds the file for the first time has nothing to compare with, so it passes with a note.`,
      `Fixing an old case makes lint fail until its entry is removed. ${unused} So the count only goes down, and no weekly pull request is needed.`,
      `In ${code(instructions)}, add: old lint problems are frozen in ${code(main.file)}; fix new problems in the code; never run a suppress command or edit that file by hand, because ${code(`node ${checker}`)} fails the pull request; when you fix an old problem in a file you are changing anyway, run ${code(run('--prune-suppressions'))} in the same change; do not fix old problems in files you are not changing.`,
      `If the default branch requires checks, add ${code('suppressions-check')}; ${code('require-checks')} describes how.`,
      ...(other ? [`This repository also uses ${names[other.name]}. Do the same for it in a later pull request, one rule at a time. Step 7 already lists ${code(other.file)}.`] : []),
    ];
  },

  proof({ manager, tools, checker }) {
    const [main] = tools;
    const again = `${main.command} ${main.name === 'oxlint' ? '--suppress-all' : '--suppress-rule <rule>'}`;
    return `On the branch with everything committed and a clean tree, pick a file that ${code(main.file)} names and add one more violation of the frozen rule to it. Run ${code(lintOf(manager, main))}: expected red. It also lists the old violations of the rule in that file, because the tool reports all of a file's cases once its count rises (checked on ESLint 10.17.0 and Oxlint 1.99.0). Run the suppress command again, ${code(again)}: lint turns green, which is the hole. Run ${code(`node ${checker} HEAD ${shell(main.file)}`)}: expected ${code('NOT OK')} with ${code('rose from')} and the file and rule, and exit 1. Put both files back with ${code(`git restore -- ${shell(main.file)} <the file you changed>`)} and run it again: expected ${code('OK')}, exit 0, and ${code('git status --short')} shows nothing. To test the workflow too, commit the planted change on a branch and open a draft pull request: ${code('suppressions-check')} must be red while lint is green. Close it and delete the branch.`;
  },

  undo({ tools, checker, instructions }) {
    const [main] = tools;
    return `Delete ${code(workflowFile)}, ${code(checker)} and ${code(main.file)}${tools.length > 1 ? ` and the other suppressions file` : ''}, and set the rule back to its old level in ${main.config ? code(main.config) : `the ${names[main.name]} config`}. Remove the lines added to ${code(instructions)}. If ${code('suppressions-check')} was made a required check, remove it from the ruleset first, because a required check that never runs blocks every pull request. Nothing else is left: the check and the count write no files.`;
  },
};
