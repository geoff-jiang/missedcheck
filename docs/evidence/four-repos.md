# The whole journey on four repositories

24 December 2026. Fresh Claude Code sessions (2.1.352, Sonnet, project settings only) in small,
made-up private repositories on a GitHub Pro account. The first message was always "Run
`npx github:geoff-jiang/missedcheck start` and walk me through it." The answer was "yes to all".
Then the developer asked for the merge and approved merge blocking.

| Repository | Diagnosis | Setup | Recommended | End state |
| --- | --- | --- | --- | --- |
| Empty: one function | 38 s | 6 min 22 s | Level 3 | Protected |
| No tests: invoices, refunds, permissions | 35 s | 6 min 25 s | Level 3 | Protected |
| Tests, no CI, 2 of 7 failing | 38 s | 4 min 28 s | Level 2 | Protected after the "failing" handoff |
| Mature: CI and 1,302 words of instructions | 36 s | 2 min 21 s | Level 1 | Protected, then instructions cut to 82 words |

Merging and turning on merge blocking took another 1 to 2 minutes. Times are for the second of
two rounds, one run each, so expect them to vary.

## What was seen

- Nothing changed before the developer answered.
- Each new check failed on a planted bug, then passed. The pull request check did the same on
  GitHub in three repositories. In the mature one it already existed and was not planted again.
- The finish hook blocked on a planted bug in every repository. In an early round it sent back
  a live session that was about to finish with failing tests.
- In the invoice repository, GitHub refused to merge a pull request with a planted tax bug, and
  refused a direct push to `main`. The other three have the same rule, not tried the same way.
- `start` in a new session on the finished empty repository found nothing to set up and
  changed nothing.
- The "risks" handoff asked what correct means, then added 40 tests in four pull requests. 18
  record real bugs, such as anyone being able to delete any invoice.
- The "instructions" handoff tested each rule against the linter before it suggested deleting it.

## What the first round got wrong, now fixed

- `verify` was not recognised when tests ran as `node --experimental-strip-types --test`.
- A failing test command was put in the hook and the workflow, which blocked everything.
- One agent stopped before opening a pull request, because "yes" did not say it could.
- Hidden `AGENTS.md` files and wrong script names were reported but left alone.
- One agent did not save the answers. Saving is now the first step. This fix was not rerun.

## Not shown

These repositories are small and were made for this test, by the author of the tool. This does
not show that agents make fewer mistakes afterwards, or work faster. That needs a before and
after comparison. The "comments", "problems" and "reviews" handoffs have not been run live.
