import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { buildStudioSnapshot, prepareBoardIntake, resolveScopedDevice } from '../src/docIndex.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const row = (type: string, data: object, id?: string) => `${JSON.stringify({ type, id })}||${JSON.stringify(data)}|\n`;
const head = (kind: string, uuid: string, meta: object) =>
  row('DOCHEAD', { docType: kind, uuid, editVersion: '4.1.3' }) + row('META', meta);
const page = (board: string) => head('SCH_PAGE', `page-${board}`, { title: 'Sheet', schematic: `sch-${board}` });
const layout = (board: string, label = 'Y1') => head('PCB', `layout-${board}`, { board }) +
  row('COMPONENT', {}, 'part') + row('ATTR', { parentId: 'part', key: 'Designator', value: label }, 'label') +
  row('PAD_NET', { padNet: 'shared' }, JSON.stringify(['PAD_NET', 'part', '1', 'pad']));
const design = (id: string, label?: string) => head('BOARD', id, { title: 'Example' }) +
  head('SCH', `sch-${id}`, { board: id }) + page(id) + layout(id, label);
const stream = design('left') + design('right') + design('spare');
const manifest = '{"editorVersion":"4.1.3"}';
const archive = (text = stream) => new File([Uint8Array.from(zipSync({
  'project2.json': bytes(manifest), 'input.epru': bytes(text),
}))], 'local.epro2');
const choices = [{ boardRef: 'right', instanceId: 'one' }, { boardRef: 'left', instanceId: 'two' }];

async function load(text = stream) {
  const input = await prepareBoardIntake(archive(text));
  assert.equal(input.ok, true);
  const result = input.build(choices);
  assert.equal(result.ok, true);
  return { input, boards: result.boards };
}

test('the folder entry alone rejects an archive; original document loading is preserved', async () => {
  const file = archive();
  const paths = new Map([[file.name, new Uint8Array(await file.arrayBuffer())]]);
  const old = await buildStudioSnapshot(paths);
  assert.equal(old.ok, false);
  assert.match(old.empty.reason, /esch2/);
  paths.set('drawings/layout.epcb2', bytes(head('FOOTPRINT', 'lib', {}) + layout('left')));
  paths.set('drawings/page.esch2', bytes(head('SYMBOL', 'shared', {}) + page('left')));
  const folder = await buildStudioSnapshot(paths);
  assert.equal(folder.ok, true);
  assert.deepEqual([...folder.built.index.documentById.keys()], ['layout-left', 'page-left']);
});

test('one file, explicit order, separate boards; no unselected render data', async () => {
  const { input, boards } = await load();
  assert.equal(input.index.boards.length, 3);
  assert.deepEqual(boards.map(b => b.boardRef), ['right', 'left']);
  for (const b of boards) {
    assert.equal(b.snapshot.capturedAt, input.session.capturedAt);
    assert.equal(b.index.coverageState, 'partial');
    assert.equal(b.index.deviceById.size, 1);
    assert.equal(b.documents.length, 2);
    assert.equal(b.provenance.streamSha256, digest(bytes(stream)));
    assert.equal(b.provenance.manifestSha256, digest(bytes(manifest)));
    assert.equal(b.provenance.snapshotSha256, digest(bytes(JSON.stringify(b.snapshot))));
    for (const d of b.documents) {
      assert.equal(d.sha256, digest(bytes(d.text)));
      assert.ok(d.documentId.endsWith(`-${b.boardRef}`));
      assert.doesNotMatch(d.text, /spare/);
    }
  }
  assert.deepEqual(input.build([]), { ok: false, stage: 'project', reason: 'selection-count' });
  assert.deepEqual(input.build([...choices, { boardRef: 'absent', instanceId: 'three' }]),
    { ok: false, stage: 'project', reason: 'unknown-board' });
});

test('independent expectations report missing pages only on the owning board', async () => {
  const input = await prepareBoardIntake(archive(), { expectedDocuments: [
    { kind: 'PCB', id: 'layout-right', parent: 'right' },
    { kind: 'SCH_PAGE', id: 'extra', parent: 'sch-left' },
  ] });
  assert.equal(input.ok, true);
  assert.ok(input.index.diagnostics.includes('missing-document:extra'));
  const result = input.build(choices);
  assert.equal(result.ok, true);
  const [right, left] = result.boards;
  assert.ok(right && left);
  assert.equal(right.index.documentById.has('extra'), false);
  assert.deepEqual(left.snapshot.coverage.uncovered, { kind: 'present', items: ['extra'] });
  assert.equal(left.index.documentById.get('extra')?.state, 'failed');
  assert.equal(left.domain.documents.find(d => d.documentId === 'extra')?.coverage, 'failed');
  assert.equal(left.documents.some(d => d.documentId === 'extra'), false);
  assert.equal(left.index.coverageState, 'partial');
  assert.deepEqual(resolveScopedDevice(left, { snapshotRevision: left.domain.revision, documentId: 'extra', designator: 'Y1' }),
    { status: 'refused', reason: 'uncovered-document' });
  const plain = await load();
  assert.equal(plain.boards[1]!.index.documentById.has('extra'), false);
  assert.ok(plain.input.index.diagnostics.includes('inventory-not-proven'));
});

test('the intake rejects conflicting, repeated or malformed declarations and still enforces limits', async () => {
  const page = { kind: 'SCH_PAGE', id: 'page-right', parent: 'sch-right' } as const;
  assert.deepEqual(await prepareBoardIntake(archive(), { expectedDocuments: [{ ...page, parent: 'sch-left' }] }),
    { ok: false, stage: 'index', reason: 'expected-conflict' });
  for (const declarations of [[page, page], [null], null, {}]) {
    assert.deepEqual(await prepareBoardIntake(archive(), { expectedDocuments: declarations as typeof page[] }),
      { ok: false, stage: 'index', reason: 'invalid-expectation' });
  }
  assert.deepEqual(await prepareBoardIntake(archive(), { expectedDocuments: [page], maxArchiveBytes: 1 }),
    { ok: false, stage: 'file', reason: 'file-size' });
});

test('same local filename, distinct content; reloading invalidates earlier requests', async () => {
  const a = await load(), b = await load(), c = await load(design('left') + design('right', 'Y2'));
  assert.notEqual(a.input.session.generation, b.input.session.generation);
  assert.equal(a.input.index.projectId, b.input.index.projectId);
  assert.notEqual(a.input.index.projectId, c.input.index.projectId);
  const first = a.boards[0]!;
  const request = { snapshotRevision: first.domain.revision, documentId: 'layout-right', designator: 'Y1' };
  assert.equal(resolveScopedDevice(first, request).status, 'allowed');
  for (const next of [b, c]) assert.deepEqual(resolveScopedDevice(next.boards[0]!, request),
    { status: 'refused', reason: 'stale-snapshot' });
  assert.deepEqual(c.boards[0]!.index.designatorsIn('layout-right'), ['Y2']);
  assert.deepEqual(first.index.designatorsIn('layout-right'), ['Y1']);
});

test('rejections are stable, leave no prior result and do not prevent recovery', async () => {
  const duplicate = design('left') + layout('left');
  for (const text of [duplicate, layout('left') + design('left')]) {
    assert.deepEqual(await prepareBoardIntake(archive(text)), { ok: false, stage: 'index', reason: 'duplicate-document' });
  }
  assert.deepEqual(await prepareBoardIntake(archive('broken')), { ok: false, stage: 'index', reason: 'bad-record' });
  assert.deepEqual(await prepareBoardIntake(archive(), { maxArchiveBytes: 4 }),
    { ok: false, stage: 'file', reason: 'file-size' });
  const fresh = await load();
  assert.equal(fresh.boards.length, 2);
});
