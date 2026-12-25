// Does a change delete, skip or loosen a check? Pure: no imports, no network.
//   weakenedChecks(files) -> [{ path, why }], one entry for each file that weakens a check.
// `files` are the entries GitHub lists for a pull request: { filename, previous_filename, status, patch }.
// A file without a patch can only be judged by its name, so a caller that needs more should treat it as unknown.

const testFile = /(?:^|\/)(?:__tests__|[Tt]ests?|[Ss]pecs?|e2e)\/|[._-](?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]*\.py$|[a-z](?:Tests?|IT)\.(?:java|kt|cs|scala)$|_test\.(?:go|py|rb|exs?|rs)$/;

// Skipping and silencing, as the text of a line. `.skip.each(` and `.skip (` count as `.skip(`.
const silencers = [
  ['`.skip(`', /\.skip(?:\.\w+)*\s*\(/g],
  ['`.only(`', /\.only(?:\.\w+)*\s*\(/g],
  ['`.fixme(`', /\.fixme(?:\.\w+)*\s*\(/g],
  ['`eslint-disable`', /eslint-disable/g],
  ['`oxlint-disable`', /oxlint-disable/g],
  ['`biome-ignore`', /biome-ignore/g],
  ['`@ts-ignore`', /@ts-ignore/g],
  ['`@ts-expect-error`', /@ts-expect-error/g],
  ['`@ts-nocheck`', /@ts-nocheck/g],
];

// Config of a test runner, linter, type checker, formatter or task runner, and files that list what to ignore. By file name.
const configs = [
  /^package\.json$/,
  /^(?:jest|vitest|vite|playwright|cypress|karma|ava|eslint|stylelint|prettier|commitlint|lint-staged|turbo|nx|biome|oxlint|dprint|lefthook)\.(?:[\w-]+\.)?(?:config|workspace)\.[\w.]+$/,
  /^\.(?:eslintrc|prettierrc|stylelintrc|lintstagedrc|mocharc|nycrc|c8rc|oxlintrc|rubocop|golangci)(?:\.[\w.]+)?$/,
  /^(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$/,
  /^(?:biome|oxlint|dprint|turbo|\.dprint)\.jsonc?$/,
  /^(?:nx\.json|deno\.jsonc?|lefthook\.ya?ml|\.pre-commit-config\.yaml|Taskfile\.ya?ml)$/i,
  /^(?:Makefile|GNUmakefile|[Jj]ustfile|Rakefile|[Gg]ulpfile\.[\w.]+|Gruntfile\.[\w.]+)$/,
  /^(?:pytest\.ini|conftest\.py|tox\.ini|noxfile\.py|setup\.cfg|pyproject\.toml|mypy\.ini|\.mypy\.ini|pyrightconfig\.json|\.flake8|\.pylintrc|\.?ruff\.toml)$/,
  /^(?:phpunit\.xml(?:\.dist)?|phpstan\.neon(?:\.dist)?|\.rspec|rustfmt\.toml|\.rustfmt\.toml|clippy\.toml|\.clang-format|\.editorconfig|\.coveragerc)$/,
  /^\.?(?:eslint|prettier|stylelint|biome|snyk|trivy|semgrep|gitleaks)ignore$|^\.snyk$|^\.codecov\.ya?ml$|^codecov\.ya?ml$/,
  /suppressions?\b/,
];
const hooks = /(?:^|\/)\.husky\//;

const isConfig = (path) => hooks.test(path) || configs.some((pattern) => pattern.test(path.replace(/^.*\//, '')));

function count(lines, sign) {
  const text = lines.filter((line) => line.startsWith(sign)).join('\n');
  return silencers.map(([, pattern]) => text.match(pattern)?.length ?? 0);
}

// What a patch adds that it does not also take away, per kind of silencer. A line that only moved, or was reformatted, is not new.
function addedSilencers(patch) {
  const lines = String(patch ?? '').split('\n').filter((line) => !line.startsWith('@@'));
  const before = count(lines, '-');
  return count(lines, '+').flatMap((added, index) => (added > before[index] ? [silencers[index][0]] : []));
}

const emptied = (patch) => /^@@ -\d+(?:,\d+)? \+0,0 @@/m.test(String(patch ?? ''));

export function weakenedChecks(files) {
  const found = [];
  for (const { filename: path, previous_filename: was, status, patch } of files) {
    const names = [path, was].filter(Boolean);
    const why = [];
    if (status === 'removed' && testFile.test(path)) why.push('deletes a test file');
    else if (testFile.test(path) && emptied(patch)) why.push('empties a test file');
    else if (was && testFile.test(was) && !testFile.test(path)) why.push('renames a test file to a name that is not a test');
    if (names.some(isConfig)) why.push('changes the settings of a package or of a tool that checks the code');
    why.push(...addedSilencers(patch).map((text) => `adds ${text}`));
    if (why.length) found.push({ path, why });
  }
  return found;
}
