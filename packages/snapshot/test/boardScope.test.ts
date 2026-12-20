import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScopedSnapshots, indexBoardScopes, resolveScopedDevice, ScopeError, type ScopeSource } from '../src/boardScope.ts';
import { guardSelection, indexBoardSnapshot, toDomainSnapshot } from '../src/domain.ts';
import { sha256Hex } from '../src/sha256.ts';
import { cloneBoardSnapshot, SnapshotError, validateBoardSnapshot } from '../src/validation.ts';
import { minimalSnapshot } from './fixtures.ts';

const row = (type: string, data: object, id?: string) => `${JSON.stringify({ type, id })}||${JSON.stringify(data)}|\r\n`;
const doc = (docType: string, uuid: string, meta: object = {}, head: object = {}) =>
  row('DOCHEAD', { docType, uuid, editVersion: '4.1.2', ...head }) + row('META', meta);
const attr = (parentId: string, key: string, value: string) => row('ATTR', { parentId, key, value }, `${parentId}-${key}`);
const component = (id: string, name: string) => row('COMPONENT', { partId: 'unit.1' }, id) + attr(id, 'Designator', name);
const layout = (board: string) => doc('PCB', `pcb-${board}`, { board, title: 'Layout' }) + component('obj', 'X1') +
  row('PAD_NET', { padNet: 'BUS' }, JSON.stringify(['PAD_NET', 'obj', '1', 'pad'])) +
  row('PAD_NET', { padNet: '' }, JSON.stringify(['PAD_NET', 'obj', '2', 'other'])) + attr('obj', 'Device', 'device');
const group = (board: string) => [doc('BOARD', board, { title: '展示板' }), doc('SCH', `sch-${board}`, { board }),
  doc('SCH_PAGE', `page-${board}`, { schematic: `sch-${board}`, title: 'Common' }) + component('obj', 'X1') + attr('obj', 'Symbol', 'shape'),
  layout(board)];
const library = [doc('DEVICE', 'device', { attributes: { Footprint: 'pattern', Symbol: 'shape' } }),
  doc('SYMBOL', 'shape') + row('PART', {}, 'unit.1') + row('PIN', {}, 'contact'), doc('FOOTPRINT', 'pattern')];
const sample = [...group('a'), ...group('b'), ...library, doc('PANEL', 'panel'), doc('SYMBOL', 'unused')];
function source(parts = sample): ScopeSource {
  const manifestText = '{"editorVersion":"4.1.2"}', streamText = parts.join('');
  return { manifestText, streamText, manifestSha256: sha256Hex(manifestText), streamSha256: sha256Hex(streamText),
    archiveSha256: sha256Hex('synthetic archive identity') };
}
const session = { generation: 'load-1', capturedAt: '2026-01-01T00:00:00.000Z' };
const pick = (boardRef: string, instanceId = boardRef) => ({ boardRef, instanceId });
const only = (parts = sample) => buildScopedSnapshots(indexBoardScopes(source(parts)), [pick('a')], session)[0]!;
const fails = (reason: string, run: () => unknown) => assert.throws(run, (e: unknown) => e instanceof ScopeError && e.reason === reason);

test('parent references, not identical board titles or page titles, determine ownership', () => {
  const index = indexBoardScopes(source());
  assert.deepEqual(index.boards.map(b => b.documents.map(d => d.id)), [['page-a', 'pcb-a'], ['page-b', 'pcb-b']]);
  assert.deepEqual(index.excluded, [{ id: 'panel', reason: 'outside-scope' }]);
  const b = only();
  assert.equal(b.snapshot.coverage.state, 'partial');
  assert.equal(b.snapshot.freshness, 'undetermined');
  assert.equal(b.snapshot.origin.exportedAt, null);
  assert.equal(b.index.deviceById.size, 2);
  assert.equal(b.index.deviceById.has('cmp:page-a:obj'), true);
  assert.deepEqual(b.documents.map(d => d.segments.map(s => s.id)), [['page-a', 'shape'], ['pcb-a', 'device', 'pattern', 'shape']]);
  assert.equal(b.domain.nets.length, 1);
  assert.equal(b.domain.nets[0]!.members.length, 1);
  assert.equal(b.domain.documents.find(d => d.documentId === 'pcb-a')!.components[0]!.pins.length, 2);
});

test('returned snapshots round-trip through the original contract without inventing an export time', () => {
  const b = only();
  const clone = cloneBoardSnapshot(b.snapshot);
  assert.deepEqual(clone, b.snapshot);
  assert.notEqual(clone.origin, b.snapshot.origin);
  const restored: unknown = JSON.parse(JSON.stringify(clone));
  validateBoardSnapshot(restored);
  assert.equal(restored.capturedAt, session.capturedAt);
  assert.equal(restored.origin.exportedAt, null);
  assert.deepEqual(indexBoardSnapshot(restored).deviceById, b.index.deviceById);
  assert.deepEqual(toDomainSnapshot(restored), b.domain);
  assert.equal(sha256Hex(JSON.stringify(restored)), b.provenance.snapshotSha256);
});

test('export time accepts old timestamps or explicit null, not missing fields or invalid values', () => {
  const legacy = minimalSnapshot();
  assert.equal(typeof legacy.origin.exportedAt, 'string');
  assert.deepEqual(cloneBoardSnapshot(legacy), legacy);
  const unknown = { ...legacy, origin: { ...legacy.origin, exportedAt: null } };
  validateBoardSnapshot(unknown);
  assert.deepEqual(toDomainSnapshot(unknown), toDomainSnapshot(legacy));
  for (const exportedAt of [undefined, false, 0, '', '2026-04-01', '2026-13-01T00:00:00Z', {}]) {
    assert.throws(() => validateBoardSnapshot({ ...legacy, origin: { ...legacy.origin, exportedAt } }), SnapshotError);
  }
  const { exporterVersion, files } = legacy.origin;
  assert.throws(() => validateBoardSnapshot({ ...legacy, origin: { exporterVersion, files } }), SnapshotError);
  assert.throws(() => validateBoardSnapshot({ ...unknown, capturedAt: null }), SnapshotError);
});

test('direct input cannot silently replace unpaired surrogates; invalid sessions are refused', () => {
  for (const text of ['\ud800', '\udfff']) {
    const input = source([doc('BOARD', 'board').replace('board', text)]);
    fails('invalid-text', () => indexBoardScopes(input));
    const manifestText = `{"editorVersion":"4.1.2","name":"${text}"}`;
    fails('invalid-text', () => indexBoardScopes({ ...source(), manifestText, manifestSha256: sha256Hex(manifestText) }));
  }
  const index = indexBoardScopes(source([doc('BOARD', 'a', { title: '\ud83d\udca1' }), layout('a')]));
  assert.equal(index.boards[0]!.title, '\ud83d\udca1');
  for (const bad of [{ ...session, generation: '' }, { ...session, capturedAt: 'bad' }, { ...session, capturedAt: '2026-02-30T00:00:00.000Z' }]) {
    fails('invalid-session', () => buildScopedSnapshots(index, [pick('a')], bad));
  }
});

test('scoped selection refuses case collisions without relaxing exact matching or stale checks', () => {
  const b = only([doc('BOARD', 'a'), layout('a') + component('two', 'x1'), ...library]);
  const request = { snapshotRevision: b.domain.revision, documentId: 'pcb-a', designator: 'X1' };
  assert.equal(guardSelection(b.index, request, b.domain.revision).status, 'allowed');
  assert.deepEqual(resolveScopedDevice(b, request), { status: 'refused', reason: 'ambiguous-designator' });
  assert.deepEqual(resolveScopedDevice(b, { ...request, snapshotRevision: 'old' }), { status: 'refused', reason: 'stale-snapshot' });
  assert.deepEqual(resolveScopedDevice(only(), { ...request, designator: 'x1' }), { status: 'refused', reason: 'unknown-designator' });
});

test('byte ranges and document/snapshot hashes are independent and reproducible', () => {
  const input = source();
  const bytes = new TextEncoder().encode(input.streamText);
  for (const segment of indexBoardScopes(input).segments) {
    const text = new TextDecoder().decode(bytes.slice(segment.start, segment.end));
    assert.equal(sha256Hex(text), segment.sha256);
    assert.ok(text.startsWith('{"type":"DOCHEAD"'));
  }
  const board = only();
  for (const d of board.documents) assert.equal(sha256Hex(d.text), d.sha256);
  assert.equal(sha256Hex(JSON.stringify(board.snapshot)), board.provenance.snapshotSha256);
  for (const key of ['archiveSha256', 'manifestSha256', 'streamSha256'] as const) assert.equal(board.provenance[key], input[key]);
});

test('segment order, including definitions before pages, cannot choose a different object', () => {
  const a = only(), b = only([...sample].reverse());
  assert.deepEqual(a.domain, b.domain);
  assert.deepEqual(a.documents.map(d => d.sha256), b.documents.map(d => d.sha256));
  assert.notEqual(a.provenance.streamSha256, b.provenance.streamSha256);
});

test('no implicit selection, no repeated instance or unverified index', () => {
  const index = indexBoardScopes(source());
  fails('selection-count', () => buildScopedSnapshots(index, [], session));
  fails('unknown-board', () => buildScopedSnapshots(index, [pick('a'), pick('panel')], session));
  fails('invalid-instance', () => buildScopedSnapshots(index, [pick('a'), pick('b', 'a')], session));
  fails('invalid-index', () => buildScopedSnapshots({ ...index }, [pick('a')], session));
});

test('a second instance shares source identity, not revision or net membership', () => {
  const [first, other, second] = buildScopedSnapshots(indexBoardScopes(source()), [pick('a'), pick('b'), pick('a', 'copy')], session);
  assert.ok(first && other && second);
  assert.equal(first.snapshot.boardDesignId, second.snapshot.boardDesignId);
  assert.notEqual(first.snapshot.boardInstanceId, second.snapshot.boardInstanceId);
  assert.equal(new Set([first, other, second].map(b => b.domain.revision)).size, 3);
  for (const b of [first, other, second]) {
    const net = b.domain.nets[0]!;
    assert.equal(net.displayName, 'BUS');
    assert.deepEqual(net.members.map(m => m.documentId), [`pcb-${b.boardRef}`]);
  }
  const request = { snapshotRevision: first.domain.revision, documentId: 'pcb-a', designator: 'X1' };
  assert.equal(resolveScopedDevice(first, request).status, 'allowed');
  assert.deepEqual(resolveScopedDevice(second, request), { status: 'refused', reason: 'stale-snapshot' });
});

test('blank, duplicate and case-folded labels never resolve by proximity or on a sibling page', () => {
  for (const name of ['X1', 'x1']) {
    const b = only([doc('BOARD', 'a'), layout('a') + component('next', name), ...library]);
    const request = { snapshotRevision: b.domain.revision, documentId: 'pcb-a', designator: 'X1' };
    assert.deepEqual(resolveScopedDevice(b, request), { status: 'refused', reason: 'ambiguous-designator' });
    assert.deepEqual(resolveScopedDevice(b, { ...request, designator: ' ' }), { status: 'refused', reason: 'absent-designator' });
    assert.equal(resolveScopedDevice(b, { ...request, documentId: 'page-b' }).status, 'refused');
  }
});

test('missing pages are unavailable only with independent evidence; no definition means unknown pins', () => {
  const index = indexBoardScopes({ ...source(group('a')), expectedDocuments: [{ id: 'extra', kind: 'SCH_PAGE', parent: 'sch-a' }] });
  const b = buildScopedSnapshots(index, [pick('a')], session)[0]!;
  assert.equal(b.index.documentById.get('extra')?.state, 'failed');
  assert.equal(b.index.deviceById.get('cmp:page-a:obj')?.pins.kind, 'absent');
  assert.ok(index.diagnostics.includes('missing-dependency:page-a'));
  assert.ok(index.diagnostics.includes('missing-document:extra'));
  assert.equal(b.documents.length, 2);
  fails('expected-conflict', () => indexBoardScopes({ ...source(), expectedDocuments: [{ id: 'pcb-b', kind: 'PCB', parent: 'a' }] }));
});

test('tombstones do not render, and ambiguous history never selects the last segment', () => {
  const old = doc('PCB', 'former', { board: 'a', deleted: true });
  assert.ok(indexBoardScopes(source([...sample, old])).excluded.some(s => s.id === 'former' && s.reason === 'deleted'));
  for (const order of [[...sample, old, doc('PCB', 'former', { board: 'b' })], [...sample, layout('a')]]) {
    fails('duplicate-document', () => indexBoardScopes(source(order)));
    fails('duplicate-document', () => indexBoardScopes(source([...order].reverse())));
  }
  fails('unsupported-history', () => indexBoardScopes(source([...sample, row('DELETE', {})])));
});

test('broken parents, duplicate source keys and inconsistent dependencies fail closed', () => {
  const cases = [
    ['missing-board', doc('PCB', 'lost', { board: 'absent' })],
    ['missing-schematic', doc('SCH_PAGE', 'lost', { schematic: 'b' })],
    ['parent-conflict', doc('PCB', 'stray', { board: 'b' }, { board: 'a' })],
    ['duplicate-record', doc('PCB', 'dup', { board: 'a' }) + component('repeat', 'Z1') + component('repeat', 'Z2')],
    ['duplicate-field', doc('PCB', 'dup', { board: 'a' }).replace('"board":"a"', '"board":"a","bo\\u0061rd":"b"')],
    ['dependency-conflict', doc('PCB', 'wrong', { board: 'a' }) + attr('obj', 'Device', 'shape')],
    ['unsupported-version', doc('PCB', 'future', { board: 'a' }, { editVersion: '4.10.1' })],
    ['bad-record', 'invalid\n'],
  ] as const;
  for (const [reason, part] of cases) fails(reason, () => indexBoardScopes(source([...sample, part])));
});

test('limits and provenance mismatch stop indexing or projection', () => {
  fails('source-digest', () => indexBoardScopes({ ...source(), streamText: 'other' }));
  fails('source-digest', () => indexBoardScopes({ ...source(), manifestText: '{}' }));
  fails('segment-limit', () => indexBoardScopes(source(), { maxSegments: 2 }));
  fails('record-limit', () => indexBoardScopes(source(), { maxRecords: 1 }));
  const index = indexBoardScopes(source(), { maxProjectionBytes: 100 });
  fails('projection-limit', () => buildScopedSnapshots(index, [pick('a')], session));
});
