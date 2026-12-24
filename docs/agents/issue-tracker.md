# Issue Tracker

Track specs and implementation issues in GitHub Issues. Resolve the target
repository from its GitHub remote or an explicitly supplied owner and repository.
If neither is available, ask for the target before using the tracker.

Use `gh issue view` with `--comments` to read issues and `gh issue list` to
find open work. When authorized to publish, use `gh issue create` with a
body file for multiline content. Use `gh issue edit` for label changes.

PRs as a request surface: no.

For Wayfinder, use a `wayfinder:map` issue, GitHub sub-issues for child work,
and issue dependencies for blockers. Use the matching `wayfinder:<type>`
label on child issues.
