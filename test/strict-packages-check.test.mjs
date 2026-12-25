import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig, strictness } from '../examples/strict-packages-check.mjs';
import { commitAll, fixture, git, run, write } from './helpers.mjs';

const path = fileURLToPath(new URL('../examples/strict-packages-check.mjs', import.meta.url));
const check = (repo, ...args) => run(repo, process.execPath, [path, ...args]);
const json = (value) => `${JSON.stringify(value)}\n`;
const strict = json({ compilerOptions: { strict: true } });

// A repo whose base commit lists `folders`, each with a tsconfig that is strict. The result is the base commit.
function repoWith(t, folders = ['packages/api', 'packages/[id] core'], file = 'strict-packages.json') {
  const repo = fixture(t);
  for (const folder of folders) write(repo, `${folder}/tsconfig.json`, strict);
  write(repo, file, json(folders));
  return { repo, base: commitAll(repo, 'Base') };
}

test('nothing removed and every folder strict passes, and says how many', (t) => {
  const { repo, base } = repoWith(t);
  write(repo, 'packages/new/tsconfig.json', strict);
  write(repo, 'strict-packages.json', json(['packages/api', 'packages/[id] core', 'packages/new']));
  commitAll(repo, 'Add one');
  const result = check(repo, base);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.stdout, 'OK: 3 strict packages listed in strict-packages.json, 2 on ' + base + '\n');
});

test('a folder that is removed from the list fails, and says which, also with brackets and spaces', (t) => {
  const { repo, base } = repoWith(t);
  write(repo, 'strict-packages.json', json(['packages/api']));
  commitAll(repo, 'Drop one');
  const result = check(repo, base);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^NOT OK: 1 strict package lost or never had strict:\n {2}packages\/\[id\] core was removed from strict-packages\.json\. Make it strict again and list it\.\n$/);
});

test('what is on disk counts, so a change that is not committed yet fails too', (t) => {
  const { repo, base } = repoWith(t);
  write(repo, 'strict-packages.json', json([]));
  assert.equal(check(repo, base).status, 1);
});

test('a file that is gone fails, and a file that was never there cannot be checked', (t) => {
  const { repo, base } = repoWith(t);
  git(repo, 'rm', '-q', 'strict-packages.json');
  commitAll(repo, 'Delete it');
  const gone = check(repo, base);
  assert.equal(gone.status, 1);
  assert.match(gone.stdout, /^NOT OK: strict-packages\.json is gone, and it listed 2 strict packages on /);
  const none = fixture(t);
  const result = check(none, 'HEAD');
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^COULD NOT CHECK: strict-packages\.json is not on HEAD or on disk\n$/);
});

test('a new file has nothing to compare, and passes with a note when its folders are strict', (t) => {
  const repo = fixture(t);
  const base = commitAll(repo, 'Base');
  write(repo, 'a/tsconfig.json', strict);
  write(repo, 'strict-packages.json', json(['a']));
  commitAll(repo, 'List one');
  const result = check(repo, base);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^OK: 1 strict package listed in strict-packages\.json \(nothing on the base branch to compare\)\n$/);
});

test('a listed folder must have a tsconfig that sets strict to true, and none of its options to false', (t) => {
  const { repo, base } = repoWith(t, ['a', 'b', 'c']);
  write(repo, 'a/tsconfig.json', json({ compilerOptions: {} }));
  write(repo, 'b/tsconfig.json', json({ compilerOptions: { strict: true, strictNullChecks: false, noImplicitAny: false } }));
  write(repo, 'c/tsconfig.json', json({ compilerOptions: { strict: false } }));
  commitAll(repo, 'Loosen them');
  const result = check(repo, base);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^NOT OK: 3 strict packages lost or never had strict:\n {2}a\/tsconfig\.json does not set "strict": true\n {2}b\/tsconfig\.json sets noImplicitAny, strictNullChecks to false\n {2}c\/tsconfig\.json does not set "strict": true\n$/);
  write(repo, 'a/tsconfig.json', json({ extends: '../b/tsconfig.json', compilerOptions: { strictNullChecks: true, noImplicitAny: true } }));
  write(repo, 'b/tsconfig.json', strict);
  write(repo, 'c/tsconfig.json', '{\n  // strict again\n  "compilerOptions": { "strict": true, "outDir": "a//b", },\n}\n');
  assert.equal(check(repo, base).status, 0);
  git(repo, 'rm', '-q', '-f', 'a/tsconfig.json');
  const missing = check(repo, base);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^NOT OK: 1 strict package lost or never had strict:\n {2}a has no tsconfig\.json\n$/);
});

test('a tsconfig is followed through its relative extends, in a chain, and by name without .json', (t) => {
  const { repo, base } = repoWith(t, ['a']);
  write(repo, 'a/tsconfig.json', json({ extends: ['./one', './two.json'] }));
  write(repo, 'a/one.json', json({ extends: '../base/tsconfig.json' }));
  write(repo, 'a/two.json', json({ compilerOptions: { strictNullChecks: true } }));
  write(repo, 'base/tsconfig.json', strict);
  assert.equal(check(repo, base).status, 0);
  write(repo, 'a/two.json', json({ compilerOptions: { strictNullChecks: false } }));
  const result = check(repo, base);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /a\/tsconfig\.json sets strictNullChecks to false/);
});

test('a tsconfig that extends an installed package needs its own strict, and is could not check without it', (t) => {
  const { repo, base } = repoWith(t, ['a']);
  write(repo, 'a/tsconfig.json', json({ extends: '@tsconfig/strictest/tsconfig.json', compilerOptions: { strict: true } }));
  assert.equal(check(repo, base).status, 0);
  write(repo, 'a/tsconfig.json', json({ extends: '@tsconfig/strictest/tsconfig.json' }));
  const result = check(repo, base);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^COULD NOT CHECK: a\/tsconfig\.json extends @tsconfig\/strictest\/tsconfig\.json, which this script cannot read\. Set "strict": true in the folder's own tsconfig\.json\n$/);
});

test('a tsconfig that extends a package of this repository is followed into it', (t) => {
  const { repo } = repoWith(t, ['a']);
  write(repo, 'tools/tsconfig/package.json', json({ name: '@acme/tsconfig' }));
  write(repo, 'tools/tsconfig/base.json', json({ compilerOptions: { strict: true } }));
  write(repo, 'a/tsconfig.json', json({ extends: '@acme/tsconfig/base' }));
  commitAll(repo, 'Shared tsconfig');
  const passed = check(repo, 'HEAD');
  assert.equal(passed.status, 0, passed.stdout);
  write(repo, 'tools/tsconfig/base.json', json({ compilerOptions: { strict: true, strictNullChecks: false } }));
  const result = check(repo, 'HEAD');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /a\/tsconfig\.json sets strictNullChecks to false/);
});

test('a file that is not an array of folders, a base that git cannot find, and a missing base are could not check', (t) => {
  const { repo, base } = repoWith(t);
  write(repo, 'strict-packages.json', '{ "a": 1 }');
  assert.match(check(repo, base).stdout, /^COULD NOT CHECK: strict-packages\.json is not an array of folders\n$/);
  write(repo, 'strict-packages.json', 'nope');
  assert.match(check(repo, base).stdout, /^COULD NOT CHECK: strict-packages\.json is not valid JSON\n$/);
  assert.equal(check(repo, 'no-such-branch').status, 2);
  assert.match(check(repo).stdout, /^COULD NOT CHECK: usage: node strict-packages-check\.mjs <base> \[file\]\n$/);
});

test('another file name, and names from the repository, cannot add lines to the output', (t) => {
  const { repo, base } = repoWith(t, ['a'], 'config/strict.json');
  write(repo, 'config/strict.json', json(['a', 'b\nOK: all is well']));
  commitAll(repo, 'Odd name');
  const result = check(repo, base, 'config/strict.json');
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /\nOK: all is well/);
  assert.match(result.stdout, /b\?OK: all is well has no tsconfig\.json/);
});

test('it works from a folder inside the repository, and it writes nothing', (t) => {
  const { repo, base } = repoWith(t, ['sub/a'], 'sub/list.json');
  const result = run(`${repo}/sub`, process.execPath, [path, base, 'list.json']);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('the script imports only what Node ships, so a team can copy it alone', () => {
  const imports = [...readFileSync(path, 'utf8').matchAll(/^import .* from "([^"]+)"/gm)].map(([, name]) => name);
  assert.ok(imports.length > 0);
  for (const name of imports) assert.match(name, /^node:/);
});

test('as a module: the text of a tsconfig and where strict stands', () => {
  assert.deepEqual(parseConfig('{ /* a */ "a": "x//y", }'), { a: 'x//y' });
  const files = { 'a.json': json({ extends: './b.json', compilerOptions: { noImplicitAny: false } }), 'b.json': strict };
  assert.deepEqual(strictness((name) => files[name], 'a.json'), { strict: true, off: ['noImplicitAny'], unread: [] });
  assert.deepEqual(strictness(() => '{"extends":"pkg"}', 'a.json'), { strict: false, off: [], unread: ['pkg'] });
  assert.throws(() => strictness(() => undefined, 'a.json'), /a\.json cannot be read/);
  assert.throws(() => strictness((name) => json({ extends: './a.json' }), 'a.json'), /extends itself/);
});
