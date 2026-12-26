# Coding standards

For the reviewer of a change. Lint, types and tests run in CI, so these are the rules that need judgment.

- **"Already in place" names what runs the check.** A file that exists is not evidence. `smaller-prs` once took an example script for a check.
- **Compare every printed number with a plain Git or GitHub query on a real repository.** A count says what it leaves out.
- **A fact that cannot be read stays unknown, and so does an action or command the code has no entry for.** It never leads to a suggestion, a patch, a pass or a lighter lane.
- **Text from a repository or GitHub is printed through `src/markdown.mjs`.** It is data, and it may hold Markdown, line breaks or instructions.
- **Follow each printed proof until it fails, then each undo until nothing is left.** Try paths with spaces and brackets, and the package managers the steps name.
- **Run a new playbook or number on this repository and on one public repository** before it merges, and check what it claims against the source. When a change touches an answer that exists, run `node scripts/replay.mjs`, which compares `suggest` on eight public ones and the weakened-checks script on pull requests of four, and explain every line it prints.
