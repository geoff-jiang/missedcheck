import { gh, gitHubRepository, openRepository } from './history.mjs';

// What one repository answers on GitHub. Tests pass in a stand-in with the same shape.
export const connectTo = (repository) => ({ ...repository, rest: gh, graphql: openRepository(repository) });
export const connect = (root) => connectTo(gitHubRepository(root));

export const recent = { pullRequests: 60, days: 90 };

// { branch, names } of the required checks, or { unavailable } when this plan has none for a private repository.
// Throws when GitHub refuses either call.
export function readRequired(rest, { owner, name }, branch) {
  const path = `repos/${owner}/${name}`;
  const ref = encodeURIComponent(branch);
  try {
    const classic = rest(`${path}/branches/${ref}`).protection?.required_status_checks;
    const rules = rest(`${path}/rules/branches/${ref}`);
    const names = [
      ...(classic?.contexts ?? []),
      ...(classic?.checks ?? []).map(({ context }) => context),
      ...rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context)),
    ];
    return { branch, names: [...new Set(names)] };
  } catch (error) {
    if (/upgrade to github/i.test(error.message)) return { unavailable: true, branch };
    throw error;
  }
}

// { branch, required, reviews }: whether a rule on the branch requires code owner review, and whether any rule requires reviews at all.
// { unavailable } when this plan has no rules for a private repository. Throws when GitHub refuses a call.
// `unreadable` means the branch is protected, rules do not require it, and classic protection, which only an admin
// (or a token with the Administration permission, never the workflow token) can read, might.
export function readOwnerReview(rest, { owner, name }, branch) {
  const path = `repos/${owner}/${name}`;
  const ref = encodeURIComponent(branch);
  let all;
  try {
    all = rest(`${path}/rules/branches/${ref}`);
  } catch (error) {
    if (/upgrade to github/i.test(error.message)) return { unavailable: true, branch };
    throw error;
  }
  const rules = all.filter(({ type }) => type === 'pull_request').map(({ parameters }) => parameters);
  let classic;
  let blind = false;
  try {
    classic = rest(`${path}/branches/${ref}/protection`).required_pull_request_reviews;
  } catch (error) {
    // 404 means both "not protected" and "you may not look", and rules mark a branch as protected too.
    if (!/HTTP (?:403|404)/.test(error.message)) throw error;
    blind = Boolean(rest(`${path}/branches/${ref}`).protected);
  }
  const required = [...rules, classic ?? {}].some((rule) => rule.require_code_owner_review || rule.require_code_owner_reviews);
  return { branch, required, reviews: rules.length > 0 || Boolean(classic), unreadable: blind && !required };
}

const pullRequestsQuery = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 50, after: $after, states: MERGED, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title body mergedAt updatedAt
        author { login __typename }
        mergedBy { login __typename }
        reviews(first: 20) { nodes { author { login __typename } } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        files(first: 100) { totalCount nodes { path additions deletions changeType } }
      }
    }
  }
}`;

const isBot = (author) => author?.__typename === 'Bot' || /\[bot\]$/.test(author?.login ?? '');

// The last 60 merged pull requests, or 90 days if that is fewer, without bots.
// One request holds 50 pull requests with their files. A pull request with more than 100 files is marked truncated.
export function readPullRequests(graphql, now = Date.now()) {
  const since = now - recent.days * 864e5;
  const found = [];
  let after;
  for (let page = 0; page < 10; page += 1) {
    const { nodes, pageInfo } = graphql(pullRequestsQuery, after ? { after } : {}).pullRequests;
    found.push(...nodes.filter(({ author, mergedAt }) => !isBot(author) && Date.parse(mergedAt) >= since));
    found.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
    // Pages come newest-updated first, and a pull request is never merged after its last update. A comment after the merge
    // moves an old pull request up, so go on until no later page can hold one merged after the 60th.
    const reach = found.length < recent.pullRequests ? since : Date.parse(found[recent.pullRequests - 1].mergedAt);
    if (!pageInfo.hasNextPage || Date.parse(nodes.at(-1).updatedAt) < reach) break;
    after = pageInfo.endCursor;
  }
  return found.slice(0, recent.pullRequests).map((pr) => ({
    number: pr.number,
    title: pr.title,
    body: pr.body,
    mergedAt: pr.mergedAt,
    author: pr.author?.login,
    mergedBy: pr.mergedBy?.login,
    reviewers: [...new Set(pr.reviews.nodes.map(({ author }) => author?.login).filter(Boolean))],
    people: [...new Set([pr.mergedBy, ...pr.reviews.nodes.map(({ author }) => author)].filter((who) => who && !isBot(who)).map(({ login }) => login))],
    checks: pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
    files: pr.files.nodes,
    filesTotal: pr.files.totalCount,
    truncated: pr.files.totalCount > pr.files.nodes.length,
  }));
}

export const rerunLimits = { days: 14, workflows: 5, pages: 3, runs: 50, checked: 30, confirmed: 5 };

// Pull request runs of the first 5 workflows in `paths` from the last 14 days: how many, and which passed on a later attempt after an
// earlier attempt failed. GitHub requests: at most 3 pages for each workflow, then at most 2 for each of the newest 30 runs that passed on a later attempt.
export function readReruns(rest, { owner, name }, paths, now = Date.now()) {
  const since = `${new Date(now - rerunLimits.days * 864e5).toISOString().slice(0, 19)}Z`;
  const base = `repos/${owner}/${name}/actions`;
  let total = 0;
  const runs = [];
  for (const path of [...paths].slice(0, rerunLimits.workflows)) {
    for (let page = 1; page <= rerunLimits.pages; page += 1) {
      const found = rest(`${base}/workflows/${encodeURIComponent(path.replace(/^.*\//, ''))}/runs?event=pull_request&created=%3E%3D${since}&per_page=100&exclude_pull_requests=true&page=${page}`);
      if (page === 1) total += found.total_count;
      runs.push(...found.workflow_runs.map((run) => ({ ...run, path })));
      if (found.workflow_runs.length < 100) break;
    }
  }
  const reruns = [];
  if (total >= rerunLimits.runs) {
    const passed = runs.filter(({ run_attempt: attempt, conclusion }) => attempt > 1 && conclusion === 'success').slice(0, rerunLimits.checked);
    for (const { id, run_attempt: attempt, html_url: url, path } of passed) {
      if ([...new Set([attempt - 1, 1])].some((earlier) => rest(`${base}/runs/${id}/attempts/${earlier}`).conclusion === 'failure')) reruns.push({ id, attempt, url, path });
      if (reruns.length === rerunLimits.confirmed) break;
    }
  }
  return { runs: total, reruns };
}

export const testTimeLimits = { workflows: 3, runs: 5 };

// The longest test step of each of the newest pull request runs that passed, in seconds. `wanted` is [{ path, steps }], with the step names as GitHub shows them.
// At most 1 request for each of the first 3 workflows, and 1 for each of their newest 5 runs.
export function readTestTimes(rest, { owner, name }, wanted) {
  const base = `repos/${owner}/${name}/actions`;
  return wanted.slice(0, testTimeLimits.workflows).flatMap(({ path, steps }) => {
    const { workflow_runs: runs } = rest(`${base}/workflows/${encodeURIComponent(path.replace(/^.*\//, ''))}/runs?event=pull_request&status=success&per_page=${testTimeLimits.runs}`);
    const seconds = runs.flatMap(({ id }) => {
      const took = rest(`${base}/runs/${id}/jobs?per_page=100`).jobs.flatMap((job) => job.steps ?? [])
        .filter((step) => step.conclusion === 'success' && steps.includes(step.name)).map((step) => (Date.parse(step.completed_at) - Date.parse(step.started_at)) / 1000);
      return took.length ? [Math.max(...took)] : [];
    }).sort((a, b) => a - b);
    return seconds.length ? [{ path, runs: seconds.length, median: seconds[Math.floor(seconds.length / 2)] }] : [];
  });
}

export const checksQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(last: 15, states: MERGED) { nodes { commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      ... on StatusContext { context }
      ... on CheckRun { name checkSuite { app { name } workflowRun { id } } }
    } } } } } } } }
  }
}`;

// Checks on merged pull requests that no workflow file explains, such as CircleCI.
export function outsideChecks(pullRequests) {
  const checks = pullRequests.flatMap(({ commits }) => commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []);
  return [...new Set(checks.filter(({ checkSuite }) => !checkSuite?.workflowRun)
    .map(({ context, name, checkSuite }) => context ?? `${checkSuite?.app?.name ?? 'unknown app'}: ${name}`))].sort();
}
