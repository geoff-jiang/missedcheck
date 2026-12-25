<img src="assets/icon.svg" width="64" height="64" alt="">

# Teralyst

Makes your repo safer for coding agents, with your own agent as the guide.

Tell your agent:

> Run `npx github:geoff-jiang/teralyst start` and walk me through it.

It explains what your repo is missing, recommends what to do, and asks you once. Then it sets
up only what you approve, and plants a bug to show that each new check works. For example, it
fixes tests that never run on pull requests, or an agent that says "done" while tests fail.

You can also install it as a skill, and then just ask your agent to make the repo safer:

```sh
npx skills add geoff-jiang/teralyst
```

## What you choose

| Level | Result |
| --- | --- |
| 1. Connect | Claude runs your checks before it finishes |
| 2. Enforce | Pull requests run the same checks |
| 3. Fill gaps | Missing tests, type checks, linting or formatting are added |
| 4. Strengthen | Repeated review comments and past bugs become checks |

You also choose whether to fix old problems now or only block new ones, and whether to clean up
comments. Your agent recommends an answer to each question.

In [trials on four small repos](docs/evidence/four-repos.md), the diagnosis took under a minute
and the setup took 2 to 7 minutes.

## See where you stand

`teralyst status` shows which areas are in which lane, whether GitHub enforces it, what
happened there lately, and one next step. It reads Git, GitHub and `teralyst.json` each time,
keeps nothing, and changes nothing. What it can't read is "unknown", with the reason, and only
what depends on it. GitHub is read with the [GitHub CLI](https://cli.github.com). A made-up example:

```text
## Map

- `apps/web/src/settings`: proof
- `docs`: checks
Everything else is in the person lane. Size limit: 400 lines. One-way doors: `packages/db/migrations`, ...
Not enforced: `teralyst/lane` is not a required check.

## Merged changes

Since 2026-09-26. Each change is judged by the `teralyst.json` that was in force just before it merged.
- person: 12 changes
- proof: 9 changes
- checks: 4 changes, and 6 documentation changes on their own

## Areas

- `apps/web/src/settings` (proof): 9 merged, 612 lines, 3 fixes, 1 revert, 1 reworked within 14 days

## Next step

1 revert in `apps/web/src/settings`, which is in the proof lane. Consider the person lane.
```

Rework means that a later fix changed lines that were written at most 14 days before it.
The history is the last 90 days of the first-parent line of `--ref` (default `HEAD`). Rework
and large histories are bounded, and it says when a part stopped early or took long. `--json`
prints the same as data. Eligible does not mean safe, and only a person changes a lane.

### Sharing what happened

`teralyst status --share` prints a short summary that you may choose to send to us. Teralyst
sends nothing, and the summary is confidential, not anonymous: we would know who sent it.
It holds, for each playbook, how many suggestions were offered, accepted and declined and how
many improvements are still in place; the number of areas in each lane, and fixes and rework,
all as ranges; and the Teralyst version. It never holds repository, people, file, area or branch
names, code, paths, commands, issue text, links, commit IDs or a hash of any of these. It is built
from a fixed list of labels and the names of Teralyst's own playbooks, so a name from an issue or
`teralyst.json` that Teralyst does not know is left out.

## What it suggests

`teralyst suggest` checks nine playbooks in this order and prints the first one that fits. It
says why it applies, and every suggestion comes with steps, a way to prove it works and a way
to undo it. If a fact can't be read, the answer is "unknown" and nothing is suggested.

| Playbook | Suggested when |
| --- | --- |
| `require-checks` | A pull request can merge while its tests, types or lint fail |
| `check-instructions` | `AGENTS.md` or `CLAUDE.md` names files or scripts that don't exist, or is too long |
| `guard-one-way-doors` | Migrations, login, billing or workflows have no owner who must review them |
| `stop-hidden-flakes` | Tests pass on a retry and nobody is told |
| `protect-the-tests` | Many commits add a skip or a silence, or delete a test while its code stays, and no check sends them to a person |
| `fix-needs-failing-test` | Many bug fixes merge without a test |
| `freeze-old-problems` | ESLint or Oxlint lets lint pass with many warnings, and no file holds the old ones |
| `quiet-check` | Lint, types and tests have no single command |
| `one-command-setup` | The app needs a database or many variables, and nothing sets it up |
| `show-your-work` | Screen changes merge without a picture |
| `safe-migrations` | Postgres migrations lock tables or drop columns, and nothing checks for it |
| `smaller-prs` | 30% or more of the recent merged pull requests change more than 400 lines, and nothing limits the size |
| `dependency-wait` | The package manager or Renovate takes in a version published minutes ago |
| `check-before-finishing` | Agent settings are committed, and no Stop hook runs a test, lint or type command |

## Commands

| Command | What it does | Seen working |
| --- | --- | --- |
| `start` | Prints a guide for your coding agent, based on what your repo is missing | [Four repos, from nothing to protected](docs/evidence/four-repos.md) |
| `suggest` | Prints the first improvement that fits your repo: why, steps for your coding agent, how to prove it works, how to undo it. `--all` lists every playbook, `--json` gives data. `--open` turns it into a GitHub issue, and `--workflow` prints a weekly job that does so | [Tests](test/suggest.test.mjs), [issues](test/issues.test.mjs) |
| `status` | Shows the lanes of your areas, what merged in them under the rules of its time, rework, lane moves, and one next step. Read-only. `--json` gives data, `--share` a summary in ranges that you may send us | [Tests](test/status.test.mjs), [measures](test/measures.test.mjs), [share](test/share.test.mjs) |
| `handoff` | Prints a prompt for longer work another agent can do: `risks`, `failing`, `instructions`, `comments`, `problems` or `reviews` | [Tests](test/guide.test.mjs) |
| `audit` | Shows which workflows test pull requests, which lint, type, and format checks they skip, and which agent hooks would fit your repo | Same output every time for the same commit |
| `patch` | Makes your existing tests run on pull requests too | [A bug without it: no checks](https://github.com/geoff-jiang/altcha/pull/2). [The same bug with it: caught](https://github.com/geoff-jiang/altcha/pull/3) |
| `patch --create` | Writes a pull request test workflow when you have none | [Passes on good code](https://github.com/geoff-jiang/math/pull/1), [catches a bug](https://github.com/geoff-jiang/math/pull/2). Also in [jsdiff](https://github.com/geoff-jiang/jsdiff/pull/2), [uPlot](https://github.com/geoff-jiang/uPlot/pull/2), and [Free-LLM](https://github.com/geoff-jiang/Free-LLM/pull/2) |
| `patch --create --run` | Adds the checks pull requests skip, such as `lint` | [Tests](test/create.test.mjs) |
| `hook` | Sends Claude Code back when it tries to finish with failing checks | [Tests](test/hook.test.mjs) |
| `check --pr 12` | Says which lane pull request 12 is in and what it still needs before it may merge. Read-only. `--json` gives data, `--repo owner/name` needs no checkout. Exit code 3 means something is missing | [Tests](test/check.test.mjs), [rules](test/lanes.test.mjs) |
| `history` | Collects past review comments, fixes, and written rules, so your agent can suggest new checks | [Tests](test/history.test.mjs) |
| `advice` | Summarizes the open questions for your coding agent | [Tests](test/cli.test.mjs) |

The linked pull requests are trials in forks, with bugs planted on purpose.

**You stay in control.** The CLI has no AI inside. It prints patches for you to review,
and never edits your files or runs your scripts. When it isn't sure, it asks.

**Works with** Git repos that have a `package.json` at the root. Workflow patches need
GitHub Actions. Hooks need Claude Code on macOS or Linux.

## Block a merge until the right check is done

`teralyst check --pr 12` says which **lane** a pull request is in and what it still needs. The
lanes are set in `teralyst.json` on the default branch, never in the pull request:

| Lane | What a change needs before merging |
| --- | --- |
| `person` (the default) | Another person with write access approves the latest commit |
| `proof` | CI captured proof (an artifact named `teralyst-proof-<area>`) for the latest commit, and another person approves it |
| `checks` | Nothing more than the required checks |

```json
{
  "areas": [{ "path": "docs", "lane": "checks" }, { "path": "apps/web/src/settings", "lane": "proof" }],
  "sizeLimit": 400,
  "oneWayDoors": ["packages/db/migrations"]
}
```

A change gets the strictest lane of the files it touches. Files outside every area, one-way doors
(`teralyst.json`, `.github`, code owners and your own list), changes over `sizeLimit` lines, and changes that delete,
skip or loosen a check are always `person`.

**Set it up** (an administrator reads and applies each step; Teralyst only prints):

```sh
teralyst check --workflow > lane.patch   # two workflows: one runs the check, one tells it about reviews
git apply lane.patch                     # read it first, then commit it to the default branch
teralyst check --ruleset > ruleset.json  # the rule that requires teralyst/lane, from GitHub Actions only
gh api --method POST repos/{owner}/{repo}/rulesets --input ruleset.json
```

The check runs on every pull request into the default branch, after every review, and after any
workflow that makes proof. It posts one status, `teralyst/lane`, on the latest commit, and the run
summary explains it. To start the check after another workflow that makes proof, add that workflow's
name under `workflow_run` in `.github/workflows/teralyst-lane.yml`. It never checks out or runs the
pull request's code. When `teralyst.json` changes on the default branch, every open pull request is
checked again.

**What it blocks:** merging a pull request whose lane needs an approval or proof that is not there.
**What it does not:**

- It does not judge your required checks, which GitHub does. It is not a code review.
- Anyone who can push a workflow to the repository can forge a pass. This guards against mistakes
  and shortcuts, not a determined insider.
- Someone working alone gets advice only, because GitHub does not let anyone approve their own pull
  request, unless their agent has its own account.
- For a pull request that a workflow opened with its own token, GitHub does not start the check when proof is ready.
  Approve after the proof is there, or run "Teralyst lane" once from the Actions tab. Until then it stays blocked.
- Merge queues are not supported: a queue never gets `teralyst/lane` for its own commits.
- On a private repository whose plan has no rulesets, the check runs and only advises.

**To remove it:** delete the ruleset (`gh api repos/{owner}/{repo}/rulesets`, then
`gh api --method DELETE repos/{owner}/{repo}/rulesets/<id>`) and the two workflow files.

## Use it without an agent

Needs Node 22 or later and Git. It isn't on npm yet, so install it from GitHub:

```sh
npm install --global github:geoff-jiang/teralyst
```

Then, in the repo you want to check:

```sh
teralyst audit                  # what checks, hooks, and instructions exist
teralyst patch > upgrade.patch  # propose the change
git apply --check upgrade.patch && git apply upgrade.patch
```

If no workflow tests pull requests at all, write one:

```sh
teralyst patch --create > tests.patch
```

It uses your package manager and your `test` script. First it looks at the checks on
recently merged pull requests, using the [GitHub CLI](https://cli.github.com), and stops if another service such as
CircleCI may already run your tests. If tests need a build first, add
`--before 'npm run build'`. Open the result as a pull request to see it pass before
you merge it.

The usual reasons a new workflow fails are a missing build step, files that exist only
on your machine, and tests that expect your timezone. That is worth knowing too: it means
the tests don't pass for a new contributor either.

If `audit` lists checks that pull requests skip, make sure they pass today, then add them:

```sh
teralyst patch --create --run lint --run typecheck > checks.patch
```

It stays silent when it can't read everything your workflows run, for example Turborepo
or reusable workflows. So "none found" doesn't prove that nothing is skipped.

If every push is already tested, `patch` only adds pull requests from forks, and
the audit says so.

### Make Claude Code run your checks

`audit` recommends hooks for your repo, says which file each suggestion comes
from, and prints the command to paste. For example:

```sh
teralyst hook --finish 'just verify' --edit 'pnpm exec biome check' > hook.patch
git apply hook.patch
```

- **After each edit**, the `--edit` command runs on that file and Claude sees any problems.
- **Before Claude finishes**, the `--finish` commands run. They are skipped
  when nothing changed or the same files already passed.
- **If a check fails**, Claude is sent back once. If it stops again without
  changing anything, for example to ask you a question, you see `CHECK FAILING`.
- **If a check can't run** or takes over 10 minutes, Claude is sent back once,
  then you see `NOT VERIFIED`.

- **If the checks pass but Claude changed them** in that session, for example the `test`
  script or the hook settings, you see `CHECK CHANGED`.

This catches forgotten and failing checks. It warns about changed checks but can't stop
them, and doesn't notice weakened tests. So review those changes, and require the same
checks on pull requests. Files Git ignores are not watched.

The patch adds one script and entries in `.claude/settings.json`. Your other
hooks stay, except exact duplicates, which it names. It affects everyone who uses
Claude Code in the repo. macOS and Linux only.

### Get one suggestion

```sh
teralyst suggest          # the first suggestion that applies
teralyst suggest --all    # every playbook: applies, does not apply, or unknown, with the reason
```

Each suggestion is a playbook: why it applies here, with numbers read from your repo,
steps for your own coding agent, a proof, and an undo. The first one is `require-checks`:
a pull request cannot merge while its tests, type check or lint fail.

Playbooks read files, Git history and the GitHub API. They never run your scripts, edit your
checkout, or use AI. A fact that cannot be read is "unknown", and unknown never prompts a
suggestion. Pull requests and required checks come from the [GitHub CLI](https://cli.github.com),
and commit history needs a full clone, not a shallow one. Bot pull requests and vendored,
generated, example, fixture and template files are left out. "Recent" means the last 60 merged
pull requests or 90 days, whichever is fewer. Pull request titles and bodies are never printed.

### Get a suggestion every week

`teralyst suggest --open` turns the best suggestion into a GitHub issue, and a weekly
GitHub Actions job runs it for you. Without `--open`, `suggest` writes nothing.

To set it up:

```sh
teralyst suggest --workflow > teralyst.patch
git apply teralyst.patch    # adds .github/workflows/teralyst.yml
```

Read the patch, commit it, and run it once from the Actions tab ("Run workflow"). It runs
every Monday after that. Since the package isn't on npm, the job installs it from GitHub at one
exact commit, the newest at the time you ran `--workflow`. The patch shows the commit sha, and
every action in it is pinned to a commit too. Teralyst's two dependencies are pinned to exact versions. To update, run `--workflow` again and replace
the file, or choose a commit with `--pin <sha>`. Nothing moves on its own.

How the issues work:

- At most three suggestions are open at once. The first run opens one, and each later run opens
  at most one more. If the best suggestion has an open issue or was declined, the next one that fits is tried.
- Close an issue as completed to accept it, or as not planned to say no. A "no" is not raised again unless
  the evidence in it changes.
- If you accepted a suggestion and the check finds that it applies again, a new issue says it stopped working.
- A suggestion that no longer applies is left alone. Teralyst never edits or closes an issue.
- Issues are found by the `teralyst` label plus a hidden marker with the playbook and key in the first
  lines of the body. Anyone can write a marker, so an issue without the label is ignored. The label is
  made on the first run. If you edit the marker away, Teralyst no longer sees that issue and may open it again.
- A fact that cannot be read is unknown, and unknown never opens an issue. If the issues cannot be listed, nothing is opened.

The job uses only its own `GITHUB_TOKEN`, with the smallest permissions that read what the playbooks read.
A real run showed which facts each one gives:

| Permission | What it lets the job read |
| --- | --- |
| `contents: read` | The code, the repository's rules (rulesets) and the required checks on its default branch, classic protection included |
| `pull-requests: read` | Recent merged pull requests. Without it the whole query is refused |
| `checks: read` and `statuses: read` | The checks on those pull requests. With only one of them the answer would miss the other kind, so both are granted |
| `actions: read` | Recent workflow runs, for the flaky test playbook |
| `issues: write` | The issues, and the `teralyst` label |

Anything else is unknown, and unknown never opens an issue.

The job needs a full clone (`fetch-depth: 0`), because commit history on a shallow clone is incomplete.
It installs Teralyst outside the checkout and never runs your code or installs your dependencies.

Two runs at the same moment are kept apart by the workflow's `concurrency` group, and the issues are
listed right before one is written. Two runs from different places, such as your laptop and the job, could
still both open the same issue if they list at the same instant. Delete the extra one.

To remove it, delete `.github/workflows/teralyst.yml`. The issues stay. Filter by the
`teralyst` label to find and close them. GitHub also pauses scheduled workflows after 60 days without activity in the repository.

### Find checks worth adding

```sh
teralyst history > history.md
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
help from your coding agent first, share the output of `teralyst advice`.
It contains file paths, job names, and the first words of commands, but no other file contents.

## Develop

```sh
npm ci
npm test
```

## License

[MIT](LICENSE)
