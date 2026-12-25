import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { check, isManifest, maxLines, packagesOf, pointsAt } from '../../examples/check-instructions.mjs';
import { instructionFile, otherCi } from '../audit.mjs';
import { example } from '../examples.mjs';
import { isOwn } from '../facts.mjs';
import { code, shell } from '../markdown.mjs';
import { scriptsReachedBy } from '../workflow.mjs';

// A command or script that names an instruction file and also checks something, or is named for checking them.
const checksInstructions = /(?=.*(?:check|lint|valid|verify))(?=.*(?:(?:AGENTS|CLAUDE|GEMINI)\.md|copilot-instructions|\.cursor\/rules))|(?:agents?|instructions?)[-_.:]?(?:check|lint|valid)|(?:check|lint|valid\w*)[-_.:]?(?:agents?|instructions?)/is;

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const where = ({ file, line, text }) => `${code(file)} line ${line}: ${code(text)}`;
const shown = 5;

export default {
  name: 'check-instructions',
  title: 'Keep agent instructions true and short',
  cost: 'An hour. Cutting a rule that mattered is possible, so list every deletion in the pull request.',
  after: [],

  detect(facts) {
    const { source } = facts;
    const instructions = source.files.filter((path) => instructionFile.test(path) && isOwn(path));
    if (!instructions.length) return { applies: false, because: 'the repository has no AGENTS.md, CLAUDE.md or rules file' };

    const { packages } = facts; // The root and its workspaces. One of these that cannot be read leaves the answer open.
    const hasManifest = source.files.includes('package.json');
    if (hasManifest && (packages.missing || packages.some(({ manifest }) => manifest.missing))) {
      return { unknown: `a package.json could not be read, so it is not known which scripts exist: ${packages.missing ?? packages.find(({ manifest }) => manifest.missing).manifest.missing}` };
    }
    const texts = source.readAll([...instructions, ...source.files.filter(isManifest)]);
    const manifests = packagesOf(source.files, (path) => texts.get(path));
    const unread = instructions.find((path) => !texts.has(path));
    if (unread) return { unknown: `${code(unread)} could not be read` };
    const read = (path) => texts.get(path) ?? source.read(path);
    const { references, dead, long } = check({ root: source.root, files: source.files, instructions, read, packages: manifests });
    if (!dead.length && !long.length) {
      return { applies: false, because: `every path ${manifests.length ? 'and script ' : ''}the instruction files name exists${manifests.length ? '' : ' (there is no package.json to compare scripts with)'}, and no root file is over ${maxLines} lines` };
    }

    const { workflows } = facts;
    const broken = Array.isArray(workflows) ? workflows.find(({ missing }) => missing)?.missing : workflows.missing;
    if (broken) return { unknown: `the workflows cannot be read (${broken}), so it is not known whether a check of the instruction files already runs` };
    const scripts = facts.scripts.missing ? {} : facts.scripts;
    const inCi = workflows.some(({ jobs }) => jobs.some(({ commands }) => commands.some((command) => [command, ...[...scriptsReachedBy(command, scripts)].flatMap((name) => [name, scripts[name]])].some((part) => checksInstructions.test(part)))));
    if (inCi) return { applies: false, because: 'a workflow already checks the instruction files' };
    if (source.files.some((path) => otherCi.test(path))) return { unknown: 'the repository uses a CI system this tool cannot read, so it is not known whether a check of the instruction files already runs' };

    const paths = dead.filter(({ kind }) => kind === 'path').length;
    const why = [
      ...(dead.length ? [`${plural(dead.length, 'reference')} in the instruction files ${dead.length === 1 ? 'is' : 'are'} dead: ${plural(paths, 'path')} and ${plural(dead.length - paths, 'script')} that nothing in the repository matches. An agent follows what these files say and does not correct it.`] : []),
      ...dead.slice(0, shown).map((reference) => `${where(reference)} ${reference.kind === 'path' ? 'matches no tracked file or folder' : 'is no script in any package.json'}.`),
      ...(dead.length > shown ? [`${dead.length - shown} more dead ${dead.length - shown === 1 ? 'reference' : 'references'}.`] : []),
      ...long.map(({ file, lines }) => `${code(file)} has ${lines} lines, over the ${maxLines} a root file should stay under.`),
    ];

    const evidence = [...new Set([...dead.map(({ file, text }) => `${file}\0${text}`), ...long.map(({ file }) => `long\0${file}`)])].sort();
    const key = `${[dead.length && 'dead-references', long.length && 'long-root-file'].filter(Boolean).join('+')}:${createHash('sha1').update(evidence.join('\n')).digest('hex').slice(0, 8)}`;

    const claudeAtRoot = instructions.includes('CLAUDE.md');
    const fill = {
      dead: dead.map(({ file, line, kind, text }) => ({ file, line, kind, text })),
      long,
      runScript: `${facts.manager.missing ? 'npm' : facts.manager} run`,
      hasManifest,
      folder: source.files.find((path) => /^\w[\w-]*\//.test(path))?.split('/')[0] ?? 'docs',
      checkScript: typeof scripts.check === 'string' ? scripts.check : undefined,
      // A mention of a file that only one file matches, so renaming that file breaks it.
      sample: references.find(({ target, dead: gone }) => target && !gone && !instructions.includes(target)),
      // Two files with their own text, which can disagree.
      twoTexts: claudeAtRoot && instructions.includes('AGENTS.md') && !pointsAt('CLAUDE.md', read('CLAUDE.md'), source.files),
      // Claude Code does not load a nested AGENTS.md when the root CLAUDE.md is the only file it reads.
      hidden: claudeAtRoot ? instructions.filter((path) => path.endsWith('/AGENTS.md') && !/(?:^|\/)(?:skills?|\.[^/]+)\//.test(path) && !instructions.includes(`${posix.dirname(path)}/CLAUDE.md`)).map((path) => posix.dirname(path)) : [],
      claudeAtRoot,
      // A job that already runs lint, which is where one more check fits. A job that calls another workflow has no steps of its own.
      job: workflows.flatMap(({ path, jobs }) => jobs.map(({ id, runs }) => ({ file: path, id, runs }))).find(({ id, runs }) => runs.includes('lint') && !id.includes('/')),
    };
    return { applies: true, why, key, fill };
  },

  steps({ dead, long, runScript, hasManifest, checkScript, twoTexts, hidden, claudeAtRoot, job }) {
    const script = 'scripts/check-instructions.mjs';
    const place = job ? `the ${code(job.id)} job in ${code(job.file)}, which runs lint` : 'a pull request job';
    const needs = ' That job must check out the whole repository, because the script reads the files Git tracks.';
    const wire = !hasManifest
      ? `Run it in the repository's own check command or in ${place}.${needs}`
      : checkScript
        ? `Add ${code(`"check:instructions": "node ${script}"`)} to ${code('scripts')} in package.json, and append ${code(`&& ${runScript} check:instructions`)} to ${code('check')}, which is now ${code(checkScript)}. Make sure a pull request job runs ${code(`${runScript} check`)}.${needs}`
        : `Add ${code(`"check:instructions": "node ${script}"`)} to ${code('scripts')} in package.json. This repository has no ${code('check')} script, so also add a step that runs ${code(`${runScript} check:instructions`)} to ${place}.${needs}`;
    return [
      ...(dead.length ? [`Fix or delete each dead reference, and check whether the advice around it is still true. A dead path inside a folder tour or a stack list goes away with the next step:\n${dead.map((reference) => `   - ${where(reference)}`).join('\n')}`] : []),
      `Delete what the code already shows: folder tours, lists of the stack, and general advice.${long.length ? ` Start with ${long.map(({ file, lines }) => `${code(file)} (${lines} lines)`).join(' and ')} and bring it under ${maxLines}.` : ''} Write every deletion in the pull request, so a reviewer can bring one back.`,
      `Move a rule that is only about one folder into an ${code('AGENTS.md')} in that folder.${claudeAtRoot ? ` Claude Code does not load it while the root ${code('CLAUDE.md')} is the file it reads, so put a ${code('CLAUDE.md')} that holds only ${code('@AGENTS.md')} next to it.${hidden.length ? ` These folders have an ${code('AGENTS.md')} and no ${code('CLAUDE.md')} beside it, so Claude Code does not see them: ${hidden.slice(0, shown).map((dir) => code(dir)).join(', ')}${hidden.length > shown ? ` and ${hidden.length - shown} more` : ''}.` : ''}` : ''}`,
      `For a rule that a lint rule can enforce, turn that lint rule on and delete the text. If the rule is off or only a warning here and existing code would fail it, keep the text.`,
      `Keep the commands an agent cannot guess, surprising local rules, and one-way doors such as deploys, migrations and deleting data.`,
      ...(twoTexts ? [`${code('AGENTS.md')} and ${code('CLAUDE.md')} both hold text. Move what only ${code('CLAUDE.md')} says into ${code('AGENTS.md')}, then make ${code('CLAUDE.md')} one line, ${code('@AGENTS.md')}, or a link: ${code('ln -sf AGENTS.md CLAUDE.md')}. Either way the text counts once.`] : []),
      `Copy ${example('check-instructions.mjs')} to ${code(script)}. It lists each dead path and script with file and line, and fails when a root file is over ${maxLines} lines. It reads Git's tracked files and needs no install. ${wire}`,
    ];
  },

  proof({ sample, hasManifest, folder }) {
    // The package script needs the repository's install, and the script itself needs none.
    const command = code('node scripts/check-instructions.mjs');
    if (!sample) {
      return `Add a line with ${hasManifest ? `a script that does not exist, such as ${code('npm run not-a-script')}` : `a backticked path that does not exist in a folder that does, such as ${code(`\`${folder}/not-here.md\``)}`}, to the root instruction file and run ${command}. Expected: it fails and names that file and line. Remove the line.`;
    }
    const moved = `${sample.target}.moved`;
    return `Rename a file that an instruction file mentions: ${code(`git mv ${shell(sample.target)} ${shell(moved)}`)}. Run ${command}. Expected: it fails and names ${code(`${sample.file}:${sample.line}`)} and ${code(sample.text)}. Then run ${code(`git mv ${shell(moved)} ${shell(sample.target)}`)} and ${command} again. Expected: it passes.`;
  },

  undo() {
    return `Revert the pull request. To remove only the check, delete ${code('scripts/check-instructions.mjs')}, its script in package.json, the part of the ${code('check')} script that calls it, and the step that runs it. The text that was cut is in Git history: ${code('git log -p -- AGENTS.md')}.`;
  },
};
