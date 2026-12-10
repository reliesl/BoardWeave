import test from 'node:test';
import assert from 'node:assert/strict';
import { addInstance, createProject, createSnapshot, endpointKey, placementFor, resolveEndpoint, resolveHistoricalEndpoint } from '../src/identity.ts';
import { DomainError, validateProject } from '../src/validation.ts';
import { endpoint, project, snapshot } from './fixtures.ts';
const code = (expected: string) => (error: unknown) => error instanceof DomainError && error.code === expected;

test('M0-02 pin IDs are component-scoped; labels/order/rename do not define identity', () => {
  const p = createProject(project());
  assert.equal(resolveEndpoint(p, endpoint()).status, 'unique');
  assert.equal(resolveEndpoint(p, endpoint('board-1', 'socket-b')).status, 'unique');
  const s = snapshot();
  const renamed = { ...s, documents: s.documents.map(d => ({ ...d, components: [...d.components].reverse().map(c => ({ ...c, displayName: 'Renamed' })) })) };
  const q = createProject({ ...p, designs: p.designs.map(d => ({ ...d, currentSnapshot: renamed })) });
  assert.deepEqual(resolveEndpoint(q, endpoint()), resolveEndpoint(p, endpoint()));
});
test('M0-01/M0-02 document and source project scopes never alias', () => {
  const s = snapshot(); const d = s.documents[0]!;
  const extended = createSnapshot({ ...s, documents: [d, { ...d, documentId: 'sheet-b' }, { ...d, projectId: 'source-beta' }] });
  const p = project(); const q = createProject({ ...p, designs: [{ ...p.designs[0]!, currentSnapshot: extended }] });
  assert.equal(resolveEndpoint(q, endpoint('board-1', 'socket-a', 'sheet-b')).status, 'unique');
  assert.notEqual(endpointKey(endpoint()), endpointKey(endpoint('board-1', 'socket-a', 'sheet-b')));
  assert.notEqual(endpointKey(endpoint()), endpointKey({ ...endpoint(), projectId: 'source-beta' }));
  assert.equal(resolveEndpoint(q, { ...endpoint(), projectId: 'absent' }).status, 'uncovered');
});
test('M0-02 duplicate identity and invalid net membership rejected', () => {
  const s = snapshot(); const d = s.documents[0]!; const c = d.components[0]!;
  for (const bad of [
    { ...s, documents: [d, d] },
    { ...s, documents: [{ ...d, components: [c, c] }] },
    { ...s, documents: [{ ...d, components: [{ ...c, pins: [...c.pins, ...c.pins] }] }] },
    { ...s, nets: [...s.nets, { ...s.nets[0]!, netId: 'other' }] },
  ]) assert.throws(() => createSnapshot(bad), code('DUPLICATE_ID'));
  assert.throws(() => createSnapshot({ ...s, nets: [{ ...s.nets[0]!, members: [{ ...s.nets[0]!.members[0]!, pinId: 'absent' }] }] }), code('MISSING_REFERENCE'));
});
test('M0-02 current, history, explicit deletion, ambiguity and missing remain distinct', () => {
  const old = snapshot('old'); const base = snapshot('new');
  const { instanceId: _, ...ref } = endpoint();
  for (const status of ['deleted', 'ambiguous', 'missing', 'uncovered'] as const) {
    const current = { ...base, nets: [], documents: base.documents.map(d => ({ ...d, components: [], coverage: status === 'uncovered' ? 'partial' as const : 'complete' as const, coverageDetail: status === 'uncovered' ? ['missing page'] : [] })), deleted: status === 'deleted' ? [ref] : [], ambiguous: status === 'ambiguous' ? [ref] : [] };
    const p = project(); const q = createProject({ ...p, designs: [{ ...p.designs[0]!, currentSnapshot: current, historySnapshots: [old] }] });
    assert.equal(resolveEndpoint(q, endpoint()).status, status);
    assert.equal(resolveHistoricalEndpoint(q, endpoint(), 'old').status, 'unique');
    assert.throws(() => resolveHistoricalEndpoint(q, endpoint(), 'new'), code('MISSING_REFERENCE'));
  }
});
test('M0-16 pure instance creation isolates endpoints and defaults schemes to unplaced', () => {
  const p = project(); const before = structuredClone(p);
  const q = addInstance(p, { instanceId: 'board-2', designId: 'design-a', displayName: 'Second' });
  assert.deepEqual(p, before);
  assert.notEqual(endpointKey(endpoint()), endpointKey(endpoint('board-2')));
  assert.equal(resolveEndpoint(q, endpoint('board-2')).status, 'unique');
  assert.deepEqual(q.schemes[0]!.placements[1]!.placement, { state: 'unplaced' });
  assert.throws(() => addInstance(q, q.instances[1]), code('DUPLICATE_ID'));
  assert.throws(() => addInstance(q, { instanceId: 'third', designId: 'absent', displayName: '' }), code('MISSING_REFERENCE'));
});
test('M0-17 strict runtime schema rejects malformed values, enums and nonfinite coordinates', () => {
  const p = project();
  for (const bad of [null, {}, { ...p, extra: true }, { ...p, projectId: ' ' }, { ...p, revision: NaN }, { ...p, revision: -1 }, { ...p, deviceId: undefined }, { ...p, schemes: [{ ...p.schemes[0]!, placements: [{ instanceId: 'board-1', placement: { state: 'placed', transform: { position: { x: Infinity, y: 0, z: 0 }, rotationDeg: { x: 0, y: 0, z: 0 } } } }] }] }, { ...p, resources: [{ resourceId: 'x', kind: 'invalid', sourceHash: 'h', displayName: '' }] }]) {
    assert.throws(() => validateProject(bad), code('INVALID_INPUT'));
  }
  assert.throws(() => createProject({ ...p, layouts: [{ layoutId: 'x', positions: [{ instanceId: 'absent', point: { x: 0, y: 0 } }] }] }), code('MISSING_REFERENCE'));
});
test('M0-15 creation detaches caller inputs; failed creation does not mutate input', () => {
  const p = project(); const q = createProject(p);
  assert.notEqual(q, p); assert.notEqual(q.designs[0], p.designs[0]);
  const before = structuredClone(p);
  assert.throws(() => createProject({ ...p, instances: [...p.instances, ...p.instances] }), code('DUPLICATE_ID'));
  assert.deepEqual(p, before);
});
test('M0-16 sparse schemes resolve to unplaced; duplicated snapshot revisions rejected', () => {
  const p = project();
  assert.deepEqual(placementFor({ schemeId: 'sparse', displayName: '', placements: [] }, 'board-1'), { state: 'unplaced' });
  assert.throws(() => createProject({ ...p, designs: [{ ...p.designs[0]!, historySnapshots: [snapshot()] }] }), code('DUPLICATE_ID'));
});
test('Historical confirmations with unequal endpoint revisions remain representable as pending', () => {
  const p = project();
  const endpoints = [{ endpoint: endpoint(), revision: 'old-a' }, { endpoint: endpoint('removed-instance'), revision: 'old-b' }];
  const evidence = { evidenceId: 'proof', kind: 'physical', applicableDeviceId: 'device-alpha', endpoints, source: 'Synthetic inspection record', recordedAt: '2026-01-01T00:00:00Z' };
  assert.doesNotThrow(() => createProject({ ...p, connections: [{ connectionId: 'wire', state: 'pending', endpoints: [endpoint(), endpoint('removed-instance')], evidence: [evidence], confirmation: { by: 'Synthetic reviewer', at: '2026-01-01T00:00:00Z', endpoints, evidenceIds: ['proof'] } }] }));
});
test('Resolution validates project uniqueness and honors failed versus partial document coverage', () => {
  const p = project();
  const duplicate = { ...p, instances: [...p.instances, ...p.instances] };
  assert.throws(() => resolveEndpoint(duplicate, endpoint()), code('DUPLICATE_ID'));
  assert.throws(() => resolveHistoricalEndpoint(duplicate, endpoint(), 'old'), code('DUPLICATE_ID'));
  for (const coverage of ['partial', 'failed'] as const) {
    const currentSnapshot = { ...snapshot(), documents: snapshot().documents.map(d => ({ ...d, coverage, coverageDetail: ['Synthetic incomplete coverage'] })) };
    const q = createProject({ ...p, designs: [{ ...p.designs[0]!, currentSnapshot }] });
    assert.equal(resolveEndpoint(q, endpoint()).status, coverage === 'partial' ? 'unique' : 'uncovered');
  }
});
test('Creation detaches nested pins and placed transforms from subsequent input mutations', () => {
  const pin = { pinId: '1', displayName: 'Original' };
  const position = { x: 1, y: 2, z: 3 };
  const p = project();
  const input = { ...p, designs: [{ ...p.designs[0]!, currentSnapshot: { ...snapshot(), nets: [], documents: snapshot().documents.map(d => ({ ...d, components: [{ componentId: 'socket-a', displayName: '', kind: 'connector', pins: [pin] }] })) } }], schemes: [{ schemeId: 's', displayName: '', placements: [{ instanceId: 'board-1', placement: { state: 'placed', transform: { position, rotationDeg: { x: 0, y: 0, z: 0 } } } }] }] };
  const created = createProject(input); const before = structuredClone(created);
  pin.pinId = 'mutated'; position.x = 99;
  assert.deepEqual(created, before);
  assert.equal(resolveEndpoint(created, endpoint()).status, 'unique');
});
test('M0-17 arrays must be dense and carry no extra own keys', () => {
  const p = project();
  const hole = new Array(1);
  const compensatedHole = Object.assign(new Array(1), { extra: true });
  const extra = Object.assign([], { extra: true });
  const symbol = Object.assign([], { [Symbol('extra')]: true });
  const hidden = Object.defineProperty([], 'extra', { value: true });
  for (const connections of [hole, compensatedHole, extra, symbol, hidden]) {
    assert.throws(() => createProject({ ...p, connections }), code('INVALID_INPUT'));
  }
});
test('M0-17 accessors are rejected without executing getters, including discriminants and array slots', () => {
  let reads = 0;
  const accessor = (value: object, key: string) => Object.defineProperty(value, key, { enumerable: true, configurable: true, get() { reads++; throw new Error('Getter must not run'); } });
  const p = project();
  const getterProject = accessor({ ...p }, 'deviceId');
  const getterArray = accessor(new Array(1), '0');
  const getterTarget = accessor({ kind: 'instance', instanceId: 'board-1' }, 'kind');
  const getterPlacement = accessor({ state: 'unplaced' }, 'state');
  const malformed = [getterProject, { ...p, connections: getterArray },
    { ...p, notes: [{ recordId: 'n', text: '', seenAtRevision: 0, targets: [{ status: 'resolved', target: getterTarget }] }] },
    { ...p, schemes: [{ schemeId: 's', displayName: '', placements: [{ instanceId: 'board-1', placement: getterPlacement }] }] },
    Object.defineProperty({ ...p }, 'deviceId', { enumerable: false, value: 'hidden' }),
  ];
  for (const bad of malformed) assert.throws(() => createProject(bad), code('INVALID_INPUT'));
  assert.equal(reads, 0);
});
test('M0-17 resolved note references checked, explicit orphan references preserved', () => {
  const p = project(); const note = { recordId: 'note-a', text: 'Keep historical observation', seenAtRevision: 0, targets: [{ target: { kind: 'instance', instanceId: 'gone' }, status: 'resolved' }] };
  assert.throws(() => createProject({ ...p, notes: [note] }), code('MISSING_REFERENCE'));
  assert.doesNotThrow(() => createProject({ ...p, notes: [{ ...note, targets: [{ ...note.targets[0], status: 'orphaned' }] }] }));
});
