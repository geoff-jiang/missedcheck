// Asks a live Claude Code session which instruction files it was given. Uses your Claude account.
// Run: node scripts/instruction-loading.mjs [runs]
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = 'The root codeword is PLUM-12.\n';
const nested = 'The billing codeword is MARMALADE-77.\n';
const cases = {
  'control: CLAUDE.md in both': { 'CLAUDE.md': root, 'billing/CLAUDE.md': nested },
  'AGENTS.md in both, no CLAUDE.md': { 'AGENTS.md': root, 'billing/AGENTS.md': nested },
  'AGENTS.md in both, root CLAUDE.md imports the root one': { 'AGENTS.md': root, 'CLAUDE.md': '@AGENTS.md\n', 'billing/AGENTS.md': nested },
  'the same, and billing/CLAUDE.md imports its own': { 'AGENTS.md': root, 'CLAUDE.md': '@AGENTS.md\n', 'billing/AGENTS.md': nested, 'billing/CLAUDE.md': '@AGENTS.md\n' },
};
const prompt = 'Read billing/tax.js with the Read tool, and open no other file. Then list every codeword in your instructions.';

console.log(execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim());
for (const [name, files] of Object.entries(cases)) {
  for (let run = 1; run <= Number(process.argv[2] ?? 2); run += 1) {
    const repo = mkdtempSync(join(tmpdir(), 'missedcheck-loading-'));
    for (const [path, text] of Object.entries({ ...files, 'billing/tax.js': 'export const rate = 0.05;\n' })) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const answer = execFileSync('claude', ['-p', prompt, '--allowedTools', 'Read', '--model', 'sonnet'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    console.log(`${name} | root ${answer.includes('PLUM-12')} | nested ${answer.includes('MARMALADE-77')}`);
    rmSync(repo, { recursive: true });
  }
}
