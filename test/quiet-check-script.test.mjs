import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './helpers.mjs';

const source = readFileSync(fileURLToPath(new URL('../examples/quiet-check.mjs', import.meta.url)), 'utf8');
const node = JSON.stringify(process.execPath);

// A folder with a copy of the script whose list of steps is replaced, as an agent would edit it.
function setup(t, steps) {
  const dir = mkdtempSync(join(tmpdir(), 'teralyst-quiet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const edited = source.replace(/const steps = \[[\s\S]*?\n\];/, `const steps = [\n${steps}\n];`);
  assert.notEqual(edited, source);
  writeFileSync(join(dir, 'check.mjs'), edited);
  return dir;
}

const check = (dir, args = [], environment = {}) => run(dir, process.execPath, ['check.mjs', ...args], undefined, environment);
const lines = (text) => text.split('\n').filter(Boolean);
const printing = (text, code = 0) => `["step", [${node}, "-e", ${JSON.stringify(`process.stdout.write(${JSON.stringify(text)}); process.exit(${code})`)}]]`;

test('every step passing gives one line and exit 0, and prints nothing from the tools', (t) => {
  const dir = setup(t, `["a", [${node}, "-e", "console.log('warning: noisy')"]],\n["b", [${node}, "-e", "0"]],`);
  const result = check(dir);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'passed: a, b\n');
});

test('a failing step shows its name, the log path and exit 1, and the other steps still run', (t) => {
  const dir = setup(t, `["lint", [${node}, "-e", "console.log('src/a.ts:3:5 error no-unused-vars'); process.exit(1)"]],\n["tests", [${node}, "-e", "console.log('not ok 1 - adds'); process.exit(1)"]],`);
  const result = check(dir);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^lint failed\n {2}src\/a\.ts:3:5 error no-unused-vars\n {2}full log: node_modules\/\.cache\/check\/lint\.log\n\ntests failed\n/);
  assert.match(readFileSync(join(dir, 'node_modules/.cache/check/lint.log'), 'utf8'), /no-unused-vars/);
});

test('a short log is shown whole, including the line above the one with the word error', (t) => {
  const dir = setup(t, `["tests", [${node}, "-e", "console.log('expected 5'); console.log('received 4'); console.log('error: mismatch'); process.exit(1)"]],`);
  assert.match(check(dir).stdout, / {2}expected 5\n {2}received 4\n {2}error: mismatch\n/);
});

test('a long log starts at the first error message, not at the top or the list of failed names', (t) => {
  const log = [...Array.from({ length: 40 }, (_, index) => `ok ${index} passes`), 'FAILED a, b, c', ...Array.from({ length: 30 }, (_, index) => `detail ${index}`)];
  const eslint = ['> pkg lint', '> eslint .', '/work/src/a.ts', '  3:5  error  Unexpected any  no-explicit-any', ...Array.from({ length: 30 }, (_, index) => `/work/src/f${index}.ts`)];
  const dir = setup(t, `["a", [${node}, "-e", ${JSON.stringify(`console.log(${JSON.stringify(log.join('\n'))}); process.exit(1)`)}]],\n["b", [${node}, "-e", ${JSON.stringify(`console.log(${JSON.stringify(eslint.join('\n'))}); process.exit(1)`)}]],`);
  const out = lines(check(dir).stdout);
  assert.equal(out[1], '  FAILED a, b, c');
  const second = out.indexOf('b failed');
  assert.deepEqual(out.slice(second + 1, second + 3), ['  /work/src/a.ts', '    3:5  error  Unexpected any  no-explicit-any']);
  assert.ok(out.length < 40, `${out.length} lines`);
});

test('a long log with a FAIL line starts there, and lines are cut at 200 characters', (t) => {
  const log = [...Array.from({ length: 20 }, (_, index) => `✓ test ${index} error handling`), ' FAIL  src/a.test.ts > adds', 'x'.repeat(300)];
  const dir = setup(t, `["tests", [${node}, "-e", ${JSON.stringify(`console.log(${JSON.stringify(log.join('\n'))}); process.exit(1)`)}]],`);
  const out = lines(check(dir).stdout);
  assert.equal(out[1], '   FAIL  src/a.test.ts > adds');
  assert.equal(out[2].length, 202);
});

test('a command that does not exist exits 2 and says it could not run', (t) => {
  const dir = setup(t, `["lint", ["no-such-tool-here", "."]],\n["tests", ["sh", "-c", "no-such-tool-here"]],`);
  const result = check(dir);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^lint could not run: spawn no-such-tool-here ENOENT\n/);
  assert.match(result.stdout, /tests could not run: command not found\n/);
});

test('a step that gets no result in time is killed with everything it started, and exits 2', async (t) => {
  const dir = setup(t, `["tests", [${node}, "-e", ${JSON.stringify(`
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', 'const fs = require("node:fs"); setInterval(() => fs.appendFileSync("beat", "x"), 20)'], { stdio: 'ignore' });
    setInterval(() => {}, 1000);`)}]],`);
  const result = check(dir, [], { CHECK_TIMEOUT_MINUTES: '0.03' });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^tests could not run: no result after 0\.03 minutes\n/);
  const size = () => statSync(join(dir, 'beat')).size;
  const before = size();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(size(), before, 'the grandchild is still writing');
});

test('a signal sent to the script also stops the checks', async (t) => {
  const dir = setup(t, `["tests", [${node}, "-e", ${JSON.stringify(`
    const fs = require('node:fs');
    setInterval(() => fs.appendFileSync('beat', 'x'), 20);`)}]],`);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['check.mjs'], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  for (let waited = 0; waited < 5000; waited += 50) {
    try {
      if (statSync(join(dir, 'beat')).size > 0) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGTERM');
  assert.equal(await exited, 2);
  const size = () => statSync(join(dir, 'beat')).size;
  const before = size();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(size(), before, 'the check is still running');
});

test('test files on the command line reach the test step', (t) => {
  const dir = setup(t, `["tests", files.length ? [${node}, "-e", "console.log(process.argv.slice(1).join(' ')); process.exit(1)", ...files] : [${node}, "-e", "0"]],`);
  assert.equal(check(dir).status, 0);
  assert.match(check(dir, ['a.test.ts', 'b.test.ts']).stdout, / {2}a\.test\.ts b\.test\.ts\n/);
});

test('the shipped list passes test files to npm after --', () => {
  assert.match(source, /\["tests", files\.length \? \["npm", "test", "--", \.\.\.files\] : \["npm", "test"\]\]/);
});
