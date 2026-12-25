import { posix } from 'node:path';
import { parse } from 'yaml';
import { isBerry } from '../audit.mjs';
import { isOwn } from '../facts.mjs';
import { example } from '../examples.mjs';
import { block, code, indent, shell } from '../markdown.mjs';

const composeFile = /(?:^|\/)(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/;
// A compose file for production, hosting or tests is not how the team runs the app while working on it.
const notForDevelopment = /(?:^|[/._-])(?:prod|production|deploy|deployment|hosting|release|staging|self-?host\w*|swarm|k8s|helm|tests?|testing|e2e|ci)(?=[/._-]|$)|^\.(?:devcontainer|github)\//i;
const datastore = /(?:^|[/:_-])(?:postgres|postgis|pgvector|timescale|mysql|mariadb|mongo|redis|valkey|memcached|clickhouse|elasticsearch|opensearch|rabbitmq|kafka|redpanda|nats|minio|localstack|meilisearch|typesense|cassandra|couchdb|neo4j|influxdb|adminer|pgadmin|phpmyadmin|redisinsight|redis-commander|mongo-express|mailhog|mailpit|mailcatcher|inbucket|cockroach|mssql|keycloak|temporal)/i;
const databasePackage = /^(?:@prisma\/client|prisma|drizzle-orm|pg|postgres|mysql2?|mongoose|mongodb|typeorm|sequelize|knex|kysely|@mikro-orm\/core|ioredis|redis|@clickhouse\/client)$/;
const envExample = /^(?:[^/]+\/){0,2}(?:\.env\.(?:example|sample|template|dist)|env\.example|example\.env)$/;
const envKey = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/gm;
const schemaLibraries = ['zod', '@t3-oss/env-core', '@t3-oss/env-nextjs', 'envalid', 'valibot', 'joi', 'env-var', 'convict', 'class-validator', '@sinclair/typebox'];

const setupScript = /^(?:(?:dev|local)[:-])?(?:setup|bootstrap|dx|init)(?:[:-][\w:-]+)?$/;
const setupTarget = /^(setup|bootstrap|dx|init|up|dev|start|dev-setup|dev_setup)(?:\s[^\n:]*)?:(?!=)/m;
const setupFile = /^(?:(?:(?:bin|script|scripts|tools|dev)\/(?:[\w.-]+\/)?)(?:[\w.-]*[-_.])?(?:setup|bootstrap|dx)(?:[-_.][\w.-]*)?|(?:[\w.-]*[-_.])?(?:setup|bootstrap)(?:[-_.][\w-]*)?\.(?:sh|bash|ps1|rb))$/i;
const notSetup = /test|spec|e2e|jest|vitest|storybook|husky|\.d\.ts$/i;
const lifecycle = ['initializeCommand', 'onCreateCommand', 'updateContentCommand', 'postCreateCommand', 'postStartCommand', 'postAttachCommand'];
const seedFile = /(?:^|\/)seeds?(?:\.[cm]?[jt]s|\.sql|\.rb|\.py)$|(?:^|\/)prisma\/seed\.|(?:^|\/)seeds?\/[^/]+\.(?:[cm]?[jt]s|sql|rb|py)$/;
const toolFiles = ['.nvmrc', '.node-version', '.tool-versions', 'mise.toml', '.python-version', '.ruby-version', '.go-version'];

// Compose files use tags such as !reset, which are not an error.
const quiet = /** @type {const} */ ({ logLevel: 'error' });
const list = (items, most = 4) => `${items.slice(0, most).map((item) => code(item)).join(', ')}${items.length > most ? ` and ${items.length - most} more` : ''}`;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripComments = (text) => text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (part[0] === '"' ? part : '')).replace(/,(\s*[}\]])/g, '$1');

function runner(manager, name, workspace) {
  const script = shell(name);
  const pkg = workspace && shell(workspace);
  if (!pkg) return `${manager} run ${script}`;
  return { pnpm: `pnpm --filter ${pkg} run ${script}`, yarn: `yarn workspace ${pkg} run ${script}`, bun: `bun run --filter ${pkg} ${script}` }[manager] ?? `npm run ${script} -w ${pkg}`;
}

// What a repository already has that starts the app, as { what, ci } where ci finds it in a workflow.
function findExisting({ files, texts, scripts }) {
  const found = [];
  for (const name of Object.keys(scripts).filter((script) => setupScript.test(script))) {
    found.push({ what: `the script ${code(name)} in package.json`, ci: new RegExp(`\\b(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:-\\S+\\s+)*${escape(name)}(?![\\w:-])`) });
  }
  for (const path of files.filter((file) => /^(?:GNU|[Mm])akefile$|^(?:[Jj]ustfile|\.justfile)$/.test(file))) {
    const name = setupTarget.exec(texts.get(path))?.[1];
    if (name) found.push({ what: `the ${code(name)} target in ${code(path)}`, ci: new RegExp(`\\b(?:make|just)\\s+(?:\\S+\\s+)*${escape(name)}\\b`) });
  }
  for (const path of files.filter((file) => /^Taskfile\.ya?ml$/.test(file))) {
    const name = Object.keys(parse(texts.get(path), quiet)?.tasks ?? {}).find((task) => setupTarget.test(`${task}:`));
    if (name) found.push({ what: `the ${code(name)} task in ${code(path)}`, ci: new RegExp(`\\btask\\s+(?:\\S+\\s+)*${escape(name)}\\b`) });
  }
  for (const path of files.filter((file) => setupFile.test(file) && !notSetup.test(posix.basename(file)) && isOwn(file))) {
    found.push({ what: code(path), ci: new RegExp(escape(path)) });
  }
  if (files.includes('.cursor/environment.json')) found.push({ what: code('.cursor/environment.json') });
  return found;
}

export default {
  name: 'one-command-setup',
  title: 'Start the app with one command',
  cost: 'One to two days. It rots without a weekly run in CI.',
  after: [],

  detect(facts) {
    const { files, readAll } = facts.source;
    const blind = { trigger: [], setup: [] };
    const hasPackage = files.includes('package.json');
    let scripts = {};
    let packages = [];
    if (hasPackage) {
      const manifest = facts.manifest;
      const loaded = manifest.missing ? manifest : facts.packages;
      if (loaded.missing) {
        blind.trigger.push(loaded.missing);
        blind.setup.push(loaded.missing);
      } else {
        ({ scripts } = manifest);
        packages = loaded;
      }
    }
    for (const { dir, manifest } of packages) if (manifest.missing) blind.trigger.push(`${code(`${dir}/package.json`)} could not be parsed`);

    const developmentComposes = files.filter((path) => composeFile.test(path) && isOwn(path) && !notForDevelopment.test(path));
    const devcontainers = files.filter((path) => /^\.devcontainer(?:\.json$|\/(?:[^/]+\/)?devcontainer\.json$)/.test(path));
    const envFiles = files.filter((path) => envExample.test(path) && isOwn(path));
    const texts = readAll([...developmentComposes, ...devcontainers, ...envFiles, ...files.filter((path) => /^(?:GNU|[Mm])akefile$|^(?:[Jj]ustfile|\.justfile|Taskfile\.ya?ml)$|^\.claude\/settings\.json$|^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))]);

    // Services alone start the app's neighbours. With the app built here, the file starts everything. With the app's published image, it only hosts it.
    const appName = String(facts.manifest.name ?? '').replace(/^@[^/]+\//, '');
    const composes = [];
    const apps = [];
    for (const file of developmentComposes) {
      try {
        const services = Object.entries(parse(texts.get(file), quiet)?.services ?? {}).map(([name, service]) => ({ name, image: String(service?.image ?? ''), build: Boolean(service?.build), healthcheck: Boolean(service?.healthcheck) }));
        if (!services.some(({ image }) => datastore.test(image))) continue;
        if (services.some(({ build }) => build)) apps.push({ file, services });
        else if (!services.some(({ image }) => appName.length > 2 && image.includes(appName))) composes.push({ file, services });
      } catch {
        blind.trigger.push(`${code(file)} could not be parsed`);
      }
    }
    const env = envFiles.map((file) => ({ file, keys: [...texts.get(file).matchAll(envKey)].map(([, name]) => name) })).sort((a, b) => b.keys.length - a.keys.length)[0];
    const databases = packages.filter(({ manifest }) => manifest.private || !['main', 'module', 'exports', 'bin', 'types'].some((field) => manifest[field]))
      .map(({ dir, manifest }) => ({ dir, names: Object.keys(manifest.dependencies ?? {}).filter((name) => databasePackage.test(name)) })).filter(({ names }) => names.length);

    const evidence = [
      (composes.length || apps.length) && { kind: 'compose', sentence: `${list((composes.length ? composes : apps).map(({ file }) => file))} starts ${list([...new Set((composes.length ? composes : apps).flatMap(({ services }) => services.filter(({ image }) => datastore.test(image)).map(({ name }) => name)))])}.` },
      databases.length && { kind: 'database', sentence: `A database package is a dependency of the app: ${list([...new Set(databases.flatMap(({ names }) => names))])} in ${list(databases.map(({ dir }) => (dir === '.' ? 'package.json' : `${dir}/package.json`)))}.` },
      env?.keys.length >= 10 && { kind: 'env-example', sentence: `${code(env.file)} lists ${env.keys.length} variables.` },
    ].filter(Boolean);
    if (!evidence.length) {
      return blind.trigger.length ? { unknown: `${blind.trigger[0]}, so it is not known whether the app needs services` }
        : { applies: false, because: 'no compose file for development, no database package in an app, and no env example with 10 or more variables' };
    }

    const existing = findExisting({ files, texts, scripts });
    for (const path of devcontainers) {
      try {
        const config = JSON.parse(stripComments(texts.get(path)));
        if (config.dockerComposeFile || lifecycle.some((name) => config[name])) existing.push({ what: `${code(path)}, which installs or starts things`, ci: /devcontainers\/ci|devcontainer\s+(?:up|build)/ });
      } catch {
        blind.setup.push(`${code(path)} could not be parsed`);
      }
    }
    if (files.includes('.claude/settings.json')) {
      try {
        if (JSON.parse(texts.get('.claude/settings.json')).hooks?.SessionStart?.length) existing.push({ what: `a Claude ${code('SessionStart')} hook in ${code('.claude/settings.json')}` });
      } catch {
        blind.setup.push('.claude/settings.json could not be parsed');
      }
    }
    if (!composes.length) for (const { file } of apps) existing.push({ what: `${code(file)}, which builds the app and starts it with its services`, ci: new RegExp(escape(file)) });
    if (existing.length) {
      const workflows = files.filter((path) => path.startsWith('.github/workflows/')).map((path) => texts.get(path) ?? '');
      const ran = existing.filter(({ ci }) => ci && workflows.some((text) => ci.test(text)));
      return { applies: false, because: `it already has ${existing.slice(0, 3).map(({ what }) => what).join(', ')}${existing.length > 3 ? ` and ${existing.length - 3} more` : ''}; ${ran.length ? 'a workflow runs it' : 'no workflow was seen running it, and that is left alone here'}` };
    }
    if (blind.setup.length) return { unknown: `${blind.setup[0]}, so it is not known whether a setup already exists` };

    const manager = hasPackage && !facts.manager.missing ? facts.manager : undefined;
    const scriptsOf = (pattern) => packages.flatMap(({ dir, manifest }) => Object.keys(manifest.scripts ?? {}).filter((name) => pattern.test(name)).map((name) => ({ name, dir, run: manager && runner(manager, name, dir === '.' ? undefined : manifest.name ?? dir) })));
    const migrate = scriptsOf(/migrat|^db:push$|^prisma:deploy$|^db:deploy$/).sort((a, b) => Number(/deploy/.test(b.name)) - Number(/deploy/.test(a.name)));
    const seed = scriptsOf(/seed/).filter(({ name }) => !/clear|reset|test/.test(name));
    const seedFiles = files.filter((path) => seedFile.test(path) && isOwn(path) && !/(?:^|\/)(?:tests?|__tests__|e2e|fixtures?)\//.test(path));
    const dependencies = new Set(packages.flatMap(({ manifest }) => Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })));
    const seeded = seed.length || seedFiles.length;
    const why = [...evidence.map(({ sentence }) => sentence), 'Nothing starts the app from a fresh clone: no setup, bootstrap or dx script, no setup or up target in a Makefile or justfile, no devcontainer that installs or starts things, no Cursor environment, and no Claude SessionStart hook.',
      ...(seeded ? [] : ['No seed script was found, so a fresh database is empty.'])];
    const fill = {
      manager, composes, migrate, seed, seedFiles, databases: [...new Set(databases.flatMap(({ names }) => names))],
      env: env && { file: env.file, count: env.keys.length, database: env.keys.find((name) => /^(?:DATABASE|DB|POSTGRES|MYSQL|MONGO)\w*URL$/.test(name)) ?? env.keys[0] },
      schema: schemaLibraries.find((name) => dependencies.has(name)), devScript: ['dev', 'start'].find((name) => scripts[name]),
      versions: [...Object.entries(packages[0]?.manifest.engines ?? {}).map(([tool, range]) => `${tool} ${range}`), packages[0]?.manifest.packageManager?.split('+')[0], ...toolFiles.filter((path) => files.includes(path))].filter(Boolean),
      docs: files.filter((path) => /^(?:README|CONTRIBUTING)(?:\.\w+)?$/i.test(path)).sort().reverse(),
      berry: isBerry(facts.source),
      devcontainer: devcontainers[0], claude: files.includes('.claude/settings.json'),
      checkout: files.filter((path) => path.startsWith('.github/workflows/')).map((path) => texts.get(path)).join('\n').match(/actions\/checkout@[\w.-]+/)?.[0] ?? 'actions/checkout@v7',
    };
    return { applies: true, why, key: `${evidence.map(({ kind }) => kind).join('+')}${seeded ? '' : '+no-seed'}`, fill };
  },

  steps({ manager, composes, migrate, seed, seedFiles, databases, env, schema, devScript, versions, docs, devcontainer, claude, checkout, berry }) {
    const start = devScript && (manager ? runner(manager, devScript) : devScript);
    const commands = (items) => items.map(({ name, dir, run }) => run ?? `${name} in ${dir}`);
    const [compose] = composes;
    const services = compose?.services.filter(({ image }) => datastore.test(image)) ?? [];
    const noHealthcheck = services.filter(({ healthcheck }) => !healthcheck).map(({ name }) => name);
    const install = { npm: 'npm ci', yarn: `yarn install ${berry ? '--immutable' : '--frozen-lockfile'}` }[manager] ?? `${manager ?? 'the package manager'} install --frozen-lockfile`;
    const workflow = `name: Fresh setup
on:
  schedule:
    - cron: '17 4 * * 1'
  workflow_dispatch:
permissions:
  contents: read
jobs:
  setup:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: ${checkout}
      # Install the tool versions the way this repository's other workflows do.
      - run: scripts/setup
      - run: scripts/setup   # a second run must pass too
      - name: Load a page
        run: |
          ${start ?? '# the command that starts the app'} > app.log 2>&1 &
          # Use the real port and a page that needs the database.
          curl --fail --silent --show-error --retry 60 --retry-delay 5 --retry-all-errors --output /dev/null http://localhost:3000/
      - if: failure()
        run: tail -n 50 app.log`;
    const hook = '{ "hooks": { "SessionStart": [{ "matcher": "startup", "hooks": [{ "type": "command", "command": "\\"$CLAUDE_PROJECT_DIR\\"/scripts/setup doctor >/dev/null 2>&1 || \\"$CLAUDE_PROJECT_DIR\\"/scripts/setup >/dev/null 2>&1" }] }] } }';
    return [
      `Start from a fresh clone in an empty folder, with only the tools the documentation names, and follow ${docs.length ? list(docs) : 'the documentation'} exactly. Write down every place you get stuck, every command that needed a guess and every manual step. These notes become the script, and what the documentation lacks goes in the pull request.${versions.length ? ` Versions the repository states: ${list(versions, 5)}.` : ''}`,
      `Write ${code('scripts/setup')} from a copy of ${example('one-command-setup.sh')} and fill in the lines marked EDIT. Make it executable and commit that, or every call below fails: ${code('chmod +x scripts/setup && git add --chmod=+x scripts/setup')}. It checks the tools, copies ${env ? code(env.file) : 'an env example'} to ${code('.env')} when there is no ${code('.env')}, installs with ${code(install)}, ${compose ? `starts ${list(services.map(({ name }) => name))} with ${code(`docker compose -f ${shell(compose.file)} up -d --wait`)}` : `starts the database. No compose file starts one for development, so write ${code('docker-compose.dev.yml')} with the services the app needs (it uses ${list(databases)})`}, ${migrate.length ? `migrates with ${list(commands(migrate), 3)} (use one that never asks a question)` : 'migrates (no migrate script was found, so use the command of the database package)'}, and seeds. Install first and check the environment straight after, because later commands need the variables. Run it twice: the second run must end the same way, with no duplicate rows and no error.${noHealthcheck.length ? ` ${list(noHealthcheck)} ${noHealthcheck.length === 1 ? 'has' : 'have'} no healthcheck in ${code(compose.file)}: add one, because ${code('--wait')} only waits for such a service to be running.` : ''}${env ? '' : ' No env example exists, so write one with every variable the app reads and a value that works on a local database.'} Use no real secrets or customer data: every value in the env example must work as it is.`,
      `Make the app check its environment and list every missing name in one message, never a value. Search for a check the app already has and extend it, so there is only one. ${schema ? `Otherwise write it with ${code(schema)}, which is already installed` : 'Otherwise write it by hand, because no schema library is installed'}${env ? `, and cover the ${env.count} variables in ${code(env.file)}` : ''}. Call it from ${code('check_app_env')} in the script, and before the app starts. A variable the app needs but the env example lacks must fail here.`,
      `${seed.length || seedFiles.length ? `Seeds exist: ${list([...commands(seed), ...seedFiles], 4)}. Split them by scenario` : 'No seed script was found. Write one by scenario'}: an empty account, a normal account, a large account, and one login per role the app has. The seed refuses to run unless the database host is ${code('localhost')}, ${code('127.0.0.1')}, ${code('[::1]')} or a compose service (the example script checks this before it migrates or seeds), uses invented names and addresses only, and is safe to run twice: run it twice and check that the row counts do not grow.`,
      `Add ${code('scripts/setup doctor')} (the example has it). It checks that each tool is installed (add the versions this repository states), that ${code('.env')} has every name the env example has, and that each service is healthy, and prints the exact fix for each failure.`,
      `Point the other entry points at the same script. ${devcontainer ? `${code(devcontainer)} exists but installs and starts nothing: add ${code('"postCreateCommand": "scripts/setup"')}.` : `If the team uses dev containers, create ${code('.devcontainer/devcontainer.json')} with an image and ${code('"postCreateCommand": "scripts/setup"')}.`} Create ${code('.cursor/environment.json')} with ${code('{ "install": "scripts/setup" }')}. ${claude ? `Add to ${code('.claude/settings.json')}` : `Create ${code('.claude/settings.json')} with`} a hook that runs the script when a session starts. It runs the quick doctor first and the full setup only when the doctor finds a problem, because the session waits for it. The output is dropped, because Claude would read all of it. Run ${code('scripts/setup doctor')} to see what failed:\n${indent(block(hook, 'json'))}`,
      `Run it every week on a clean runner, ending with a page load${start ? ` (${code(start)} starts the app)` : ''}. Put it in ${code('.github/workflows/fresh-setup.yml')}:\n${indent(block(workflow, 'yaml'))}`,
    ];
  },

  proof({ env }) {
    return `Run ${code('scripts/setup')} twice from a fresh clone: the second run changes nothing. Merge ${code('fresh-setup.yml')} to the default branch first, because GitHub only starts a workflow by hand when it is there. Then, on a branch, remove ${env ? `${code(env.database)} from ${code(env.file)}` : 'one required variable from the env example'} and push it. Run ${code('gh workflow run fresh-setup.yml --ref <branch>')} and wait for it. Expected: the job is red and its log names ${env ? code(env.database) : 'the variable'} and shows no values. Delete the branch afterwards.`;
  },

  undo({ composes }) {
    return `Delete ${code('scripts/setup')}, ${code('.github/workflows/fresh-setup.yml')} and the lines in the devcontainer, Cursor and Claude settings that call the script. Stop the local services with ${code(`docker compose ${composes[0] ? `-f ${shell(composes[0].file)} ` : ''}down`)}. Data in named volumes stays, and ${code('-v')} erases it.`;
  },
};
