import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readFacts } from '../src/facts.mjs';
import oneCommandSetup from '../src/playbooks/one-command-setup.mjs';
import { cli, commitAll, fixture, git, run, write } from './helpers.mjs';

const detect = (repo) => oneCommandSetup.detect(readFacts(repo));
const manifest = (extra) => JSON.stringify({ name: 'shop', private: true, scripts: { test: 'node --test' }, ...extra });
const compose = (services) => `services:\n${Object.entries(services).map(([name, body]) => `  ${name}:\n${body}`).join('')}`;
const postgres = '    image: postgres:16\n    ports: ["127.0.0.1:5432:5432"]\n    environment:\n      POSTGRES_PASSWORD: hunter2secret\n';
const redis = '    image: redis:7\n    healthcheck:\n      test: redis-cli ping\n';
const envFile = (count, value = 'hunter2secret') => Array.from({ length: count }, (_, index) => `KEY_${index}=${value}`).join('\n');

// One repository per test, put back to the same start each time, because every Git call is slow when the machine is busy.
// Use the repository before asking for the next one.
const bases = new WeakMap();
function repoWith(t, files = {}) {
  if (!bases.has(t)) {
    const repo = fixture(t);
    write(repo, 'package.json', manifest());
    bases.set(t, { repo, base: commitAll(repo, 'Base') });
  }
  const { repo, base } = bases.get(t);
  git(repo, 'reset', '-q', '--hard', base);
  git(repo, 'clean', '-qfd');
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  commitAll(repo, 'Change');
  return repo;
}

test('a repository with no services does not apply', (t) => {
  assert.match(detect(fixture(t)).because, /^no compose file for development, no database package in an app, and no env example with 10 or more variables$/);
});

test('a compose file with a datastore applies, and the steps name its file, services and healthchecks', (t) => {
  const repo = repoWith(t, { 'docker-compose.dev.yml': compose({ db: postgres, cache: redis, web: '    image: nginx\n' }) });
  const outcome = detect(repo);
  assert.equal(outcome.applies, true);
  assert.deepEqual(outcome.why.slice(0, 1), ['`docker-compose.dev.yml` starts `db`, `cache`.']);
  assert.equal(outcome.key, 'compose+no-seed');
  const steps = oneCommandSetup.steps(outcome.fill).join('\n');
  assert.match(steps, /starts `db`, `cache` with `docker compose -f docker-compose\.dev\.yml up -d --wait`/);
  assert.match(steps, /`db` has no healthcheck in `docker-compose\.dev\.yml`/);
  assert.match(steps, /Use no real secrets or customer data/);
  assert.match(steps, /refuses to run unless the database host is `localhost`/);
  assert.equal(oneCommandSetup.steps(outcome.fill).length, 7);
});

test('a compose file for production, hosting or tests does not count', (t) => {
  for (const path of ['docker/production/compose.yml', 'docker-compose.prod.yml', 'hosting/docker-compose.yml', 'apps/web/test/docker-compose.yml', '.devcontainer/docker-compose.yml', 'examples/docker-compose.yml']) {
    assert.equal(detect(repoWith(t, { [path]: compose({ db: postgres }) })).applies, false, path);
  }
});

test('a compose file that runs the published image of the app only hosts it', (t) => {
  const hosted = repoWith(t, { 'docker-compose.yml': compose({ shop: '    image: ghcr.io/acme/shop:latest\n', db: postgres }) });
  assert.equal(detect(hosted).applies, false);
  assert.match(detect(repoWith(t, { 'docker-compose.yml': compose({ shop: '    image: ghcr.io/acme/shop:latest\n', db: postgres }), 'prisma/schema.prisma': '' })).because, /no compose file/);
});

test('a compose file that builds the app starts everything, so nothing is suggested, unless a smaller one starts only the services', (t) => {
  const everything = compose({ shop: '    build: .\n', db: postgres });
  assert.match(detect(repoWith(t, { 'docker-compose.yml': everything })).because, /^it already has `docker-compose\.yml`, which builds the app and starts it with its services; /);
  assert.deepEqual(detect(repoWith(t, { 'docker-compose.yml': everything, 'docker-compose.dev.yml': compose({ db: postgres }) })).why[0], '`docker-compose.dev.yml` starts `db`.');
});

test('a database package counts for an app, and not for a library or for tests', (t) => {
  const app = (extra) => repoWith(t, { 'package.json': manifest(extra) });
  assert.equal(detect(app({ dependencies: { '@prisma/client': '^6', express: '^5' } })).applies, true);
  assert.match(detect(app({ dependencies: { pg: '^8' } })).why[0], /^A database package is a dependency of the app: `pg` in `package\.json`\.$/);
  assert.equal(detect(app({ devDependencies: { pg: '^8' } })).applies, false);
  assert.equal(detect(app({ private: false, main: 'index.js', dependencies: { pg: '^8' } })).applies, false);
  assert.equal(detect(app({ dependencies: { sqlite3: '^5' } })).applies, false);
  const workspace = repoWith(t, { 'package.json': manifest({ workspaces: ['packages/*'] }), 'packages/lib/package.json': JSON.stringify({ name: 'lib', main: 'index.js', dependencies: { pg: '^8' } }), 'packages/api/package.json': JSON.stringify({ name: 'api', private: true, dependencies: { mongoose: '^8' } }) });
  assert.match(detect(workspace).why[0], /`mongoose` in `packages\/api\/package\.json`\.$/);
});

test('an env example counts from ten variables, commented ones are not counted, and no value is ever printed', (t) => {
  assert.equal(detect(repoWith(t, { '.env.example': envFile(9) })).applies, false);
  assert.equal(detect(repoWith(t, { '.env.example': `${envFile(9)}\n# OPTIONAL=1\n` })).applies, false);
  const outcome = detect(repoWith(t, { '.env.example': envFile(10), 'apps/web/.env.sample': envFile(3), 'prisma/seed.ts': '' }));
  assert.deepEqual(outcome.why[0], '`.env.example` lists 10 variables.');
  assert.equal(outcome.key, 'env-example');
  const text = JSON.stringify([outcome.why, oneCommandSetup.steps(outcome.fill), oneCommandSetup.proof(outcome.fill), oneCommandSetup.undo(outcome.fill)]);
  assert.doesNotMatch(text, /hunter2secret/);
  assert.match(text, /the 10 variables in `\.env\.example`/);
  assert.match(oneCommandSetup.proof(outcome.fill), /remove `KEY_0` from `\.env\.example`/);
});

test('the steps name the scripts, the package manager and the seed that were found', (t) => {
  const repo = repoWith(t, {
    'package.json': manifest({ packageManager: 'pnpm@10.1.0', engines: { node: '>=22' }, scripts: { dev: 'next dev', 'db:deploy': 'prisma migrate deploy', 'db:seed': 'tsx seed.ts' }, dependencies: { '@prisma/client': '^6', zod: '^3' } }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n', '.env.example': envFile(12), 'docker-compose.yml': compose({ postgres }),
  });
  const outcome = detect(repo);
  assert.equal(outcome.key, 'compose+database+env-example');
  assert.equal(outcome.why.length, 4);
  const steps = oneCommandSetup.steps(outcome.fill);
  assert.match(steps[0], /`node >=22`, `pnpm@10\.1\.0`/);
  assert.match(steps[1], /`pnpm install --frozen-lockfile`/);
  assert.match(steps[1], /migrates with `pnpm run db:deploy`/);
  assert.match(steps[2], /write it with `zod`, which is already installed.*the 12 variables in `\.env\.example`/);
  assert.match(steps[3], /Seeds exist: `pnpm run db:seed`/);
  assert.match(steps[5], /scripts\/setup doctor >\/dev\/null 2>&1 \|\| /);
  assert.match(steps[6], /pnpm run dev > app\.log/);
  assert.match(steps[6], /uses: actions\/checkout@v4/);
  assert.match(oneCommandSetup.undo(outcome.fill), /`docker compose -f docker-compose\.yml down`/);
});

test('a setup that exists under any name means nothing is suggested', (t) => {
  const services = { 'docker-compose.yml': compose({ db: postgres }) };
  const cases = {
    'setup script': { 'package.json': manifest({ scripts: { setup: 'node setup.js' } }) },
    'dx script': { 'package.json': manifest({ scripts: { dx: 'npm ci && docker compose up -d' } }) },
    'dev:setup script': { 'package.json': manifest({ scripts: { 'dev:setup': 'bash x.sh' } }) },
    'bootstrap script': { 'package.json': manifest({ scripts: { bootstrap: 'x' } }) },
    'bin/setup': { 'bin/setup': '#!/bin/sh\n' },
    'scripts/bootstrap.sh': { 'scripts/bootstrap.sh': '#!/bin/sh\n' },
    'setup.sh at the root': { 'setup.sh': '#!/bin/sh\n' },
    'make setup': { Makefile: 'setup:\n\tdocker compose up -d\n' },
    'make up': { Makefile: '.PHONY: up\nup: build\n\tdocker compose up -d\n' },
    'just setup': { justfile: 'setup *args:\n  ./x\n' },
    'task setup': { 'Taskfile.yml': 'version: 3\ntasks:\n  setup:\n    cmds: [echo]\n' },
    'a devcontainer that runs a command': { '.devcontainer/devcontainer.json': '// JSONC\n{\n  "image": "node:22", /* x */\n  "postCreateCommand": "npm ci", // see https://example.com\n}\n' },
    'a devcontainer that starts compose': { '.devcontainer/devcontainer.json': '{ "dockerComposeFile": "compose.yml", "service": "app" }' },
    'a Cursor environment': { '.cursor/environment.json': '{ "install": "npm ci" }' },
    'a Claude SessionStart hook': { '.claude/settings.json': '{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "x" }] }] } }' },
  };
  for (const [name, files] of Object.entries(cases)) {
    const outcome = detect(repoWith(t, { ...services, ...files }));
    assert.equal(outcome.applies, false, name);
    assert.match(outcome.because, /^it already has /, name);
  }
});

test('names that only look like a setup, and a devcontainer that only picks an image, do not count', (t) => {
  const files = {
    'docker-compose.yml': compose({ db: postgres }),
    'package.json': manifest({ scripts: { 'db:setup': 'rails', 'test:setup': 'x', postinstall: 'x', prepare: 'husky' } }),
    'scripts/test-setup.ts': '', 'setup.py': '', 'vitest.setup.ts': '', 'src/setup.ts': '',
    '.devcontainer/devcontainer.json': '{ "image": "mcr.microsoft.com/devcontainers/javascript-node:22", "features": {} }',
    '.claude/settings.json': '{ "hooks": { "Stop": [{ "hooks": [] }] } }',
    Makefile: 'build:\n\tgo build\ntest:\n\tgo test\n',
  };
  const outcome = detect(repoWith(t, files));
  assert.equal(outcome.applies, true);
  assert.equal(oneCommandSetup.steps(outcome.fill)[5].includes('`.devcontainer/devcontainer.json` exists but installs and starts nothing'), true);
});

test('when a setup exists, the reason says whether a workflow runs it, and the answer is quiet either way', (t) => {
  const files = { 'docker-compose.yml': compose({ db: postgres }), 'package.json': manifest({ scripts: { dx: 'node dx.js' } }) };
  assert.match(detect(repoWith(t, files)).because, /no workflow was seen running it, and that is left alone here$/);
  const repo = repoWith(t, { ...files, '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  setup:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n      - run: npm run dx\n' });
  assert.match(detect(repo).because, /a workflow runs it$/);
  const onlyAction = repoWith(t, { ...files, '.github/workflows/ci.yml': 'name: CI\non: pull_request\njobs:\n  setup:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n' });
  assert.match(detect(onlyAction).because, /no workflow was seen running it/);
});

test('what cannot be read is unknown, never a suggestion', (t) => {
  const services = { 'docker-compose.yml': compose({ db: postgres }) };
  assert.match(detect(repoWith(t, { ...services, 'package.json': '{ not json' })).unknown, /package\.json could not be parsed/);
  assert.match(detect(repoWith(t, { ...services, '.devcontainer/devcontainer.json': '{ "image": ' })).unknown, /devcontainer\.json` could not be parsed, so it is not known whether a setup already exists/);
  assert.match(detect(repoWith(t, { ...services, '.claude/settings.json': 'nope' })).unknown, /settings\.json could not be parsed/);
  assert.match(detect(repoWith(t, { 'docker-compose.yml': 'services: [' })).unknown, /docker-compose\.yml` could not be parsed, so it is not known whether the app needs services/);
  assert.equal(detect(repoWith(t, { 'docker-compose.yml': 'services: [', '.env.example': envFile(10) })).applies, true);
  const workspace = repoWith(t, { 'package.json': manifest({ workspaces: ['packages/*'] }), 'packages/a/package.json': '{' });
  assert.match(detect(workspace).unknown, /packages\/a\/package\.json` could not be parsed/);
});

test('a repository without package.json is read from its compose file and env example', (t) => {
  const python = repoWith(t, { 'compose.yaml': compose({ db: postgres }) });
  git(python, 'rm', '-q', 'package.json');
  commitAll(python, 'Python app');
  const outcome = detect(python);
  assert.equal(outcome.applies, true);
  assert.doesNotMatch(oneCommandSetup.steps(outcome.fill).join('\n'), /undefined/);
});

test('the key follows the evidence: it stays when a variable is added, and changes when a seed appears', (t) => {
  const files = { 'docker-compose.yml': compose({ db: postgres }), '.env.example': envFile(10) };
  const before = detect(repoWith(t, files));
  assert.equal(before.key, 'compose+env-example+no-seed');
  assert.equal(detect(repoWith(t, files)).key, before.key);
  assert.equal(detect(repoWith(t, { ...files, '.env.example': envFile(14) })).key, before.key);
  assert.equal(detect(repoWith(t, { ...files, 'package.json': manifest({ scripts: { 'db:seed': 'x' } }) })).key, 'compose+env-example');
  assert.equal(detect(repoWith(t, { ...files, 'prisma/seed.ts': '' })).key, 'compose+env-example');
  assert.equal(detect(repoWith(t, { ...files, 'package.json': manifest({ dependencies: { pg: '^8' } }) })).key, 'compose+database+env-example+no-seed');
});

test('the command line prints the suggestion and the examples exist', (t) => {
  const repo = repoWith(t, { 'docker-compose.yml': compose({ db: postgres }) });
  const out = cli(repo, 'suggest', '--all');
  assert.match(out.stdout, /^- `one-command-setup`: applies\. `docker-compose\.yml` starts `db`\.$/m);
  const script = readFileSync(fileURLToPath(new URL('../examples/one-command-setup.sh', import.meta.url)), 'utf8');
  assert.match(script, /^#!\/usr\/bin\/env bash/);
});

// The example script, run with stand-ins for docker and npm that only record what they were asked.
function runScript(t, env) {
  const dir = mkdtempSync(join(tmpdir(), 'teralyst-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'bin'));
  copyFileSync(fileURLToPath(new URL('../examples/one-command-setup.sh', import.meta.url)), join(dir, 'scripts/setup'));
  writeFileSync(join(dir, '.env.example'), env);
  writeFileSync(join(dir, 'docker-compose.yml'), '');
  const log = join(dir, 'calls.log');
  for (const tool of ['docker', 'npm', 'node']) {
    writeFileSync(join(dir, 'bin', tool), `#!/bin/sh\necho "${tool} $*" >> ${JSON.stringify(log)}\ncase "$*" in *"ps --format"*) echo "running healthy";; esac\n`);
    chmodSync(join(dir, 'bin', tool), 0o755);
  }
  const result = run(dir, 'bash', ['scripts/setup'], undefined, { PATH: `${join(dir, 'bin')}:${process.env.PATH}` });
  const calls = (() => { try { return readFileSync(log, 'utf8').trim().split('\n'); } catch { return []; } })();
  return { dir, result, calls };
}

test('the example script migrates and seeds a local database, twice, and prints no values', (t) => {
  const { dir, result, calls } = runScript(t, 'DATABASE_URL=postgres://user:hunter2secret@localhost:5432/app\nOTHER=1\n');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls.filter((call) => /^npm/.test(call)), ['npm ci', 'npm run db:migrate', 'npm run db:seed']);
  assert.match(calls.join('\n'), /docker compose -f docker-compose\.yml up -d --wait postgres/);
  assert.doesNotMatch(result.stdout + result.stderr, /hunter2secret/);
  const again = run(dir, 'bash', ['scripts/setup'], undefined, { PATH: `${join(dir, 'bin')}:${process.env.PATH}` });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^Ready\.$/m);
  assert.doesNotMatch(again.stdout, /Created/);
});

test('the example script refuses to migrate or seed a database that is not local', (t) => {
  const { result, calls } = runScript(t, 'DATABASE_URL=postgres://user:hunter2secret@db.prod.example.com:5432/app\n');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DATABASE_URL does not point at a local database/);
  assert.doesNotMatch(result.stdout + result.stderr, /hunter2secret|prod\.example/);
  assert.deepEqual(calls.filter((call) => /db:/.test(call)), []);
});

test('the doctor lists every name the env file lacks in one message, with a fix, and no values', (t) => {
  const { dir, result } = runScript(t, 'DATABASE_URL=postgres://user:hunter2secret@localhost/app\nA_KEY=1\nB_KEY=2\n');
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(join(dir, '.env'), 'DATABASE_URL=postgres://user:hunter2secret@localhost/app\n');
  const doctor = run(dir, 'bash', ['scripts/setup', 'doctor'], undefined, { PATH: `${join(dir, 'bin')}:${process.env.PATH}` });
  assert.equal(doctor.status, 1);
  assert.match(doctor.stdout, /PROBLEM: \.env has no value for: A_KEY B_KEY\s*\n  FIX: add each name to \.env/);
  assert.doesNotMatch(doctor.stdout + doctor.stderr, /hunter2secret/);
});

test('Yarn 1 and later versions get their own install command, and the script is made executable', (t) => {
  const steps = (lock) => {
    const repo = fixture(t);
    git(repo, 'rm', '-q', 'package-lock.json');
    write(repo, 'package.json', JSON.stringify({ name: 'app', private: true, dependencies: { pg: '8' } }));
    write(repo, 'yarn.lock', lock);
    commitAll(repo, 'Yarn');
    return oneCommandSetup.steps(oneCommandSetup.detect(readFacts(repo)).fill)[1];
  };
  assert.match(steps('# yarn lockfile v1\n'), /`yarn install --frozen-lockfile`/);
  assert.match(steps('__metadata:\n  version: 8\n'), /`yarn install --immutable`.*/);
  assert.match(steps('# yarn lockfile v1\n'), /git add --chmod=\+x scripts\/setup/);
});
