import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commitAll, fixture, git, run, write } from './helpers.mjs';

const script = fileURLToPath(new URL('../examples/suppressions-check.mjs', import.meta.url));
const check = (repo, ...args) => run(repo, process.execPath, [script, ...args]);
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const rule = (count) => ({ 'no-var': { count } });

// What both tools wrote for the same three files when run on real code: paths with brackets and spaces, one rule each.
const old = { 'my dir/q.js': rule(1), 'src/[id]/p.js': rule(1), 'src/a.js': rule(2) };
const formats = [['ESLint', 'eslint-suppressions.json'], ['Oxlint', 'oxlint-suppressions.json']];

// A repo where `file` holds `before` on the base commit. The result is the base commit's id.
function repoWith(t, file, before) {
  const repo = fixture(t);
  if (before !== undefined) write(repo, file, typeof before === 'string' ? before : json(before));
  return { repo, base: commitAll(repo, 'Base') };
}
const change = (repo, file, after) => write(repo, file, typeof after === 'string' ? after : json(after));

for (const [tool, file] of formats) {
  test(`${tool}: a count that rises fails, and says which file and rule`, (t) => {
    const { repo, base } = repoWith(t, file, old);
    change(repo, file, { ...old, 'src/a.js': rule(3) });
    commitAll(repo, 'Suppress again');
    const result = check(repo, base);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^NOT OK: 1 suppression grew or is new:\n {2}\S+: src\/a\.js no-var rose from 2 to 3\n/);
  });

  test(`${tool}: a new file entry fails, also with brackets and spaces in its path`, (t) => {
    const { repo, base } = repoWith(t, file, old);
    change(repo, file, { ...old, 'src/[slug]/new page.js': rule(4) });
    commitAll(repo, 'Suppress a new file');
    const result = check(repo, base);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /src\/\[slug\]\/new page\.js no-var is new, 4 suppressed in a file that had none/);
  });

  test(`${tool}: a new rule in a file that had another fails`, (t) => {
    const { repo, base } = repoWith(t, file, old);
    change(repo, file, { ...old, 'src/a.js': { ...rule(2), eqeqeq: { count: 1 } } });
    commitAll(repo, 'Suppress another rule');
    const result = check(repo, base);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /src\/a\.js eqeqeq is new, 1 suppressed\n/);
  });

  test(`${tool}: a count that falls, or an entry that goes, passes and shows both totals`, (t) => {
    const { repo, base } = repoWith(t, file, old);
    change(repo, file, { 'my dir/q.js': rule(1), 'src/a.js': rule(1) });
    commitAll(repo, 'Fix some');
    const result = check(repo, base);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `OK: ${file}: 4 suppressed on ${base}, 2 now\n`);
  });

  test(`${tool}: a renamed file keeps its count, and a rename that also adds one fails`, (t) => {
    const { repo } = repoWith(t, file, old);
    write(repo, 'src/a.js', Array.from({ length: 30 }, (_, index) => `var v${index} = ${index};`).join('\n'));
    const before = commitAll(repo, 'The source file');
    git(repo, 'mv', 'src/a.js', 'src/b.js');
    const { 'src/a.js': entry, ...rest } = old;
    change(repo, file, { ...rest, 'src/b.js': entry });
    commitAll(repo, 'Rename');
    assert.equal(check(repo, before).status, 0);
    change(repo, file, { ...rest, 'src/b.js': rule(3) });
    commitAll(repo, 'Rename and suppress one more');
    const result = check(repo, before);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /src\/b\.js no-var rose from 2 to 3/);
  });

  test(`${tool}: a rename that is not committed, or that git cannot match, counts as new`, (t) => {
    const { repo } = repoWith(t, file, old);
    write(repo, 'src/a.js', Array.from({ length: 30 }, (_, index) => `var v${index} = ${index};`).join('\n'));
    const before = commitAll(repo, 'The source file');
    const { 'src/a.js': entry, ...rest } = old;
    git(repo, 'mv', 'src/a.js', 'src/b.js');
    change(repo, file, { ...rest, 'src/b.js': entry });
    assert.match(check(repo, before).stdout, /src\/b\.js no-var is new, 2 suppressed in a file that had none/);
    write(repo, 'src/b.js', 'let other = 1;\n');
    commitAll(repo, 'Rename and rewrite');
    assert.equal(check(repo, before).status, 1);
  });

  test(`${tool}: no file on the base branch passes with a note, and no file anywhere is "could not check"`, (t) => {
    const { repo, base } = repoWith(t, file);
    assert.equal(check(repo, base).status, 2);
    assert.match(check(repo, base).stdout, /^COULD NOT CHECK: no suppressions file was found: eslint-suppressions\.json, oxlint-suppressions\.json\n$/);
    change(repo, file, old);
    commitAll(repo, 'Adopt');
    const result = check(repo, base);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `OK: ${file} is new, with 4 suppressed (nothing on ${base} to compare)\n`);
  });

  test(`${tool}: broken JSON, on either side or in another shape, is "could not check", not a pass`, (t) => {
    const { repo, base } = repoWith(t, file, old);
    for (const text of ['{ not json', '[]', 'null', '{"a.js": []}', '{"a.js": {"no-var": {}}}', '{"a.js": {"no-var": {"count": "2"}}}', '{"a.js": {"no-var": {"count": -1}}}']) {
      change(repo, file, text);
      const result = check(repo, base);
      assert.equal(result.status, 2, text);
      assert.match(result.stdout, /^COULD NOT CHECK: \S+ (?:is not valid JSON|is not an object of files|has no rules for a\.js|has no count for a\.js no-var)\n$/, text);
    }
    const broken = repoWith(t, file, '{ not json');
    change(broken.repo, file, old);
    const result = check(broken.repo, broken.base);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, `COULD NOT CHECK: ${file} on ${broken.base} is not valid JSON\n`);
  });
}

test('a file that is gone passes, and the default is both files at the repository root', (t) => {
  const { repo, base } = repoWith(t, 'eslint-suppressions.json', old);
  git(repo, 'rm', '-q', 'eslint-suppressions.json');
  commitAll(repo, 'No more');
  assert.equal(check(repo, base).stdout, 'OK: eslint-suppressions.json is gone\n');
  change(repo, 'oxlint-suppressions.json', old);
  commitAll(repo, 'Oxlint instead');
  assert.match(check(repo, base).stdout, /^OK: eslint-suppressions\.json is gone; oxlint-suppressions\.json is new, with 4 suppressed/);
});

test('a file in a package, named by the caller from inside that folder, and a rename inside it', (t) => {
  const file = 'packages/web/eslint-suppressions.json';
  const { repo } = repoWith(t, file, old);
  write(repo, 'packages/web/src/a.js', Array.from({ length: 20 }, (_, index) => `var v${index} = ${index};`).join('\n'));
  const before = commitAll(repo, 'A source file');
  git(repo, 'mv', 'packages/web/src/a.js', 'packages/web/src/z.js');
  const { 'src/a.js': entry, ...rest } = old;
  change(repo, file, { ...rest, 'src/z.js': entry });
  commitAll(repo, 'Rename in the package');
  const inside = join(repo, 'packages/web');
  assert.equal(check(inside, before, 'eslint-suppressions.json').status, 0);
  assert.equal(check(repo, before, file).status, 0);
  // From the root it finds neither default file.
  assert.equal(check(repo, before).status, 2);
  change(repo, file, { ...rest, 'src/z.js': rule(9) });
  assert.match(check(inside, before, './eslint-suppressions.json').stdout, /src\/z\.js no-var rose from 2 to 9/);
  assert.equal(check(repo, before, '../outside.json').status, 2);
  assert.match(check(inside, before, '../../../x.json').stdout, /is outside this repository/);
});

test('what is on disk is checked, so a change that is not committed yet fails too', (t) => {
  const { repo, base } = repoWith(t, 'eslint-suppressions.json', old);
  assert.equal(check(repo, base).status, 0);
  change(repo, 'eslint-suppressions.json', { ...old, 'src/a.js': rule(5) });
  assert.equal(check(repo, base).status, 1);
  assert.equal(check(repo, 'HEAD').status, 1);
});

test('a base that git cannot find or a clone without history is "could not check"', (t) => {
  const { repo, base } = repoWith(t, 'eslint-suppressions.json', old);
  assert.match(check(repo, 'no-such-branch').stdout, /^COULD NOT CHECK: could not find where HEAD branched from no-such-branch\. In GitHub Actions, check out with fetch-depth: 0\n$/);
  assert.equal(check(repo).status, 2);
  assert.equal(check(repo, '--force').status, 2);
  change(repo, 'eslint-suppressions.json', { ...old, 'src/a.js': rule(1) });
  commitAll(repo, 'Fix one');
  const parent = mkdtempSync(join(tmpdir(), 'teralyst-suppress-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  assert.equal(run(parent, 'git', ['clone', '-q', '--depth', '1', `file://${repo}`, 'shallow']).status, 0);
  const result = check(join(parent, 'shallow'), base);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /fetch-depth: 0/);
});

test('names from the repository cannot add lines or workflow commands to the output', (t) => {
  const { repo, base } = repoWith(t, 'eslint-suppressions.json', old);
  change(repo, 'eslint-suppressions.json', { ...old, 'a\n::error::injected\u001b[31m.js': rule(1), [`z${'\n'}no-var`]: { 'r\nx': { count: 1 } } });
  commitAll(repo, 'Odd names');
  const result = check(repo, base);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /\n::error::/);
  assert.doesNotMatch(result.stdout, /\u001b/);
  assert.match(result.stdout, /a\?::error::injected\?\[31m\.js/);
});

test('more than twenty problems are cut off with a count', (t) => {
  const { repo, base } = repoWith(t, 'eslint-suppressions.json', old);
  change(repo, 'eslint-suppressions.json', { ...old, ...Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`src/n${index}.js`, rule(1)])) });
  commitAll(repo, 'Many');
  const result = check(repo, base);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^NOT OK: 25 suppressions grew or are new:/);
  assert.equal(result.stdout.split('\n').filter((line) => line.startsWith('  ')).length, 21);
  assert.match(result.stdout, /\n {2}and 5 more\n/);
});

test('the check writes nothing into the repository', (t) => {
  const { repo, base } = repoWith(t, 'eslint-suppressions.json', old);
  change(repo, 'eslint-suppressions.json', { ...old, 'src/a.js': rule(9) });
  const status = git(repo, 'status', '--porcelain', '--ignored');
  check(repo, base);
  assert.equal(git(repo, 'status', '--porcelain', '--ignored'), status);
});

const count = (input) => run(process.cwd(), process.execPath, [script, '--count'], input);
const eslintReport = [{ filePath: '/x/a.js', messages: [...Array(50).fill({ ruleId: 'no-var', severity: 1 }), { ruleId: 'eqeqeq', severity: 1 }, { ruleId: 'no-undef', severity: 2 }, { ruleId: null, severity: 2 }] }, { filePath: '/x/b.js', messages: [] }];
const oxlintReport = { diagnostics: [...Array(60).fill({ code: 'react(set-state-in-effect)', severity: 'warning' }), { code: 'eslint(no-var)', severity: 'error' }, { code: 'eslint(eqeqeq)', severity: 'warning' }], number_of_files: 9 };

test('--count lists warnings per rule from an ESLint or an Oxlint report, errors left out', (t) => {
  assert.equal(count(JSON.stringify(eslintReport)).stdout, '    50  no-var\n     1  eqeqeq\n\n1 rule has 50 or more warnings.\n');
  assert.equal(count(JSON.stringify(oxlintReport, null, 2)).stdout, '    60  react(set-state-in-effect)\n     1  eslint(eqeqeq)\n\n1 rule has 50 or more warnings.\n');
});

test('--count tells the agent to stop when no rule has 50 warnings', (t) => {
  const result = count(JSON.stringify([{ messages: [...Array(49).fill({ ruleId: 'no-var', severity: 1 }), { ruleId: 'eqeqeq', severity: 1 }] }]));
  assert.equal(result.status, 0);
  assert.match(result.stdout, /\n\n50 warnings, and no rule has 50 or more\. Stop here\.\n$/);
});

test('--count reads a report that the package manager printed lines around', () => {
  const lines = JSON.stringify(eslintReport);
  assert.match(count(`yarn run v1.22.22\n$ eslint . -f json\n${lines}\nDone in 2.1s.\n`).stdout, /^ {4}50 {2}no-var\n/);
  assert.match(count(`\n> app@1.0.0 lint\n> oxlint -f json\n\n${JSON.stringify(oxlintReport, null, 2)}\n`).stdout, /^ {4}60 {2}react\(set-state-in-effect\)\n/);
});

test('--count refuses what is not a report, instead of saying that there are no warnings', () => {
  for (const input of ['', 'no json here\n', '{"a": 1}', '"text"', 'null', '[1, 2]', '[null]']) {
    const result = count(input);
    assert.equal(result.status, 2, input);
    assert.match(result.stdout, /^COULD NOT CHECK: the input is not (?:a JSON report|an ESLint or Oxlint report)/, input);
  }
});
