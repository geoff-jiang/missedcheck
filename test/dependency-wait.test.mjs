import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import dependencyWait from '../src/playbooks/dependency-wait.mjs';
import { formatOnly, suggestOnly } from '../src/suggest.mjs';
import { cli, commitAll, fixture, git, write } from './helpers.mjs';

const detect = (repo) => dependencyWait.detect(readFacts(repo));
const manifest = (extra) => JSON.stringify({ name: 'shop', private: true, scripts: { test: 'node --test' }, dependencies: { zod: '^3.0.0' }, ...extra });
const everything = (outcome) => JSON.stringify([outcome.why, dependencyWait.steps(outcome.fill), dependencyWait.proof(outcome.fill), dependencyWait.undo(outcome.fill)]);
const lockfiles = { pnpm: ['pnpm-lock.yaml', 'lockfileVersion: 9\n'], yarn1: ['yarn.lock', '# yarn lockfile v1\n'], yarn4: ['yarn.lock', '__metadata:\n  version: 8\n'], bun: ['bun.lock', '{}\n'] };

// One repository per test, put back to the same start each time, because every Git call is slow when the machine is busy.
// A file given as null is removed. Use the repository before asking for the next one.
const bases = new WeakMap();
function repoWith(t, files = {}, manager) {
  if (!bases.has(t)) {
    const repo = fixture(t);
    write(repo, 'package.json', manifest());
    bases.set(t, { repo, base: commitAll(repo, 'Base') });
  }
  const { repo, base } = bases.get(t);
  git(repo, 'reset', '-q', '--hard', base);
  git(repo, 'clean', '-qfd');
  if (manager) {
    git(repo, 'rm', '-q', 'package-lock.json');
    write(repo, ...lockfiles[manager]);
  }
  for (const [path, text] of Object.entries(files)) {
    if (text === null) git(repo, 'rm', '-q', path);
    else write(repo, path, text);
  }
  commitAll(repo, 'Change');
  return repo;
}
const pinned = (packageManager, extra) => manifest({ packageManager, ...extra });

test('a repository without package.json does not apply, and one that cannot be read is unknown', (t) => {
  assert.deepEqual(detect(repoWith(t, { 'package.json': null })), { applies: false, because: 'there is no package.json at the root' });
  assert.match(detect(repoWith(t, { 'package.json': '{ nope' })).unknown, /package\.json could not be parsed/);
});

test('npm: no setting applies, and the steps and proof use the files and commands of this repository', (t) => {
  const outcome = detect(repoWith(t));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'npm-unset');
  assert.equal(outcome.why[0], '`.npmrc` sets no `min-release-age`, so a version published a minute ago can be installed.');
  const steps = dependencyWait.steps(outcome.fill);
  assert.match(steps[0], /needs npm 11\.10\.0 or later, and the repository pins no version, so run `npm --version` where you work and where CI runs\. The number is in days: 3 days is 3\./);
  assert.match(steps[1], /^Set 3 days in `\.npmrc`, which does not exist yet\..*```ini\n {3}min-release-age=3\n {3}```$/s);
  assert.match(steps[2], /Check that CI installs with `npm ci`\. No workflow was seen installing without the lockfile\./);
  assert.match(steps[3], /in `AGENTS\.md`.*`npm install name@1\.2\.3 --min-release-age=0`/);
  const proof = dependencyWait.proof(outcome.fill);
  assert.match(proof, /`git worktree add \.\.\/dependency-wait-proof -b dependency-wait-proof`/);
  assert.match(proof, /min-release-age=36500/);
  assert.match(proof, /`npm install --dry-run --ignore-scripts zod@latest`/);
  assert.match(proof, /`grep -n '\^min-release-age=3\$' \.npmrc`/);
  assert.match(dependencyWait.undo(outcome.fill), /^Revert the pull request, or by hand remove the setting in `\.npmrc`, and the file itself if nothing else is in it, and the note about the one-off exception\./);
});

test('npm: a setting above zero does not apply, zero and a commented line do, and a value that cannot be read is unknown', (t) => {
  for (const line of ['min-release-age=3', 'min-release-age = 7', '; days\nmin-release-age=1 # a day']) {
    const outcome = detect(repoWith(t, { '.npmrc': `${line}\n` }));
    assert.equal(outcome.applies, false, line);
    assert.match(outcome.because, /^`\.npmrc` sets `min-release-age` to `[^`]+` \(days\), which works from npm 11\.10\.0, and no npm version is pinned$/);
  }
  const off = detect(repoWith(t, { '.npmrc': 'registry=https://registry.npmjs.org/\nmin-release-age=0\n' }));
  assert.equal(off.key, 'npm-off');
  assert.equal(off.why[0], '`.npmrc` sets `min-release-age` to `0`, which turns the wait off.');
  assert.match(dependencyWait.steps(off.fill)[1], /^Set 3 days in `\.npmrc` \(change the line that is there, do not add a second one\)\./);
  assert.equal(detect(repoWith(t, { '.npmrc': '# min-release-age=3\n' })).applies, true);
  assert.equal(detect(repoWith(t, { '.npmrc': 'min-release-age-exclude[]=@acme/*\n' })).applies, true);
  assert.match(detect(repoWith(t, { '.npmrc': 'min-release-age=${AGE}\n' })).unknown, /sets `min-release-age` to something that is not a number or a duration/);
});

test('npm: a version too old to have the setting applies even when the line is there, and a new enough one does not', (t) => {
  const old = detect(repoWith(t, { '.npmrc': 'min-release-age=3\n', 'package.json': pinned('npm@11.9.0') }));
  assert.equal(old.key, 'npm-too-old');
  assert.equal(old.why[0], '`.npmrc` sets `min-release-age`, but `npm@11.9.0` is older than 11.10.0, the first version with this setting, so it does not wait.');
  assert.match(dependencyWait.steps(old.fill)[0], /^Raise `npm` to 11\.10\.0 or later, in its own pull request/);
  assert.equal(detect(repoWith(t, { 'package.json': pinned('npm@10.8.2') })).key, 'npm-too-old');
  const fine = detect(repoWith(t, { '.npmrc': 'min-release-age=3\n', 'package.json': pinned('npm@11.10.0') }));
  assert.equal(fine.applies, false);
  assert.equal(fine.because, '`.npmrc` sets `min-release-age` to `3` (days)');
  assert.equal(detect(repoWith(t, { '.npmrc': 'min-release-age=3\n', 'package.json': manifest({ devEngines: { packageManager: { name: 'npm', version: '12.2.3' } } }) })).applies, false);
  assert.equal(detect(repoWith(t, { 'package.json': manifest({ devEngines: { packageManager: { name: 'npm', version: '^10' } } }) })).key, 'npm-unset');
});

test('pnpm: the setting is read from pnpm-workspace.yaml, and a default is named when the pinned version has one', (t) => {
  const plain = detect(repoWith(t, { 'package.json': pinned('pnpm@10.33.4') }, 'pnpm'));
  assert.equal(plain.key, 'pnpm-unset');
  assert.equal(plain.why[0], '`pnpm-workspace.yaml` sets no `minimumReleaseAge`, so a version published a minute ago can be installed.');
  const steps = dependencyWait.steps(plain.fill);
  assert.match(steps[0], /needs pnpm 10\.16\.0 or later, and the repository pins 10\.33\.4\. The number is in minutes: 3 days is 4320\./);
  assert.match(steps[1], /```yaml\n {3}minimumReleaseAge: 4320\n {3}minimumReleaseAgeStrict: true\n {3}```$/);
  assert.match(steps.join('\n'), /Check that CI installs with `pnpm install --frozen-lockfile`\..*pnpm 11\.1\.3 and later also check every locked version/s);
  assert.match(steps.join('\n'), /Consider `trustPolicy: no-downgrade`/);
  assert.match(steps.at(-1), /`minimumReleaseAgeExclude` in `pnpm-workspace\.yaml`, never the bare name\. pnpm lists every version it refuses, and the package's own new dependencies are among them: add each\./);
  assert.match(dependencyWait.proof(plain.fill), /`pnpm add --lockfile-only --ignore-scripts zod@latest`.*`ERR_PNPM_NO_MATURE_MATCHING_VERSION`.*`grep -n '\^minimumReleaseAge: 4320\$' pnpm-workspace\.yaml`/s);
  const modern = detect(repoWith(t, { 'package.json': pinned('pnpm@11.2.0') }, 'pnpm'));
  assert.equal(modern.why[0], '`pnpm-workspace.yaml` sets no `minimumReleaseAge`. `pnpm@11.2.0` waits one day by default, but installs a newer version when no older one fits.');
  assert.doesNotMatch(plain.why[0], /by default/);
  assert.equal(detect(repoWith(t, { 'package.json': pinned('pnpm@10.33.4') }, 'pnpm')).fill.manager, 'pnpm');
});

test('pnpm: any value above zero does not apply, and zero, other settings and too old a version do', (t) => {
  const withFile = (text, version = 'pnpm@10.33.4') => detect(repoWith(t, { 'pnpm-workspace.yaml': text, 'package.json': pinned(version) }, 'pnpm'));
  assert.equal(withFile('minimumReleaseAge: 4320\n').applies, false);
  assert.equal(withFile('packages:\n  - apps/*\nminimumReleaseAge: 1\n').applies, false);
  assert.equal(withFile('minimumReleaseAge: 0\n').key, 'pnpm-off');
  assert.equal(withFile('minimumReleaseAgeExclude:\n  - webpack\n').key, 'pnpm-unset');
  assert.equal(withFile('# minimumReleaseAge: 4320\n').key, 'pnpm-unset');
  assert.match(withFile('minimumReleaseAge: ${AGE}\n').unknown, /not a number or a duration/);
  assert.match(withFile('minimumReleaseAge: [\n').unknown, /^`pnpm-workspace\.yaml` could not be parsed$/);
  assert.equal(withFile('minimumReleaseAge: 4320\n', 'pnpm@10.15.0').key, 'pnpm-too-old');
  assert.equal(withFile('minimumReleaseAge: 4320\n', 'pnpm@10.16.0').applies, false);
});

test('pnpm: .npmrc counts before pnpm 11 and not after, and is unknown without a pinned version', (t) => {
  const withNpmrc = (version) => detect(repoWith(t, { '.npmrc': 'minimum-release-age=4320\n', ...(version && { 'package.json': pinned(version) }) }, 'pnpm'));
  assert.equal(withNpmrc('pnpm@10.20.0').applies, false);
  assert.match(withNpmrc('pnpm@10.20.0').because, /^`\.npmrc` sets `minimum-release-age` to `4320` \(minutes\)$/);
  const ignored = withNpmrc('pnpm@11.0.0');
  assert.equal(ignored.applies, true);
  assert.equal(ignored.why[0], '`.npmrc` sets `minimum-release-age`, which `pnpm@11.0.0` does not read. From pnpm 11 only `pnpm-workspace.yaml` counts.');
  const zero = detect(repoWith(t, { '.npmrc': 'minimum-release-age=0\n', 'package.json': pinned('pnpm@10.20.0') }, 'pnpm'));
  assert.equal(zero.unknown, '`.npmrc` sets `minimum-release-age` to `0`, which does not wait, in a file that only pnpm 10 reads');
  assert.match(withNpmrc().unknown, /sets `minimum-release-age`, which pnpm 11 and later do not read, and no pnpm version is pinned/);
  assert.equal(detect(repoWith(t, { '.npmrc': 'registry=https://example.com\n' }, 'pnpm')).applies, true);
});

test('Yarn 1 has no such setting: the steps are the upgrade and nothing that Yarn 1 cannot run', (t) => {
  for (const files of [{}, { 'package.json': pinned('yarn@1.22.22') }]) {
    const outcome = detect(repoWith(t, files, 'yarn1'));
    assert.equal(outcome.key, 'yarn-too-old');
    assert.equal(outcome.why[0], 'Yarn 1 has no setting that waits for a release, so a version published a minute ago can be installed.');
    const text = everything(outcome);
    const steps = dependencyWait.steps(outcome.fill);
    assert.equal(steps.length, 1);
    assert.match(steps[0], /^Yarn 1 has no setting that waits for a release\. Yarn 4\.10\.0 or later has one, but moving there is a project of its own/);
    assert.doesNotMatch(text, /npmMinimalAgeGate|\.yarnrc\.yml|--immutable|YARN_NPM|--mode|worktree/);
    assert.match(dependencyWait.undo(outcome.fill), /^Revert the pull request, or by hand remove the Yarn upgrade, which is its own pull request\./);
  }
  const withBot = detect(repoWith(t, { 'renovate.json': '{ "extends": ["config:recommended"] }' }, 'yarn1'));
  assert.equal(withBot.key, 'yarn-too-old+renovate-unset');
  assert.equal(dependencyWait.steps(withBot.fill).length, 2);
  assert.doesNotMatch(everything(withBot), /--immutable|npmMinimalAgeGate/);
});

test('Yarn 2 and later: the number is in minutes, a pinned version decides the default, and no pin with no lockfile is unknown', (t) => {
  const berry = (version, rc) => detect(repoWith(t, { 'package.json': version ? pinned(version) : manifest(), ...(rc !== undefined && { '.yarnrc.yml': rc }) }, 'yarn4'));
  const old = berry('yarn@4.14.0');
  assert.equal(old.key, 'yarn-unset');
  const steps = dependencyWait.steps(old.fill);
  assert.match(steps[0], /needs yarn 4\.10\.0 or later.*The number is in minutes, and Yarn 4\.10 gives no wait for text such as 3d, so write the number: 3 days is 4320\./);
  assert.match(steps[1], /```yaml\n {3}npmMinimalAgeGate: 4320\n {3}```$/);
  assert.match(steps.join('\n'), /Check that CI installs with `yarn install --immutable`/);
  assert.match(steps.at(-1), /`YARN_NPM_MINIMAL_AGE_GATE=0 yarn add name@1\.2\.3`/);
  assert.match(dependencyWait.proof(old.fill), /`yarn add --mode=update-lockfile zod@latest`.*`quarantined`.*`grep -n '\^npmMinimalAgeGate: 4320\$' \.yarnrc\.yml`/s);
  assert.match(berry('yarn@4.15.0').because, /^Yarn 4\.15\.0 waits one day by default$/);
  assert.equal(berry('yarn@4.15.0', 'npmMinimalAgeGate: 0\n').key, 'yarn-off');
  assert.equal(berry('yarn@4.19.0', 'npmMinimalAgeGate: 3d\n').applies, false);
  assert.equal(berry('yarn@4.19.0', 'npmMinimalAgeGate: 4320\n').because, '`.yarnrc.yml` sets `npmMinimalAgeGate` to `4320` (minutes)');
  assert.equal(berry('yarn@4.9.0', 'npmMinimalAgeGate: 4320\n').key, 'yarn-too-old');
  assert.equal(berry('yarn@4.5.0').key, 'yarn-too-old');
  assert.match(berry(undefined).unknown, /^Yarn waits one day by default from 4\.15\.0 and not before, and no Yarn version is pinned$/);
  assert.equal(berry(undefined, 'yarnPath: .yarn/releases/yarn-4.5.0.cjs\n').key, 'yarn-too-old');
  assert.equal(berry(undefined, 'yarnPath: .yarn/releases/yarn-4.19.0.cjs\n').applies, false);
  assert.match(berry('yarn@4.19.0', 'npmMinimalAgeGate: ${GATE}\n').unknown, /not a number or a duration/);
});

test('Bun: the setting is read under [install], in seconds', (t) => {
  const bun = (toml, version) => detect(repoWith(t, { ...(toml !== undefined && { 'bunfig.toml': toml }), ...(version && { 'package.json': pinned(version) }) }, 'bun'));
  const plain = bun();
  assert.equal(plain.key, 'bun-unset');
  const steps = dependencyWait.steps(plain.fill);
  assert.match(steps[0], /needs bun 1\.3\.0 or later.*The number is in seconds: 3 days is 259200\./);
  assert.match(steps[1], /```toml\n {3}\[install\]\n {3}minimumReleaseAge = 259200\n {3}```$/);
  assert.match(steps.join('\n'), /Check that CI installs with `bun install --frozen-lockfile`/);
  assert.match(dependencyWait.proof(plain.fill), /minimumReleaseAge = 3153600000.*`bun add --ignore-scripts zod@latest`.*`blocked by minimum-release-age`/s);
  assert.equal(bun('[install]\nminimumReleaseAge = 259200\n').applies, false);
  assert.equal(bun('[install.cache]\ndir = "x"\n[install]\nregistry = "x"\nminimumReleaseAge = "3d" # days\n').applies, false);
  assert.equal(bun('[install]\nminimumReleaseAge = 0\n').key, 'bun-off');
  assert.match(bun('[run]\nminimumReleaseAge = 259200\n').unknown, /^`bunfig\.toml` names `minimumReleaseAge` in a form this tool cannot read$/);
  assert.equal(bun('[install]\n# minimumReleaseAge = 259200\n').key, 'bun-unset');
  assert.equal(bun('[install]\nminimumReleaseAgeExcludes = ["a"]\n').key, 'bun-unset');
  assert.equal(bun('[install]\nminimumReleaseAge = 259200\n', 'bun@1.2.23').key, 'bun-too-old');
});

const waiting = { 'pnpm-workspace.yaml': 'minimumReleaseAge: 4320\n', 'package.json': pinned('pnpm@10.33.4') };

test('Renovate: no wait applies even when the package manager waits, and only the Renovate step is printed', (t) => {
  const outcome = detect(repoWith(t, { ...waiting, 'renovate.json': '{ "extends": ["config:recommended"], "labels": ["deps"] }' }, 'pnpm'));
  assert.equal(outcome.applies, true);
  assert.equal(outcome.key, 'renovate-unset');
  assert.equal(outcome.why[0], '`renovate.json` sets no `minimumReleaseAge`, so Renovate proposes a version as soon as it is published.');
  const steps = dependencyWait.steps(outcome.fill);
  assert.equal(steps.length, 1);
  assert.match(steps[0], /Add `"security:minimumReleaseAgeNpm"` to `extends` in `renovate\.json`\. It waits 3 days for npm packages\. A security fix has its own setting, `vulnerabilityAlerts`, which has no wait unless you give it one, but the package manager above still refuses a version that is too new\./);
  assert.match(dependencyWait.proof(outcome.fill), /`LOG_LEVEL=debug RENOVATE_PLATFORM=local npx --yes --package renovate renovate --dry-run=extract 2>&1 \| grep -c "Preset fetch error"`\. Expected: `0`/);
  assert.doesNotMatch(dependencyWait.proof(outcome.fill), /worktree/);
  assert.equal(dependencyWait.undo(outcome.fill), 'Revert the pull request, or by hand remove `security:minimumReleaseAgeNpm` from `extends` in `renovate.json`.');
  const both = detect(repoWith(t, { '.github/renovate.json5': '{ // comments and trailing commas\n  extends: [\'config:recommended\',],\n}\n' }));
  assert.equal(both.key, 'npm-unset+renovate-unset');
  assert.equal(both.fill.renovate, '.github/renovate.json5');
  assert.match(dependencyWait.steps(both.fill).join('\n'), /in `\.github\/renovate\.json5`/);
});

test('Renovate: a wait anywhere in the file, or in a preset that sets one, is a wait', (t) => {
  const does = (config, files = {}) => detect(repoWith(t, { ...waiting, 'renovate.json': typeof config === 'string' ? config : JSON.stringify(config), ...files }, 'pnpm'));
  for (const config of [
    { minimumReleaseAge: '3 days' },
    { minimumReleaseAge: 3 },
    { packageRules: [{ matchDatasources: ['npm'], minimumReleaseAge: '3 days' }] },
    { npm: { minimumReleaseAge: '1 week' } },
    { stabilityDays: 3 },
    { extends: ['config:best-practices'] },
    { extends: ['config:recommended', 'security:minimumReleaseAgeNpm'] },
    { extends: ['config:best-practices'], minimumReleaseAge: '2 days' },
  ]) {
    const outcome = does(config);
    assert.equal(outcome.applies, false, JSON.stringify(config));
    assert.match(outcome.because, /`renovate\.json` makes Renovate wait$/);
  }
  assert.equal(does('{ /* a comment */ "minimumReleaseAge": "3 days", }').applies, false);
  assert.equal(detect(repoWith(t, { ...waiting, '.renovaterc': '{ "minimumReleaseAge": "3d" }' }, 'pnpm')).applies, false);
  assert.equal(detect(repoWith(t, { ...waiting, 'package.json': pinned('pnpm@10.33.4', { renovate: { minimumReleaseAge: '3 days' } }) }, 'pnpm')).applies, false);
  assert.equal(detect(repoWith(t, { ...waiting, 'package.json': pinned('pnpm@10.33.4', { renovate: { extends: ['config:recommended'] } }) }, 'pnpm')).fill.renovate, 'package.json');
});

test('Renovate: zero, null, the security wait, other presets and a manager list without npm are not a wait', (t) => {
  const gap = (config) => detect(repoWith(t, { ...waiting, 'renovate.json': JSON.stringify(config) }, 'pnpm'));
  for (const config of [
    { minimumReleaseAge: '0 days' },
    { minimumReleaseAge: null },
    { vulnerabilityAlerts: { minimumReleaseAge: '3 days' } },
    { extends: ['config:recommended', ':dependencyDashboard', 'schedule:weekly', 'group:monorepos', 'security:minimumReleaseAgeCrate'] },
    { extends: ['config:best-practices'], minimumReleaseAge: null },
  ]) assert.equal(gap(config).key, 'renovate-unset', JSON.stringify(config));
  for (const config of [{ enabled: false }, { enabledManagers: ['github-actions'] }]) {
    assert.equal(gap(config).applies, false, JSON.stringify(config));
    assert.equal(gap(config).because, '`pnpm-workspace.yaml` sets `minimumReleaseAge` to `4320` (minutes)');
  }
  assert.equal(gap({ enabledManagers: ['npm'] }).key, 'renovate-unset');
});

test('Renovate: a preset from another repository, an unreadable file or a duration that cannot be read is unknown, never a gap', (t) => {
  const answer = (config) => detect(repoWith(t, { ...waiting, 'renovate.json': config }, 'pnpm'));
  assert.match(answer('{ "extends": ["github>acme/renovate-config"] }').unknown, /^`renovate\.json` extends `github>acme\/renovate-config`, which this tool cannot read and which may set a wait$/);
  assert.match(answer('{ "extends": ["config:recommended", "local>acme/presets"] }').unknown, /extends `local>acme\/presets`/);
  assert.match(answer('{ "minimumReleaseAge": "${DAYS}" }').unknown, /sets a `minimumReleaseAge` that cannot be read as a duration/);
  assert.match(answer('{ "extends": [ }').unknown, /^`renovate\.json` could not be parsed, so it is not known whether Renovate waits$/);
  assert.match(answer('{ "extends": ["`github>x`"] }').unknown, /extends `` `github>x` ``, which/);
  // A package manager that does not wait is a gap whatever Renovate does, and its steps leave Renovate out.
  const mixed = detect(repoWith(t, { 'renovate.json': '{ "extends": ["github>acme/renovate-config"] }' }));
  assert.equal(mixed.applies, true);
  assert.equal(mixed.fill.renovate, undefined);
  assert.doesNotMatch(dependencyWait.steps(mixed.fill).join('\n'), /Renovate/);
});

test('Dependabot with no cooldown is not a gap, because it waits three days on its own', (t) => {
  const outcome = detect(repoWith(t, { '.npmrc': 'min-release-age=3\n', '.github/dependabot.yml': 'version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n    schedule:\n      interval: weekly\n' }));
  assert.equal(outcome.applies, false);
  assert.equal(outcome.because, '`.npmrc` sets `min-release-age` to `3` (days), which works from npm 11.10.0, and no npm version is pinned');
});

test('CI installs that do not use the lockfile are named, and a repository without a lockfile gets no command that needs one', (t) => {
  const workflow = (commands) => `name: CI\non: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n${commands.map((command) => `      - run: ${command}`).join('\n')}\n`;
  const npm = detect(repoWith(t, { '.github/workflows/ci.yml': workflow(['npm install', 'npm ci', 'npm install -g pnpm', 'npm test']) }));
  const ci = dependencyWait.steps(npm.fill)[2];
  assert.match(ci, /^Make CI install from the lockfile\. These do not: `npm install` in `\.github\/workflows\/ci\.yml`\. Use `npm ci`\./);
  assert.doesNotMatch(ci, /npm install -g|npm test/);
  const pnpm = detect(repoWith(t, { 'package.json': pinned('pnpm@10.33.4'), '.github/workflows/ci.yml': workflow(['pnpm install', 'pnpm install --no-frozen-lockfile', 'pnpm install --fix-lockfile', 'pnpm install --frozen-lockfile']) }, 'pnpm'));
  assert.deepEqual(pnpm.fill.installs.map(({ command }) => command), ['pnpm install --no-frozen-lockfile', 'pnpm install --fix-lockfile']);
  const berry = detect(repoWith(t, { 'package.json': pinned('yarn@4.14.0'), '.github/workflows/ci.yml': workflow(['yarn install', 'yarn install --no-immutable', 'yarn add left-pad']) }, 'yarn4'));
  assert.deepEqual(berry.fill.installs.map(({ command }) => command), ['yarn install --no-immutable']);
  const classic = detect(repoWith(t, { '.github/workflows/ci.yml': workflow(['yarn', 'yarn install --frozen-lockfile', 'yarn install --network-timeout 100000', 'yarn build']) }, 'yarn1'));
  assert.deepEqual(classic.fill.installs.map(({ command }) => command), ['yarn', 'yarn install --network-timeout 100000']);
  const bun = detect(repoWith(t, { '.github/workflows/ci.yml': workflow(['bun install', 'bun install --frozen-lockfile', 'bun run build']) }, 'bun'));
  assert.deepEqual(bun.fill.installs.map(({ command }) => command), ['bun install']);
  const unlocked = detect(repoWith(t, { 'package-lock.json': null, '.github/workflows/ci.yml': workflow(['npm install']) }));
  const steps = dependencyWait.steps(unlocked.fill).join('\n');
  assert.match(steps, /This repository has no lockfile, so every install resolves versions again, and the wait applies to each of them\. Nothing to change in CI\./);
  assert.doesNotMatch(steps, /npm ci|Use `/);
});

test('what this repository publishes under a scope is exempt, and a name without a scope is not', (t) => {
  const workspace = (names) => ({
    'package.json': manifest({ name: '@acme/root', private: true, workspaces: ['packages/*'] }),
    ...Object.fromEntries(names.map((name, index) => [`packages/p${index}/package.json`, JSON.stringify({ name, version: '1.0.0' })])),
  });
  const npm = detect(repoWith(t, workspace(['@acme/ui', '@acme/api', 'plain'])));
  const step = dependencyWait.steps(npm.fill)[2];
  assert.match(step, /^Exempt what this repository publishes, `@acme\/\*`, so its own releases install at once\. This needs npm 11\.17\.0 or later\. Add to `\.npmrc`:\n {3}```ini\n {3}min-release-age-exclude\[\]=@acme\/\*\n {3}```$/);
  const pnpm = detect(repoWith(t, { ...workspace(['@acme/ui']), 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' }, 'pnpm'));
  assert.match(dependencyWait.steps(pnpm.fill)[2], /minimumReleaseAgeExclude:\n {3} {2}- '@acme\/\*'/);
  const yarn = detect(repoWith(t, { ...workspace(['@acme/ui']), 'package.json': manifest({ name: 'root', private: true, workspaces: ['packages/*'], packageManager: 'yarn@4.14.0' }) }, 'yarn4'));
  assert.match(dependencyWait.steps(yarn.fill)[2], /npmPreapprovedPackages:\n {3} {2}- '@acme\/\*'/);
  const bun = detect(repoWith(t, workspace(['@acme/ui', '@acme/api']), 'bun'));
  assert.match(dependencyWait.steps(bun.fill)[2], /Bun takes names, not patterns\. Add to `bunfig\.toml`, under \[install\]:\n {3}```toml\n {3}minimumReleaseAgeExcludes = \["@acme\/ui", "@acme\/api"\]\n {3}```$/);
  assert.equal(dependencyWait.steps(detect(repoWith(t, workspace(['plain', 'other']))).fill).some((step) => /^Exempt/.test(step)), false);
  assert.equal(dependencyWait.steps(detect(repoWith(t, { 'package.json': manifest({ name: '@acme/app' }) })).fill).some((step) => /^Exempt/.test(step)), false);
  assert.match(dependencyWait.undo(npm.fill), /the setting and the exemption in `\.npmrc`/);
});

test('text from the repository cannot break out of the Markdown or into a command', (t) => {
  const risky = detect(repoWith(t, {
    '.npmrc': 'min-release-age=0 `evil` [x](y)\n',
    'package.json': manifest({ dependencies: { 'bad name; rm -rf ~': '^1.0.0', 'x`y': '1.0.0', 'is-odd': '^3.0.0' } }),
    '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm install `touch pwned`\n',
  }));
  assert.equal(risky.why[0], '`.npmrc` sets `min-release-age` to ``0 `evil` [x](y)``, which turns the wait off.');
  const text = everything(risky);
  assert.match(text, /`npm install --dry-run --ignore-scripts is-odd@latest`/);
  assert.doesNotMatch(text, /rm -rf|x`y/);
  assert.match(dependencyWait.steps(risky.fill)[2], /``npm install `touch pwned` `` in `\.github\/workflows\/ci\.yml`|`` ?npm install `touch pwned` ?``/);
  const none = detect(repoWith(t, { 'package.json': manifest({ dependencies: { 'a b': '1.0.0', local: 'file:../local', alias: 'npm:other@1' } }) }));
  assert.match(dependencyWait.proof(none.fill), /`npm install --dry-run --ignore-scripts is-number@latest`/);
});

test('an unknown answer still carries the steps for --only, and the command line prints the suggestion', (t) => {
  const repo = repoWith(t, { 'package.json': manifest() }, 'yarn4');
  const only = suggestOnly(repo, 'dependency-wait');
  assert.equal(only.status, 'unknown');
  assert.match(only.reason, /no Yarn version is pinned/);
  assert.equal(only.steps.length > 3, true);
  assert.match(formatOnly(only), /^# Wait before installing brand-new packages\n\nRevision [0-9a-f]{7}\. Playbook `dependency-wait`\. Read-only: nothing has been changed\.\n\n## Why it applies here\n\n- This could not be decided: Yarn waits one day by default/);
  const applies = repoWith(t);
  assert.match(cli(applies, 'suggest', '--all').stdout, /^- `dependency-wait`: applies\. `\.npmrc` sets no `min-release-age`, so a version published a minute ago can be installed\.$/m);
  const json = JSON.parse(cli(applies, 'suggest', '--all', '--json').stdout);
  assert.equal(json.results.find(({ name }) => name === 'dependency-wait').key, 'npm-unset');
});
