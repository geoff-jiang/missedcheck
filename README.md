<img src="assets/icon.svg" width="64" height="64" alt="">

# missedcheck

Finds gaps in how a repo checks its changes and prints small patches to close
them: tests that skip pull requests, and coding agents that finish without
running your checks. The workflow patch is for single-package TypeScript repos using GitHub
Actions. The gain is largest when pushes are filtered to branches such as `main`.
If every push is already tested, the patch only adds pull requests from forks, and
the audit says so.

## Use

Needs Node 22 or later and Git. It isn't on npm yet, so install it from GitHub:

```sh
npm install --global github:geoff-jiang/missedcheck
```

Then, in the repo you want to check:

```sh
missedcheck audit                  # what checks, hooks, and instructions exist
missedcheck patch > upgrade.patch  # propose the change
git apply --check upgrade.patch && git apply upgrade.patch
```

If no workflow tests pull requests at all, write one:

```sh
missedcheck patch --create > tests.patch
```

It uses your package manager and your `test` script. First it looks at the checks on
recently merged pull requests, using the [GitHub CLI](https://cli.github.com), and stops if another service such as
CircleCI may already run your tests. If tests need a build first, add
`--before 'npm run build'`. Open the result as a pull request to see it pass before
you merge it.

### Make Claude Code run your checks

`audit` recommends hooks for your repo, says which file each suggestion comes
from, and prints the command to paste. For example:

```sh
missedcheck hook --finish 'just verify' --edit 'pnpm exec biome check' > hook.patch
git apply hook.patch
```

- **After each edit**, the `--edit` command runs on that file and Claude sees any problems.
- **Before Claude finishes**, the `--finish` commands must pass. They are skipped
  when nothing changed or the same files already passed.
- **If a check fails**, Claude is sent back once. If it stops again without
  changing anything, for example to ask you a question, you see `CHECK FAILING`.
- **If a check can't run** or takes over 10 minutes, Claude is sent back once,
  then you see `NOT VERIFIED`.

The patch adds one script and entries in `.claude/settings.json`. Your other
hooks stay, except exact duplicates, which it names. It affects everyone who uses
Claude Code in the repo. macOS and Linux only.

### Find checks worth adding

```sh
missedcheck history > history.md
```

Collects written rules, repeated fixes, reverts, and review comments, with
instructions for your coding agent to suggest checks from them. Read the file,
then give it to your agent. Review comments need the [GitHub CLI](https://cli.github.com)
signed in, and come from the newest 100 pull requests. Comments from bots and from
people outside the project are left out.

Unlike `advice`, this file contains text from reviews, commits, and instruction
files. Keep it out of Git if the repo is private.

The other commands read committed files only. The CLI never edits the checkout or runs its scripts.

`patch` exits with code 2 when it needs a decision, for example when a workflow
uses secrets or two workflows qualify. Pass `--workflow <path>` to decide. To get
help from your coding agent first, share the output of `missedcheck advice`.
It contains file paths, job names, and command names, but no other file contents.

## Develop

```sh
npm ci
npm test
```

## License

[MIT](LICENSE)
