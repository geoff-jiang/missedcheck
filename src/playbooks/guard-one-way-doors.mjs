import { posix } from 'node:path';
import { firstMissing, isOwn } from '../facts.mjs';
import { block, code, indent } from '../markdown.mjs';

// GitHub reads the first of these and ignores the others.
const ownerFiles = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
const templateFile = /^(?:\.github\/|docs\/)?pull_request_template\.md$/i;
const validOwner = /^@[\w.-]+(?:\/[\w.-]+)?$|^[^\s@#]+@[^\s@#]+$/;

// Folders a hard-to-undo change lives in. The first one on a path decides.
const kindOfFolder = { migrations: 'migrations', auth: 'auth', billing: 'billing', terraform: 'infrastructure', k8s: 'infrastructure', kubernetes: 'infrastructure', helm: 'infrastructure', pulumi: 'infrastructure', ansible: 'infrastructure' };
const kinds = ['migrations', 'workflows', 'auth', 'billing', 'infrastructure', 'schema'];
// Documents, tests, screens and translations sit in folders with the same names and are not doors.
const aside = /(?:^|\/)(?:docs?|tests?|__tests__|e2e|specs?|stories|components|ui|locales?|i18n|translations|messages|mocks?|__mocks__|public|assets|static|styles|emails?|cypress|playwright)\/|\.(?:test|spec|stories|snap)\./;
const text = /\.(?:md|mdx|txt|png|jpe?g|gif|svg|ico)$/;
const screen = /\.(?:json|css|scss|html|tsx|jsx|vue|svelte)$/;

// CODEOWNERS cannot name `[id]`, a space or a `#`, so a folder with one becomes `*`.
const writable = (pattern) => pattern.split('/').map((part) => (/[[\]\s#]|^!/.test(part) ? '*' : part)).join('/');

// A door as { kind, pattern }, where pattern is the CODEOWNERS line that would cover it, or undefined.
const doorOf = (path) => {
  const door = findDoor(path);
  return door && { ...door, pattern: writable(door.pattern) };
};

function findDoor(path) {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return { kind: 'workflows', pattern: '/.github/workflows/' };
  if (aside.test(path) || text.test(path)) return undefined;
  const folders = path.split('/').slice(0, -1);
  const first = folders.findIndex((folder, index) => kindOfFolder[folder] || (folder === 'migrate' && folders[index - 1] === 'db'));
  if (first >= 0) {
    const kind = kindOfFolder[folders[first]] ?? 'migrations';
    return kind === 'infrastructure' || !screen.test(path) ? { kind, pattern: `/${folders.slice(0, first + 1).join('/')}/` } : undefined;
  }
  const file = posix.basename(path);
  if (file.endsWith('.tf')) return { kind: 'infrastructure', pattern: folders.length ? `/${folders.join('/')}/` : '/*.tf' };
  if (/^(?:openapi|swagger)\.(?:json|ya?ml)$|^schema\.(?:graphql|gql)$/.test(file)) return { kind: 'schema', pattern: `/${path}` };
  if (file.endsWith('.proto')) return { kind: 'schema', pattern: `/${[...folders, '*.proto'].join('/')}` };
  return undefined;
}

// The folders and files that are hard to undo in a list of paths, by the rules above, as paths from the root. Patterns with a wildcard are left out.
export const doorPaths = (files) => [...new Set(files.filter((path) => isOwn(path) && !/[\n\r]/.test(path)).map((path) => doorOf(path)?.pattern.replace(/^\//, '').replace(/\/$/, '')).filter((path) => path && !/[*?]/.test(path)))];

// One CODEOWNERS pattern as GitHub reads it: like .gitignore, but `*` stops at `/`, and a folder's files are covered
// unless the last part has a wildcard (`docs/*` leaves `docs/a/b.md` out).
function patternToRegExp(pattern) {
  const folderOnly = pattern.endsWith('/');
  const body = pattern.replace(/^\//, '').replace(/\/$/, '');
  const anchored = pattern.startsWith('/') || body.includes('/');
  const wildcardEnd = /[*?]/.test(body.split('/').at(-1));
  const text = body.replace(/\*\*\/|\/\*\*$|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => ({ '**/': '(?:.*/)?', '/**': '/.*', '**': '.*', '*': '[^/]*', '?': '[^/]' })[token] ?? `\\${token}`);
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${text}${folderOnly ? '/.*' : wildcardEnd ? '' : '(?:/.*)?'}$`);
}

// Lines of a CODEOWNERS file as { pattern, owners, matches }. A line GitHub cannot read is skipped, like GitHub does.
function readOwners(text) {
  return text.split(/\r?\n/).flatMap((line) => {
    const [pattern, ...words] = line.trim().split(/\s+/);
    if (!pattern || pattern.startsWith('#') || pattern.startsWith('!') || pattern.includes('[')) return [];
    const comment = words.findIndex((word) => word.startsWith('#'));
    const owners = comment < 0 ? words : words.slice(0, comment);
    return owners.every((owner) => validOwner.test(owner)) ? [{ pattern, owners, matches: patternToRegExp(pattern) }] : [];
  });
}

// The last line that matches wins, and a line without owners takes the owners away.
const ownersOf = (lines, path) => lines.findLast(({ matches }) => matches.test(path))?.owners ?? [];

const list = (items) => items.map((item) => code(item)).join(', ');
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const shown = 8;
const describe = ({ pattern, files, unowned }) => `${code(pattern)} (${unowned.length === files.length ? plural(files.length, 'file') : `${unowned.length} of ${files.length} files`})`;

function ruleset(branch) {
  return {
    name: 'Code owner review',
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: [`refs/heads/${branch}`], exclude: [] } },
    rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, require_code_owner_review: true, require_last_push_approval: false, required_review_thread_resolution: false } }],
    bypass_actors: [],
  };
}

const commentIn = (file) => (/\.(?:sql|lua|hs)$/.test(file) ? '-- ' : /\.(?:py|rb|ya?ml|tf|sh|toml|ex|exs)$/.test(file) ? '# ' : /\.(?:json|proto)$/.test(file) ? '' : '// ');

export default {
  name: 'guard-one-way-doors',
  title: 'Send hard-to-undo changes to a named person',
  cost: 'An hour. An owner on holiday blocks work, so use a team.',
  after: [],

  detect(facts) {
    const { files, read } = facts.source;
    const found = new Map();
    for (const path of files.filter((file) => !/[\n\r]/.test(file))) {
      const door = isOwn(path) && doorOf(path);
      if (door) found.set(door.pattern, { ...door, files: [...(found.get(door.pattern)?.files ?? []), path] });
    }
    if (!found.size) return { applies: false, because: 'no migrations, workflows, auth, billing, infrastructure or API schema files were found' };

    const location = ownerFiles.find((path) => files.includes(path));
    let lines = [];
    if (location) {
      try {
        lines = readOwners(read(location));
      } catch {
        return { unknown: `${location} could not be read` };
      }
    }
    const doors = [...found.values()].map((door) => ({ ...door, unowned: door.files.filter((path) => !ownersOf(lines, path).length) }))
      .sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || b.files.length - a.files.length || (a.pattern < b.pattern ? -1 : 1));

    const merged = facts.pullRequests();
    if (firstMissing(merged)) return { unknown: `who merged or reviewed pull requests could not be read: ${firstMissing(merged)}` };
    const counts = new Map();
    for (const { people, mergedBy, reviewers } of merged) {
      for (const person of [mergedBy, ...reviewers]) if (people.includes(person)) counts.set(person, (counts.get(person) ?? 0) + 1);
    }
    if (counts.size < 2) {
      return { applies: false, because: `fewer than 2 people merged or reviewed a pull request in the last 90 days (${plural(merged.length, 'merged pull request')} read), and an author cannot approve their own pull request` };
    }

    const review = facts.ownerReview();
    if (firstMissing(review)) return { unknown: `the branch rules could not be read: ${firstMissing(review)}` };
    const { branch } = review;
    if (review.unavailable) {
      return { applies: false, because: 'GitHub does not offer code owners or branch rules for a private repository on this plan, so no owner could be asked or required' };
    }
    const open = doors.filter(({ unowned }) => unowned.length);
    if (!open.length && review.unreadable) {
      return { unknown: `every hard-to-undo path has an owner, but ${code(branch)} is protected and this tool cannot read the classic branch protection, so it cannot tell whether it requires code owner review (it needs the Administration permission)` };
    }
    if (!open.length && review.required) return { applies: false, because: `every hard-to-undo path has an owner in ${code(location)}, and ${code(branch)} requires code owner review` };

    const total = open.reduce((sum, { unowned }) => sum + unowned.length, 0);
    const where = `${open.slice(0, 4).map(describe).join(', ')}${open.length > 4 ? ` and ${open.length - 4} more` : ''}`;
    const why = [
      open.length
        ? `${plural(total, 'file')} that are hard to undo ${total === 1 ? 'has' : 'have'} no owner${location ? ` in ${code(location)}` : ' because the repository has no CODEOWNERS file'}: ${where}.`
        : `Every hard-to-undo path has an owner in ${code(location)}, but a pull request can still merge without them.`,
      review.required ? `${code(branch)} already requires code owner review.` : review.unreadable ? `${code(branch)} is protected, and this tool cannot read whether that protection requires code owner review.` : `${code(branch)} does not require code owner review, so an owner is asked but not needed.`,
      `${plural(counts.size, 'person', 'people')} merged or reviewed in the last ${merged.length} merged pull requests, so someone other than the author can approve.`,
    ];
    const example = (open[0] ?? doors[0]).files;
    const template = files.find((path) => templateFile.test(path));
    let asks = false;
    try {
      asks = Boolean(template) && /one-way|two-way/i.test(read(template));
    } catch { /* an unreadable template is treated as one without the question */ }
    const fill = {
      branch, location, others: ownerFiles.filter((path) => path !== location && files.includes(path)), doors, open, review,
      people: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([person, count]) => ({ person, count })),
      template, asks, example: example.findLast((file) => /\.(?:sql|[cm]?[jt]s|py|rb|go|tf|ya?ml|proto)$/.test(file)) ?? example.at(-1), ruleset: ruleset(branch),
    };
    const unowned = [...new Set(open.map(({ kind }) => kind))];
    return { applies: true, why, key: `${open.length ? `unowned ${unowned.join(' ')}` : 'owned'}${review.required ? '' : review.unreadable ? ', owner review unknown' : ', owner review off'}`, fill };
  },

  steps({ branch, location, others, doors, open, review, people, template, asks, ruleset: json }) {
    const target = location ?? '.github/CODEOWNERS';
    const listing = (open.length ? open : doors).slice(0, shown).map((door) => `   - ${describe(door)}, ${door.kind}`);
    const lines = [...open.map(({ pattern }) => `${pattern} @owner`), `/${target} @owner`, '/teralyst.json @owner'];
    return [
      `List the paths in this repository that cannot be undone with ${code('git revert')}, and ask the person which ones truly are. This tool found these ${open.length ? 'without an owner' : 'with owners'}${doors.length > shown && !open.length || open.length > shown ? `, ${shown} of ${(open.length ? open : doors).length}` : ''}:\n${listing.join('\n')}\n   It matches folder names, so it also lists some that are not: a screen, a test or a translation in an ${code('auth')} folder. Keep a path only if a mistake there cannot be taken back, such as a dropped column, a changed login rule, a secret in a workflow or a published API. Keep the list short, or owners start approving without reading. Ask who owns each one${people.length ? `. People who merged or reviewed lately: ${people.map(({ person, count }) => `${code(person)} (${count})`).join(', ')}` : ''}. An owner cannot approve their own pull request, so name a team (${code('@org/team')}) when the repository is in an organization.`,
      `${location ? `Edit ${code(location)}, which is the file GitHub uses${others.length ? `. ${list(others)} will be ignored, so merge it into ${code(location)} and delete it` : ''}` : `There is no CODEOWNERS file, so create ${code(target)}`}. Add these lines at the end, one per kept path, with the owner the person named in place of ${code('@owner')}. The last matching line wins, so they must come after any ${code('*')} line, and a line without an owner takes ownership away, so never leave one empty. ${code('/teralyst.json')} is where Teralyst keeps the team's decisions, and the line does nothing while there is no such file:\n${indent(block(lines.join('\n')))}\n   ${open.some(({ files, unowned }) => unowned.length < files.length) ? 'A path listed as "x of y files" is partly owned already: put its line above the lines that own part of it, so those keep winning. ' : ''}Then check that every owner is accepted: ${code('gh api repos/{owner}/{repo}/codeowners/errors?ref=<your branch>')} must list no errors, and each owner needs write access. Open a pull request into ${code(branch)}, because GitHub reads CODEOWNERS from the branch a pull request goes into.`,
      review.required ? `${code(branch)} already requires code owner review, so the admin has nothing to change.`
        : review.unreadable
          ? `The admin looks in Settings → Branches and Settings → Rules → Rulesets, because this tool could not read the classic branch protection on ${code(branch)}. If "Require review from Code Owners" is already on, there is nothing to change. If a rule requires pull request reviews, tick it there; if none does, import this ruleset:\n${indent(block(JSON.stringify(json, null, 2), 'json'))}`
        : review.reviews
          ? `The admin ticks "Require review from Code Owners" in the existing rule that requires pull request reviews on ${code(branch)}: Settings → Rules → Rulesets, or Settings → Branches. Do not add a second rule.`
          : `The admin turns on code owner review. No rule on ${code(branch)} asks for reviews yet. Write this ruleset as JSON, show it to the person, and do not apply it. Owners are asked for the paths they own and nobody else is required to review, but every change to ${code(branch)} then has to be a pull request, also from admins and release bots:\n${indent(block(JSON.stringify(json, null, 2), 'json'))}\n   The admin applies it in Settings → Rules → Rulesets → New ruleset → Import a ruleset, or with ${code('gh api --method POST repos/{owner}/{repo}/rulesets --input ruleset.json')}. As written nobody can bypass it, not even admins; add them to ${code('bypass_actors')} only if the team asks.`,
      template && asks ? `${code(template)} already asks about one-way and two-way doors, so leave it alone.`
        : `${template ? `Add to ${code(template)}, after the lines it has and without changing them` : `Create ${code('.github/pull_request_template.md')} with`}:\n${indent(block('- [ ] Is this a one-way or two-way door?\n- [ ] How do we undo it?', 'md'))}`,
    ];
  },

  proof({ branch, example, review }) {
    const mark = commentIn(example);
    return `After the CODEOWNERS change is in ${code(branch)}, run ${code(`git switch -c teralyst-proof-doors ${branch}`)} and add a line ${code(`${mark}check`)} to ${code(example)}. Commit, push, open a draft pull request into ${code(branch)}, and mark it ready, because GitHub does not ask owners to review a draft. Expected: ${code('gh pr view --json reviewRequests,mergeStateStatus')} names the owner under ${code('reviewRequests')} and gives ${code('mergeStateStatus')} ${code('BLOCKED')}${review.required ? '' : ' once the admin has turned code owner review on'}. If the owner opened the pull request, GitHub neither asks them nor blocks the merge, so open it from someone else's account. Close the pull request without merging and delete the branch.`;
  },

  undo({ location, review }) {
    return `Delete the lines from ${code(location ?? '.github/CODEOWNERS')} (or the file, if you created it) and the two lines from the pull request template, in a pull request.${review.required ? '' : ` The admin turns code owner review off again: find the ruleset with ${code('gh api repos/{owner}/{repo}/rulesets')} and delete it with ${code('gh api --method DELETE repos/{owner}/{repo}/rulesets/<id>')}, or untick "Require review from Code Owners" in the rule they ticked it in.`}`;
  },
};
