import { choicesPath } from './choices.mjs';

const proof = 'Finish by planting a bug, showing that the check fails, removing the bug, and showing that it passes.';
const small = 'Open one small pull request per change. Do not mix in other work.';
const kept = 'Always keep licence notices and instructions to tools, such as `@ts-expect-error` and `eslint-disable`.';

const commentRules = {
  none: 'The developer chose to remove no comments, so there is nothing to clean up.',
  noise: `Remove commented-out code and comments that repeat what the code says. Keep every comment that says why, such as "the bank rejects more than 2 decimals". ${kept}`,
  all: `Remove every comment. ${kept} Before you delete a comment that explains why something is done, move that reason into a test name or a clear identifier, or list it in the pull request for the developer.`,
};

export const handoffs = {
  risks: ({ revision }) => ({
    title: 'Test the riskiest code',
    text: `Find the 3 to 5 places in this repository where a bug would hurt most: money, login, permissions, or deleting data. For each one, show me the file and what the code does now, recommend what correct should mean, and ask me to confirm. The code may be wrong, so do not assume it is right.

Then open one small pull request per area, with tests for the behaviour I confirmed. Do not change the code under test. If it disagrees with my answer, report that first, and add the test as a known failure that turns red once the code is fixed, so other work is not blocked. ${proof}

Record each area in ${choicesPath} like this, keeping what is already there:
{ "areas": [{ "path": "src/tax", "risk": "wrong totals", "reviewedAt": "${revision.slice(0, 12)}" }] }`,
  }),
  failing: ({ commands }) => ({
    title: 'Fix the checks that already fail',
    text: `Some of this repository's own checks fail before any change of mine. Run ${commands.map((command) => `\`${command}\``).join(', ')} on a fresh clone and list every failure.

Sort them into: the code is wrong, the test is out of date, or the setup is missing something. Show me the list with your recommendation for each before you change anything, because an old test may describe behaviour I still want.

Do not delete, skip, or loosen a check to make it pass. If one should go, ask me. ${small} When a command passes again, make sure the one command that runs every check includes it.`,
  }),
  instructions: ({ instructionFiles, words }) => ({
    title: 'Shorten the agent instructions',
    text: `Every session in this repository loads ${words.toLocaleString('en-US')} words of instructions from ${instructionFiles.join(' and ')}. Aim for under 300, as a guide and not a limit.

Give every rule one action, and show me the full list to approve before you change anything:
- Enforce: a tool can check it. Add the check, with an error message that says how to fix the problem.
- Move: it matters in one area only. Put it in an AGENTS.md in that folder. Where the repository uses CLAUDE.md, add one next to it that contains "@AGENTS.md", or Claude will not load it.
- Delete: it is vague, out of date, or something the agent would do anyway. Overviews of the codebase usually belong here.
- Keep: it is unusual, matters everywhere, and no tool can check it. Always keep the command that runs every check, because not every agent has the hook.

Delete a rule as "enforced" only after you break it on purpose and the check fails. Use at most two pull requests: one that adds the checks, then one that shortens the text.`,
  }),
  comments: ({ comments = 'noise' }) => ({
    title: 'Clean up comments',
    text: `${commentRules[comments]}

Change comments only, never code. Run every check afterwards. Split the work by folder so each pull request is quick to read.`,
  }),
  problems: () => ({
    title: 'Reduce the old problems',
    text: `This repository records its old lint problems and blocks new ones. Pick the rule whose problems are most likely to be real bugs, fix them in one folder, and remove them from the record. The recorded count must only go down.

If a fix could change behaviour, add a test first. If you are not sure what the behaviour should be, ask me. ${small}`,
  }),
  reviews: ({ self }) => ({
    title: 'Turn past reviews into checks',
    text: `Run \`${self} history\` and follow the instructions it prints. Suggest a check only when at least two pull requests or fix commits show the same problem, and link them.

Show me the list with a recommendation for each before you build anything. Prefer a rule in a tool the repository already uses. If you notice large refactors worth doing, list them, and do not start them. ${proof}`,
  }),
};
