# Which instruction files Claude Code loads

Claude Code 2.1.352, 24 December 2026, two live sessions per layout. Each session read one
file in `billing/`, then listed the codewords it had been given.

| Layout | Root file loaded | `billing/` file loaded |
| --- | --- | --- |
| Control: `CLAUDE.md` in both | 2 of 2 | 2 of 2 |
| `AGENTS.md` in both, no `CLAUDE.md` | 2 of 2 | 2 of 2 |
| `AGENTS.md` in both, and a root `CLAUDE.md` that imports the root one | 2 of 2 | **0 of 2** |
| The same, plus `billing/CLAUDE.md` containing `@AGENTS.md` | 2 of 2 | 2 of 2 |

So a root `CLAUDE.md` hides every nested `AGENTS.md`, and a one-line `CLAUDE.md` beside it
brings it back. This matches the [documentation](https://code.claude.com/docs/en/memory.md).
A user can change this with the "Project instructions" setting, which a repository cannot see.

Run it again with `node scripts/instruction-loading.mjs`. It uses your Claude account. Use an
ordinary temporary folder: Claude Code did not load instructions from its own scratch folder.
