import { parse } from 'yaml';
import { isBerry, lockfileOf } from '../audit.mjs';
import { block, code, indent } from '../markdown.mjs';

// `first` is the first version that has the setting. `three` is 3 days in its unit, and `forever` about a hundred years, for the proof.
const tools = {
  pnpm: { file: 'pnpm-workspace.yaml', name: 'minimumReleaseAge', mention: /\bminimumReleaseAge\b/, unit: 'minutes', first: [10, 16, 0], three: 4320, forever: 52560000, language: 'yaml', add: 'pnpm add --lockfile-only --ignore-scripts', frozen: 'pnpm install --frozen-lockfile', refusal: 'ERR_PNPM_NO_MATURE_MATCHING_VERSION' },
  npm: { file: '.npmrc', name: 'min-release-age', mention: /min-release-age(?![-\w])/, unit: 'days', first: [11, 10, 0], three: 3, forever: 36500, language: 'ini', add: 'npm install --dry-run --ignore-scripts', frozen: 'npm ci', refusal: 'ENOVERSIONS' },
  yarn: { file: '.yarnrc.yml', name: 'npmMinimalAgeGate', mention: /\bnpmMinimalAgeGate\b/, unit: 'minutes', first: [4, 10, 0], three: 4320, forever: 52560000, language: 'yaml', add: 'yarn add --mode=update-lockfile', frozen: 'yarn install --immutable', refusal: 'quarantined' },
  bun: { file: 'bunfig.toml', name: 'minimumReleaseAge', mention: /\bminimumReleaseAge\b/, unit: 'seconds', first: [1, 3, 0], three: 259200, forever: 3153600000, language: 'toml', add: 'bun add --ignore-scripts', frozen: 'bun install --frozen-lockfile', refusal: 'blocked by minimum-release-age' },
};

const written = {
  pnpm: (number) => `minimumReleaseAge: ${number}\nminimumReleaseAgeStrict: true`,
  npm: (number) => `min-release-age=${number}`,
  yarn: (number) => `npmMinimalAgeGate: ${number}`,
  bun: (number) => `[install]\nminimumReleaseAge = ${number}`,
};

const renovateFiles = ['renovate.json', 'renovate.jsonc', 'renovate.json5', '.github/renovate.json', '.github/renovate.jsonc', '.github/renovate.json5', '.gitlab/renovate.json', '.gitlab/renovate.jsonc', '.gitlab/renovate.json5', '.renovaterc', '.renovaterc.json', '.renovaterc.jsonc', '.renovaterc.json5'];
// Presets that come with Renovate. Two of them set a wait, and the others do not.
const bundledPreset = /^(?::|config:|default:|group:|helpers:|schedule:|docker:|workarounds:|monorepo:|replacements:|mergeConfidence:|abandonments:|customManagers:|npm:|packages:|preview:|security:|global:)/;
const waitingPreset = /^(?:config:best-practices|security:minimumReleaseAgeNpm)$/;
const safeName = /^(?:@[\w.-]+\/)?[\w.-]+$/;

const version = (text) => {
  const [, ...parts] = /^(\d+)\.(\d+)\.(\d+)/.exec(text ?? '') ?? [];
  return parts.length ? parts.map(Number) : undefined;
};
const older = (a, b) => (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) < 0;
const dotted = (parts) => parts.join('.');

// Whether a value is more than zero: 3, "3d" and "3 days" are, 0 and null are not, and ${VALUE} cannot be told.
function positive(value) {
  if (value === null) return false;
  const number = typeof value === 'number' ? value : Number.parseFloat(String(value));
  return Number.isNaN(number) ? undefined : number > 0;
}

// JSON as Renovate reads it, with comments, trailing commas and single quotes.
function readLoose(text) {
  const bare = text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (/^["']/.test(part) ? part : '')).replace(/,(\s*[}\]])/g, '$1');
  try {
    return JSON.parse(bare);
  } catch {
    return parse(bare);
  }
}

function pinned(manifest, manager, yarnPath) {
  const { packageManager } = manifest;
  const field = typeof packageManager === 'string' && packageManager.startsWith(`${manager}@`) ? packageManager.slice(manager.length + 1) : undefined;
  const dev = [manifest.devEngines?.packageManager].flat().find((entry) => entry?.name === manager)?.version;
  return version(field ?? (typeof dev === 'string' ? dev : undefined) ?? /yarn-(\d+\.\d+\.\d+)\.c?js$/.exec(yarnPath ?? '')?.[1]);
}

// The value written in a file, undefined when it is not there. A file that names the setting in a way this cannot read throws.
function valueIn(manager, text) {
  const { file, mention } = tools[manager];
  const reader = {
    pnpm: () => parse(text)?.minimumReleaseAge,
    yarn: () => parse(text)?.npmMinimalAgeGate,
    npm: () => /^\s*min-release-age\s*=\s*(.*?)\s*$/m.exec(text)?.[1],
    bun: () => {
      let inInstall = false;
      for (const line of text.split('\n')) {
        const header = /^\s*\[([^\]]*)\]/.exec(line);
        if (header) inInstall = header[1].trim() === 'install';
        else if (inInstall && /^\s*minimumReleaseAge\s*=/.test(line)) return /=\s*"?([^"#\s]*)/.exec(line)[1];
      }
      return undefined;
    },
  }[manager];
  let value;
  try {
    value = reader();
  } catch {
    throw new Error(`${code(file)} could not be parsed`);
  }
  if (value === undefined && mention.test(text.replace(/^\s*[#;].*$/gm, ''))) throw new Error(`${code(file)} names ${code(tools[manager].name)} in a form this tool cannot read`);
  return value;
}

// What the package manager does about a version published a minute ago: { wait, sentence } when it can get in, { because } when not, { unknown } when the files cannot tell.
function checkManager(facts, manager) {
  const { files, read } = facts.source;
  const tool = tools[manager];
  let yarnPath;
  try {
    yarnPath = manager === 'yarn' && files.includes('.yarnrc.yml') ? parse(read('.yarnrc.yml'))?.yarnPath : undefined;
  } catch { /* valueIn reports the file */ }
  const pin = pinned(facts.manifest, manager, yarnPath);
  const classic = manager === 'yarn' && (pin ? pin[0] < 2 : files.includes('yarn.lock') && !isBerry(facts.source));
  const tooOld = classic || Boolean(pin && older(pin, tool.first));
  const base = { pin, classic, tooOld, off: false, file: tool.file, exists: files.includes(tool.file) };
  const result = (rest) => ({ ...base, ...rest });
  const pinnedAs = pin && code(`${manager}@${dotted(pin)}`);
  const tooOldNote = `${pinnedAs} is older than ${dotted(tool.first)}, the first version with this setting, so it does not wait`;
  if (manager === 'yarn' && !pin && !files.includes('yarn.lock')) return result({ unknown: 'there is no yarn.lock and no pinned Yarn version, so it is not known whether this is Yarn 1' });
  if (classic) return result({ wait: true, sentence: `Yarn 1 has no setting that waits for a release, so a version published a minute ago can be installed.` });

  let value;
  let where = tool.file;
  try {
    value = files.includes(tool.file) ? valueIn(manager, read(tool.file)) : undefined;
    // pnpm 10 reads .npmrc too. From 11 only auth and registry settings are read there.
    if (manager === 'pnpm' && value === undefined && files.includes('.npmrc')) {
      const line = /^\s*minimum-release-age\s*=\s*(.*?)\s*$/m.exec(read('.npmrc'))?.[1];
      if (line !== undefined && pin && pin[0] >= 11) return result({ wait: true, sentence: `${code('.npmrc')} sets ${code('minimum-release-age')}, which ${pinnedAs} does not read. From pnpm 11 only ${code('pnpm-workspace.yaml')} counts.` });
      if (line !== undefined && !pin) return result({ unknown: `${code('.npmrc')} sets ${code('minimum-release-age')}, which pnpm 11 and later do not read, and no pnpm version is pinned` });
      if (line !== undefined) [value, where] = [line, '.npmrc'];
    }
  } catch (error) {
    return result({ unknown: error.message });
  }

  if (value !== undefined) {
    const keyIn = where === '.npmrc' && manager === 'pnpm' ? 'minimum-release-age' : tool.name;
    const on = positive(value);
    if (on === undefined) return result({ unknown: `${code(where)} sets ${code(keyIn)} to something that is not a number or a duration` });
    if (where !== tool.file && (!on || tooOld)) return result({ unknown: `${code(where)} sets ${code(keyIn)} to ${code(String(value))}, which does not wait, in a file that only pnpm 10 reads` });
    if (!on) return result({ wait: true, off: true, sentence: `${code(where)} sets ${code(keyIn)} to ${code(String(value))}, which turns the wait off.` });
    if (tooOld) return result({ wait: true, sentence: `${code(where)} sets ${code(keyIn)}, but ${tooOldNote}.` });
    return result({ because: `${code(where)} sets ${code(keyIn)} to ${code(String(value))} (${tool.unit})${pin ? '' : `, which works from ${manager} ${dotted(tool.first)}, and no ${manager} version is pinned`}` });
  }
  if (manager === 'yarn' && !pin) return result({ unknown: 'Yarn waits one day by default from 4.15.0 and not before, and no Yarn version is pinned' });
  if (manager === 'yarn' && !older(pin, [4, 15, 0])) return result({ because: `Yarn ${dotted(pin)} waits one day by default` });
  if (tooOld) return result({ wait: true, sentence: `${code(tool.file)} sets no ${code(tool.name)}, and ${tooOldNote}.` });
  if (manager === 'pnpm' && pin && pin[0] >= 11) return result({ wait: true, sentence: `${code(tool.file)} sets no ${code(tool.name)}. ${pinnedAs} waits one day by default, but installs a newer version when no older one fits.` });
  return result({ wait: true, sentence: `${code(tool.file)} sets no ${code(tool.name)}, so a version published a minute ago can be installed.` });
}

// Whether Renovate waits. { gap, file }, { because }, { unknown }, or undefined when Renovate is not set up or does not update npm packages.
function checkRenovate(facts) {
  const { files, read } = facts.source;
  const file = renovateFiles.find((path) => files.includes(path));
  if (!file && !facts.manifest.renovate) return undefined;
  const name = file ?? 'package.json';
  let config;
  try {
    config = file ? readLoose(read(file)) : facts.manifest.renovate;
  } catch {
    return { unknown: `${code(name)} could not be parsed, so it is not known whether Renovate waits` };
  }
  if (!config || typeof config !== 'object' || config.enabled === false || (Array.isArray(config.enabledManagers) && !config.enabledManagers.includes('npm'))) return undefined;
  const ages = [];
  // A security fix has its own wait under vulnerabilityAlerts, and none unless it is set.
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (key === 'minimumReleaseAge' || key === 'stabilityDays') ages.push(inner);
        else if (key !== 'vulnerabilityAlerts') walk(inner);
      }
    }
  };
  walk(config);
  const presets = [config.extends].flat().filter((preset) => typeof preset === 'string');
  const overridden = 'minimumReleaseAge' in config && !positive(config.minimumReleaseAge);
  if (ages.some(positive) || (presets.some((preset) => waitingPreset.test(preset)) && !overridden)) return { because: `${code(name)} makes Renovate wait` };
  if (ages.some((age) => positive(age) === undefined)) return { unknown: `${code(name)} sets a ${code('minimumReleaseAge')} that cannot be read as a duration` };
  const unread = presets.find((preset) => !bundledPreset.test(preset));
  if (unread) return { unknown: `${code(name)} extends ${code(unread)}, which this tool cannot read and which may set a wait` };
  return { gap: true, file: name, sentence: `${code(name)} sets no ${code('minimumReleaseAge')}, so Renovate proposes a version as soon as it is published.` };
}

// Installs in workflows that do not take the lockfile as it is.
function looseInstalls(facts, manager, berry) {
  if (!Array.isArray(facts.workflows)) return [];
  return facts.workflows.flatMap(({ path, jobs }) => jobs.flatMap(({ commands }) => commands.filter((command) => {
    const [name, sub, ...rest] = command.trim().split(/\s+/);
    const installing = ['install', 'i'].includes(sub) || (manager === 'yarn' && (!sub || sub.startsWith('-')));
    if (name !== manager || !installing || rest.some((flag) => ['-g', '--global'].includes(flag))) return false;
    if (manager === 'npm') return true;
    if (manager === 'pnpm') return rest.some((flag) => ['--no-frozen-lockfile', '--fix-lockfile'].includes(flag));
    if (manager === 'yarn' && berry) return rest.includes('--no-immutable');
    return ![sub, ...rest].includes('--frozen-lockfile');
  }).map((command) => ({ path, command: command.trim().slice(0, 120) }))));
}

// The scoped packages this repository publishes, which are exempt, and one dependency to try an install with.
function ownPackages(facts) {
  const packages = Array.isArray(facts.packages) ? facts.packages : [{ manifest: facts.manifest }];
  const names = [...new Set(packages.filter(({ manifest }) => !manifest.private && safeName.test(manifest.name ?? '') && manifest.name.startsWith('@')).map(({ manifest }) => manifest.name))].slice(0, 20);
  const trial = packages.flatMap(({ manifest }) => Object.entries({ ...manifest.devDependencies, ...manifest.dependencies }))
    .find(([name, range]) => safeName.test(name) && /^(?:[\^~<>=*xX\d]|latest$)/.test(String(range)))?.[0];
  return { names, scopes: [...new Set(names.map((name) => name.split('/')[0]))].slice(0, 5), trial: trial ?? 'is-number' };
}

export default {
  name: 'dependency-wait',
  title: 'Wait before installing brand-new packages',
  cost: '15 minutes. An urgent fix needs the one-off exception, and a wait does not stop a release that turns harmful only after it.',
  after: [],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root' };
    if (facts.manifest.missing) return { unknown: facts.manifest.missing };
    const manager = facts.manager;
    const tool = checkManager(facts, manager);
    const renovate = checkRenovate(facts);
    const berry = manager === 'yarn' && !tool.classic;
    const fill = {
      ...tool, manager, berry, wait: Boolean(tool.wait || tool.unknown), renovate: renovate?.gap ? renovate.file : undefined,
      locked: lockfileOf[manager].some((path) => files.includes(path)), ...ownPackages(facts), installs: looseInstalls(facts, manager, berry).slice(0, 3),
      notes: ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'README.md'].find((path) => files.includes(path)),
    };
    const gaps = [tool.wait && { sentence: tool.sentence, key: `${manager}-${tool.tooOld ? 'too-old' : tool.off ? 'off' : 'unset'}` }, renovate?.gap && { sentence: renovate.sentence, key: 'renovate-unset' }].filter(Boolean);
    if (gaps.length) {
      return { applies: true, why: [...gaps.map(({ sentence }) => sentence), 'A coding agent that adds a package takes its latest version unless told otherwise.'], key: gaps.map(({ key }) => key).join('+'), fill };
    }
    const doubt = [tool, renovate].find((part) => part?.unknown);
    if (doubt) return { unknown: doubt.unknown, fill };
    return { applies: false, because: [tool, renovate].map((part) => part?.because).filter(Boolean).join('; ') };
  },

  steps({ manager, pin, tooOld, classic, file, exists, off, wait, renovate, names, scopes, installs, notes, locked }) {
    const tool = tools[manager];
    const first = dotted(tool.first);
    const own = manager === 'bun' ? names : scopes.map((scope) => `${scope}/*`);
    const exempt = {
      pnpm: `minimumReleaseAgeExclude:\n${own.map((entry) => `  - '${entry}'`).join('\n')}`,
      npm: own.map((entry) => `min-release-age-exclude[]=${entry}`).join('\n'),
      yarn: `npmPreapprovedPackages:\n${own.map((entry) => `  - '${entry}'`).join('\n')}`,
      bun: `minimumReleaseAgeExcludes = [${own.map((entry) => `"${entry}"`).join(', ')}]`,
    }[manager];
    const oneOff = {
      pnpm: `Add that exact version, written ${code('name@1.2.3')}, to ${code('minimumReleaseAgeExclude')} in ${code(file)}, never the bare name. pnpm lists every version it refuses, and the package's own new dependencies are among them: add each. Remove the lines once the versions are old enough.`,
      npm: `Run ${code('npm install name@1.2.3 --min-release-age=0')} for that one install. Nothing stays in ${code(file)}.`,
      yarn: `Run ${code('YARN_NPM_MINIMAL_AGE_GATE=0 yarn add name@1.2.3')} for that one install. Nothing stays in ${code(file)}.`,
      bun: `Run ${code('bun add name@1.2.3 --minimum-release-age 0')} for that one install. Nothing stays in ${code(file)}.`,
    }[manager];

    const upgrade = classic
      ? `Yarn 1 has no setting that waits for a release. Yarn ${first} or later has one, but moving there is a project of its own: do it in a separate pull request, then run this playbook again.`
      : `Raise ${code(manager)} to ${first} or later, in its own pull request, because an older one does not wait. Change ${code('packageManager')} in ${code('package.json')}, install with the new version and commit the lockfile it writes.`;
    const units = `Check the version and the unit. The setting needs ${manager} ${first} or later${pin ? `, and the repository pins ${dotted(pin)}` : `, and the repository pins no version, so run ${code(`${manager} --version`)} where you work and where CI runs`}. The number is in ${tool.unit}${manager === 'yarn' ? ', and Yarn 4.10 gives no wait for text such as 3d, so write the number' : ''}: 3 days is ${tool.three}.`;
    const why = manager === 'pnpm' ? ' pnpm 11 and later wait one day by default but install a newer version when no older one fits. The second line makes pnpm refuse instead, as pnpm 11.0.4 and later do once the age is set.' : '';
    const setting = `Set 3 days in ${code(file)}${exists ? '' : ', which does not exist yet'}${off ? ' (change the line that is there, do not add a second one)' : ''}. Write it out, because the default differs between versions.${why}\n${indent(block(written[manager](tool.three), tool.language))}`;
    const scope = own.length && `Exempt what this repository publishes, ${own.map((entry) => code(entry)).join(', ')}, so its own releases install at once. ${manager === 'npm' ? 'This needs npm 11.17.0 or later. ' : ''}${manager === 'bun' ? 'Bun takes names, not patterns. ' : ''}Add to ${code(file)}${manager === 'bun' ? ', under [install]' : ''}:\n${indent(block(exempt, tool.language))}`;
    const bot = renovate && `Make Renovate wait too. Add ${code('"security:minimumReleaseAgeNpm"')} to ${code('extends')} in ${code(renovate)}. It waits 3 days for npm packages. A security fix has its own setting, ${code('vulnerabilityAlerts')}, which has no wait unless you give it one, but the package manager above still refuses a version that is too new.`;
    const ci = !locked
      ? 'This repository has no lockfile, so every install resolves versions again, and the wait applies to each of them. Nothing to change in CI.'
      : installs.length
        ? `Make CI install from the lockfile. These do not: ${installs.map(({ path, command }) => `${code(command)} in ${code(path)}`).join(', ')}. Use ${code(tool.frozen)}.`
        : `Check that CI installs with ${code(tool.frozen)}. No workflow was seen installing without the lockfile.`;
    const age = !locked ? '' : manager === 'pnpm' ? ' pnpm 11.1.3 and later also check every locked version against the wait, so a lockfile that someone resolved without it fails here.' : ` ${code(tool.frozen)} does not check the age of a version the lockfile already holds, so read what a lockfile change adds.`;
    const trust = `Consider ${code('trustPolicy: no-downgrade')} in ${code('pnpm-workspace.yaml')} (pnpm 10.21.0 and later). It refuses a version with weaker proof of who published it than an earlier release has. Try it in a scratch branch first: every package it refuses needs an exact-version line in ${code('trustPolicyExclude')}, and a long list is a reason to leave it out.`;
    const note = `Write down the one-off exception in ${notes ? code(notes) : 'a file the team reads'}, so that an urgent fix does not end with the wait being switched off. ${oneOff} Name the package, the version and the reason in the pull request. A security fix younger than 3 days is refused like any other release, so it needs the same.`;

    if (classic) return [upgrade, bot].filter(Boolean);
    if (!wait) return [bot];
    return [tooOld && upgrade, units, setting, scope, bot, `${ci}${age}`, manager === 'pnpm' && (!pin || !older(pin, [10, 21, 0])) && trust, note].filter(Boolean);
  },

  proof({ manager, classic, wait, renovate, trial, file }) {
    const tool = tools[manager];
    const scratch = 'dependency-wait-proof';
    const line = written[manager](tool.three).split('\n').find((each) => each.startsWith(tool.name));
    const pull = renovate && `Renovate cannot be tried here, but it can be told to read its file: ${code('LOG_LEVEL=debug RENOVATE_PLATFORM=local npx --yes --package renovate renovate --dry-run=extract 2>&1 | grep -c "Preset fetch error"')}. Expected: ${code('0')}. A preset that does not exist, such as a misspelled one, prints that line. It downloads Renovate and takes a minute or two.`;
    if (classic) return [`Run ${code('yarn --version')} after the upgrade. Expected: ${code('4.10.0')} or later. Then run ${code('teralyst suggest --only dependency-wait')} again, which prints what is left.`, pull].filter(Boolean).join('\n');
    if (!wait) return pull ?? '';
    return [
      `1. Commit the change on its branch. Then make a scratch copy, so that nothing else changes: ${code(`git worktree add ../${scratch} -b ${scratch}`)}.`,
      `2. In the copy, make the setting in ${code(file)} a hundred years long:\n${indent(block(written[manager](tool.forever), tool.language))}`,
      `3. In the copy, run ${code(`${tool.add} ${trial}@latest`)}. Expected: it fails and says that no version is old enough, for example with ${code(tool.refusal)}. If it installs, the tool does not read the file: its version is too old, or the line is in the wrong place.`,
      `4. Remove the copy: ${code(`git worktree remove --force ../${scratch}`)}, then ${code(`git branch -D ${scratch}`)}.`,
      `5. The copy shows that the file is read, not what the number means. On your own branch run ${code(`grep -n '^${line}$' ${file}`)}. Expected: it prints one line. Nothing means the number, or its unit (${tool.unit}), is wrong.`,
      pull && `6. ${pull}`,
    ].filter(Boolean).join('\n');
  },

  undo({ manager, classic, file, exists, off, wait, renovate, scopes, names }) {
    const own = scopes.length || (manager === 'bun' && names.length);
    const parts = [
      classic && 'the Yarn upgrade, which is its own pull request',
      wait && !classic && `the setting${own ? ' and the exemption' : ''} in ${code(file)}${off ? ', back to the value it had' : exists ? '' : ', and the file itself if nothing else is in it'}`,
      wait && !classic && 'the note about the one-off exception',
      renovate && `${code('security:minimumReleaseAgeNpm')} from ${code('extends')} in ${code(renovate)}`,
    ].filter(Boolean);
    const setting = wait && !classic ? ` CI can keep installing from the lockfile. If the proof left its scratch copy, ${code('git worktree remove --force ../dependency-wait-proof')} and ${code('git branch -D dependency-wait-proof')} remove it.` : '';
    return `Revert the pull request, or by hand remove ${parts.join(', and ')}.${setting}`;
  },
};
