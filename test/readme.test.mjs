import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { playbooks } from '../src/playbooks/index.mjs';
import { cli, fixture } from './helpers.mjs';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const root = (path) => new URL(`../${path}`, import.meta.url);

test('every link and picture in the README that points into the repository exists', () => {
  const targets = [...readme.matchAll(/(?:\]\(|src=")([^)"#\s]+)/g)].map(([, target]) => target).filter((target) => !/^[a-z]+:/.test(target));
  assert.ok(targets.length > 0);
  for (const target of targets) assert.ok(existsSync(root(target)), target);
});

test('every command and flag the README names is one the help lists', (t) => {
  const help = cli(fixture(t), '--help').stdout;
  const commands = new Set([...help.matchAll(/^ {2}(\w+) {2,}/gm)].map(([, name]) => name));
  const named = [...readme.matchAll(/\bteralyst (\w+)/g)].map(([, name]) => name).filter((name) => !['json', 'lane', 'review', 'is'].includes(name));
  assert.ok(named.length > 5);
  for (const name of named) assert.ok(commands.has(name), `${name} is not a command`);
  // The flags of other tools: git apply, gh api, npx skills, and the dependency install of the weekly job.
  const theirs = ['--check', '--global', '--input', '--method', '--fetch-depth'];
  const flags = [...readme.matchAll(/(?<![\w-])(--[a-z][a-z-]+)/g)].map(([, flag]) => flag).filter((flag) => !theirs.includes(flag));
  assert.ok(flags.length > 20);
  for (const flag of flags) assert.ok(help.includes(flag), `${flag} is not in the help`);
});

test('the README names no playbook count and none of the removed commands', () => {
  assert.doesNotMatch(readme, /\b(?:nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|\d+) playbooks\b/i);
  assert.doesNotMatch(readme, /teralyst (?:audit|advice|handoff)|\blevel [1-4]\b/i);
});

test('the README lists every playbook once, in the order they are suggested', () => {
  const rows = [...readme.matchAll(/^\| `([a-z-]+)` \| /gm)].map(([, name]) => name).filter((name) => playbooks.some((playbook) => playbook.name === name));
  assert.deepEqual(rows, playbooks.map(({ name }) => name));
});
