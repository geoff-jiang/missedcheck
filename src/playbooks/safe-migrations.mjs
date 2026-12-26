import { posix } from 'node:path';
import { isBerry } from '../audit.mjs';
import { isOwn } from '../facts.mjs';
import { example } from '../examples.mjs';
import { block, code, indent, shell } from '../markdown.mjs';

const LATEST = 40;
const byName = new Intl.Collator('en', { numeric: true }).compare;

// Words are keywords or unquoted names, `q` is a quoted name, `p` punctuation. Comments, strings and
// dollar-quoted bodies are dropped. `foreign` marks MySQL, SQLite or ClickHouse syntax, `broken` a string or comment that never ends.
const lexeme = /\s+|--[^\n]*|\/\*|['"`]|\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|[\s\S]/y;

function tokenize(text) {
  const statements = [[]];
  let foreign = false;
  let broken = false;
  const last = () => statements.at(-1);
  const closeAt = (close, from, escapes) => {
    for (let j = from; j < text.length; j++) {
      if (escapes && text[j] === '\\') j++;
      else if (text.startsWith(close + close, j) && close.length === 1) j++;
      else if (text.startsWith(close, j)) return j + close.length;
    }
    broken = true;
    return text.length;
  };
  for (lexeme.lastIndex = 0; lexeme.lastIndex < text.length;) {
    const [piece] = lexeme.exec(text);
    const end = lexeme.lastIndex;
    if (/^\s/.test(piece) || piece.startsWith('--')) continue;
    if (piece === '/*') {
      let depth = 1;
      let j = end;
      for (; j < text.length && depth; j++) {
        if (text.startsWith('/*', j)) { depth++; j++; } else if (text.startsWith('*/', j)) { depth--; j++; }
      }
      broken ||= depth > 0;
      lexeme.lastIndex = j;
    } else if (piece === "'") {
      const escapes = text[end - 2]?.toLowerCase() === 'e' && !/[\w$]/.test(text[end - 3] ?? '');
      lexeme.lastIndex = closeAt("'", end, escapes);
      last().push({ k: 's' });
    } else if (piece === '"' || piece === '`') {
      foreign ||= piece === '`';
      lexeme.lastIndex = closeAt(piece, end);
      last().push({ k: 'q', v: text.slice(end, lexeme.lastIndex - 1).replaceAll(piece + piece, piece) });
    } else if (piece.length > 1 && piece.startsWith('$')) {
      lexeme.lastIndex = text.indexOf(piece, end) < 0 ? (broken = true, text.length) : text.indexOf(piece, end) + piece.length;
      last().push({ k: 's' });
    } else if (/^[A-Za-z_\u0080-\uffff]/.test(piece)) {
      const v = piece.toLowerCase();
      foreign ||= /^(?:auto_?increment|pragma|\w*mergetree)$/.test(v);
      last().push({ k: 'w', v });
    } else if (piece === ';') {
      statements.push([]);
    } else {
      foreign ||= piece === '=' && last().at(-1)?.v === 'engine';
      last().push({ k: 'p', v: piece });
    }
  }
  return { statements: statements.filter((tokens) => tokens.length), foreign, broken };
}

const is = (token, word) => token?.k === 'w' && token.v === word;
const isPunct = (token, mark) => token?.k === 'p' && token.v === mark;
const startsWith = (tokens, at, ...words) => words.every((word, index) => is(tokens[at + index], word));
const skip = (tokens, at, ...words) => (startsWith(tokens, at, ...words) ? at + words.length : at);

// `a.b.c` from position `at`. The default schema `public` is left out, so the same table has one name.
function nameAt(tokens, at) {
  const parts = [];
  let i = at;
  while (tokens[i]?.k === 'w' || tokens[i]?.k === 'q') {
    parts.push(tokens[i++].v);
    if (!(isPunct(tokens[i], '.') && ['w', 'q'].includes(tokens[i + 1]?.k))) break;
    i++;
  }
  return { name: (parts.length > 1 && parts[0] === 'public' ? parts.slice(1) : parts).join('.'), next: i };
}

function madeBy(tokens) {
  let i = 1;
  while (['global', 'local', 'temp', 'temporary', 'unlogged', 'materialized'].some((word) => is(tokens[i], word))) i++;
  return is(tokens[0], 'create') && (is(tokens[i], 'table') || is(tokens[i], 'view')) ? nameAt(tokens, skip(tokens, i + 1, 'if', 'not', 'exists')).name : undefined;
}

// Splits at commas outside brackets: one `ALTER TABLE` can hold several changes.
function changesFrom(tokens, at) {
  const changes = [[]];
  let depth = 0;
  for (const token of tokens.slice(at)) {
    depth += Number(isPunct(token, '(')) - Number(isPunct(token, ')'));
    if (isPunct(token, ',') && !depth) changes.push([]);
    else changes.at(-1).push(token);
  }
  return changes;
}

function kindOfChange(change) {
  const [verb, second] = change;
  if (is(verb, 'drop')) return is(second, 'constraint') ? undefined : 'drop-column';
  if (is(verb, 'rename')) return is(second, 'to') || is(second, 'constraint') ? undefined : 'rename-column';
  if (!is(verb, 'alter')) return undefined;
  const after = nameAt(change, skip(change, 1, 'column')).next;
  return startsWith(change, after, 'type') || startsWith(change, after, 'set', 'data', 'type') ? 'retype-column' : undefined;
}

// dbmate, goose and sql-migrate keep the way back in the same file, after such a line. It runs only when someone rolls back.
const rollback = /^--\s*(?:migrate:down|\+goose Down|\+migrate Down)\b[^]*/im;

// A table made in the same file is empty, so it has nothing to lock or lose. Everything else is { kind, table }.
export function risksIn(sql) {
  const { statements, foreign, broken } = tokenize(sql.replace(rollback, ''));
  const made = new Set(statements.map(madeBy).filter(Boolean));
  const found = [];
  for (const tokens of statements) {
    if (is(tokens[0], 'create')) {
      const index = skip(tokens, 1, 'unique');
      if (!is(tokens[index], 'index') || is(tokens[index + 1], 'concurrently')) continue;
      let i = skip(tokens, index + 1, 'if', 'not', 'exists');
      if (!is(tokens[i], 'on')) i = nameAt(tokens, i).next;
      if (is(tokens[i], 'on')) found.push({ kind: 'index', table: nameAt(tokens, skip(tokens, i + 1, 'only')).name });
    } else if (startsWith(tokens, 0, 'alter', 'table')) {
      const { name, next } = nameAt(tokens, skip(tokens, skip(tokens, 2, 'if', 'exists'), 'only'));
      for (const change of changesFrom(tokens, next)) {
        const kind = kindOfChange(change);
        if (kind) found.push({ kind, table: name });
      }
    }
  }
  return { found: found.filter(({ table }) => !made.has(table)), foreign, broken };
}

const doing = {
  index: (table) => `adds an index to ${code(table)} without CONCURRENTLY`,
  'drop-column': (table) => `drops a column of ${code(table)}`,
  'rename-column': (table) => `renames a column of ${code(table)}`,
  'retype-column': (table) => `changes the type of a column of ${code(table)}`,
};

// A migration is a file or, for tools that give each one a folder, the folder's file. These two are the unit.
const migrationDir = /^(?:[a-z]+[-_])*(?:migrations?|migrate)$|^drizzle$/i;
const downFile = /(?:^|[/._-])down\.sql$/i;
const notMigration = /(?:^|[._-])down\.sql$|^(?:latest|schema|structure|seed|dump|baseline)[\w.-]*\.sql$/i;
const dialects = {
  postgres: /(?:^|[-_.])(?:postgres(?:ql)?|pgsql|pg)(?:$|[-_.])/i,
  other: /(?:^|[-_.])(?:clickhouse|mysql|mariadb|sqlite3?|mssql|sqlserver|oracle|cockroach(?:db)?|tidb)(?:$|[-_.])/i,
};
const dialectDir = /^(?:postgres(?:ql)?|pgsql|pg|mysql|mariadb|sqlite3?|clickhouse|mssql|sqlserver|oracle|cockroach(?:db)?|tidb)$/i;
const drivers = {
  postgres: ['pg', 'postgres', 'pg-promise', '@neondatabase/serverless', '@vercel/postgres', '@electric-sql/pglite'],
  other: ['mysql', 'mysql2', 'mariadb', 'better-sqlite3', 'sqlite3', 'sqlite', '@libsql/client', '@clickhouse/client', 'mssql', 'tedious', 'oracledb'],
};

// The folder that holds one database's migrations, with the dialect folder under it when there is one (store/migration/sqlite).
function rootOf(path) {
  const dirs = posix.dirname(path).split('/');
  const at = dirs.findLastIndex((dir) => migrationDir.test(dir));
  if (at < 0) return undefined;
  return dirs.slice(0, at + 1 + Number(dialectDir.test(dirs[at + 1] ?? ''))).join('/');
}

function migrationFolders(files) {
  const roots = new Map();
  for (const path of files) {
    if (!path.endsWith('.sql') || !isOwn(path) || notMigration.test(posix.basename(path))) continue;
    const root = rootOf(path);
    if (root !== undefined) roots.set(root, [...(roots.get(root) ?? []), path]);
  }
  return roots;
}

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const manifestsOf = (source) => {
  const paths = source.files.filter((path) => /(?:^|\/)package\.json$/.test(path) && isOwn(path));
  const texts = source.readAll(paths);
  return new Map(paths.map((path) => [posix.dirname(path), parseJson(texts.get(path)) ?? {}]));
};

const dependenciesOf = (manifest) => ({ ...manifest.peerDependencies, ...manifest.optionalDependencies, ...manifest.devDependencies, ...manifest.dependencies });

// The nearest package.json that names a database driver decides. Both kinds in one is not decided.
function engineByDriver(dir, manifests) {
  for (let at = dir; ; at = posix.dirname(at)) {
    const dependencies = dependenciesOf(manifests.get(at) ?? {});
    const has = Object.fromEntries(Object.entries(drivers).map(([engine, names]) => [engine, names.some((name) => name in dependencies)]));
    if (has.postgres !== has.other) return has.postgres ? 'postgres' : 'other';
    if (has.postgres) return undefined;
    if (at === '.') return undefined;
  }
}

const engineNames = new Map([['postgresql', 'postgres'], ['pg', 'postgres'], ['postgres', 'postgres']]);

// What the folder's own files say is more than its name does: Prisma's lock file and Drizzle's journal.
function describeRoot(root, paths, source) {
  const at = (file) => `${root}/${file}`;
  const lock = source.files.includes(at('migration_lock.toml')) ? /^\s*provider\s*=\s*"([^"]*)"/m.exec(source.read(at('migration_lock.toml')))?.[1] : undefined;
  const journal = source.files.includes(at('meta/_journal.json')) ? parseJson(source.read(at('meta/_journal.json'))) : undefined;
  const tags = Array.isArray(journal?.entries) ? journal.entries.map(({ tag }) => at(`${tag}.sql`)).filter((path) => paths.includes(path)) : [];
  const declared = lock ?? journal?.dialect;
  return {
    tool: lock !== undefined ? 'prisma' : journal ? 'drizzle' : undefined,
    declared: declared === undefined ? undefined : engineNames.get(declared) ?? 'other',
    ordered: tags.length ? tags : paths.map((path) => path.slice(root.length + 1)).sort(lock === undefined ? byName : (a, b) => (a < b ? -1 : Number(a > b))).map((path) => at(path)),
  };
}

// An existing guard, anywhere a team could keep one: a config file, a dependency, a script, a workflow or a script file.
const guardTool = /\bsquawk\b|squawk-cli|ariga\/atlas|\batlas\s+migrate\s+lint|\beugene\s+lint/i;
const guardName = /migrat\w*(?:[-: .][-:_ .]*)?(?:guard(?!rail)|lint|safe)|(?:guard(?!rail)|lint|safe)\w*(?:[-: .][-:_ .]*)?migrat/i;
const guardFile = /(?:^|\/)(?:\.?squawk\.toml|atlas\.hcl|atlas\.sum)$/;
const scriptFile = /(?<!\.test|\.spec|_test)\.(?:mjs|cjs|js|ts|sh|py|rb|go|ya?ml)$/;

function findGuard(source, manifests, workflows) {
  const file = source.files.find((path) => isOwn(path) && (guardFile.test(path) || (scriptFile.test(path) && guardName.test(posix.basename(path)))));
  if (file) return file;
  for (const [dir, manifest] of manifests) {
    const where = dir === '.' ? 'package.json' : `${dir}/package.json`;
    if (Object.keys(dependenciesOf(manifest)).some((name) => guardTool.test(name))) return where;
    const script = Object.entries(manifest.scripts ?? {}).find(([name, value]) => guardTool.test(value) || guardName.test(name) || guardName.test(value));
    if (script) return `${where} script ${script[0]}`;
  }
  const raw = source.readAll(workflows.map(({ path }) => path));
  const workflow = workflows.find(({ path, jobs }) => guardTool.test(raw.get(path) ?? '') || jobs.some(({ commands }) => commands.some((command) => guardName.test(command))));
  return workflow?.path;
}

const composeFile = /(?:^|\/)(?:docker-)?compose[\w.-]*\.ya?ml$/;
const postgresImage = /image:\s*["']?[\w./-]*(?:postgres|postgis|pgvector)[\w./-]*:(?:pg)?(\d+)/g;

// Postgres versions that the repository's own CI and compose files run. Production can differ, so these are hints.
function versionsIn(source, workflows) {
  const paths = [...workflows.map(({ path }) => path), ...source.files.filter((path) => composeFile.test(path) && isOwn(path))];
  const texts = source.readAll(paths);
  return [...texts].flatMap(([file, text]) => [...text.matchAll(postgresImage)].map(([, major]) => ({ major, file })))
    .filter((found, at, all) => all.findIndex(({ major }) => major === found.major) === at);
}

// npm also has a package named squawk that is something else, so nothing is downloaded: without the install step the job fails.
const runners = { npm: 'npx --no-install squawk', pnpm: 'pnpm exec squawk', yarn: 'yarn squawk', bun: 'bunx --no-install squawk' };
const installs = { npm: 'npm install --save-dev squawk-cli', pnpm: 'pnpm add --save-dev squawk-cli', yarn: 'yarn add --dev squawk-cli', bun: 'bun add --dev squawk-cli' };

// Without the exclusions Squawk reports the safe form too: CREATE INDEX CONCURRENTLY alone in its file, or a plain ADD COLUMN.
const squawkConfig = (tool, version) => [
  `pg_version = "${version}"`,
  // Squawk only treats a table made in the same file as new when it assumes a transaction around the file. Prisma's output has none, so without this every index on a new table is reported.
  ...(tool === 'knex' || tool === 'drizzle' || tool === 'prisma' ? ['assume_in_transaction = true'] : []),
  'excluded_rules = [', ...['prefer-robust-stmts', 'prefer-bigint-over-int', 'prefer-timestamp-tz', 'require-lock-timeout', 'require-statement-timeout', 'require-enum-value-ordering'].map((rule) => `  "${rule}",`), ']',
].join('\n');

const prismaDiff = ({ major, schema = '<schema.prisma>', root }) => (major >= 7
  ? `prisma migrate diff --from-migrations ${shell(root)} --to-schema ${schema} --exit-code`
  : `prisma migrate diff --from-migrations ${shell(root)} --to-schema-datamodel ${schema} --shadow-database-url "$SHADOW_DATABASE_URL" --exit-code`);

const concurrently = {
  prisma: 'Prisma 6.19.3 runs a file with one statement outside a transaction, so it works there. A file with two or more statements runs as one transaction and fails, even next to `SET lock_timeout`, and Prisma then refuses later migrations (P3009) until `prisma migrate resolve --rolled-back <name>`. Newer Prisma may accept more, but alone is safe in every version.',
  drizzle: 'drizzle-orm 0.45.4 runs all pending migrations in one transaction, so the statement fails and rolls back the whole batch. Ask the person before choosing: build the index by hand with `psql` before the deploy, and keep `CREATE INDEX IF NOT EXISTS` in the migration so it does nothing where the index exists.',
  knex: 'Knex 3.3.0 wraps each migration in a transaction, so the statement fails. Put `exports.config = { transaction: false };` in that migration file, which works.',
  other: 'Most runners wrap each file in a transaction. `psql -f` runs each statement on its own, but `psql --single-transaction` fails. Find the "no transaction" switch for a file in this tool\'s documentation.',
};

const label = (tool) => (tool === 'other' ? 'this migration tool' : { prisma: 'Prisma', drizzle: 'Drizzle', knex: 'Knex' }[tool]);

export default {
  name: 'safe-migrations',
  title: 'Catch migrations that lock or lose data',
  cost: 'Two hours. False alarms on tiny tables. It does not test the data.',
  after: [],

  detect(facts) {
    const { source, workflows } = facts;
    const folders = migrationFolders(source.files);
    if (!folders.size) return { applies: false, because: 'no folder of SQL migrations was found' };
    if (workflows.missing) return { unknown: `the workflows could not be read: ${workflows.missing}` };

    const manifests = manifestsOf(source);
    const looked = [...folders].map(([root, paths]) => {
      const { tool, declared, ordered } = describeRoot(root, paths, source);
      const named = ['postgres', 'other'].find((engine) => root.split('/').some((dir) => dialects[engine].test(dir)));
      const latest = ordered.slice(-LATEST);
      const texts = declared === 'other' || named === 'other' ? new Map() : source.readAll(latest);
      const scanned = latest.map((file) => ({ file, ...(texts.has(file) ? risksIn(texts.get(file)) : { found: [], unread: true }) }));
      const engine = declared ?? named ?? (scanned.some(({ foreign }) => foreign) ? 'other' : engineByDriver(root, manifests));
      const unread = engine === 'other' ? [] : scanned.filter(({ unread: missing, broken }) => missing || broken).map(({ file }) => file);
      return { root, tool: tool ?? (dependenciesOf(manifests.get(root) ?? manifests.get('.') ?? {}).knex ? 'knex' : 'other'), engine, scanned, unread };
    });
    const postgres = looked.filter(({ engine }) => engine === 'postgres');
    const undecided = looked.filter(({ engine }) => engine === undefined);
    const risky = (list) => list.filter(({ scanned }) => scanned.some(({ found }) => found.length));
    if (!postgres.length && !risky(undecided).length) {
      return undecided.length ? { unknown: `${code(undecided[0].root)} has no sign of which database it is for` }
        : { applies: false, because: 'the SQL migrations are for MySQL, SQLite or ClickHouse, which Squawk cannot read' };
    }

    const guard = findGuard(source, manifests, workflows);
    if (guard) return { applies: false, because: `${code(guard)} already guards migrations` };
    const hits = risky(postgres);
    if (!hits.length) {
      const unread = postgres.flatMap(({ unread: files }) => files);
      if (unread.length) return { unknown: `${code(unread[0])} could not be read as SQL, so it is not known whether it is risky` };
      if (risky(undecided).length) return { unknown: `${code(risky(undecided)[0].root)} has risky migrations and no sign of which database it is for` };
      return { applies: false, because: `none of the latest ${LATEST} migrations adds an index without CONCURRENTLY to an existing table, or drops, renames or retypes a column` };
    }

    const unparsed = workflows.find(({ missing }) => missing);
    if (unparsed) return { unknown: `${unparsed.missing}, so it is not known whether a workflow already guards migrations` };

    const kinds = [...new Set(hits.flatMap(({ scanned }) => scanned.flatMap(({ found }) => found.map(({ kind }) => kind))))].sort();
    const why = hits.map(({ root, scanned }) => {
      const flagged = scanned.filter(({ found }) => found.length);
      const newest = flagged.slice(-3).reverse().map(({ file, found }) => `${code(file.slice(root.length + 1))} ${doing[found[0].kind](found[0].table)}`);
      return `${flagged.length} of the latest ${scanned.length} migrations in ${code(root)} add an index without CONCURRENTLY to an existing table, or drop, rename or retype a column. Newest: ${newest.join('; ')}.`;
    });
    why.push('No Squawk, Atlas or migration guard was found. These statements run fine on an empty test database, so nothing tells an agent they are dangerous.');

    const tool = hits[0].tool;
    const main = hits[0];
    const proofTable = main.scanned.flatMap(({ found }) => found).find(({ kind }) => kind === 'index')?.table ?? main.scanned.flatMap(({ found }) => found)[0].table;
    const dependencies = Object.assign({}, ...[...manifests.values()].map(dependenciesOf));
    const schemaDir = posix.dirname(main.root);
    const prismaSchema = [`${schemaDir}/schema.prisma`, `${schemaDir}/schema`].find((path) => source.files.some((file) => file === path || file.startsWith(`${path}/`)));
    const pullRequestWorkflow = workflows.find(({ onPullRequest, jobs }) => onPullRequest && jobs.some(({ commands }) => commands.length));
    const fill = {
      tool, tools: [...new Set(postgres.map((entry) => entry.tool))], dirs: postgres.map(({ root }) => root), proofTable,
      rollbacks: [...source.readAll(postgres.flatMap(({ scanned }) => scanned.map(({ file }) => file))).values()].some((text) => rollback.test(text)),
      downs: source.files.some((path) => downFile.test(path) && postgres.some(({ root }) => path.startsWith(`${root}/`))),
      manager: facts.manifest.missing ? undefined : facts.manager, // Yarn 1 needs -W at the root of a workspace, and later versions do not know it.
      workspace: source.files.includes('pnpm-workspace.yaml') || Boolean(facts.manifest.workspaces && facts.manager === 'yarn' && !isBerry(source)),
      versions: versionsIn(source, workflows), workflow: pullRequestWorkflow?.path,
      prisma: tool === 'prisma' ? { major: Number.parseInt(/\d+/.exec(dependencies.prisma ?? '')?.[0] ?? '', 10) || undefined, schema: prismaSchema, root: main.root } : undefined,
      instructions: ['AGENTS.md', 'CLAUDE.md'].find((file) => source.files.includes(file)) ?? 'AGENTS.md',
    };
    return { applies: true, why, key: `risky-${kinds.join('+')}`, fill };
  },

  steps({ tool, tools, dirs, rollbacks, downs, manager, workspace, versions, workflow, prisma, instructions }) {
    const run = runners[manager] ?? 'npx --yes squawk-cli@<version>';
    // A star in a pathspec also matches a slash. The other pattern characters are part of the folder's name.
    const pathspec = dirs.map((dir) => shell(`${dir.replace(/[*?[\]\\]/g, '\\$&')}/*.sql`)).join(' ');
    const without = downs ? " ':(exclude)*[/._-]down.sql'" : '';
    const guess = versions.length ? `This tool found ${versions.map(({ major, file }) => `${code(`postgres:${major}`)} in ${code(file)}`).join(', ')}, which may not be production.` : 'No Postgres version was found in the CI or compose files, so ask the person.';
    const job = `name: Migration safety
on: pull_request
permissions:
  contents: read
jobs:
  squawk:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false
      # Copy the Node setup and install steps from ${workflow ?? 'an existing workflow'}.
      - name: Applied migrations stay unchanged, new ones pass Squawk
        env:
          BASE: \${{ github.base_ref }}
        run: |
          changed=$(git -c core.quotePath=false diff --name-only --diff-filter=MDR "origin/$BASE...HEAD" -- ${pathspec})
          if [ -n "$changed" ]; then
            echo "Applied migrations must not change. Add a new migration instead:"; echo "$changed"; exit 1
          fi
          added=$(mktemp)
          git diff -z --name-only --diff-filter=A "origin/$BASE...HEAD" -- ${pathspec}${without} > "$added"
          if [ ! -s "$added" ]; then echo "No new migrations."; exit 0; fi${rollbacks ? `
          # Only what runs on the way up. The rollback part drops what the migration adds.
          up=$(mktemp -d)
          while IFS= read -r -d '' file; do
            mkdir -p "$up/$(dirname "$file")"
            sed -E '/^-- *(migrate:down|[+]goose Down|[+]migrate Down)/,$d' "$file" > "$up/$file"
          done < "$added"
          find "$up" -name '*.sql' -print0 > "$added"` : ''}
          xargs -0 ${run} < "$added"
          SQUAWK="${run}" xargs -0 node scripts/migration-exceptions.mjs < "$added"`;
    return [
      `Install Squawk with ${manager ? code(`${installs[manager]}${workspace ? { pnpm: ' -w', yarn: ' -W' }[manager] ?? '' : ''}`) : `${code(run)}, pinned to the version ${code('npm view squawk-cli version')} prints, because this repository has no ${code('package.json')}`}. Write ${code('.squawk.toml')} at the repository root, with ${code('pg_version')} set to the Postgres major version production runs. ${guess}\n${indent(block(squawkConfig(tool, versions[0]?.major ?? '<major>'), 'toml'))}\n   The excluded rules are about style and timeouts, and would also stop a safe migration. Keep the others, which are about locks and lost data.${tools.length > 1 ? `\n   This repository has folders for ${tools.map(label).join(' and ')}. Write one config for each and pass it with ${code('--config')}.` : ''}`,
      `Add ${code('.github/workflows/migration-safety.yml')}${workflow ? ` next to ${code(workflow)}` : ''}. It lints only the migrations a pull request adds, and fails if the pull request changes, renames or deletes one that already ran:\n${indent(block(job, 'yaml'))}`,
      `Copy ${code(example('migration-exceptions.mjs'))} to ${code('scripts/migration-exceptions.mjs')}. Squawk only honours ${code('-- squawk-ignore <rule> -- <reason>')} on the line above a statement, and does not report an exception that hides nothing (checked in 2.77). The script fails on a missing reason, on ${code('squawk-ignore-file')} and on an exception that hides nothing.`,
      tool === 'prisma' ? `Prisma only: add a job that fails when the schema changes without a migration, and exits 2 on a difference. ${prisma.major ? `This repository uses Prisma ${prisma.major}.` : 'The Prisma version is not known, so run `npx prisma --version`: the flags changed in 7.'} ${prisma.major >= 7 ? `Run ${code(prismaDiff({ ...prisma, major: 7 }))}, with the shadow database set in \`prisma.config.ts\`.` : prisma.major ? `Run ${code(prismaDiff({ ...prisma, major: 6 }))}, with a throwaway Postgres as the shadow database, in CI a service container.` : `Up to 6, run ${code(prismaDiff({ ...prisma, major: 6 }))}. From 7, run ${code(prismaDiff({ ...prisma, major: 7 }))} with the shadow database set in \`prisma.config.ts\`.`}${prisma.schema ? '' : ' The schema file was not found, so look in `package.json` under `prisma.schema`.'}` : undefined,
      `Add this to ${code(instructions)}:\n${indent(block(`## Database migrations\n- Never edit a migration that has run. Add a new one.\n- Change a column in steps: add the new one, backfill it, switch the code to it, and remove the old one in a later release.\n- Add an index to an existing table with CREATE INDEX CONCURRENTLY, alone in its own migration file.\n- Squawk exceptions need a reason: -- squawk-ignore <rule> -- <why it is safe>.`, 'markdown'))}`,
      `${code('CREATE INDEX CONCURRENTLY')} cannot run in a transaction, so it must be alone in its file. For ${label(tool)}: ${concurrently[tool]} A failed build leaves an invalid index, so run ${code('DROP INDEX CONCURRENTLY IF EXISTS <name>')} before trying again.`,
    ].filter(Boolean);
  },

  proof({ proofTable, dirs, tool }) {
    const table = proofTable.split('.').map((part) => `"${part}"`).join('.');
    return `On a branch, add a migration in ${code(dirs[0])}${tool === 'prisma' ? ' (a new folder with a later timestamp)' : ''} that runs ${code(`CREATE INDEX proof_idx ON ${table} (id);`)}, using a column that exists, and commit it, because the commands compare commits. Run the workflow's commands with ${code('BASE')} set to your main branch, in a shell of their own (${code('bash -e')}), because they end it with ${code('exit')}. Expected: ${code('require-concurrent-index-creation')} is red. Two more checks: with no new migration the commands lint nothing and pass, and committing an added line in an old migration fails with "Applied migrations must not change". Never apply the planted migration to a database. Delete the branch afterwards.`;
  },

  undo({ manager }) {
    return `Delete ${code('.github/workflows/migration-safety.yml')}, ${code('.squawk.toml')} and ${code('scripts/migration-exceptions.mjs')}${manager ? `, run ${code(`${manager} ${manager === 'npm' ? 'uninstall' : 'remove'} squawk-cli`)}` : ''}, and remove the "Database migrations" lines from the instructions file. Nothing in the migrations or the database changes.`;
  },
};
