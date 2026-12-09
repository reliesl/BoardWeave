import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmConnection, connectionStatus, effectiveConnections } from '../src/connections.ts';
import { DomainError } from '../src/validation.ts';
import type { Connection, EvidenceKind, ProjectState } from '../src/model.ts';
import { endpoint, project } from './fixtures.ts';
function fixture(kind: EvidenceKind = 'documented'): ProjectState {
  const p = project(), endpoints = [endpoint(), endpoint('board-1', 'socket-b')] as const;
  const c: Connection = { connectionId: 'wire', state: 'draft', endpoints, confirmation: null, evidence: [{ evidenceId: 'proof', kind, applicableDeviceId: p.deviceId, endpoints: endpoints.map(endpoint => ({ endpoint, revision: 'r1' })) as unknown as Connection['evidence'][number]['endpoints'], source: 'original synthetic note', recordedAt: '2026-01-01T00:00:00Z' }] };
  return { ...p, connections: [c] };
}
const confirm = (p: ProjectState) => confirmConnection(p, 'wire', 'tester', '2026-01-01T00:00:00Z', ['proof']);
const error = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code;
test('M0-03 confirmation is explicit, pure and requires bound endpoints', () => {
  const p = fixture(), before = structuredClone(p); assert.equal(effectiveConnections(p).length, 0);
  const next = confirm(p); assert.deepEqual(p, before); assert.equal(next.revision, p.revision); assert.equal(effectiveConnections(next).length, 1);
  assert.throws(() => confirm({ ...p, connections: [{ ...p.connections[0]!, endpoints: [null, null] }] }), error('UNBOUND_ENDPOINT'));
  for (const state of ['candidate', 'pending'] as const) { const candidate = { ...p, connections: [{ ...p.connections[0]!, state }] }; assert.equal(effectiveConnections(candidate).length, 0); assert.equal(effectiveConnections(confirm(candidate)).length, 1); }
});
test('M0-04 planning is never upgraded by confirmation or query', () => {
  const p = confirm(fixture('planning')); assert.equal(effectiveConnections(p).length, 0); assert.equal(effectiveConnections(p, 'planning')[0]!.evidence[0]!.kind, 'planning');
});
test('M0-05 evidence must match device and exact ordered endpoint revisions', () => {
  for (const patch of [{ applicableDeviceId: 'other' }, { endpoints: [{ endpoint: endpoint(), revision: 'old' }, { endpoint: endpoint('board-1', 'socket-b'), revision: 'r1' }] }, { endpoints: [...fixture().connections[0]!.evidence[0]!.endpoints].reverse() }]) {
    const p = fixture(); const changed = { ...p, connections: [{ ...p.connections[0]!, evidence: [{ ...p.connections[0]!.evidence[0]!, ...patch }] }] } as ProjectState;
    assert.throws(() => confirm(changed), error('INAPPLICABLE_EVIDENCE'));
    const confirmed = confirm(p); const stale = { ...confirmed, connections: [{ ...confirmed.connections[0]!, evidence: changed.connections[0]!.evidence }] };
    assert.equal(connectionStatus(stale, 'wire').effective, false);
  }
});
test('M0-05 independent design revisions and exact source scopes', () => {
  const base = fixture(), a = endpoint(), b = endpoint('board-2', 'socket-b');
  const revisions = [{ endpoint: a, revision: 'r1' }, { endpoint: b, revision: 'rB' }] as const;
  const p: ProjectState = { ...base, designs: [...base.designs, { ...base.designs[0]!, designId: 'design-b', currentSnapshot: { ...base.designs[0]!.currentSnapshot, revision: 'rB' } }], instances: [...base.instances, { instanceId: 'board-2', designId: 'design-b', displayName: 'B' }], connections: [{ ...base.connections[0]!, endpoints: [a, b], evidence: [{ ...base.connections[0]!.evidence[0]!, endpoints: revisions }] }] };
  const confirmed = confirm(p); assert.equal(effectiveConnections(confirmed).length, 1);
  const updated = { ...confirmed, designs: confirmed.designs.map(d => d.designId === 'design-b' ? { ...d, currentSnapshot: { ...d.currentSnapshot, revision: 'rB2' } } : d) };
  assert.equal(effectiveConnections(updated).length, 0);
  for (const patch of [{ projectId: 'other-source' }, { documentId: 'other-document' }]) {
    const c = confirmed.connections[0]!;
    const changed = { ...confirmed, connections: [{ ...c, evidence: [{ ...c.evidence[0]!, endpoints: [{ ...revisions[0], endpoint: { ...a, ...patch } }, revisions[1]] }] }] } as ProjectState;
    assert.ok(connectionStatus(changed, 'wire').reasons.includes('stale-evidence'));
  }
});
test('M0-05 malformed stored confirmation/evidence timestamps cannot become effective', () => {
  const p = confirm(fixture()), c = p.connections[0]!;
  const wrongConfirmation = { ...p, connections: [{ ...c, confirmation: { ...c.confirmation!, at: 'yesterday' } }] };
  assert.ok(connectionStatus(wrongConfirmation, 'wire').reasons.includes('invalid-confirmation-time'));
  const wrongEvidence = { ...p, connections: [{ ...c, evidence: [{ ...c.evidence[0]!, recordedAt: '2026-02-30T00:00:00Z' }] }] };
  assert.ok(connectionStatus(wrongEvidence, 'wire').reasons.includes('invalid-evidence-time'));
  assert.throws(() => confirm(wrongEvidence), error('INAPPLICABLE_EVIDENCE'));
});
test('M0-07 self loops and reversed duplicate pairs rejected; explicit branches allowed', () => {
  const p = fixture(), c = p.connections[0]!;
  assert.throws(() => effectiveConnections({ ...p, connections: [{ ...c, endpoints: [endpoint(), endpoint()] }] }), error('SELF_CONNECTION'));
  assert.throws(() => effectiveConnections({ ...p, connections: [c, { ...c, connectionId: 'reverse', endpoints: [c.endpoints[1], c.endpoints[0]] }] }), error('DUPLICATE_CONNECTION'));
  assert.doesNotThrow(() => effectiveConnections({ ...p, connections: [c, { ...c, connectionId: 'branch', endpoints: [endpoint(), { ...endpoint(), pinId: 'another' }] }] }));
});
test('M0-17 malformed commands, empty/duplicate selection, invalid mode and stale bindings', () => {
  const p = fixture();
  for (const [by, at] of [['', '2026-01-01T00:00:00Z'], ['tester', 'yesterday']]) assert.throws(() => confirmConnection(p, 'wire', by!, at!, ['proof']), error('INVALID_INPUT'));
  assert.throws(() => confirmConnection(p, 'wire', 'tester', '2026-01-01T00:00:00Z', []), error('INVALID_INPUT'));
  assert.throws(() => confirmConnection(p, 'wire', 'tester', '2026-01-01T00:00:00Z', ['proof', 'proof']), error('DUPLICATE_ID'));
  assert.throws(() => effectiveConnections(p, 'invalid' as never), error('INVALID_INPUT'));
  const next = confirm(p); const stale = { ...next, designs: next.designs.map(d => ({ ...d, currentSnapshot: { ...d.currentSnapshot, revision: 'r2' } })) };
  assert.ok(connectionStatus(stale, 'wire').reasons.includes('stale-confirmation'));
  assert.deepEqual(effectiveConnections(stale), []);
  assert.throws(() => confirmConnection(p, 'wire', 'tester', '2026-02-30T00:00:00Z', ['proof']), error('INVALID_INPUT'));
  let touched = false;
  const ids = ['proof']; Object.defineProperty(ids, '0', { get() { touched = true; return 'proof'; }, enumerable: true });
  assert.throws(() => confirmConnection(p, 'wire', 'tester', '2026-01-01T00:00:00Z', ids), error('INVALID_INPUT')); assert.equal(touched, false);
  const before = structuredClone(p); assert.throws(() => confirmConnection(p, 'wire', 'tester', 'bad', ['proof']), error('INVALID_INPUT')); assert.deepEqual(p, before);
});
