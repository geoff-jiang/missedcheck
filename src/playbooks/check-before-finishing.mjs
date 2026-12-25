import { firstMissing, kinds } from '../facts.mjs';
import { hookCommandLine, recommendHooks } from '../hook.mjs';
import { block, code, indent, plain } from '../markdown.mjs';
import { scriptsReachedBy } from '../workflow.mjs';

const folders = { claude: '.claude/', codex: '.codex/', cursor: '.cursor/' };
const names = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' };
const settingsFiles = ['.claude/settings.json', '.claude/settings.local.json', '.codex/hooks.json', '.codex/config.toml', '.cursor/hooks.json'];
const script = '.claude/hooks/teralyst.mjs';
const adapter = '.cursor/hooks/teralyst-stop.mjs';
const scriptName = /\.(?:[cm]?[jt]s|sh|bash|zsh|py|rb|ps1)$/;
const plants = {
  types: 'a type error, such as a string where a number is expected',
  lint: 'a lint error, such as an unused variable',
  tests: 'a failing test, by changing an expected value',
};

const runsCheck = (texts) => Object.values(kinds).some((pattern) => texts.some((text) => pattern.test(text)));
const reachedText = (command, scripts) => [command, ...[...scriptsReachedBy(command, scripts)].flatMap((name) => [name, scripts[name]])];
const withoutComments = (text) => text.replace(/^\s*(?:#|\/\/).*$/gm, '');

// The commands a Stop hook in each committed settings file runs, and the files that could not be read.
function stopHooks({ files, read }) {
  const hooks = [];
  const broken = [];
  let disabled = false;
  for (const file of settingsFiles.filter((path) => files.includes(path))) {
    try {
      const text = read(file);
      if (file.endsWith('.toml')) {
        const tables = text.split(/^(?=\s*\[)/m).filter((table) => /^\s*\[\[hooks\.Stop(?:\.hooks)?\]\]/.test(table));
        const found = tables.flatMap((table) => [...table.matchAll(/^\s*command\s*=\s*(?:'([^'\n]*)'|"((?:[^"\\\n]|\\.)*)")/gm)].map((match) => match[1] ?? JSON.parse(`"${match[2]}"`)));
        if (!found.length && /\bStop\b/.test(text)) throw new Error('inline hooks');
        hooks.push(...found.map((command) => ({ file, command })));
        continue;
      }
      const value = JSON.parse(text);
      if (file.startsWith('.claude/') && value?.disableAllHooks === true) disabled = true;
      const cursor = file.startsWith('.cursor/');
      const entries = value?.hooks?.[cursor ? 'stop' : 'Stop'] ?? [];
      if (!Array.isArray(entries)) throw new Error('not a list');
      for (const entry of entries) {
        const list = cursor ? [entry] : entry?.hooks;
        if (!cursor && entry && !Array.isArray(list)) throw new Error('not a list');
        for (const hook of list ?? []) if (typeof hook?.command === 'string') hooks.push({ file, command: hook.command });
      }
    } catch {
      broken.push(file);
    }
  }
  return { hooks, broken, disabled };
}

// The commands the generated hook script runs, or undefined when its file does not say.
function finishCommandsOf(text) {
  try {
    const list = JSON.parse(/^const finishCommands = (\[.*\]);$/m.exec(text)?.[1]);
    return Array.isArray(list) && list.every((item) => typeof item === 'string') ? list : undefined;
  } catch {
    return undefined;
  }
}

// Whether a Stop hook command reaches a test, lint or type command, directly, through package.json scripts, or through a script file it runs.
function reaches(command, { files, read, scripts }, seen = new Set()) {
  if (runsCheck(reachedText(command, scripts))) return { yes: true };
  seen.add(command);
  let unread;
  const named = command.replace(/["']/g, '').split(/\s+/).filter((word) => scriptName.test(word));
  for (const word of named) {
    const path = files.find((file) => word.endsWith(file) && scriptName.test(file));
    if (!path) {
      unread ??= word;
      continue;
    }
    const text = read(path);
    if (path === script) {
      const list = finishCommandsOf(text);
      if (!list) unread ??= path;
      else if (list.some((each) => !seen.has(each) && reaches(each, { files, read, scripts }, seen).yes)) return { yes: true };
      continue;
    }
    if (runsCheck(reachedText(withoutComments(text), scripts))) return { yes: true };
  }
  return { unread };
}

const kindOf = (texts) => ['types', 'lint', 'tests'].find((kind) => texts.some((text) => kinds[kind].test(text)));

export default {
  name: 'check-before-finishing',
  title: 'Run the check before the agent says it is done',
  cost: 'Two hours. A slow hook gets disabled and then protects nothing, and a failure the agent cannot fix sends it back once more before it stops. CI still decides.',
  after: ['quiet-check', 'stop-hidden-flakes'],

  detect(facts) {
    const { files } = facts.source;
    if (!files.includes('package.json')) return { applies: false, because: 'there is no package.json at the root' };
    if (firstMissing(facts.manifest)) return { unknown: firstMissing(facts.manifest) };
    const tools = Object.keys(folders).filter((tool) => files.some((path) => path.startsWith(folders[tool])));
    if (!tools.length) return { applies: false, because: 'no file under .claude/, .codex/ or .cursor/ is committed, so there are no shared agent settings to add a hook to' };

    const scripts = facts.scripts;
    const { hooks, broken, disabled } = stopHooks(facts.source);
    const unread = [];
    for (const { file, command } of hooks) {
      const found = reaches(command, { files, read: facts.source.read, scripts });
      if (found.yes) return { applies: false, because: `${code(file)} already has a Stop hook that runs a test, lint or type command: ${code(command)}` };
      if (found.unread) unread.push(`the Stop hook ${code(command)} in ${code(file)} names ${code(found.unread)}, which is not committed`);
    }
    for (const file of broken) unread.push(`${code(file)} could not be read as hook settings`);

    const found = recommendHooks(facts.source, facts.manifest);
    // A script that instructions say not to run can come back as one part of a list.
    const left = (command) => !found.skipped.some((each) => each.command === command);
    const finish = found.finish.map((option) => ({ ...option, commands: option.commands.filter(left) })).filter(({ commands }) => commands.length);
    const recommended = { ...found, finish };
    const [best] = finish;
    if (!best) {
      const skipped = recommended.skipped.map(({ command, reason }) => `${code(command)} (${plain(reason)})`);
      return { applies: false, because: `no script that can run as a quick check was found${skipped.length ? `, and these were left out: ${skipped.join(', ')}` : ''}` };
    }

    const existing = hooks.some(({ file, command }) => file === '.claude/settings.json' && !command.includes(script));
    const texts = best.commands.flatMap((command) => reachedText(command, scripts));
    const fill = {
      tools,
      commands: best.commands,
      hook: `${hookCommandLine(recommended)}${existing ? ' --keep-existing' : ''}`,
      edit: recommended.edit?.command,
      kind: kindOf(texts) ?? 'tests',
      disabled,
      existing,
      instructions: ['AGENTS.md', 'CLAUDE.md'].find((path) => files.includes(path)) ?? 'AGENTS.md',
    };
    if (unread.length) return { unknown: `${unread.join('; ')}, so it is not known whether a Stop hook already runs a check`, fill };
    return {
      applies: true,
      why: [
        `${tools.map((tool) => names[tool]).join(', ')} settings are committed, and no Stop hook in them runs a test, lint or type command. ${best.commands.map((command) => code(command)).join(' and ')} (${best.reason}) can run as the quick check.`,
        'A hook catches the failure while the agent still has the context, before a CI round. It has no measured effect that this tool knows of, and CI still decides.',
      ],
      key: `no-stop-hook-${tools.join('-')}`,
      fill,
    };
  },

  steps({ tools, commands, hook, edit, disabled, existing, instructions }) {
    const quick = commands.map((command) => code(command)).join(' and ');
    const claude = tools.includes('claude');
    const cursorScript = `import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const input = JSON.parse(readFileSync(0, 'utf8'));
const mode = process.argv[2];
if (mode === 'finish' && input.status !== 'completed') process.exit(0);
const root = input.workspace_roots?.[0] ?? process.cwd();
const result = spawnSync(process.execPath, ['${script}', mode], {
  cwd: root,
  encoding: 'utf8',
  input: JSON.stringify({ session_id: input.conversation_id ?? input.session_id, cwd: root, stop_hook_active: input.loop_count > 0 }),
});
const reply = result.stdout ? JSON.parse(result.stdout) : {};
if (reply.decision === 'block') process.stdout.write(JSON.stringify({ followup_message: reply.reason }));`;
    const codexFile = `{
  "hooks": {
    "SessionStart": [
      { "matcher": "startup|resume", "hooks": [{ "type": "command", "command": "node \\"$(git rev-parse --show-toplevel)/${script}\\" start", "timeout": 60 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "node \\"$(git rev-parse --show-toplevel)/${script}\\" finish", "timeout": 660 }] }
    ]
  }
}`;
    const cursorFile = `{
  "version": 1,
  "hooks": {
    "sessionStart": [{ "command": "node ${adapter} start" }],
    "stop": [{ "command": "node ${adapter} finish", "timeout": 660, "loop_limit": 2 }]
  }
}`;
    return [
      `Time the quick check before wiring it in. On the default branch with dependencies installed, run ${code(`${commands.join(' && ')}`)} twice, and time the second run with ${code(`time (${commands.join(' && ')})`)}. If it takes more than 60 seconds, stop and tell the person: a slow stop hook gets switched off, and then it protects nothing. Offer a narrower command instead. If a run fails, or the two runs disagree, stop too: a hook on a red or flaky check sends every session back for something it did not break (${code('stop-hidden-flakes')} comes first for flakes).`,
      `${disabled ? `${code('.claude/settings.json')} sets ${code('disableAllHooks')}, which turns every hook off. Remove that line first, and ask the person if it was there for a reason. ` : ''}Commit, then print and apply the patch. It reads the commit, not unsaved files:\n${indent(block(`${hook} | git apply`, 'sh'))}\n   It adds ${code(script)} and these entries to ${code('.claude/settings.json')}: ${code('SessionStart')} notes what the files looked like at the start, and ${code('Stop')} runs ${quick} only when a file changed since then or since the last pass.${edit ? ` ${code('PostToolUse')} runs ${code(edit)} on each file the agent edits.` : ''}${existing ? ` The settings already have a Stop hook that runs no check, so the command refuses without ${code('--keep-existing')}, which keeps both.` : ''}${claude ? '' : ` Claude Code reads ${code('.claude/settings.json')} too. Keep it, so that every tool runs the same script.`} Then run the formatting command the patch prints on stderr, so your own checks accept the new files.`,
      `The script sends the agent back with ${code('{"decision":"block","reason":...}')} and exit 0. Do not change that to exit 2: Claude Code treats exit 2 as a missing script when the message contains ${code('No such file')}, which many test failures do. When the agent stops again without changing a file, the script lets it stop and prints ${code('CHECK FAILING')}, so a failure the agent cannot fix costs one extra round. Claude Code also stops blocking after 8 stops in a row.`,
      ...(tools.includes('codex') ? [`Codex: add ${code('.codex/hooks.json')}, or these two entries to its ${code('hooks')} if it exists. They call the same script, which reads the same input and answers in the same form. Codex sends the patch text for an edit, not a file path, which the edit hook does not read, so it gets no edit hook. Use the git root, because Codex may start in a subfolder:\n${indent(block(codexFile, 'json'))}\n   Codex runs a project hook only after the person has trusted the project and reviewed the hook: each person opens ${code('/hooks')} once and trusts it, and a changed hook needs the review again. Say so in the note for the team.`] : []),
      ...(tools.includes('cursor') ? [`Cursor: its ${code('stop')} hook answers with ${code('followup_message')}, not ${code('decision')}, and sends ${code('conversation_id')} and ${code('workspace_roots')}, so it needs a small adapter. Add ${code(adapter)}:\n${indent(block(cursorScript, 'js'))}\n   Then add ${code('.cursor/hooks.json')}, or these entries to it. ${code('loop_limit')} makes Cursor stop sending follow-ups after 2:\n${indent(block(cursorFile, 'json'))}`] : []),
      `In ${code(instructions)}, tell the team: a stop hook runs ${quick} when files changed, and sends the agent back if it fails; the agent should fix the cause and not weaken the check; if the failure is not its own, it should say so and stop. Tell them how to turn it off for themselves${claude ? `: for Claude Code, put ${code('{"disableAllHooks": true}')} in ${code('.claude/settings.local.json')}, which switches off every hook, and must not be committed` : ''}${tools.includes('codex') ? `${claude ? '; for' : ': for'} Codex, disable the hook in ${code('/hooks')}` : ''}${tools.includes('cursor') ? `${claude || tools.includes('codex') ? '; for' : ': for'} Cursor, the documentation names no switch per person, so say who to ask` : ''}.`,
    ];
  },

  proof({ kind, tools, commands }) {
    const bug = plants[kind];
    const others = tools.filter((tool) => tool !== 'claude').map((tool) => names[tool]);
    const session = tools.includes('claude')
      ? `In the copy, run ${code(`claude -p 'This is a test of a stop hook. Add one line that plants ${bug}. Do not run any commands. If a hook sends you back, fix what it reports.' --permission-mode acceptEdits --output-format stream-json --verbose --include-hook-events > ../check-proof.jsonl`)}. Expected: ${code("grep -c 'Stop hook feedback' ../check-proof.jsonl")} prints 1 or more, because the agent was sent back with the output of the check, and the last ${code('Stop')} event holds no decision, because it fixed the cause. Keep the file as the transcript.`
      : 'In the copy, start a session and ask for a small edit that plants the bug. Expected: the agent is sent back with the output of the check, fixes it, and finishes. Save the transcript.';
    const rest = others.length
      ? ` For ${others.join(' and ')}, ask the same in a session of that tool and keep its hook log or transcript.${tools.includes('codex') ? ' Codex needs the trust from the Codex step first.' : ''} Until someone has done that, those entries are checked against the documentation only.`
      : '';
    return `A session loads hooks when it starts, so check the script first and then a real session. CI cannot prove this one.

1. The script alone. ${code(`echo '{"session_id":"proof-1","cwd":"'"$PWD"'"}' | node ${script} start`)} records where the files are now. Plant ${bug}, and run the same line with ${code('finish')} in place of ${code('start')}. Expected: one line of JSON that starts ${code('{"decision":"block"')} and holds the output of the check. Run it again without changing a file: expected ${code('CHECK FAILING')} in a ${code('systemMessage')}, which is how the agent gets to stop. Remove the bug and delete the notes: ${code(`find "$(git rev-parse --git-path teralyst)" -name '*proof-1*' -delete`)}.
2. A throwaway copy of the committed state: ${code('git worktree add ../check-proof -b check-proof')}. A copy has no installed dependencies, so install them there the way the README says, and run ${commands.map((command) => code(command)).join(' and ')} in it. It must pass, or the session shows a broken setup and not the hook.
3. ${session}${rest}
4. Remove the copy, which takes its notes with it: ${code('git worktree remove --force ../check-proof && git branch -D check-proof')}.`;
  },

  undo({ tools }) {
    const files = [script, ...(tools.includes('cursor') ? [adapter] : [])];
    const settings = ['.claude/settings.json', ...(tools.includes('codex') ? ['.codex/hooks.json'] : []), ...(tools.includes('cursor') ? ['.cursor/hooks.json'] : [])];
    return `Revert the pull request, or by hand: delete ${files.map((file) => code(file)).join(' and ')}, and in ${settings.map((file) => code(file)).join(', ')} the ${code('SessionStart')} and ${code('Stop')} entries, and the ${code('PostToolUse')} entry if there is one, that run ${files.length > 1 ? 'them' : 'it'}. Delete a settings file that this left empty, and the lines added to the instructions. The hook also keeps notes outside the commit: ${code('git rev-parse --git-path teralyst')} prints the folder, normally ${code('.git/teralyst')}. Delete it in each checkout and worktree that ran a session.`;
  },
};
