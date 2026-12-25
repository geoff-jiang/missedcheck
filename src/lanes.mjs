import { weakenedChecks } from '../examples/weakened-checks.mjs';

// Pure rules for `teralyst check`: nothing here reads GitHub. src/check.mjs does that and passes in what it found.
//   parseRules(text)                                -> { areas, sizeLimit, oneWayDoors, adopted, skipped }, or throws an Error that names the problem
//   pickLane({ files, changedFiles, rules, moved }) -> { lane, reasons, lines, proofAreas }
//   judgeApprovals({ reviews, head, author, written, access }) -> { approvers, ignored }
//   judgeProof(areas, artifacts, head, now)         -> [{ area, name, found, why }]
//   proofName(area)                                 -> the artifact name that is proof for an area
//   changedLines(files)                             -> the lines counted for the size limit
// `files` are GitHub's pull request files, `reviews` its reviews, `artifacts` its Actions artifacts.
// Anything that could not be read must not be passed as if it were empty: pass `rules: undefined` only for "no teralyst.json".

export const laneNames = ['person', 'proof', 'checks'];
const strictness = { person: 2, proof: 1, checks: 0 };
const strictest = (lanes) => lanes.reduce((best, lane) => (strictness[lane] > strictness[best] ? lane : best), 'checks');

export const defaultSizeLimit = 400;
export const proofName = (area) => `teralyst-proof-${area.replaceAll('/', '-')}`;

const fail = (message) => {
  throw new Error(`teralyst.json: ${message}`);
};

function readPath(value, where) {
  if (typeof value !== 'string' || !value) fail(`${where} must be a path`);
  const shown = JSON.stringify(value);
  if (/[\u0000-\u001f\u007f\\*?]/.test(value)) fail(`${where} ${shown} has a character that is not read as part of a path (a pattern with * or ? is not read, so write a folder or one file)`);
  if (value.split('/').some((part) => !part || part === '.' || part === '..')) fail(`${where} ${shown} must be a path from the repository root, such as docs or docs/README.md, with no leading or trailing /`);
  return value;
}

function readList(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`"${name}" must be a list`);
  return value;
}

function readEntry(value, name, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`each entry of "${name}" must be an object`);
  const unknown = Object.keys(value).find((key) => !fields.includes(key));
  if (unknown) fail(`"${name}" has an entry with "${unknown}", which is not read. Known: ${fields.join(', ')}`);
  return value;
}

export function parseRules(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    fail(`it is not valid JSON (${error.message})`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('it must hold one JSON object');
  const older = Object.keys(data).filter((key) => ['level', 'oldProblems', 'comments', 'reviewedAt'].includes(key));
  if (older.length) fail(`${older.map((key) => `"${key}"`).join(', ')} ${older.length === 1 ? 'was a setting' : 'were settings'} of an older Teralyst and ${older.length === 1 ? 'is' : 'are'} not used any more. Delete ${older.length === 1 ? 'it' : 'them'}, and list the areas of this version: areas, sizeLimit, oneWayDoors, adopted, skipped. \`teralyst start\` says how`);
  const unknown = Object.keys(data).find((key) => !['areas', 'sizeLimit', 'oneWayDoors', 'adopted', 'skipped'].includes(key));
  if (unknown) fail(`"${unknown}" is not read. Known: areas, sizeLimit, oneWayDoors, adopted, skipped`);

  const areas = readList(data.areas, 'areas').map((entry) => {
    const { path, lane } = readEntry(entry, 'areas', ['path', 'lane']);
    if (!laneNames.includes(lane)) fail(`area ${JSON.stringify(path)} needs a lane of ${laneNames.join(', ')}`);
    return { path: readPath(path, 'area'), lane };
  });
  const names = new Map();
  for (const { path } of areas) {
    const key = proofName(path).toLowerCase();
    if (names.has(key)) fail(`areas ${JSON.stringify(names.get(key))} and ${JSON.stringify(path)} would share the proof name ${proofName(path)}`);
    names.set(key, path);
  }

  const { sizeLimit = defaultSizeLimit } = data;
  if (!Number.isSafeInteger(sizeLimit) || sizeLimit < 1) fail('"sizeLimit" must be a whole number of lines, 1 or more');
  const oneWayDoors = readList(data.oneWayDoors, 'oneWayDoors').map((path) => readPath(path, 'one-way door'));
  const adopted = readList(data.adopted, 'adopted').map((entry) => {
    const item = readEntry(entry, 'adopted', ['playbook', 'area', 'provenBy']);
    for (const field of ['playbook', 'area', 'provenBy']) if (typeof item[field] !== 'string' || !item[field]) fail(`each entry of "adopted" needs a "${field}"`);
    return { playbook: item.playbook, area: item.area, provenBy: item.provenBy };
  });
  const skipped = readList(data.skipped, 'skipped').map((entry) => {
    const { playbook, reason } = readEntry(entry, 'skipped', ['playbook', 'reason']);
    for (const [field, value] of Object.entries({ playbook, reason })) if (typeof value !== 'string' || !value.trim()) fail(`each entry of "skipped" needs a "${field}"`);
    return { playbook, reason };
  });
  return { areas, sizeLimit, oneWayDoors, adopted, skipped };
}

// The rules at the revision that `facts` reads: null without a teralyst.json, and { missing } when it cannot be read.
export function currentRules({ source: { files, read } }) {
  if (!files.includes('teralyst.json')) return null;
  try {
    return parseRules(read('teralyst.json'));
  } catch (error) {
    return { missing: error.message };
  }
}

// Some checkouts do not tell letter case, or two ways to write é, apart.
const fold = (path) => path.normalize('NFC').toLowerCase();
const covers = (area, path) => path === area || path.startsWith(`${area}/`);
// Folders match whole names: `docs` is not `docs-site`. A door also matches in another spelling.
const isDoor = (path, doors) => /^teralyst\.json$|^\.github(?:\/|$)|(?:^|\/)CODEOWNERS$/i.test(path) || doors.some((door) => covers(fold(door), fold(path)));
export const areaOf = (path, areas) => areas.filter((area) => covers(area.path, path)).sort((a, b) => b.path.length - a.path.length)[0];

export const lockfile = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock|pubspec\.lock|Podfile\.lock|mix\.lock|packages\.lock\.json|gradle\.lockfile)$/;
export const generated = /(?:^|\/)(?:generated|__generated__)\/|\.(?:gen|generated)\.[^/]+$|\.pb\.go$|_pb2\.pyi?$|\.snap$/;

// The lines a change counts for the size limit: added and deleted, in every file but lock files and generated files.
// `files` need a `filename`, and `additions` and `deletions` when the file has any.
export const changedLines = (files) => files.filter(({ filename }) => !lockfile.test(filename) && !generated.test(filename)).reduce((sum, file) => sum + (file.additions ?? 0) + (file.deletions ?? 0), 0);

// Files a person looks at instead of reading. Any other file without lines is one nobody read: an archive, a program, or code that Git takes for binary.
const viewed = /\.(?:png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|heic|psd|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|webm|wav|ogg|flac|pdf)$/i;
export const emptyFile = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const unseen = ({ filename, status, sha, patch, additions, deletions }) => !patch && additions + deletions === 0 && ['added', 'modified', 'changed'].includes(status) && sha !== emptyFile && !viewed.test(filename);
const submodule = ({ patch }) => /^[-+]Subproject commit [0-9a-f]{40,64}/m.test(patch ?? '');

// What is wrong with the listing GitHub gave, or undefined. Counts from GitHub are trusted only when they agree.
function listingProblem(files, changedFiles) {
  if (!Number.isSafeInteger(changedFiles)) return { why: 'GitHub did not say how many files changed' };
  if (changedFiles >= 3000) return { why: 'GitHub lists at most 3,000 files of a pull request and this one has that many or more' };
  if (files.length !== changedFiles) return { why: `GitHub lists ${files.length} of ${changedFiles} changed files` };
  if (!files.length) return { why: 'the pull request changes no files' };
  if (new Set(files.map((file) => file?.filename)).size !== files.length) return { why: 'GitHub listed the same file twice' };
  const unclear = files.filter((file) => typeof file?.filename !== 'string' || !Number.isSafeInteger(file.additions) || !Number.isSafeInteger(file.deletions)
    // A binary file or a plain rename has no patch and no changed lines. A file with changed lines and no patch was cut short.
    || (!file.patch && file.additions + file.deletions > 0));
  if (unclear.length) return { why: 'GitHub gave no patch for a file with changed lines', paths: unclear.map((file) => String(file?.filename)) };
}

export function pickLane({ files, changedFiles, rules, moved = false }) {
  const { areas, sizeLimit, oneWayDoors } = rules ?? { areas: [], sizeLimit: defaultSizeLimit, oneWayDoors: [] };
  const reasons = [];
  const person = (reason) => reasons.push({ ...reason, lane: 'person' });
  if (!rules) person({ kind: 'norules' });
  if (moved) person({ kind: 'incomplete', why: 'the pull request changed while it was read, so run the command again' });
  const problem = listingProblem(files, changedFiles);
  if (problem) person({ kind: 'incomplete', ...problem });

  const known = files.filter((file) => typeof file?.filename === 'string');
  const incomplete = (found, why) => { if (found.length) person({ kind: 'incomplete', why, paths: found.map(({ filename }) => filename) }); };
  incomplete(known.filter(unseen), 'GitHub shows no lines of a file that is not an image, font, sound, video or PDF');
  incomplete(known.filter(submodule), 'a submodule points at other commits, and what changed in them is not in this pull request');
  const doors = new Set();
  const outside = new Set();
  const touched = new Map();
  for (const file of known) {
    for (const path of [file.filename, file.previous_filename].filter(Boolean)) {
      const area = areaOf(path, areas);
      // In another spelling the path may be in a stricter area too, and then both count.
      const folded = areas.length ? areaOf(fold(path), areas.map((each) => ({ ...each, path: fold(each.path), as: each.path }))) : undefined;
      if (area) touched.set(area.path, area.lane);
      if (folded) touched.set(folded.as, folded.lane);
      if (isDoor(path, oneWayDoors)) doors.add(path);
      else if (rules && !area) outside.add(path);
    }
  }
  if (doors.size) person({ kind: 'door', paths: [...doors] });
  if (outside.size) person({ kind: 'outside', paths: [...outside] });
  const weakened = weakenedChecks(known);
  if (weakened.length) person({ kind: 'weakened', files: weakened });
  const lines = changedLines(known);
  if (lines > sizeLimit) person({ kind: 'size', lines, limit: sizeLimit });
  for (const [path, lane] of touched) reasons.push({ kind: 'area', path, lane });

  return {
    lane: reasons.length ? strictest(reasons.map(({ lane }) => lane)) : 'person',
    reasons,
    lines,
    // A change that is pushed into `person` for another reason still needs the proof of every proof area it touches.
    proofAreas: [...touched].filter(([, lane]) => lane === 'proof').map(([path]) => path),
  };
}

const bot = (user) => user.type !== 'User' || /\[bot\]$/i.test(user.login);
const judged = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
const later = (a, b) => (a.submitted_at ?? '') > (b.submitted_at ?? '') || ((a.submitted_at ?? '') === (b.submitted_at ?? '') && a.id > b.id);

// Who approved the latest commit and counts: people with write access who did not write any of it.
//   written: logins of everyone who authored, co-authored or committed a commit, or undefined when that could not be read.
//   access(login): the repository permission of a login, which may throw. It is asked only about people who pass every other test.
// Only a person's latest approving, change-requesting or dismissed review counts, so a comment changes nothing.
export function judgeApprovals({ reviews, head, author, written, access }) {
  const latest = new Map();
  for (const review of reviews.filter(({ state, user }) => judged.has(state) && user?.login)) {
    const key = review.user.login.toLowerCase();
    if (!latest.has(key) || later(review, latest.get(key))) latest.set(key, review);
  }
  const wrote = new Set([author, ...(written ?? [])].filter(Boolean).map((login) => login.toLowerCase()));
  const approvers = [];
  const ignored = [];
  for (const [key, { state, user, commit_id: commit }] of latest) {
    if (state !== 'APPROVED') continue;
    const skip = (why) => ignored.push({ login: user.login, why });
    if (bot(user)) skip('is a bot');
    else if (commit?.toLowerCase() !== head.toLowerCase()) skip('approved an older commit');
    else if (!written) skip('who wrote the commits could not be read');
    else if (wrote.has(key)) skip(key === author?.toLowerCase() ? 'is the author' : 'wrote or committed part of it');
    else {
      let permission;
      try {
        permission = access(user.login);
      } catch {
        skip('whether they have write access could not be read');
        continue;
      }
      if (['admin', 'maintain', 'write'].includes(permission)) approvers.push(user.login);
      else skip('does not have write access');
    }
  }
  return { approvers, ignored };
}

// One entry for each area: is there an unexpired artifact, with something in it, from a run of the latest commit?
export function judgeProof(areas, artifacts, head, now = Date.now()) {
  return areas.map((area) => {
    const name = proofName(area);
    const named = artifacts.filter((artifact) => artifact.name === name);
    const made = named.filter((artifact) => artifact.workflow_run?.head_sha?.toLowerCase() === head.toLowerCase());
    const usable = made.filter((artifact) => !artifact.expired && artifact.size_in_bytes > 0 && !(Date.parse(artifact.expires_at) <= now));
    if (usable.length) return { area, name, found: true };
    const why = !named.length ? 'no artifact has this name'
      : !made.length ? 'it was not made by a run of the latest commit'
        : made.some((artifact) => artifact.size_in_bytes > 0) ? 'it has expired' : 'it is empty';
    return { area, name, found: false, why };
  });
}
