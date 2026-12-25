---
name: teralyst
description: Choose one area of a repository and improve how its changes are checked, one pull request at a time, with Teralyst's guide. Use when the user asks to start Teralyst, to find missing checks or CI, or to check the work of coding agents, or mentions teralyst.
---

Run this in the repository and follow what it prints:

```sh
npx github:geoff-jiang/teralyst start
```

It needs Node 22 or later, Git, and a `package.json` at the root. It reads committed files and
prints text. It changes nothing. If it cannot run, tell the user why instead of guessing its advice.
To take Teralyst out of a repository later, run `npx github:geoff-jiang/teralyst remove`.
