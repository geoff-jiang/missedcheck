import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeApprovals, judgeProof, parseRules, pickLane, proofName } from '../src/lanes.mjs';
import { changedFile as file, proofArtifact, review, sha } from './helpers.mjs';

const rules = parseRules(JSON.stringify({
  areas: [
    { path: 'apps/web/src/settings', lane: 'proof' },
    { path: 'docs', lane: 'checks' },
    { path: 'docs/legal', lane: 'person' },
    { path: 'apps/web/src/settings/theme.css', lane: 'checks' },
  ],
  oneWayDoors: ['packages/db/migrations'],
}));
const pick = (files, extra = {}) => pickLane({ files, changedFiles: files.length, rules, ...extra });
const lane = (...paths) => pick(paths.map((path) => file(path))).lane;
const kinds = (picked) => picked.reasons.filter((reason) => reason.lane === 'person').map((reason) => reason.kind);

test('teralyst.json is read with its defaults', () => {
  assert.deepEqual(parseRules('{}'), { areas: [], sizeLimit: 400, oneWayDoors: [], adopted: [], skipped: [] });
  const full = parseRules(JSON.stringify({ areas: [{ path: 'docs', lane: 'checks' }], sizeLimit: 10, oneWayDoors: ['db'], adopted: [{ playbook: 'show-your-work', area: 'docs', provenBy: 'https://example.com/1' }] }));
  assert.equal(full.sizeLimit, 10);
  assert.equal(full.adopted[0].provenBy, 'https://example.com/1');
});

test('a broken teralyst.json is an error that names the problem', () => {
  const broken = (text, message) => assert.throws(() => parseRules(typeof text === 'string' ? text : JSON.stringify(text)), message);
  broken('{', /^Error: teralyst\.json: it is not valid JSON/);
  broken('[]', /must hold one JSON object/);
  broken('null', /must hold one JSON object/);
  broken({ oneWayDoor: [] }, /"oneWayDoor" is not read/);
  broken({ level: 2, areas: [] }, /"level" was a setting of an older Teralyst and is not used any more\. Delete it, and list the areas of this version.*teralyst start/);
  broken({ oldProblems: 'fix-now', comments: 'none', reviewedAt: 'abc' }, /"oldProblems", "comments", "reviewedAt" were settings of an older Teralyst and are not used any more\. Delete them/);
  broken({ areas: 'docs' }, /"areas" must be a list/);
  broken({ areas: ['docs'] }, /each entry of "areas" must be an object/);
  broken({ areas: [{ path: 'docs', lane: 'fast' }] }, /needs a lane of person, proof, checks/);
  broken({ areas: [{ path: 'docs' }] }, /needs a lane/);
  broken({ areas: [{ path: 'docs', lane: 'checks', note: 'x' }] }, /"note", which is not read/);
  for (const path of ['/docs', 'docs/', 'docs//a', './docs', 'docs/../x', '', '.', 'docs/*', 'docs/**/a.md', 'a?b', 'a\\b', 'a\nb', 7, null]) {
    broken({ areas: [{ path, lane: 'checks' }] }, /teralyst\.json: area/);
    broken({ oneWayDoors: [path] }, /teralyst\.json: one-way door/);
  }
  for (const sizeLimit of [0, -1, 1.5, '400', null, 1e100]) broken({ sizeLimit }, /"sizeLimit" must be a whole number/);
  broken({ adopted: [{ playbook: 'a', area: 'b' }] }, /needs a "provenBy"/);
  broken({ adopted: [{ playbook: 'a', area: 'b', provenBy: 'c', extra: 1 }] }, /"extra"/);
  broken({ skipped: ['a'] }, /each entry of "skipped" must be an object/);
  broken({ skipped: [{ playbook: 'a' }] }, /needs a "reason"/);
  broken({ skipped: [{ playbook: 'a', reason: ' ' }] }, /needs a "reason"/);
  broken({ skipped: [{ playbook: 'a', reason: 'b', until: 'c' }] }, /"until", which is not read/);
});

test('two areas whose proof names would clash are an error', () => {
  const clash = (a, b) => assert.throws(() => parseRules(JSON.stringify({ areas: [{ path: a, lane: 'proof' }, { path: b, lane: 'checks' }] })), /would share the proof name teralyst-proof-/);
  clash('apps/web', 'apps-web');
  clash('a/b-c', 'a-b/c');
  clash('Docs', 'docs');
  clash('docs', 'docs');
  assert.equal(proofName('apps/web/src/settings'), 'teralyst-proof-apps-web-src-settings');
});

test('a file takes the lane of its area, and a file outside every area is person', () => {
  assert.equal(lane('docs/guide.md'), 'checks');
  assert.equal(lane('apps/web/src/settings/Form.tsx'), 'proof');
  assert.equal(lane('src/index.ts'), 'person');
  assert.equal(lane('README.md'), 'person');
});

test('paths match whole folders and one exact file, never a prefix of a name', () => {
  assert.equal(lane('docs-site/index.md'), 'person');
  assert.equal(lane('documents/a.md'), 'person');
  assert.equal(lane('docs'), 'checks');
  assert.equal(lane('apps/web/src/settings-old/a.ts'), 'person');
});

test('the most specific area wins, and a change gets the strictest lane it touches', () => {
  assert.equal(lane('docs/legal/terms.md'), 'person');
  assert.equal(lane('apps/web/src/settings/theme.css'), 'checks');
  assert.equal(lane('docs/a.md', 'docs/b.md'), 'checks');
  assert.equal(lane('docs/a.md', 'apps/web/src/settings/Form.tsx'), 'proof');
  assert.equal(lane('docs/a.md', 'apps/web/src/settings/Form.tsx', 'src/x.ts'), 'person');
});

test('for a renamed file both names count', () => {
  const rename = (from, to) => pick([file(to, 1, { status: 'renamed', previous_filename: from, patch: undefined, additions: 0, deletions: 0, changes: 0 })]);
  const out = rename('apps/web/src/settings/Form.tsx', 'docs/Form.md');
  assert.equal(out.lane, 'proof');
  assert.deepEqual(out.proofAreas, ['apps/web/src/settings']);
  assert.equal(rename('src/secret.ts', 'docs/secret.md').lane, 'person');
  assert.equal(rename('docs/a.md', 'docs/b.md').lane, 'checks');
  assert.equal(rename('docs/a.md', 'packages/db/migrations/001.sql').lane, 'person');
});

test('one-way doors are person, whether they are listed or not', () => {
  assert.deepEqual(kinds(pick([file('packages/db/migrations/001.sql')])), ['door']);
  assert.equal(lane('packages/db/migrations'), 'person');
  assert.equal(lane('packages/db/migrations-old/1.sql'), 'person'); // outside every area
  for (const path of ['teralyst.json', 'TERALYST.JSON', '.github/workflows/ci.yml', '.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS', 'a/b/CODEOWNERS', '.github', 'Packages/DB/Migrations/1.sql']) {
    assert.ok(kinds(pick([file(path)])).includes('door'), path);
  }
  // A door inside an area is still a door.
  const inside = parseRules(JSON.stringify({ areas: [{ path: 'docs', lane: 'checks' }], oneWayDoors: ['docs/migrations'] }));
  assert.equal(pickLane({ files: [file('docs/migrations/1.sql')], changedFiles: 1, rules: inside }).lane, 'person');
  assert.equal(pickLane({ files: [file('docs/CODEOWNERS')], changedFiles: 1, rules: inside }).lane, 'person');
  assert.equal(pickLane({ files: [file('docs/a.md')], changedFiles: 1, rules: inside }).lane, 'checks');
});

test('more changed lines than the limit is person, and lockfiles and generated files are not counted', () => {
  assert.equal(pick([file('docs/a.md', 400)]).lane, 'checks');
  const big = pick([file('docs/a.md', 401)]);
  assert.equal(big.lane, 'person');
  assert.deepEqual(big.reasons.find(({ kind }) => kind === 'size'), { kind: 'size', lines: 401, limit: 400, lane: 'person' });
  const many = pick([file('docs/a.md', 5), file('docs/yarn.lock', 900), file('docs/api.generated.ts', 900), file('docs/__generated__/x.ts', 900), file('docs/pnpm-lock.yaml', 900)]);
  assert.equal(many.lane, 'checks');
  assert.equal(many.lines, 5);
  // They still count when the lane is chosen.
  assert.equal(pick([file('package-lock.json', 900)]).lane, 'person');
  assert.equal(pickLane({ files: [file('docs/a.md', 6)], changedFiles: 1, rules: parseRules('{"sizeLimit":5,"areas":[{"path":"docs","lane":"checks"}]}') }).lane, 'person');
  assert.equal(pickLane({ files: [file('docs/a.md', 3, { deletions: 3, changes: 6 })], changedFiles: 1, rules: parseRules('{"sizeLimit":5,"areas":[{"path":"docs","lane":"checks"}]}') }).lane, 'person');
});

test('without a teralyst.json everything is person', () => {
  const picked = pickLane({ files: [file('docs/a.md')], changedFiles: 1, rules: undefined });
  assert.equal(picked.lane, 'person');
  assert.deepEqual(picked.reasons.map(({ kind }) => kind), ['norules']);
});

test('when GitHub does not give the whole answer the lane is person', () => {
  const odd = (files, changedFiles) => pickLane({ files, changedFiles, rules });
  const ok = [file('docs/a.md')];
  assert.equal(odd(ok, 1).lane, 'checks');
  assert.match(odd(ok, 2).reasons[0].why, /1 of 2/);
  assert.equal(odd(ok, undefined).lane, 'person');
  assert.equal(odd([], 0).lane, 'person');
  const thousands = Array.from({ length: 3000 }, (_, index) => file(`docs/${index}.md`, 0, { patch: undefined }));
  assert.equal(odd(thousands, 3000).lane, 'person');
  assert.match(odd(thousands, 3000).reasons[0].why, /3,000/);
  assert.equal(odd([...ok, ...ok], 2).lane, 'person');
  assert.equal(odd([{ ...ok[0], patch: undefined }], 1).lane, 'person');
  assert.deepEqual(odd([{ ...ok[0], patch: undefined }], 1).reasons[0].paths, ['docs/a.md']);
  assert.equal(odd([{ ...ok[0], additions: undefined }], 1).lane, 'person');
  assert.equal(pick(ok, { moved: true }).lane, 'person');
});

test('a binary file and a plain rename have no patch and are not a problem', () => {
  const binary = file('docs/logo.png', 0, { patch: undefined });
  const renamed = file('docs/b.md', 0, { status: 'renamed', previous_filename: 'docs/a.md', patch: undefined });
  assert.equal(pick([binary, renamed]).lane, 'checks');
  assert.equal(pick([file('docs/b.md', 3, { status: 'renamed', previous_filename: 'docs/a.md', patch: undefined })]).lane, 'person');
});

test('a change that deletes, skips or loosens a check is person', () => {
  const weak = (...files) => pick(files);
  const kindsOf = (picked) => picked.reasons.filter(({ kind }) => kind === 'weakened').flatMap(({ files }) => files.flatMap(({ why }) => why));
  assert.equal(weak(file('docs/a.test.ts', 0, { status: 'removed', deletions: 4, changes: 4, patch: '@@ -1,4 +0,0 @@\n-a' })).lane, 'person');
  assert.equal(weak(file('docs/a.test.ts', 0, { deletions: 4, changes: 4, patch: '@@ -1,4 +0,0 @@\n-a\n-b' })).lane, 'person');
  assert.equal(weak(file('docs/a.test.ts', 0, { status: 'renamed', previous_filename: 'docs/a.test.ts', filename: 'docs/a.ts' })).lane, 'person');
  for (const text of ['it.skip("x", f)', 'describe.only(', 'test.fixme(', 'test.skip.each([1])(', '// eslint-disable-next-line', '// oxlint-disable x', '// biome-ignore lint: x', '// @ts-ignore', '// @ts-expect-error', '// @ts-nocheck']) {
    const picked = weak(file('docs/a.md', 1, { patch: `@@ -1 +1,2 @@\n a\n+${text}` }));
    assert.equal(picked.lane, 'person', text);
    assert.ok(kindsOf(picked).length, text);
  }
  for (const path of ['docs/package.json', 'docs/jest.config.js', 'docs/vitest.config.ts', 'docs/tsconfig.json', 'docs/.eslintrc.json', 'docs/eslint.config.mjs', 'docs/biome.json', 'docs/.prettierrc', 'docs/turbo.json', 'docs/Makefile', 'docs/.eslintignore', 'docs/eslint-suppressions.json', 'docs/.husky/pre-commit', 'docs/pytest.ini', 'docs/playwright.config.ts']) {
    assert.equal(weak(file(path)).lane, 'person', path);
  }
  assert.equal(weak(file('docs/jest.config.js', 0, { status: 'renamed', previous_filename: 'docs/jest.config.js', filename: 'docs/x.js', patch: undefined })).lane, 'person');
});

test('a skip that was already there, or only moved, is not new', () => {
  const patch = '@@ -1,2 +1,2 @@\n-  it.skip("a", f); // eslint-disable-line\n+  it.skip("a", g); // eslint-disable-line\n';
  assert.equal(pick([file('docs/a.md', 1, { deletions: 1, patch })]).lane, 'checks');
  const more = '@@ -1,2 +1,3 @@\n-it.skip("a")\n+it.skip("a")\n+it.skip("b")\n';
  assert.equal(pick([file('docs/a.md', 2, { patch: more })]).lane, 'person');
  // Text in a hunk heading is not a change.
  assert.equal(pick([file('docs/a.md', 1, { patch: '@@ -1 +1,2 @@ describe.skip(\n a\n+b' })]).lane, 'checks');
});

test('the proof areas are those of the areas the change touches, even when another file makes it person', () => {
  const picked = pick([file('apps/web/src/settings/Form.tsx'), file('src/other.ts'), file('apps/web/src/settings/theme.css')]);
  assert.equal(picked.lane, 'person');
  assert.deepEqual(picked.proofAreas, ['apps/web/src/settings']);
  assert.deepEqual(pick([file('docs/a.md')]).proofAreas, []);
});

const head = sha('1');
const approve = (login, extra) => review(login, 'APPROVED', extra);
const judge = (reviews, extra = {}) => judgeApprovals({ reviews, head, author: 'alice', written: ['alice', 'carol'], access: () => 'write', ...extra });

test('another person with write access who approved the latest commit counts', () => {
  assert.deepEqual(judge([approve('bob')]), { approvers: ['bob'], ignored: [] });
  assert.deepEqual(judge([approve('bob'), approve('dana', { at: 2 })]).approvers, ['bob', 'dana']);
});

test('the author, someone who wrote or committed a commit, and bots do not count', () => {
  const why = (reviews, extra) => judge(reviews, extra).ignored.map((entry) => entry.why);
  assert.deepEqual(judge([approve('alice')]).approvers, []);
  assert.deepEqual(why([approve('Alice')]), ['is the author']);
  // The author may have written none of the commits, for example when they opened a branch other people wrote.
  assert.deepEqual(why([approve('alice')], { written: ['carol'] }), ['is the author']);
  assert.deepEqual(why([approve('carol')]), ['wrote or committed part of it']);
  assert.deepEqual(why([approve('CAROL')]), ['wrote or committed part of it']);
  assert.deepEqual(why([approve('renovate[bot]', { type: 'Bot' })]), ['is a bot']);
  assert.deepEqual(why([approve('looks-human[bot]')]), ['is a bot']);
  assert.deepEqual(why([approve('robot', { type: 'Organization' })]), ['is a bot']);
});

test('someone without write access does not count, and nobody does when access cannot be read', () => {
  assert.deepEqual(judge([approve('bob')], { access: () => 'read' }).ignored, [{ login: 'bob', why: 'does not have write access' }]);
  for (const permission of ['none', undefined, 'triage', '']) assert.deepEqual(judge([approve('bob')], { access: () => permission }).approvers, []);
  for (const permission of ['admin', 'write', 'maintain']) assert.deepEqual(judge([approve('bob')], { access: () => permission }).approvers, ['bob']);
  const refused = judge([approve('bob')], { access: () => { throw new Error('403'); } });
  assert.deepEqual(refused.approvers, []);
  assert.match(refused.ignored[0].why, /could not be read/);
  assert.deepEqual(judge([approve('bob')], { written: undefined }).approvers, []);
});

test('an approval of an older commit, or one dismissed or overruled later, does not count', () => {
  assert.deepEqual(judge([approve('bob', { commit: sha('0') })]).ignored, [{ login: 'bob', why: 'approved an older commit' }]);
  assert.deepEqual(judge([review('bob', 'DISMISSED')]).approvers, []);
  assert.deepEqual(judge([approve('bob'), review('bob', 'CHANGES_REQUESTED', { at: 2 })]).approvers, []);
  assert.deepEqual(judge([review('bob', 'CHANGES_REQUESTED'), approve('bob', { at: 2 })]).approvers, ['bob']);
  assert.deepEqual(judge([approve('bob'), review('bob', 'DISMISSED', { at: 2 })]).approvers, []);
  // Approved the latest commit, then asked for changes on an older one: the later review is the one that counts.
  assert.deepEqual(judge([approve('bob'), review('bob', 'CHANGES_REQUESTED', { at: 2, commit: sha('0') })]).approvers, []);
});

test('a comment does not cancel an approval, and it does not make one', () => {
  assert.deepEqual(judge([approve('bob'), review('bob', 'COMMENTED', { at: 2 }), review('bob', 'PENDING', { at: 3 })]).approvers, ['bob']);
  assert.deepEqual(judge([review('bob', 'COMMENTED')]).approvers, []);
  // A comment on an older commit after an approval of the latest one changes nothing either.
  assert.deepEqual(judge([approve('bob'), review('bob', 'COMMENTED', { at: 2, commit: sha('0') })]).approvers, ['bob']);
});

test('the latest review is the one submitted last, whatever its number', () => {
  assert.deepEqual(judge([approve('bob', { at: 2, id: 1 }), review('bob', 'CHANGES_REQUESTED', { at: 1, id: 2 })]).approvers, ['bob']);
  assert.deepEqual(judge([approve('bob', { at: 1, id: 2 }), review('bob', 'CHANGES_REQUESTED', { at: 2, id: 1 })]).approvers, []);
  assert.deepEqual(judge([approve('Bob', { at: 1 }), review('bob', 'DISMISSED', { at: 2 })]).approvers, []);
  assert.deepEqual(judge([{ ...approve('bob'), user: null }]).approvers, []);
});

test('access is asked only about people who could count', () => {
  const asked = [];
  judge([approve('alice'), approve('carol'), approve('robot[bot]', { type: 'Bot' }), approve('old', { commit: sha('0') }), approve('bob')], { access: (login) => (asked.push(login), 'write') });
  assert.deepEqual(asked, ['bob']);
});

test('proof is an unexpired artifact with something in it, named for the area, from a run of the latest commit', () => {
  const area = 'apps/web/src/settings';
  const judgeOne = (artifacts, now) => judgeProof([area], artifacts, head, now)[0];
  assert.deepEqual(judgeOne([proofArtifact(area)]), { area, name: 'teralyst-proof-apps-web-src-settings', found: true });
  assert.match(judgeOne([]).why, /no artifact has this name/);
  assert.match(judgeOne([proofArtifact('docs')]).why, /no artifact has this name/);
  assert.match(judgeOne([proofArtifact(area, { workflow_run: { head_sha: sha('0') } })]).why, /not made by a run of the latest commit/);
  assert.match(judgeOne([proofArtifact(area, { workflow_run: undefined })]).why, /not made by a run/);
  assert.match(judgeOne([proofArtifact(area, { expired: true })]).why, /expired/);
  assert.match(judgeOne([proofArtifact(area, { expires_at: '2026-01-01T00:00:00Z' })], Date.parse('2026-06-01')).why, /expired/);
  assert.match(judgeOne([proofArtifact(area, { size_in_bytes: 0 })]).why, /empty/);
  assert.equal(judgeOne([proofArtifact(area, { size_in_bytes: 0 }), proofArtifact(area)]).found, true);
  assert.equal(judgeOne([proofArtifact(area, { workflow_run: { head_sha: sha('0') } }), proofArtifact(area)]).found, true);
  assert.deepEqual(judgeProof(['docs', area], [proofArtifact(area)], head).map(({ found }) => found), [false, true]);
});

test('a file nobody can read here, and a submodule that moved, are person', () => {
  const unseen = (name, extra) => pick([file(name, 0, { patch: undefined, ...extra })]).lane;
  for (const name of ['docs/tool.zip', 'docs/a.js', 'docs/a.wasm', 'docs/data.sqlite']) assert.equal(unseen(name), 'person', name);
  for (const name of ['docs/a.PNG', 'docs/b.woff2', 'docs/c.pdf', 'docs/d.mp4']) assert.equal(unseen(name, { status: 'added' }), 'checks', name);
  assert.equal(unseen('docs/.gitkeep', { status: 'added', sha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' }), 'checks');
  assert.equal(unseen('docs/old.zip', { status: 'removed' }), 'checks');
  const moved = pick([file('docs/lib', 1, { deletions: 1, patch: `@@ -1 +1 @@\n-Subproject commit ${sha('1')}\n+Subproject commit ${sha('2')}` })]);
  assert.equal(moved.lane, 'person');
  assert.match(moved.reasons.find(({ kind }) => kind === 'incomplete').why, /submodule/);
});

test('minified files count as lines, because a person can also write one', () => {
  assert.equal(pick([file('docs/app.min.js', 500)]).lane, 'person');
});

test('a path in another spelling is never less strict', () => {
  const spelled = parseRules(JSON.stringify({ areas: [{ path: 'src', lane: 'checks' }, { path: 'src/auth', lane: 'person' }, { path: 'web/settings', lane: 'proof' }], oneWayDoors: ['src/r\u00e9sum\u00e9'] }));
  const picked = (path) => pickLane({ files: [file(path)], changedFiles: 1, rules: spelled });
  assert.equal(picked('src/Auth/login.js').lane, 'person');
  assert.equal(picked('Src/a.js').lane, 'person');
  assert.equal(picked('Web/Settings/a.ts').lane, 'person');
  assert.deepEqual(picked('Web/Settings/a.ts').proofAreas, ['web/settings']);
  assert.ok(kinds(picked('src/re\u0301sume\u0301/a.js')).includes('door'));
  assert.equal(picked('src/Other/a.js').lane, 'checks');
});
