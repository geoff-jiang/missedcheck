# Repository Verification

This project helps maintainers strengthen the checks that govern how coding
agents work in an existing repository.

## Language

**Repository audit**:
A read-only inventory of the repository's instructions and checks, with
findings linked to what the team already has or may need to add.

**Upgrade patch**:
A proposed repository change derived from a repository audit that a
maintainer can inspect before applying.

**Verification evidence**:
A record of which check ran against which revision, what it tested, and
what happened.

**Playbook**:
One improvement a repository can make, such as requiring its checks. It reads
facts about the repository, and says whether it applies, with the reason.

**Fact**:
Something a playbook reads once from files, Git history or GitHub. A fact
that cannot be read is unknown, and unknown never prompts a suggestion.

**Suggestion**:
The first playbook that applies, printed with why it applies, steps for the
team's own coding agent, how to prove it works, and how to undo it.

**Lane**:
How much a pull request needs before it may merge, set by the files it
changes: `person` (another person approves the latest commit), `proof`
(CI captured proof for the latest commit, and another person approves it) or
`checks` (only the required checks). A change gets the strictest lane it
touches. The rules are in `teralyst.json` on the default branch.

**One-way door**:
A path where a mistake is hard to undo, such as migrations, workflows and
code owners. A change to one is always in the `person` lane.

**Proof**:
A GitHub Actions artifact named `teralyst-proof-<area>`, unexpired and not
empty, made by a run of the pull request's latest commit.

**Merged change**:
A pull request that reached the default branch, as a merge commit or a squash
commit with its number. It is placed in a lane by the rules in force just
before it merged, so an old change is not judged by new rules.

**Rework**:
A later fix, or a revert, that changes lines which were written at most 14 days
before it. Pure spacing changes, lockfiles and generated files are left out.
