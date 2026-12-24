---
name: missedcheck
description: Set up checks, hooks and pull request tests that make a repository safer for coding agents. Use when the user asks to make a repo safe, agent-friendly or agent-first, to find missing checks or CI, or mentions missedcheck.
---

Run this in the repository and follow what it prints:

```sh
npx github:geoff-jiang/missedcheck start
```

It needs Node 22 or later, Git, and a `package.json` at the root. It reads committed files and
prints text. It changes nothing. If it cannot run, tell the user why instead of guessing its advice.
