import { appendFileSync, readFileSync } from 'node:fs';
import { formatCheck, readCheck, readPages } from './check.mjs';
import { readRequired } from './github.mjs';

// `teralyst check --post`, run by the workflow: read the event, check the pull requests it is about, and post `teralyst/lane` on their latest commits.
//   postLane(github, { eventName, event, runUrl, summary }) -> { posted, failed }
//   readEvent(env) -> { eventName, event, runUrl, summary } from GITHUB_EVENT_NAME, GITHUB_EVENT_PATH and the other variables of a run
// From a workflow_run payload only the head repository and the commit are used. Everything else is read from the API.

export const context = 'teralyst/lane';

const withoutGh = (error) => String(error.message).replace(/^gh could not read them: /, '');
const oneLine = (text, limit) => {
  const line = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 3)}...` : line;
};

// GitHub keeps the first 140 characters of a status description.
export function describe({ lane, missing }) {
  const needs = missing.map((item) => (item.kind === 'approval' ? 'an approval from another person' : `proof for ${item.area}`));
  return oneLine(needs.length ? `${lane} lane: needs ${needs.join(' and ')}` : `${lane} lane: nothing more is needed`, 140);
}

export function readEvent(env) {
  const { GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: path, GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: run, GITHUB_STEP_SUMMARY: summary } = env;
  if (!eventName || !path) throw new Error('--post needs to run in a GitHub Actions workflow, which sets GITHUB_EVENT_NAME and GITHUB_EVENT_PATH');
  return {
    eventName,
    event: JSON.parse(readFileSync(path, 'utf8')),
    runUrl: server && repository && run ? `${server}/${repository}/actions/runs/${run}` : undefined,
    summary: summary ? (text) => appendFileSync(summary, `${text}\n`) : () => {},
  };
}

const whole = (value, what) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`the event has no usable ${what}`);
  return value;
};

// The pull requests an event is about, each { number, head }, with the head only when they were listed. A pull request of a fork has no link from a workflow_run, so those are found by head repository and commit.
/** @returns {{ number: number, head?: string }[]} */
function targets({ owner, name, rest }, eventName, event, branch) {
  const open = (wanted = (_pull) => true) => readPages(rest, `repos/${owner}/${name}/pulls?state=open&base=${encodeURIComponent(branch)}`).filter(wanted).map(({ number, head }) => ({ number, head: head?.sha }));
  switch (eventName) {
    case 'pull_request_target':
      // Editing a title or a description changes nothing that is checked. Changing the target does.
      return event.action === 'edited' && !event.changes?.base ? [] : [{ number: whole(event.pull_request?.number, 'pull request number') }];
    case 'workflow_run': {
      const { head_sha: head, head_repository: repository } = event.workflow_run ?? {};
      if (!/^[0-9a-f]{40}$/.test(head ?? '')) throw new Error('the event has no usable commit');
      const id = whole(repository?.id, 'head repository');
      return open((pull) => pull.head?.sha === head && pull.head.repo?.id === id);
    }
    case 'push': return event.ref === `refs/heads/${branch}` ? open() : [];
    case 'workflow_dispatch': return open();
    default: throw new Error(`--post does not handle the ${eventName} event`);
  }
}

// What a person reading the run summary should know about whether this result can block a merge.
function enforcement(github, branch) {
  const notes = [];
  try {
    const required = readRequired(github.rest, github, branch);
    if (required.unavailable) notes.push('The plan of this repository has no required checks for a private repository, so this result only advises.');
    else if (!required.names.includes(context)) notes.push(`Nothing requires ${context} on ${branch} yet, so this result only advises. \`teralyst check --ruleset\` prints the ruleset that does.`);
  } catch {}
  try {
    if (github.rest(`repos/${github.owner}/${github.name}/rules/branches/${encodeURIComponent(branch)}`).some(({ type }) => type === 'merge_queue')) {
      notes.push(`${branch} uses a merge queue, which is not supported: a queue never gets ${context} for its own commits, so requiring it stalls the queue.`);
    }
  } catch {}
  return notes;
}

export function postLane(github, { eventName, event, runUrl, summary = (_text) => {} }) {
  const { owner, name, rest } = github;
  const repo = `repos/${owner}/${name}`;
  const status = (sha, state, description) => rest(`${repo}/statuses/${sha}`, '--method', 'POST', '-f', `state=${state}`, '-f', `context=${context}`, '-f', `description=${description}`, ...(runUrl ? ['-f', `target_url=${runUrl}`] : []));
  const branch = rest(repo).default_branch;
  const pulls = targets(github, eventName, event, branch);
  const posted = [];
  const failed = [];
  // Until there is an answer, an old success must not stand. All of them first: a run that stops half way leaves the rest pending.
  const pending = new Set();
  const wait = (sha) => {
    if (pending.has(sha)) return;
    status(sha, 'pending', 'Checking the lane');
    pending.add(sha);
  };
  for (const { head } of pulls.filter((pull) => pull.head)) {
    try {
      wait(head);
    } catch {} // Tried again below, where a refusal is reported.
  }
  for (const { number: pull, head: listed } of pulls) {
    let head = listed;
    try {
      const found = rest(`${repo}/pulls/${pull}`);
      if (found.state !== 'open' || found.base.ref !== branch) continue;
      head = found.head.sha;
      wait(head);
      const result = readCheck(github, pull);
      if (rest(`${repo}/pulls/${pull}`).head.sha !== result.pullRequest.head) {
        posted.push({ number: pull, head: result.pullRequest.head, skipped: 'a newer commit came in, and it has its own run' });
        continue;
      }
      const state = result.missing.length ? 'failure' : 'success';
      const description = describe(result);
      summary([`## Pull request #${pull}`, '', formatCheck(result), ...enforcement(github, branch).map((note) => `> ${note}`), ''].join('\n'));
      status(result.pullRequest.head, state, description);
      pending.delete(head); // Another pull request may have the same commit, and its check starts from pending too.
      posted.push({ number: pull, head: result.pullRequest.head, state, description });
    } catch (error) {
      failed.push({ number: pull, why: withoutGh(error) });
      // A broken check is an error on the commit, never the success that was there before.
      if (head) {
        try {
          status(head, 'error', oneLine(`The lane check broke: ${withoutGh(error)}`, 140));
        } catch {}
      }
    }
  }
  return { posted, failed };
}
