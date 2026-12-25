// Checks the Squawk exceptions in new migrations: each needs a reason and must hide something.
// Usage: SQUAWK="npx squawk" node scripts/migration-exceptions.mjs <migration.sql>...
// Exit: 0 all exceptions are fine, 1 one is not. Squawk 2.77 reports an unknown rule name, but not an exception that hides nothing.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [command, ...fixed] = (process.env.SQUAWK ?? "squawk").split(" ");
const exception = /--\s*squawk-ignore(-file)?\b(.*)$/;
const withReason = /^\s+([\w-]+(?:\s*,\s*[\w-]+)*)\s+--\s+\S/;
let failed = false;
const fail = (file, line, message) => {
  failed = true;
  console.error(`${file}:${line}: ${message}`);
};

for (const file of process.argv.slice(2)) {
  const text = readFileSync(file, "utf8");
  const comments = text.split("\n").flatMap((content, index) => {
    const [, wholeFile, rest] = exception.exec(content) ?? [];
    return rest === undefined ? [] : [{ line: index + 1, wholeFile, rest }];
  });
  if (!comments.length) continue;
  // The same file with every exception switched off shows what each one hides.
  const bare = spawnSync(command, [...fixed, "--reporter", "json", "--stdin-filepath", file], {
    input: text.replace(/squawk-ignore/g, "squawk-ignored"),
    encoding: "utf8",
  });
  if (bare.error || ![0, 1].includes(bare.status)) {
    fail(file, 1, `could not run Squawk: ${bare.error?.message ?? bare.stderr.trim()}`);
    continue;
  }
  const found = new Set(JSON.parse(bare.stdout || "[]").map(({ rule_name }) => rule_name));
  for (const { line, wholeFile, rest } of comments) {
    const [, rules] = withReason.exec(rest) ?? [];
    if (wholeFile) fail(file, line, "squawk-ignore-file hides every statement. Put squawk-ignore above the one statement.");
    else if (!rules) fail(file, line, "write the exception as: -- squawk-ignore <rule> -- <why this is safe>");
    else for (const rule of rules.split(/\s*,\s*/)) if (!found.has(rule)) fail(file, line, `${rule} finds nothing in this file, so delete the exception.`);
  }
}
process.exit(failed ? 1 : 0);
