<img src="assets/icon.svg" width="64" height="64" alt="">

# Teralyst

Watch how your repo checks its changes, suggest one improvement at a time, and keep the ones that
are proven. Your own coding agent does the work, and you decide.

Tell your agent:

> Run `npx github:geoff-jiang/teralyst start` and walk me through it.

`start` prints a guide for your agent, filled with facts read from your repo. It makes sure tests
run on pull requests first, and recommends one busy, low-risk area. It asks you once, with a
recommendation for each question, and "yes to all" accepts them. A yes covers branches and pull
requests, never merging, repo settings or moving an area to another lane. Run it once for each
area: when the repo already lists areas, it skips them and offers the next one.

You can also install it as a skill, and then just ask your agent to start:

```sh
npx skills add geoff-jiang/teralyst
```

Teralyst has no AI inside. It reads Git, GitHub and `teralyst.json`, prints text and patches, and
never edits your files or runs your scripts. If you ran it with `npx`, write
`npx github:geoff-jiang/teralyst` where this page says `teralyst`.

## The loop

**Watch.** `teralyst status` shows which areas are in which lane, whether GitHub enforces it, what
merged there, how much of it was reworked, and one next step. What it can't read is "unknown", with
the reason, and only what depends on it. GitHub is read with the [GitHub CLI](https://cli.github.com).
A made-up example:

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

Rework means that a later fix changed lines that were written at most 14 days before it. The
history is the last 90 days of the first-parent line of `--ref` (default `HEAD`). Large histories
are bounded, and it says when a part stopped early. `--json` prints the same as data. Eligible only
means the numbers allow it, and only a person changes a lane.

`teralyst status --share` prints a short summary that you may choose to send to us. Teralyst sends
nothing, and the summary is confidential, not anonymous: we would know who sent it. For each
playbook it holds how many suggestions were offered, accepted and declined, and how many
improvements are still in place. It also holds the number of areas in each lane, and fixes and
rework, as ranges, and the Teralyst version. It never holds repository, people, file, area or
branch names, code, paths, commands, issue text, links, commit IDs or a hash of any of these. It is
built from a fixed list of labels and the names of Teralyst's own playbooks, so a name from an issue
or `teralyst.json` that Teralyst does not know is left out.

**Suggest.** A playbook is one improvement a repo can make. `teralyst suggest` prints the first one
that applies, with why it applies here (numbers read from your repo), steps for your coding agent,
how to prove it works, and how to undo it. `--all` lists every playbook as applies, does not apply
or unknown, with the reason. `--only <playbook>` prints one, and `--json` gives data.

| Playbook | Suggested when |
| --- | --- |
| `tests-on-pull-requests` | `package.json` has tests, and no pull request runs them |
| `require-checks` | A pull request can merge while its tests, types or lint fail |
| `lint-and-types` | 20 or more JavaScript or TypeScript files with no linter, or TypeScript that nothing type-checks |
| `check-instructions` | `AGENTS.md` or `CLAUDE.md` names files or scripts that don't exist, or is too long |
| `guard-one-way-doors` | Migrations, login, billing or workflows have no owner who must review them |
| `stop-hidden-flakes` | Tests pass on a retry and nobody is told |
| `protect-the-tests` | Many commits add a skip or a silence, or delete a test while its code stays, and no check sends them to a person |
| `fix-needs-failing-test` | Many bug fixes merge without a test |
| `freeze-old-problems` | ESLint or Oxlint lets lint pass with many warnings, and no file holds the old ones |
| `ban-pattern` | Reviewers keep asking for the same thing. `suggest` never raises this one: your agent does, from `teralyst history` |
| `review-rules` | People wrote 10 or more review comments in 5 or more recent pull requests and no file says what reviewers check, or such a file exists and the agent instructions don't name it |
| `quiet-check` | Lint, types and tests have no single command |
| `run-one-test` | The tests take a minute or more on GitHub, and no instruction file says how to run one test file |
| `one-command-setup` | The app needs a database or many variables, and nothing sets it up |
| `show-your-work` | Screen changes merge without a picture |
| `boundaries` | Workspaces import each other by file path, or an Electron renderer can import main-process code, and no tool checks it |
| `safe-migrations` | Postgres migrations lock tables or drop columns, and nothing checks for it |
| `dependency-wait` | The package manager or Renovate takes in a version published minutes ago |
| `check-before-finishing` | Agent settings are committed, and no Stop hook runs a test, lint or type command |
| `no-new-any` | TypeScript with 50 or more explicit `any` or `@ts-ignore` and no lint rule at `error` against them, or a tsconfig that turns `strict` off |
| `smaller-prs` | 30% or more of the recent merged pull requests change more than 400 lines, and nothing limits the size |

Playbooks read files, Git history and the GitHub API. They never run your scripts, edit your
checkout, or use AI. A fact that cannot be read is "unknown", and unknown never prompts a
suggestion. An unknown command, such as `tox`, or an action named after a check makes a job unknown,
never "runs no tests". Pull requests and required checks come from the GitHub CLI, and history needs a
full clone, not a shallow one. Bot pull requests and vendored, generated, example, demo, fixture and
template files are left out. "Recent" means the last 60 merged pull requests or 90 days, whichever is fewer.
Pull request titles and bodies are never printed.

**Decide.** Suggestions are advice. Lanes are what the team chooses, in `teralyst.json` on the
default branch, never in a pull request:

| Lane | What a change needs before merging |
| --- | --- |
| `person` (the default) | Another person with write access approves the latest commit |
| `proof` | CI captured proof (an artifact named `teralyst-proof-<area>`) for the latest commit, and another person approves it |
| `checks` | Nothing more than the required checks |

```json
{
  "areas": [{ "path": "docs", "lane": "checks" }, { "path": "apps/web/src/settings", "lane": "proof" }],
  "sizeLimit": 400,
  "oneWayDoors": ["packages/db/migrations"],
  "adopted": [{ "playbook": "show-your-work", "area": "apps/web/src/settings", "provenBy": "https://github.com/acme/widgets/actions/runs/123" }],
  "skipped": [{ "playbook": "dependency-wait", "reason": "Renovate already waits 3 days" }]
}
```

A change gets the strictest lane of the files it touches. Files outside every area, one-way doors
(`teralyst.json`, `.github`, code owners and your own list), changes over `sizeLimit` lines, and
changes in which it sees a check deleted, skipped or loosened are always `person`, and so are files
GitHub shows no lines of (except images, fonts and the like) and submodules. A `package.json` that
only changes versions, metadata or adds a script doesn't count as loosened. It reads patches with
fixed rules, so it stops honest mistakes and not someone who hides a skip on purpose. Lock files and
generated files are not counted as lines. `teralyst check --pr 12` says which lane pull request 12 is
in and what it still needs. Read-only, `--json` gives data, `--repo
owner/name` needs no checkout, and exit code 3 means something is missing.

**Prove.** A suggestion is done when the check it adds has been seen to fail. The playbook says
how: plant the bug, watch the check fail on GitHub, remove the bug. `patch` and `hook` print patches
for the two basics: tests that run on pull requests, and a finish check for your agent (below).

**Remember.** Record what was proven in `adopted`, with a link to the failing run. A link to an
Actions run is shown as such, and anything else as "shown by the team". Before an area can move to the
`proof` lane, `status` opens the link, and the run must have failed. `status` runs the check of
each playbook again 30 days later and says whether it is still in place. `teralyst history` collects
past review comments, fixes, reverts and written rules, so your agent can suggest checks from what
reviewers keep saying.

Record a "no" in `skipped`, with the playbook and the reason. `suggest`, the weekly job and `start`
then leave it out until someone removes the entry, and `suggest --all` still lists it with the reason
and what it found. If `teralyst.json` cannot be read, the weekly job opens nothing.

## Commands

| Command | What it does |
| --- | --- |
| `start` | Prints the guide for your coding agent. Changes nothing |
| `suggest` | The first playbook that applies. `--all`, `--only <playbook>`, `--json`. `--open` opens it as a GitHub issue, and `--workflow` prints a weekly job that does so. `--pin <sha>` picks the Teralyst commit that job installs |
| `status` | Lanes, merged changes, rework, lane moves and one next step. `--json`, or `--share` for a summary in ranges |
| `check` | `--pr <number>` reads one pull request. `--post` posts `teralyst/lane` from a workflow. `--workflow` prints the workflows that do that, `--ruleset` the rule that requires it. `--repo <owner/name>` needs no checkout, and `--pin <sha>` works as for `suggest` |
| `patch` | Makes your existing tests run on pull requests too. `--workflow <path>` chooses between workflows. `--create` writes a workflow when you have none, with `--no-other-tests`, `--before <command>` and `--run <script>` |
| `hook` | Sends Claude Code back when it tries to finish with failing checks. `--finish <command>`, `--edit <command>`, `--keep-existing` |
| `history` | Review comments, fixes and written rules, for your agent to turn into checks |
| `remove` | Lists what Teralyst put in your repo and how to take each part out. Deletes nothing |

Every command takes the checkout as its last argument (default `.`) and `--ref <commit>` (default
`HEAD`; uncommitted changes are ignored). Exit codes: 0 done, 1 error, 2 a maintainer decision is
needed, 3 `check` found something missing. Run `teralyst --help` for every flag. It needs Node 22 or
later and Git, and a `package.json` at the root. Workflow patches need GitHub Actions, and the hook
needs Claude Code on macOS or Linux. It isn't on npm yet, so install it from GitHub if you want the
command on your PATH:

```sh
npm install --global github:geoff-jiang/teralyst
```

## Tests on pull requests

```sh
teralyst patch > upgrade.patch
git apply --check upgrade.patch && git apply upgrade.patch
```

`patch` adds `pull_request` to a workflow that already tests pushes. If no workflow tests pull
requests at all, write one:

```sh
teralyst patch --create > tests.patch
```

It uses your package manager and your `test` script. GitHub Actions is free for public repositories on
standard runners; in a private one, runs use your plan's minutes. GitHub holds the first run of a new
contributor until a maintainer approves it. First it looks at the checks on recently
merged pull requests and stops if another service such as CircleCI may already run your tests. If
tests need a build first, add `--before 'npm run build'`. To run lint or a type check too, add
`--run lint --run typecheck`. Open the result as a pull request to see it pass before you merge it.
The usual reasons a new workflow fails are a missing build step, files that exist only on your
machine, and tests that expect your timezone. That is worth knowing too: it means the tests don't
pass for a new contributor either.

`patch` exits with code 2 when it needs a decision, for example when two workflows qualify. Pass
`--workflow <path>` to decide. It never extends a workflow that has secrets, a token that can write or a
self-hosted runner, because any of its steps might deploy. Use `--create` there, or read the steps and
add `pull_request` by hand.

## Make Claude Code run your checks

```sh
teralyst hook --finish 'just verify' --edit 'pnpm exec biome check' > hook.patch
git apply hook.patch
```

Without `--finish`, it prints the command it recommends for your repo and stops.

- **After each edit**, the `--edit` command runs on that file and Claude sees any problems.
- **Before Claude finishes**, the `--finish` commands run. They are skipped when nothing changed or
  the same files already passed.
- **If a check fails**, Claude is sent back once. If it stops again without changing anything, for
  example to ask you a question, you see `CHECK FAILING`.
- **If a check can't run** or takes over 10 minutes, Claude is sent back once, then you see
  `NOT VERIFIED`.
- **If the checks pass but Claude changed them** in that session, for example the `test` script or
  the hook settings, you see `CHECK CHANGED`.

This catches forgotten and failing checks. It warns about changed checks but can't stop them, and
doesn't notice weakened tests. So review those changes, and require the same checks on pull
requests. Files Git ignores are not watched. The patch adds one script and entries in
`.claude/settings.json`. Your other hooks stay, except exact duplicates, which it names. It affects
everyone who uses Claude Code in the repo.

## Block a merge until the right check is done

An administrator reads and applies each step. Teralyst only prints:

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
- For a pull request that a workflow opened with its own token, GitHub does not start the check when
  proof is ready. Approve after the proof is there, or run "Teralyst lane" once from the Actions
  tab. Until then it stays blocked.
- Merge queues are not supported: a queue never gets `teralyst/lane` for its own commits.
- On a private repository whose plan has no rulesets, the check runs and only advises.

## Get a suggestion every week

`teralyst suggest --open` turns the best suggestion into a GitHub issue, and a weekly GitHub Actions
job runs it for you. Without `--open`, `suggest` writes nothing.

```sh
teralyst suggest --workflow > teralyst.patch
git apply teralyst.patch    # adds .github/workflows/teralyst.yml
```

Read the patch, commit it, and run it once from the Actions tab ("Run workflow"). It runs every
Monday after that. Since the package isn't on npm, the job installs it from GitHub at one exact
commit, the newest at the time you ran `--workflow`. The patch shows the commit sha, and every
action in it is pinned to a commit too. Teralyst's two dependencies are pinned to exact versions.
To update, run `--workflow` again and replace the file, or choose a commit with `--pin <sha>`.
Nothing moves on its own.

- At most three suggestions are open at once. The first run opens one, and each later run opens at
  most one more. If the best suggestion has an open issue or was declined, the next one that fits is
  tried.
- Close an issue as completed to accept it, or as not planned to say no. A "no" is not raised again
  unless the evidence in it changes. For a "no" that stays, add the playbook to `skipped`.
- If you accepted a suggestion and the check finds that it applies again, a new issue says it
  stopped working.
- A suggestion that no longer applies is left alone. Teralyst never edits or closes an issue.
- Issues are found by the `teralyst` label plus a hidden marker with the playbook and key in the
  first lines of the body. Anyone can write a marker, so an issue without the label is ignored. The
  label is made on the first run. If you edit the marker away, Teralyst no longer sees that issue
  and may open it again.
- A fact that cannot be read is unknown, and unknown never opens an issue. If the issues cannot be
  listed, nothing is opened.

The job uses only its own `GITHUB_TOKEN`, with the smallest permissions that read what the
playbooks read:

| Permission | What it lets the job read |
| --- | --- |
| `contents: read` | The code, the repository's rules (rulesets) and the required checks on its default branch, classic protection included |
| `pull-requests: read` | Recent merged pull requests. Without it the whole query is refused |
| `checks: read` and `statuses: read` | The checks on those pull requests. With only one of them the answer would miss the other kind, so both are granted |
| `actions: read` | Recent workflow runs, for the flaky test playbook |
| `issues: write` | The issues, and the `teralyst` label |

Anything else is unknown, and unknown never opens an issue. The job needs a full clone
(`fetch-depth: 0`), because commit history on a shallow clone is incomplete. It installs Teralyst
outside the checkout and never runs your code or installs your dependencies. Two runs at the same
moment are kept apart by the workflow's `concurrency` group, and the issues are listed right before
one is written. Two runs from different places, such as your laptop and the job, could still both
open the same issue if they list at the same instant. Delete the extra one. GitHub also pauses
scheduled workflows after 60 days without activity in the repository.

## Remove it

`teralyst remove` reads the repo and GitHub and prints what Teralyst put there, and how to take
each part out: the rule that requires the check, the workflows, the finish hook and its script,
`teralyst.json`, the line it adds to your agent instructions, the label, and the skill. It deletes
nothing. The playbooks your team adopted are yours, so it lists them with the command that prints
each one's own undo.

## Develop

```sh
npm ci
npm test
```

## License

[MIT](LICENSE)
