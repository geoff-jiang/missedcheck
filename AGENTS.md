## Checks

While editing, run `npm run check` (lint and types, a few seconds) and the test file you touched:
`node --test test/<name>.test.mjs`. CI runs the full suite in about a minute. On a laptop it takes
several times as long.

## Review

When you review a change, read `CODING_STANDARDS.md`.

Before opening a PR that changes `src/` or `examples/`, have a separate agent review it against
`CODING_STANDARDS.md`.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the five default triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

Use a single glossary and ADR directory. See `docs/agents/domain.md`.
