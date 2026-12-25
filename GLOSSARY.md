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
