import { posix } from 'node:path';
import { example } from '../examples.mjs';
import { firstMissing } from '../facts.mjs';
import { block, code, indent, shell } from '../markdown.mjs';
import { eventMap, scriptsReachedBy } from '../workflow.mjs';

const uiFile = /\.(?:tsx|jsx|vue|svelte|css)$/;
// Nobody opens these in a browser to see the change: tests, stories and email templates.
const notScreen = /\.(?:test|spec|stories|story)\.|(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|stories|\.storybook|emails?)\//i;
const isScreen = ({ path }) => uiFile.test(path) && !notScreen.test(path);

// What counts as an image or video in a description. Syntax counts for any host except the ones below; a bare link has to look like a recording.
const embedded = /!\[[^\]]*\]\(\s*<?([^)\s>]+)|<(?:img|source|video)\b[^>]*?\bsrc=["']?([^"'\s>]+)/gi;
const bareLink = /https?:\/\/[^\s)<>"']+/gi;
const recording = /github\.com\/user-attachments\/|\/assets\/\d+\/[\w-]{36}|user-images\.githubusercontent|loom\.com\/share|cleanshot\.cloud|streamable\.com|youtu\.?be|vimeo\.com|jam\.dev|tella\.tv|cap\.so|gyazo\.com|imgur\.com|\.(?:png|jpe?g|gif|webp|mp4|mov|webm)(?:[?#]|$)|(?:chromatic\.com|percy\.io|argos-ci\.com)\/.*build/i;
// Badges, buttons, avatars and what bots add to a description. An SVG is never a screenshot.
const notProof = /\.svg(?:[?#]|$)|shields\.io|badgen|badge|\/button\b|githubassets|avatars\.githubusercontent|\/emoji\/|codecov|sonarcloud|cursor\.com\/assets|open-in-/i;
const sharedByTemplate = 3;

const unwrap = (body) => String(body ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '').replace(/`[^`\n]*`/g, '');

function proofLinks(body) {
  const text = unwrap(body);
  const urls = [...[...text.matchAll(embedded)].map(([, markdown, html]) => markdown ?? html), ...(text.match(bareLink) ?? []).filter((url) => recording.test(url))];
  return [...new Set(urls.filter((url) => !notProof.test(url)))];
}

const hasProofName = (body) => unwrap(body).includes('teralyst-proof-');

// A deploy preview (Vercel, Netlify, Cloudflare Pages) does not count: it is a place to look, and a link does not say that anyone looked or at what.
// Neither does a Playwright report uploaded for the whole suite. It shows the suite, not what this pull request changed.
// Visual diff services do: each pull request gets screenshots of its own change.
/** @type {[string, RegExp][]} */
const visualDiff = [['Chromatic', /chromatic|chromaui/i], ['Argos', /argos/i], ['Percy', /\bpercy\b|@percy\//i], ['Lost Pixel', /lost-?pixel/i], ['Applitools', /applitools/i], ['Happo', /happo/i], ['reg-suit', /reg-suit/i]];
const visualConfig = /(?:^|\/)\.?(?:chromatic|argos|percy|lost-?pixel|applitools|happo)[\w.-]*\.(?:ya?ml|json|[cm]?[jt]s)$/i;
const asList = (value) => (Array.isArray(value) ? value : []);

// { found: { what, where } } or { blind: reason }: a workflow in another repository, or one that cannot be parsed, may hold a step this tool cannot see.
function existingProof(facts) {
  const named = (text) => (/teralyst-proof/.test(text) ? 'a teralyst-proof upload' : visualDiff.find(([, pattern]) => pattern.test(text))?.[0]);
  const { files } = facts.source;
  let blind = facts.workflows.find(({ missing }) => missing)?.missing;
  for (const { path, value } of facts.workflows.filter((workflow) => workflow.value)) {
    const events = eventMap(value.on);
    if (!['pull_request', 'pull_request_target', 'workflow_call'].some((event) => event in events)) continue;
    for (const job of Object.values(value.jobs ?? {})) {
      // A call by full name to a workflow of this repository is read as that file.
      const called = typeof job?.uses === 'string' && !job.uses.startsWith('./') && !files.includes(/\.github\/workflows\/[^/@]+\.ya?ml(?=@)/.exec(job.uses)?.[0]) ? job.uses : undefined;
      if (called) {
        const what = named(called);
        if (what) return { found: { what, where: path } };
        blind ??= `${code(path)} calls ${code(called)}`;
      }
      for (const step of asList(job?.steps)) {
        const run = typeof step?.run === 'string' ? step.run : '';
        const what = named([step?.name, step?.uses, JSON.stringify(step?.with ?? {}), run, ...[...scriptsReachedBy(run, facts.scripts)].flatMap((name) => [name, facts.scripts[name]])].join('\n'));
        if (what) return { found: { what, where: path } };
      }
    }
  }
  const file = files.find((path) => visualConfig.test(path));
  if (file) return { found: { what: named(file), where: file } };
  for (const { dir, manifest } of facts.packages) {
    const what = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).map(named).find(Boolean);
    if (what) return { found: { what, where: posix.join(dir, 'package.json') } };
  }
  return { blind };
}

// The package a file belongs to, and its folder two levels below that.
function areaOf(path, dirs) {
  const pkg = dirs.filter((dir) => dir === '.' || path.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0];
  const inside = posix.dirname(pkg === '.' ? path : path.slice(pkg.length + 1)).split('/').filter((part) => part !== '.').slice(0, 2);
  return { pkg, dir: [...(pkg === '.' ? [] : [pkg]), ...inside].join('/') || '.' };
}

const webFrameworks = ['react-dom', 'next', 'vue', 'svelte', '@sveltejs/kit', 'nuxt', 'astro', 'solid-js', 'preact', 'vite', '@remix-run/react', '@angular/core'];
const names = (manifest) => Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });

function kindOf({ manifest }) {
  const has = (...wanted) => wanted.some((name) => names(manifest).includes(name));
  if (has('react-native', 'expo')) return 'mobile';
  if (has('electron')) return 'electron';
  return manifest.bin && !has(...webFrameworks) ? 'cli' : 'web';
}

const slug = (dir) => dir.replace(/^\.$/, 'app').replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();

function readConfig(facts, packageDir) {
  const { files, read } = facts.source;
  const configs = files.filter((path) => /(?:^|\/)playwright[\w.-]*\.config\.[cm]?[jt]s$/.test(path));
  const config = configs.filter((path) => packageDir === '.' || path.startsWith(`${packageDir}/`)).sort((a, b) => a.length - b.length)[0] ?? configs.sort((a, b) => a.length - b.length)[0];
  if (!config) return {};
  let text = '';
  try {
    text = read(config);
  } catch { /* an unreadable config is treated as one with no login or server */ }
  const folder = posix.dirname(config);
  const setup = files.filter((path) => /(?:global[-.]?setup|\.setup|auth)\.[cm]?[jt]s$/.test(path) && (folder === '.' || path.startsWith(`${folder}/`)) && !/node_modules/.test(path)).slice(0, 3);
  return { config, setup, storageState: /storageState/.test(text), webServer: /webServer/.test(text) };
}

// The script that starts the app and the one that runs Playwright, from the area's package and then the root, as a command.
function scriptsFor({ manifest }, pkg, run) {
  const from = [pkg, { dir: '.', manifest }];
  const find = (wanted) => from.flatMap(({ dir, manifest: { scripts = {} } }) => Object.entries(scripts).filter(([name, value]) => wanted(name, value)).map(([name]) => ({ dir, name }))).at(0);
  const command = (script) => script && `${script.dir === '.' ? '' : `cd ${shell(script.dir)} && `}${run} ${shell(script.name)}`;
  const start = ['dev', 'start', 'serve'].map((wanted) => find((name) => name === wanted)).find(Boolean);
  return { start: command(start), test: command(find((name, value) => /\bplaywright test\b/.test(value)) ?? find((name) => /^(?:test:)?e2e$/.test(name))) };
}

const pin = (facts, action, fallback) => {
  const uses = facts.workflows.flatMap(({ value }) => Object.values(value?.jobs ?? {}).flatMap((job) => asList(job?.steps).map((step) => step?.uses)));
  return uses.find((use) => typeof use === 'string' && use.startsWith(`${action}@`)) ?? `${action}@${fallback}`;
};

// In a workflow path filter [ ] * ? + ! are pattern characters, and Next.js folders such as [locale] use them. JSON quoting is valid YAML.
const pathFilter = (dir) => JSON.stringify(dir === '.' ? '**' : `${dir.replace(/[\\*?+![\]]/g, '\\$&')}/**`);

const percent = (part, whole) => Math.round((part / whole) * 100);

export default {
  name: 'show-your-work',
  title: 'Show your work',
  cost: 'A day for the first area. Proof can show the wrong thing; a person still judges fit.',
  after: ['one-command-setup'],

  detect(facts) {
    const merged = facts.pullRequests();
    if (firstMissing(merged)) return { unknown: `the merged pull requests could not be read: ${merged.missing}` };
    const screens = merged.filter(({ files }) => files.some(isScreen));
    if (screens.length < 10) return { applies: false, because: `only ${screens.length} of the last ${merged.length} merged pull requests change a screen (.tsx, .jsx, .vue, .svelte or .css, not tests, stories or email templates), and 10 are needed` };
    const shared = new Map();
    for (const { body } of screens) for (const url of new Set(proofLinks(body))) shared.set(url, (shared.get(url) ?? 0) + 1);
    const shows = ({ body }) => hasProofName(body) || proofLinks(body).some((url) => shared.get(url) < sharedByTemplate);
    const without = screens.filter((pr) => !shows(pr));
    if (without.length * 2 < screens.length) return { applies: false, because: `${screens.length - without.length} of the last ${screens.length} merged pull requests that change a screen show an image or video, which is more than half` };

    const { workflows, packages } = facts;
    if (firstMissing(workflows, packages)) return { unknown: firstMissing(workflows, packages) };
    const { found, blind } = existingProof(facts);
    if (found) return { applies: false, because: `${found.what} already makes proof for pull requests (${code(found.where)})` };
    if (blind) return { unknown: `part of the workflows cannot be read (${blind}), so it is not known whether a step already makes proof` };

    const dirs = packages.map(({ dir }) => dir);
    const counts = new Map();
    for (const { files } of screens) {
      for (const area of new Map(files.filter(isScreen).map(({ path }) => areaOf(path, dirs)).map((area) => [area.dir, area])).values()) {
        const seen = counts.get(area.dir) ?? { ...area, prs: 0 };
        counts.set(area.dir, { ...seen, prs: seen.prs + 1 });
      }
    }
    const areas = [...counts.values()].filter(({ dir }) => dir !== '.').sort((a, b) => b.prs - a.prs || (a.dir < b.dir ? -1 : 1)).slice(0, 3);
    const top = areas[0] ?? { pkg: '.', dir: '.', prs: 0 };
    const pkg = packages.find(({ dir }) => dir === top.pkg);
    const kind = kindOf(pkg);
    const run = `${facts.manager.missing ? 'npm' : facts.manager} run`;
    const playwright = readConfig(facts, top.pkg);
    const testJob = workflows.filter(({ onPullRequest }) => onPullRequest).flatMap(({ path, jobs }) => jobs.filter(({ runs }) => runs.includes('tests')).map(({ id }) => ({ file: path, id }))).at(0);
    const fill = {
      manager: facts.manager.missing ? 'npm' : facts.manager, kind, areas, proof: `teralyst-proof-${slug(top.dir)}`, packageDir: top.pkg, playwright, scripts: scriptsFor(facts, pkg, run), areaDir: top.dir, testJob,
      main: pkg.manifest.main, bin: typeof pkg.manifest.bin === 'string' ? pkg.manifest.bin : Object.values(pkg.manifest.bin ?? {})[0],
      detox: names(pkg.manifest).includes('detox'), hasMaestro: facts.source.files.some((path) => /(?:^|\/)\.?maestro\//.test(path)),
      actions: { checkout: pin(facts, 'actions/checkout', 'v7'), upload: pin(facts, 'actions/upload-artifact', 'v7'), download: pin(facts, 'actions/download-artifact', 'v8') },
    };
    return {
      applies: true,
      why: [
        `${without.length} of the last ${screens.length} merged pull requests that change a screen (${percent(without.length, screens.length)}%) show no image or video, and none names a ${code('teralyst-proof-*')} artifact.`,
        `No workflow, config file or dependency makes screenshots for pull requests. A deploy preview, if there is one, only gives a place to look.`,
        ...(areas.length ? [`Most recent screen changes: ${areas.map(({ dir, prs }) => `${code(dir)} (${prs})`).join(', ')}.`] : []),
      ],
      key: `${kind}-${playwright.config ? 'playwright' : 'no-playwright'}`,
      fill,
    };
  },

  steps({ manager, kind, areas, areaDir, proof, playwright, scripts, testJob, main, bin, detox, hasMaestro, actions, packageDir }) {
    const script = '.github/scripts/proof-check.mjs';
    const required = { web: '.png,.zip', electron: '.png,.zip', cli: '.txt', mobile: '.png' }[kind];
    const unit = { web: 'a screenshot and a trace', electron: 'a screenshot and a trace', cli: 'a saved command and its output', mobile: 'a screenshot' }[kind];
    const where = (path) => code(path);

    const area = `Pick one area and one task a user does there that matters, for example the one that ends with a button that saves or sends something. ${areas.length ? `The folders that recent pull requests changed most are:\n${areas.map(({ dir, prs }) => `   - ${where(dir)} (${prs} pull requests)`).join('\n')}\n   ` : ''}Write the area and the task in one sentence, because it goes in the pull request. The artifact is called ${code(proof)}, so rename it if you pick another area. Use seeded data only, never real customer data.`;

    const saved = `Save everything in ${code(`${proof}/<side>/`)}, with ${code('before')} and ${code('after')} as the sides, and take the side from an environment variable such as ${code('PROOF_SIDE')}.`;
    const login = playwright.setup?.length ? `Reuse the login setup in ${playwright.setup.map(where).join(', ')}${playwright.storageState ? ' (the config stores the login with storageState)' : ''}; do not log in by hand.`
      : playwright.storageState ? 'The config stores a login with storageState, so reuse it.' : 'No login setup was found. If the task needs a login, sign in as a seeded user, once, in a setup project that saves storageState.';
    const exec = { npm: 'npx', bun: 'bunx' }[manager] ?? `${manager} exec`;
    const task = {
      web: `Write one Playwright test that performs the task and saves a screenshot at each named point (for example ${code('01-start.png')}, ${code('02-filled.png')}, ${code('03-done.png')}) and a trace. ${saved} Run it with ${code('--trace on')} and ${code('--output')} set to that side's folder, which Playwright empties at the start of a run. Give the first page load a long timeout: a dev server that starts cold can take 30 seconds. If the browser or its system libraries are missing, run ${code(`${exec} playwright install chromium`)} (CI needs ${code('--with-deps')}). ${playwright.config
        ? `Reuse ${where(playwright.config)}${playwright.webServer ? ', which already starts the app,' : ''}${scripts.test ? ` and the way it is run today, ${code(scripts.test)}` : ''}. ${login}`
        : `There is no Playwright config. Add ${code('@playwright/test')} as a dev dependency and a ${code('playwright.config.ts')} ${packageDir === '.' ? 'at the root' : `in ${where(packageDir)}`} whose ${code('webServer')} starts the app${scripts.start ? ` with ${code(scripts.start)}` : ''}. ${login}`}`,
      electron: `Write one Playwright test with its Electron support, which its documentation calls experimental. Launch the app with ${code(`electron.launch({ args: ['${main ?? '<main file>'}'] })`)}, take the window from ${code('firstWindow()')}, and start and stop the trace on ${code('electronApp.context().tracing')}. If the launch times out, check that the ${code('nodeCliInspect')} fuse is not turned off. ${saved} ${playwright.config ? `Reuse ${where(playwright.config)}. ` : ''}${login}`,
      cli: `Run the command the task uses with fixed input from a seeded folder, for example ${code(bin ? `node ${shell(bin)} <arguments>` : '<the command>')}, and save the command, its output and its exit code to a text file at each named point, such as ${code('01-list.txt')}. ${saved}`,
      mobile: detox
        ? `Write one Detox test for the task. Call ${code("device.takeScreenshot('<name>')")} at each named point and run it with ${code('detox test --take-screenshots manual --artifacts-location <folder>/')}, with a trailing slash so Detox adds no timestamp folder. ${saved}`
        : `Write one Maestro flow${hasMaestro ? ' next to the existing ones' : ''} for the task. Use ${code('- takeScreenshot: <name>')} at each named point and run it with ${code('maestro test --test-output-dir <folder> <flow>.yaml')}. ${saved}${hasMaestro ? '' : ' There are no Maestro flows in this repository yet, so install the CLI first.'}`,
    }[kind];

    const server = ['web', 'electron'].includes(kind);
    const before = `Run the same test twice, on the base and on this pull request, with the same data. Commit your work first, because switching sides overwrites files that are not committed. For the base, put its code under the test: ${code("git checkout $(git merge-base origin/HEAD HEAD) -- . ':(exclude)<the proof test and its config>'")}, rebuild if the app needs it, run with ${code('PROOF_SIDE=before')}, then ${code('git restore --source=HEAD --staged --worktree .')} (it also removes files that only the base has) and run with ${code('PROOF_SIDE=after')}. ${server ? 'Stop any running dev server first, because a config that reuses a running server tests the code that server started with, not the code you checked out. ' : ''}Files the pull request added stay in place. A new feature makes the before run fail at the step that needs it. Keep that run: its screenshot and trace are the before.`;

    const upload = `Run ${code(`node ${script} stamp ${proof}`)} after both runs. It writes ${code('proof.json')} with this commit and the size of every file, so commit first: a later commit makes the check fail. Upload the folder as ${code(proof)} and put its link in the pull request description. Copy ${code(example('proof-check.mjs'))} to ${where(script)}.${kind === 'mobile' ? ' If CI cannot start a simulator or emulator, run this on a developer machine and say so in the pull request: the check below then cannot run in CI.' : ''}`;

    const yaml = `name: Proof
on:
  pull_request:
    paths: [${pathFilter(areaDir)}, '.github/workflows/proof.yml']
permissions:
  contents: read
jobs:
  proof:
    runs-on: ubuntu-latest
    steps:
      - uses: ${actions.checkout}
        with: { fetch-depth: 0, persist-credentials: false }
      # Setup and install: copy these steps from ${testJob ? `job ${testJob.id} in ${testJob.file}` : 'the job that runs the tests'}.
      # Run the test as in step 3: the after side, then the before side with continue-on-error: true.
      # For the base use github.event.pull_request.base.sha, passed in env: and quoted, not written into the command line.
      - run: node ${script} stamp ${proof}
      - uses: ${actions.upload}
        with: { name: ${proof}, path: ${proof}, if-no-files-found: error }
  proof-check:
    needs: proof
    if: \${{ !cancelled() }}
    runs-on: ubuntu-latest
    steps:
      - uses: ${actions.checkout}
        with: { persist-credentials: false }
      - uses: ${actions.download}
        with: { name: ${proof}, path: ${proof} }
      - run: node ${script} check ${proof} --require ${required}`;
    const presence = `Add a check that needs no model. When files in the area change, ${unit} must exist for each side, belong to this commit and not be empty. It is a second job that downloads the artifact and runs ${code(`node ${script} check ${proof} --require ${required}`)}. Exit 0 is proof found, 1 is no proof, 2 is could not check. Put it in ${where('.github/workflows/proof.yml')}:\n${indent(block(yaml, 'yaml'))}\n   It runs on ${code('pull_request')}, not ${code('pull_request_target')}, with read-only permissions and no secrets, and no pull request text goes into a shell line, so a pull request from a fork can run only what it already could. It does not post to the pull request, because a fork gets no write access: link the artifact by hand. If you make it a required check, replace the path filter with an ${code('if:')} on the jobs that reads the changed files from an earlier job, because a required workflow that the filter skips stays pending and blocks every other pull request.`;

    const judge = 'Look at the screenshots yourself. Proof shows what the script did, not that it was the right thing, so say in the pull request what each picture shows, and what it does not.';
    return [area, task, before, upload, presence, judge];
  },

  proof({ kind, proof }) {
    const hide = { web: 'the button the task needs', electron: 'the button the task needs', cli: 'the option or subcommand the task needs', mobile: 'the button the task needs' }[kind];
    return `Hide ${hide}: ${kind === 'cli' ? 'take it out of the code' : `remove it from the markup, because a component that does not pass attributes on ignores ${code('display: none')}`}. ${['web', 'electron'].includes(kind) ? 'Stop any running dev server first. ' : ''}Expected: the proof script is red at the step that needs it, and its trace or output shows where. If it stays green, the script does not use that button, or a server is serving old code, so fix the script and not the check. Put the change back. Then delete the upload step from ${code('.github/workflows/proof.yml')} in a draft pull request. Expected: ${code('proof-check')} is red, and its log says ${code(proof)} could not be downloaded. Close the draft pull request without merging.`;
  },

  undo({ proof }) {
    return `If ${code('proof-check')} was made a required check, remove it from the ruleset first, because a required check that never runs blocks every pull request. Then delete ${code('.github/workflows/proof.yml')} and ${code('.github/scripts/proof-check.mjs')}, and the proof test with the config or flow that only it uses. Nothing else depends on them. Artifacts named ${code(proof)} expire on their own.`;
  },
};
