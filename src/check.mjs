import { judgeApprovals, judgeProof, parseRules, pickLane, proofName } from './lanes.mjs';
import { code, plain } from './markdown.mjs';

// `teralyst check --pr N`: which lane a pull request is in, and what it still needs. It only reads.
//   readCheck(github, number) -> { pullRequest, lane, reasons, lines, approval, proof, unread, missing }
//   formatCheck(result)       -> text for people, with everything from GitHub escaped
// `github` is { owner, name, rest, graphql }, as connect() and connectTo() in src/github.mjs make it.
// The rules come from the default branch, never from the pull request. A fact that cannot be read is never a pass.

const pageLimit = 30;

// Every page of a list. Throws when there are more than `pageLimit` pages, or with `cut` returns what GitHub would give.
/**
 * @param {(path: string) => any} rest
 * @param {string} path
 * @param {{ key?: string, cut?: boolean }} [options]
 */
export function readPages(rest, path, { key, cut = false } = {}) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const found = rest(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const part = key ? found?.[key] : found;
    if (!Array.isArray(part)) throw new Error(`GitHub did not answer ${path} with a list`);
    items.push(...part);
    if (part.length < 100) return items;
    if (page === pageLimit) {
      if (cut) return items;
      throw new Error(`${path} has more than ${pageLimit * 100} results`);
    }
  }
}

// The text of teralyst.json on the default branch, or undefined when it is not there.
function readRules(rest, repo, branch) {
  let file;
  try {
    file = rest(`${repo}/contents/teralyst.json?ref=${encodeURIComponent(branch)}`);
  } catch (error) {
    if (/HTTP 404/.test(error.message)) return undefined;
    throw error;
  }
  if (file?.type !== 'file' || file.encoding !== 'base64') throw new Error('teralyst.json on the default branch is not a file that can be read');
  return parseRules(Buffer.from(file.content, 'base64').toString('utf8'));
}

const peopleQuery = (number) => `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: ${number}) {
      headRefOid
      commits(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { commit {
          authors(first: 20) { pageInfo { hasNextPage } nodes { user { login } } }
          committer { user { login } }
        } }
      }
    }
  }
}`;

// Everyone who authored, co-authored (a Co-authored-by line) or committed a commit of the pull request, and the head GitHub saw.
function readPeople(graphql, number, expected) {
  const logins = new Set();
  let commits = 0;
  let head;
  let after;
  for (let page = 0; page < pageLimit; page += 1) {
    const pull = graphql(peopleQuery(number), after ? { after } : {}).pullRequest;
    if (!pull) throw new Error('GitHub did not return the commits');
    head = pull.headRefOid;
    for (const { commit } of pull.commits.nodes) {
      if (commit.authors.pageInfo.hasNextPage) throw new Error('a commit has more authors than were read');
      for (const person of [...commit.authors.nodes, commit.committer]) if (person?.user?.login) logins.add(person.user.login);
      commits += 1;
    }
    if (!pull.commits.pageInfo.hasNextPage) {
      if (commits !== expected) throw new Error(`GitHub returned ${commits} of the ${expected} commits`);
      return { logins: [...logins], head };
    }
    after = pull.commits.pageInfo.endCursor;
  }
  throw new Error('the pull request has more commits than were read');
}

// What could not be read is kept as a reason, and the thing that needed it is missing.
function attempt(unread, what, read) {
  try {
    return read();
  } catch (error) {
    unread.push({ what, why: error.message.replace(/^gh could not read them: /, '') });
    return undefined;
  }
}

export function readCheck({ owner, name, rest, graphql }, number) {
  const repo = `repos/${owner}/${name}`;
  const unread = [];
  const { default_branch: branch } = rest(repo);
  const pull = rest(`${repo}/pulls/${number}`);
  const head = pull.head.sha;
  const rules = readRules(rest, repo, branch);
  const files = readPages(rest, `${repo}/pulls/${number}/files`, { cut: true });
  const picked = pickLane({ files, changedFiles: pull.changed_files, rules });

  const people = attempt(unread, 'who wrote the commits', () => readPeople(graphql, number, pull.commits));
  const reviews = attempt(unread, 'the reviews', () => readPages(rest, `${repo}/pulls/${number}/reviews`));
  const artifacts = picked.proofAreas.length ? attempt(unread, 'the proof', () => picked.proofAreas.flatMap((area) =>
    readPages(rest, `${repo}/actions/artifacts?name=${encodeURIComponent(proofName(area))}`, { key: 'artifacts' }))) : [];

  // The listings were read one after another. If the pull request moved meanwhile, none of them is trusted.
  const after = rest(`${repo}/pulls/${number}`);
  const moved = after.head.sha !== head || after.changed_files !== pull.changed_files || (people && people.head !== head);
  const final = moved ? pickLane({ files, changedFiles: pull.changed_files, rules, moved }) : picked;
  const settled = !moved;

  const approval = { needed: final.lane !== 'checks', approvers: [], ignored: [] };
  if (approval.needed && settled && reviews) {
    Object.assign(approval, judgeApprovals({
      reviews,
      head,
      author: pull.user?.login,
      written: people?.logins,
      access: (login) => rest(`${repo}/collaborators/${encodeURIComponent(login)}/permission`).permission,
    }));
  }
  const proof = judgeProof(final.proofAreas, settled && artifacts ? artifacts : [], head);

  const missing = [
    ...(approval.needed && !approval.approvers.length ? [{ kind: 'approval' }] : []),
    ...proof.filter(({ found }) => !found).map(({ area, name: artifact, why }) => ({ kind: 'proof', area, artifact, why })),
  ];
  return {
    pullRequest: { number, title: pull.title, state: pull.merged ? 'merged' : pull.state, author: pull.user?.login, head, branch },
    lane: final.lane,
    reasons: final.reasons,
    lines: final.lines,
    approval,
    proof,
    unread,
    missing,
  };
}

const some = (paths, limit = 5) => `${paths.slice(0, limit).map(code).join(', ')}${paths.length > limit ? ` and ${paths.length - limit} more` : ''}`;

function say(reason, { branch }) {
  switch (reason.kind) {
    case 'norules': return `There is no ${code('teralyst.json')} on the default branch (${code(branch)}), so every change is in the person lane.`;
    case 'incomplete': return `${reason.why[0].toUpperCase()}${reason.why.slice(1)}${reason.paths ? `: ${some(reason.paths)}` : ''}.`;
    case 'door': return `One-way doors, which are always in the person lane: ${some(reason.paths)}.`;
    case 'outside': return `Outside every area, which is the person lane: ${some(reason.paths)}.`;
    case 'weakened': return `A check may be deleted, skipped or loosened: ${reason.files.slice(0, 5).map(({ path, why }) => `${code(path)} (${why.join(', ')})`).join('; ')}${reason.files.length > 5 ? ` and ${reason.files.length - 5} more` : ''}.`;
    case 'size': return `${reason.lines} lines changed, which is more than the limit of ${reason.limit}.`;
    default: return `${code(reason.path)} is in the ${reason.lane} lane.`;
  }
}

export function formatCheck(result) {
  const { pullRequest: pull, lane, reasons, lines, approval, proof, unread, missing } = result;
  const out = [
    `Pull request #${pull.number} ${code(pull.title)} by ${plain(pull.author ?? 'unknown')}, ${pull.state}. Latest commit ${pull.head.slice(0, 7)}.`,
    '',
    `Lane: ${lane}`,
    ...reasons.filter((reason) => reason.lane === lane).map((reason) => `- ${say(reason, pull)}`),
    `Lines changed: ${lines}, not counting lockfiles and generated files.`,
    '',
  ];
  if (!missing.length) out.push('Nothing is missing.');
  else {
    out.push('Missing before it may merge:');
    for (const item of missing) {
      out.push(item.kind === 'approval'
        ? '- An approval of the latest commit from another person with write access.'
        : `- Proof for ${code(item.area)}: an unexpired artifact named ${code(item.artifact)} from a run of the latest commit (${item.why}).`);
    }
  }
  if (approval.approvers.length) out.push('', `Approved by: ${approval.approvers.map(plain).join(', ')}.`);
  if (approval.ignored.length) out.push('', `Approvals that do not count: ${approval.ignored.map(({ login, why }) => `${plain(login)} (${why})`).join('; ')}.`);
  if (proof.some(({ found }) => found)) out.push('', `Proof found for: ${proof.filter(({ found }) => found).map(({ area }) => code(area)).join(', ')}.`);
  if (unread.length) out.push('', `Could not read: ${unread.map(({ what, why }) => `${what} (${plain(why)})`).join('; ')}. What depends on it counts as missing.`);
  out.push('', 'The required checks on GitHub still have to pass. This command does not judge them.');
  return `${out.join('\n')}\n`;
}

export function parseRepository(text) {
  const [, owner, name] = /^([\w.-]+)\/([\w.-]+)$/.exec(text) ?? [];
  if (!owner) throw new Error('--repo needs the form owner/name');
  return { owner, name };
}
