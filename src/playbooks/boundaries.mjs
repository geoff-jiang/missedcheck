import { posix } from 'node:path';
import { isBerry } from '../audit.mjs';
import { firstMissing, isOwn } from '../facts.mjs';
import { block, code, indent, shell } from '../markdown.mjs';
import { scriptsReachedBy } from '../workflow.mjs';

const minimumCrossings = 5;
const sourceGlobs = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs', '*.mts', '*.cts', '*.vue', '*.svelte'];
const sourceFile = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
// An import, require or re-export that starts with ../, as git grep -P reads it, and as the script reads it.
const parentImport = String.raw`(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]\.\./`;
const specifier = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(['"])(\.\.\/[^\n]*?)\1/g;
const execute = { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' };
const runScript = { npm: 'npm run', pnpm: 'pnpm run', yarn: 'yarn run', bun: 'bun run' };
const removeCommand = { npm: 'npm uninstall', pnpm: 'pnpm remove', yarn: 'yarn remove', bun: 'bun remove' };
const configFile = /(?:^|\/)\.dependency-cruiser\.(?:[cm]?[jt]s|json)$/;
const eslintConfig = /(?:^|\/)eslint\.config\.[cm]?[jt]s$|(?:^|\/)\.eslintrc(?:\.[a-z]+)?$/;
const aggregateNames = ['check', 'verify', 'validate'];
const tools = {
  'dependency-cruiser': { label: 'dependency-cruiser', ci: /\b(?:depcruise|dependency-cruise|dependency-cruiser)\b/ },
  'eslint-plugin-boundaries': { label: 'eslint-plugin-boundaries', lint: true },
  nx: { label: '@nx/enforce-module-boundaries', lint: true },
  turbo: { label: 'turbo boundaries', ci: /\bturbo(?:\s+run)?\s+boundaries\b/ },
};

const dependencies = (manifest) => ({ ...manifest.dependencies, ...manifest.devDependencies });
const allDependencies = (packages) => Object.assign({}, ...packages.filter(({ manifest }) => !manifest.missing).map(({ manifest }) => dependencies(manifest)));
const quoted = (text) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const slug = (path) => path.replace(/^.*\//, '').replace(/[^\w-]/g, '-');

// The workspace that holds a path: the longest folder that starts it. The root is not one.
const ownerOf = (path, folders) => folders.filter((dir) => path.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0];

// Relative imports that leave one workspace and enter another, counted by the pair of workspaces.
// A workspace inside another one is left out: a rule on the outer folder would also match every import within the inner one.
function crossings({ source, packages }) {
  const folders = packages.filter(({ dir, manifest }) => dir !== '.' && !manifest.missing).map(({ dir }) => dir);
  if (folders.length < 2) return { folders, total: 0, pairs: [] };
  const pairs = new Map();
  let total = 0;
  for (const { path, text } of source.grep(parentImport, ...sourceGlobs)) {
    const from = ownerOf(path, folders);
    if (!from) continue;
    for (const [, , spec] of text.matchAll(specifier)) {
      const target = posix.join(posix.dirname(path), spec);
      const to = ownerOf(target, folders);
      if (!to || to === from || from.startsWith(`${to}/`) || to.startsWith(`${from}/`)) continue;
      total += 1;
      const pair = pairs.get(`${from}\0${to}`) ?? { from, to, count: 0, file: path, target };
      pair.count += 1;
      pairs.set(`${from}\0${to}`, pair);
    }
  }
  return { folders, total, pairs: [...pairs.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to)) };
}

// A folder named main with a sibling named renderer, both holding source files, and a file of main to import in the proof.
function electronFolders(files) {
  const own = files.filter((path) => isOwn(path) && sourceFile.test(path)).sort();
  const parents = [...new Set(own.flatMap((path) => [...path.matchAll(/(?:^|\/)main\//g)].map((match) => path.slice(0, match.index + (match[0].startsWith('/') ? 1 : 0)))))];
  const [parent] = parents.filter((each) => own.some((path) => path.startsWith(`${each}renderer/`))).sort((a, b) => a.length - b.length || a.localeCompare(b));
  if (parent === undefined) return undefined;
  const folder = parent.replace(/\/$/, '');
  const plain = (path) => !/(?:^|\/)__\w+__\/|\.(?:test|spec|d)\.|\.(?:vue|svelte)$/.test(path);
  const first = (folder) => own.find((path) => path.startsWith(`${folder}/`) && plain(path)) ?? own.find((path) => path.startsWith(`${folder}/`));
  return { main: `${parent}main`, renderer: `${parent}renderer`, parent: folder || '.', file: first(`${parent}main`), rendererFile: first(`${parent}renderer`) };
}

// Which boundary tools the repository has set up.
function toolsSet({ source, packages }) {
  const found = new Set();
  const names = allDependencies(packages);
  if ('dependency-cruiser' in names || source.files.some((path) => configFile.test(path))) found.add('dependency-cruiser');
  if ('eslint-plugin-boundaries' in names || '@boundaries/eslint-plugin' in names) found.add('eslint-plugin-boundaries');
  if (source.grep('enforce-module-boundaries').length) found.add('nx');
  if (source.files.includes('turbo.json') && /"boundaries"\s*:/.test(source.read('turbo.json'))) found.add('turbo');
  return found;
}

// Every command a workflow job runs, and the text of the scripts those commands name in any package.
function ciText({ workflows, packages }) {
  const commands = workflows.flatMap(({ jobs }) => jobs.flatMap((job) => job.commands));
  const text = [...commands];
  for (const { manifest } of packages.filter(({ manifest: each }) => !each.missing)) {
    const scripts = Object.fromEntries(Object.entries(manifest.scripts ?? {}).filter(([, body]) => typeof body === 'string'));
    for (const name of Object.keys(scripts).filter((script) => commands.some((command) => new RegExp(`(?:^|[\\s:/])${escapeRegExp(script)}(?=\\s|$)`).test(command)))) {
      text.push(scripts[name], ...[...scriptsReachedBy(scripts[name], scripts)].map((reached) => scripts[reached]));
    }
  }
  return text;
}

// The first file with this name in a folder or above it.
function nearest(files, dir, name) {
  for (let each = dir; ; each = posix.dirname(each)) {
    const path = each === '.' ? name : `${each}/${name}`;
    if (files.includes(path)) return path;
    if (each === '.') return undefined;
  }
}

const pattern = (dirs) => `^(?:${dirs.map(escapeRegExp).join('|')})`;
// The folders to look at, one name per workspace when they all sit one level below a shared folder.
const folderParents = (folders) => (folders.every((dir) => /^[^/]+\/[^/]+$/.test(dir)) ? [...new Set(folders.map((dir) => dir.split('/')[0]))] : folders);

// What --collapse folds into one box each: the workspaces, or the two folders of an Electron app.
function collapseFor(rule, folders) {
  if (rule.reason === 'electron') return pattern([rule.fromDir, rule.toDir]);
  return folders.every((dir) => /^[^/]+\/[^/]+$/.test(dir)) ? `^(?:${folderParents(folders).map(escapeRegExp).join('|')})/[^/]+` : pattern(folders);
}

// The rule, the places to cruise and the files to plant a bug in, for the route that was found.
function ruleFor(crossing, electron, names) {
  if (crossing.total >= minimumCrossings) {
    const [top] = crossing.pairs;
    const target = names.get(top.to);
    return {
      reason: 'crossings',
      name: `${slug(top.from)}-not-into-${slug(top.to)}`,
      from: `^${escapeRegExp(top.from)}/`,
      to: `^${escapeRegExp(top.to)}/`,
      local: true,
      fromDir: top.from,
      toDir: top.to,
      comment: `Import ${target ? `${target}` : top.to} by its package name, not by a path into ${top.to}. A path skips what the package chooses to export.`,
      targets: folderParents(crossing.folders),
      pair: top,
      proofFile: top.file,
      proofTarget: top.target,
    };
  }
  return {
    reason: 'electron',
    name: 'renderer-not-into-main',
    from: `^${escapeRegExp(electron.renderer)}/`,
    to: `^${escapeRegExp(electron.main)}/`,
    local: false,
    fromDir: electron.renderer,
    toDir: electron.main,
    comment: 'The renderer runs in a window and must not import main-process code. Ask the main process over IPC: expose a function in the preload script and call that.',
    targets: [electron.parent],
    proofFile: electron.rendererFile,
    proofTarget: electron.file.replace(/\.[^./]+$/, ''),
  };
}

// The proof file: a new file beside one that breaks the rule, with one import that breaks it too.
function planted(rule) {
  const folder = posix.dirname(rule.proofFile);
  const path = `${folder === '.' ? '' : `${folder}/`}boundary-proof.${/\.(?:tsx?|[cm]ts)$/.test(rule.proofFile) ? 'ts' : 'js'}`;
  const relative = posix.relative(folder, rule.proofTarget);
  return { path, line: `import '${relative.startsWith('.') ? relative : `./${relative}`}';` };
}

// The Nx rule keeps old breaks with ESLint's suppressions, and has no message of its own.
function nxSteps({ manager, rule, total, check, ci, instructions }) {
  const run = runScript[manager];
  const from = `scope:${slug(rule.fromDir)}`;
  const to = `scope:${slug(rule.toDir)}`;
  const constraint = `{
  files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
  rules: {
    '@nx/enforce-module-boundaries': ['error', {
      depConstraints: [{ sourceTag: ${quoted(from)}, notDependOnLibsWithTags: [${quoted(to)}] }],
    }],
  },
}`;
  return [
    `Draw the graph as it is now: ${code(`${execute[manager]} nx graph --file=graph.html`)} writes a page with the projects and what depends on what (${code('nx graph --print')} prints JSON). Show it to the person. Teralyst counted ${total} relative imports from one workspace into another. The most are from ${code(rule.fromDir)} into ${code(rule.toDir)} (${rule.pair.count}), for example ${code(rule.pair.file)} imports ${code(rule.pair.target)}.`,
    `Ask the person for the one rule that costs most when it is broken, and use only that one. If they have none, offer this one: ${code(rule.fromDir)} does not depend on ${code(rule.toDir)}.`,
    `Nx's own rule fits an Nx repository. Tag the two projects in their ${code('project.json')} (or under ${code('nx')} in their ${code('package.json')}): ${code(`"tags": [${JSON.stringify(from)}]`)} for ${code(rule.fromDir)} and ${code(`"tags": [${JSON.stringify(to)}]`)} for ${code(rule.toDir)}. Then add this to the ESLint config after the ${code('nx.configs')} lines. If the config has no ${code('@nx/eslint-plugin')} yet, run ${code(`${execute[manager]} nx add @nx/eslint-plugin`)} first:\n${indent(block(constraint, 'js'))}\n   The rule is described in the Nx documentation as ${code('depConstraints')} with ${code('sourceTag')} and ${code('notDependOnLibsWithTags')}. This has not been run by this playbook's author on a real Nx workspace: run lint, and expect the existing breaks as errors.`,
    `Freeze the breaks that exist with ESLint's own suppressions: ${code(`${execute[manager]} eslint --suppress-rule @nx/enforce-module-boundaries`)} (ESLint 9.24 or later). ${code('teralyst suggest --only freeze-old-problems')} prints the whole procedure and a check that lets the count only go down. Run that one for this rule.`,
    `The Nx rule has no message of its own: it names the tags, such as ${code(`A project tagged with "${from}" cannot depend on ...`)}. Say where the code should go instead in ${code(instructions)}, next to the tags.`,
    `${ci ? `${code(ci.job)} in ${code(ci.path)} already runs on pull requests.` : 'No workflow job runs lint on pull requests: ' + code('require-checks') + ' comes first.'} If it runs ESLint, the rule runs with it, and nothing else is added${check ? `. Check that ${code(`${run} ${check}`)} runs lint too` : ''}.`,
    `In ${code(instructions)}, add: the projects tagged ${code(from)} must not depend on those tagged ${code(to)}; put the code ${'where it belongs and import it by the package name'}; never run ${code('eslint --suppress-rule')} to hide a new violation.`,
  ];
}

export default {
  name: 'boundaries',
  title: 'Put walls between packages',
  cost: 'Half a day. A wrong rule blocks good work, so start with one.',
  after: [],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root' };
    const unreadable = firstMissing(facts.manifest, facts.packages);
    if (unreadable) return { unknown: `the packages cannot be read: ${unreadable}` };
    const { packages, workflows, manager } = facts;

    let crossing;
    try {
      crossing = crossings({ source: facts.source, packages });
    } catch {
      return { unknown: 'the imports could not be searched, so it is not known how many cross from one workspace into another' };
    }
    const names = allDependencies(packages);
    const electron = 'electron' in names ? electronFolders(files) : undefined;
    const set = toolsSet({ source: facts.source, packages });
    const crossed = crossing.total >= minimumCrossings;
    if (!crossed && (!electron || set.size)) {
      return {
        applies: false,
        because: `${crossing.folders.length < 2 ? 'there are no workspaces to cross' : `${crossing.total} relative imports leave one workspace and enter another, and the trigger is ${minimumCrossings} or more`}, and ${electron ? 'a boundary tool is set up for the Electron app' : 'there is no Electron app with main and renderer folders'}`,
      };
    }

    const workflowProblem = Array.isArray(workflows) ? workflows.find(({ missing }) => missing)?.missing : workflows.missing;
    const workflowsRead = !workflowProblem;
    const jobs = workflowsRead ? workflows.flatMap((workflow) => workflow.jobs.map((job) => ({ ...job, path: workflow.path, onPullRequest: workflow.onPullRequest }))) : [];
    const unreadJob = jobs.find(({ unreadable: reason }) => reason);
    const build = (present) => {
      const scripts = facts.manifest.scripts ?? {};
      const parents = new Map(crossing.folders.map((dir) => [dir, packages.find((entry) => entry.dir === dir)?.manifest.name]));
      const rule = ruleFor(crossing, electron, parents);
      const check = aggregateNames.find((name) => typeof scripts[name] === 'string');
      // The job on pull requests that runs the most kinds of check, or the aggregate script. A job that fixes files is a bot.
      const score = ({ commands, runs }) => (commands.some((line) => /--fix\b|--write\b/.test(line)) ? -1 : runs.length + (check && commands.some((line) => new RegExp(`(?:^|[\\s:])${escapeRegExp(check)}$`).test(line)) ? 2 : 0));
      const chosen = jobs.filter(({ onPullRequest, runs }) => onPullRequest && runs.length).sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path))[0];
      // A job that a workflow calls is edited in the workflow it lives in.
      const home = chosen?.id.includes('/') ? jobs.find((job) => job.id === chosen.id.split('/').pop() && job.path !== chosen.path && job.commands.join('\n') === chosen.commands.join('\n')) : undefined;
      const dependenciesNow = allDependencies(packages);
      const nx = files.includes('nx.json') && files.some((path) => eslintConfig.test(path)) && !present.length;
      const fill = {
        manager,
        berry: manager === 'yarn' && isBerry(facts.source),
        workspace: files.includes('pnpm-workspace.yaml') || crossing.folders.length > 0,
        route: nx ? 'nx' : 'depcruise',
        collapse: collapseFor(rule, crossing.folders),
        rule,
        total: crossing.total,
        present: present.includes('dependency-cruiser'),
        range: dependenciesNow['dependency-cruiser'],
        config: files.find((path) => configFile.test(path) && !path.includes('/')),
        tsconfig: nearest(files, rule.fromDir, 'tsconfig.json'),
        typescript: 'typescript' in dependenciesNow,
        check,
        ci: chosen && { path: home?.path ?? chosen.path, job: home ? home.id : chosen.id },
        ciUnread: workflowProblem,
        instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
      };
      const why = crossed
        ? [`${crossing.total} relative imports leave one workspace and enter another. The most are from ${code(rule.pair.from)} into ${code(rule.pair.to)} (${rule.pair.count}), for example ${code(rule.pair.file)} imports ${code(rule.pair.target)}.`]
        : [`This is an Electron app with ${code(electron.main)} and ${code(electron.renderer)}, and nothing stops the renderer from importing main-process code.`];
      why.push('Agents take the shortest import that compiles, and cannot see a rule that is not written down. No measured effect of walls on agents is known.');
      if (present.length) why.push(`${code('dependency-cruiser')} is already set up but no workflow runs it.`);
      return { applies: true, why, key: `${rule.reason}${nx ? '-nx' : ''}${present.length ? '-unused-tool' : ''}`, fill };
    };
    let present = [];
    if (set.size) {
      const label = [...set].map((name) => tools[name].label).join(', ');
      if (!workflowsRead) return { unknown: `a boundary tool is set up (${label}), and the workflows cannot be read: ${workflowProblem}`, fill: build([...set]).fill };
      const text = ciText({ workflows, packages });
      const runsLint = jobs.some(({ runs }) => runs.includes('lint'));
      const inCi = [...set].filter((name) => (tools[name].ci ? text.some((line) => tools[name].ci.test(line)) : runsLint));
      if (inCi.length) return { applies: false, because: `${tools[inCi[0]].label} runs in CI` };
      if (unreadJob) return { unknown: `a boundary tool is set up (${label}), and a job cannot be read, so it is not known whether it runs in CI: ${unreadJob.unreadable}`, fill: build([...set]).fill };
      present = [...set];
      const [other] = present.filter((name) => name !== 'dependency-cruiser');
      if (other) return { applies: false, because: `${tools[other].label} is set up, but no workflow runs it. Run it in the workflow that runs lint` };
    }

    return build(present);
  },

  steps(fill) {
    const { manager, berry, workspace, route, collapse, rule, total, present, range, config, tsconfig, typescript, check, ci, ciUnread, instructions } = fill;
    const run = runScript[manager];
    const depcruise = `${execute[manager]} depcruise`;
    const targets = rule.targets.map((dir) => shell(dir)).join(' ');
    const configName = config ?? '.dependency-cruiser.cjs';
    const known = '.dependency-cruiser-known-violations.json';
    const add = { npm: 'npm install --save-dev', pnpm: `pnpm add --save-dev${workspace ? ' --workspace-root' : ''}`, yarn: berry ? 'yarn add --dev' : `yarn add --dev${workspace ? ' --ignore-workspace-root-check' : ''}`, bun: 'bun add --dev' }[manager];
    const electron = rule.reason === 'electron';
    if (route === 'nx') return nxSteps(fill);
    const graph = `${depcruise} ${targets} --no-config --do-not-follow node_modules --include-only ${shell(pattern(rule.targets))} --collapse ${shell(collapse)} --output-type mermaid`;
    const typed = tsconfig ? `\n    tsConfig: { fileName: ${quoted(tsconfig)} },\n    tsPreCompilationDeps: true,` : '';
    const configText = `module.exports = {
  forbidden: [
    {
      name: ${quoted(rule.name)},
      severity: 'error',
      comment: ${quoted(rule.comment)},
      from: { path: ${quoted(rule.from)} },
      to: { path: ${quoted(rule.to)}${rule.local ? ", dependencyTypes: ['local'], dependencyTypesNot: ['aliased']" : ''} },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },${typed}
    baseline: { mode: 'shrink-only', staleEntriesSeverity: 'error' },
  },
};`;
    const command = `${depcruise} ${targets} --ignore-known --output-type err-long`;
    return [
      present
        ? `${code('dependency-cruiser')} is already a dependency (${code(range ?? 'in a workspace')}) but no workflow runs it. Run ${code(`${depcruise} --version`)}: the steps below need 18.3.0 or later, because older versions have no ${code('--baseline')} and reject the ${code('baseline')} option in the config (checked on 17.4.3). It also needs Node 22 or later (${code('node --version')}). If either is older, stop and tell the person: upgrading is its own change.`
        : `Run ${code('node --version')}: dependency-cruiser 18 needs Node 22 or later. If it is lower, stop and tell the person: moving Node is its own change. Then add it with ${code(`${add} dependency-cruiser`)} and run ${code(`${depcruise} --version`)}: it must print 18.3.0 or later, because older versions have no ${code('--baseline')} and reject the ${code('baseline')} option in the config (checked on 17.4.3).${typescript ? '' : ` It reads TypeScript only when ${code('typescript')} is installed, and this repository does not list it: add it if the source is TypeScript.`}`,
      `Draw the graph as it is now, with one box for each ${electron ? 'of the two folders' : 'workspace'}, and show it to the person. Mermaid renders in a pull request description:\n${indent(block(graph, 'sh'))}\n   ${electron ? `Nothing here has counted the imports from ${code(rule.fromDir)} into ${code(rule.toDir)} yet. Step 5 does.` : `Teralyst counted ${total} relative imports from one workspace into another. The most are from ${code(rule.fromDir)} into ${code(rule.toDir)} (${rule.pair.count}), for example ${code(rule.pair.file)} imports ${code(rule.pair.target)}.`}`,
      `Ask the person for the one rule that costs most when it is broken, and use only that one. If they have none, offer this one: ${electron ? `the renderer never imports the main process (${code(rule.fromDir)} must not import ${code(rule.toDir)})` : `${code(rule.fromDir)} does not import ${code(rule.toDir)} by a path`}. A wrong rule blocks good work, so more rules come later, one at a time.`,
      `${config ? `Add the rule to ${code('forbidden')} in ${code(config)}, and the ${code('baseline')} line to its ${code('options')}` : `Create ${code(configName)}`}. It has one rule. ${code('comment')} is the text an agent reads under each violation, so make it say where the code should go instead${electron ? '. The default is a guess about Electron: check it against how this app talks between processes' : `. The default names the folder ${code(rule.toDir)}: use the package name from its ${code('package.json')} if other code imports it that way`}:\n${indent(block(configText, 'js'))}\n   ${rule.local ? `${code("dependencyTypes: ['local']")} keeps the rule to imports inside the repo, and ${code("dependencyTypesNot: ['aliased']")} lets through imports by a name that ${code('tsconfig.json')} paths map to a folder: without it, importing the package by its name is flagged too (checked on a clone of vuejs/core). ` : ''}${tsconfig ? `${code('tsPreCompilationDeps')} makes it see imports that only carry types. ` : ''}Run ${code(`${depcruise} ${targets} --output-type err-long`)}. Expected: each break of this rule as ${code('error <rule>: <file> → <file>')} with the comment under it, and an exit code that is the number of errors.`,
      `Freeze the breaks that exist, so that only new ones fail. Run ${code(`${depcruise} ${targets} --baseline --baseline-mode full`)}, which writes ${code(known)} with one entry for each file that breaks the rule and the file it imports. Commit it with the config. Then run ${code(command)}: expected a line that says known violations were ignored, and exit 0. The ${code('baseline')} option in the config makes a plain ${code('--baseline')} only remove entries (checked on 18.9.1), and ${code('staleEntriesSeverity')} makes the check fail when a fixed break still has its entry, so run ${code(`${depcruise} ${targets} --baseline`)} in the same pull request that fixes one. Two holes remain: ${code('--baseline-mode full')} and editing the file by hand can still add entries, and a new import from a file that is already listed to the file it already breaks passes, because an entry is a pair of files. Step 8 tells agents not to do either.`,
      `Add ${code(`"boundaries": ${JSON.stringify(`depcruise ${targets} --ignore-known --output-type err-long`)}`)} to ${code('scripts')} in package.json. ${code('err-long')} prints the comment, and ${code('err')} does not.${check ? ` Then add ${code(`&& ${run} boundaries`)} to the end of the ${code(check)} script, so that ${code(`${run} ${check}`)} runs it.` : ''} Run ${code(`${run} boundaries`)}: expected exit 0.`,
      ci
        ? `Run it in CI: in job ${code(ci.job)} of ${code(ci.path)}, add a step ${code(`run: ${run} boundaries`)} after the install step. ${code(ci.job)} already runs on pull requests. Do not add it to a job that is skipped on some of them.`
        : `${ciUnread ? `The workflows could not be read (${code(ciUnread)}), so look for the job that runs lint or tests on pull requests` : 'No workflow job runs lint, tests or types on pull requests'}${ciUnread ? '' : ', so there is nothing to add it to'}: ${code('require-checks')} comes first. When there is one, add a step ${code(`run: ${run} boundaries`)} to it.`,
      `In ${code(instructions)}, add: ${electron ? `the renderer never imports the main process; use IPC` : `import ${code(rule.toDir)} by its package name, never by a path from ${code(rule.fromDir)}`}; ${code(`${run} boundaries`)} must pass; never run ${code('depcruise --baseline')} with ${code('--baseline-mode full')} or edit ${code(known)} by hand to hide a new violation.`,
    ];
  },

  proof({ manager, route, rule }) {
    const run = runScript[manager];
    const { path, line } = planted(rule);
    const check = route === 'nx' ? `${execute[manager]} eslint ${shell(path)}` : `${run} boundaries`;
    return `Plant one forbidden import. Create ${code(path)} with one line:\n${indent(block(`printf '%s\\n' ${/^[\w ./@:';-]+$/.test(line) ? `"${line}"` : shell(line)} > ${shell(path)}`, 'sh'))}\n   Run ${code(check)}. Expected: a non-zero exit, and the output names both files and the rule${route === 'nx' ? ` (${code('@nx/enforce-module-boundaries')})` : `, ${code(rule.name)}, with its comment under it`}. Delete ${code(path)} and run it again: expected exit 0. To test CI as well, commit the planted file on a branch and open a draft pull request: the job must fail. Close it and delete the branch.`;
  },

  undo({ manager, route, present, config, rule, check, ci, instructions }) {
    const run = runScript[manager];
    if (route === 'nx') return `Remove the ${code('@nx/enforce-module-boundaries')} entry you added and the two tags, run ${code(`${execute[manager]} eslint --prune-suppressions`)} if you froze the breaks, and delete the lines added to ${code(instructions)}. Nothing else is left.`;
    return `Delete ${code('.dependency-cruiser-known-violations.json')} and ${config ? `the rule and the ${code('baseline')} line from ${code(config)}` : code('.dependency-cruiser.cjs')}. Remove the ${code('boundaries')} script from package.json${check ? `, and ${code(`&& ${run} boundaries`)} from ${code(check)}` : ''}${ci ? `, and the step in ${code(ci.path)}` : ''}, and the lines added to ${code(instructions)}.${present ? '' : ` Then ${code(`${removeCommand[manager]} dependency-cruiser`)}.`} ${code('dependency-cruiser')} keeps a cache in ${code('node_modules/.cache')}, which is not in git. Nothing else is left.`;
  },
};
