import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trace } from '../src/tracing.ts';
import { confirmConnection } from '../src/connections.ts';
import { DomainError } from '../src/validation.ts';
import type { Connection, ProjectState } from '../src/model.ts';
import { project, endpoint } from './fixtures.ts';
function graph(): ProjectState {
  const p = project();
  const instances = ['board-1', 'board-2', 'board-3'].map(instanceId => ({ ...p.instances[0]!, instanceId }));
  const connections: Connection[] = [['board-1', 'board-2'], ['board-2', 'board-3'], ['board-3', 'board-1']].map(([a, b], i) => {
    const endpoints = [endpoint(a), endpoint(b)] as const;
    return { connectionId: `edge-${i}`, state: 'draft', endpoints, confirmation: null, evidence: [{ evidenceId: `proof-${i}`, kind: 'physical', applicableDeviceId: p.deviceId, endpoints: [{ endpoint: endpoints[0], revision: 'r1' }, { endpoint: endpoints[1], revision: 'r1' }], source: 'synthetic fixture', recordedAt: '2026-01-01T00:00:00Z' }] };
  });
  let result: ProjectState = { ...p, instances, connections };
  for (let i = 0; i < 3; i++) result = confirmConnection(result, `edge-${i}`, 'tester', '2026-01-01T00:00:00Z', [`proof-${i}`]);
  return result;
}
test('M0-01 equal net names do not connect instances or designs', () => {
  const p = graph(); const isolated = { ...p, connections: [], designs: [...p.designs, { ...p.designs[0]!, designId: 'other' }], instances: [...p.instances, { instanceId: 'other-board', designId: 'other', displayName: 'Same' }] };
  assert.equal(trace(isolated, endpoint()).endpoints.length, 1);
});
test('M0-07 explicit branch/cycle BFS terminates, is deterministic, carries evidence', () => {
  const p = graph(), result = trace(p, endpoint()); assert.equal(result.endpoints.length, 3); assert.equal(result.edges.length, 3); assert.equal(result.truncated, false);
  assert.deepEqual(result, trace(p, endpoint())); assert.ok(result.edges.every(e => e.source.type === 'evidence')); assert.ok(result.endpoints.every(e => e.sources.length));
});
test('M0-08 budget is enforced on enqueue, returns known results and truncation', () => {
  const result = trace(graph(), endpoint(), { maxVisited: 2 }); assert.equal(result.endpoints.length, 2); assert.equal(result.truncated, true); assert.ok(result.boundaries.some(b => b.reason === 'budget-exhausted')); assert.ok(result.edges.every(e => result.endpoints.some(v => v.endpoint.instanceId === e.to.instanceId)));
});
test('M0-06 explicit net members only, unknown component is not a wire, partial is a boundary', () => {
  const p = project(), s = p.designs[0]!.currentSnapshot;
  const changed = { ...p, designs: [{ ...p.designs[0]!, currentSnapshot: { ...s, documents: s.documents.map(d => ({ ...d, coverage: 'partial' as const, coverageDetail: ['page not covered'], components: d.components.map(c => ({ ...c, kind: 'unknown' as const, pins: [...c.pins, { pinId: '2', displayName: 'GND' }, { pinId: '3', displayName: 'GND' }] })) })) } }] };
  const result = trace(changed, endpoint()); assert.equal(result.endpoints.length, 1); assert.ok(result.boundaries.some(b => b.reason === 'unknown-component')); assert.ok(result.boundaries.some(b => b.reason === 'partial'));
  assert.ok(trace(changed, endpoint('board-1', 'socket-a', 'uncovered-page')).boundaries.some(b => b.reason === 'uncovered'));
  const member = { projectId: 'source-alpha', documentId: 'sheet-a', componentId: 'socket-b', pinId: '1' };
  const wired = { ...p, designs: [{ ...p.designs[0]!, currentSnapshot: { ...s, nets: [{ ...s.nets[0]!, members: [...s.nets[0]!.members, member] }] } }] };
  const netResult = trace(wired, endpoint()); assert.equal(netResult.endpoints.length, 2); assert.equal(netResult.edges[0]!.source.type, 'net');
});
test('M0-05 pending and stale confirmed connections explain boundaries without traversing', () => {
  const p = graph(); const stale = { ...p, designs: p.designs.map(d => ({ ...d, currentSnapshot: { ...d.currentSnapshot, revision: 'r2' }, historySnapshots: [d.currentSnapshot] })) };
  const result = trace(stale, endpoint()); assert.equal(result.endpoints.length, 1); assert.ok(result.boundaries.some(b => b.reason === 'stale-confirmation'));
  const pending = { ...p, connections: p.connections.map(c => ({ ...c, state: 'pending' as const })) }; assert.ok(trace(pending, endpoint()).boundaries.some(b => b.reason === 'not-confirmed'));
});
test('M0-06 net membership in a failed document is a boundary, never a proven edge', () => {
  const p = project(), s = p.designs[0]!.currentSnapshot;
  const member = { projectId: 'source-alpha', documentId: 'failed-sheet', componentId: 'socket-a', pinId: '1' };
  const changed = { ...p, designs: [{ ...p.designs[0]!, currentSnapshot: { ...s, documents: [...s.documents, { ...s.documents[0]!, documentId: 'failed-sheet', coverage: 'failed' as const, coverageDetail: ['projection failed'] }], nets: [{ ...s.nets[0]!, members: [...s.nets[0]!.members, member] }] } }] };
  const result = trace(changed, endpoint()); assert.equal(result.endpoints.length, 1); assert.equal(result.edges.length, 0); assert.ok(result.boundaries.some(b => b.endpoint.documentId === 'failed-sheet' && b.reason === 'uncovered'));
});
test('M0-08 budget traversal is stable across connection array permutations', () => {
  const p = graph(); assert.deepEqual(trace(p, endpoint(), { maxVisited: 2 }), trace({ ...p, connections: [...p.connections].reverse() }, endpoint(), { maxVisited: 2 }));
});
test('M0-17 invalid trace options reject with stable DomainError', () => {
  for (const options of [{ maxVisited: 0 }, { maxVisited: Infinity }, { maxVisited: 1.5 }, { mode: 'bogus' }, { mode: null }, { maxVisited: undefined }, null]) assert.throws(() => trace(project(), endpoint(), options as never), (e: unknown) => e instanceof DomainError && e.code === 'INVALID_INPUT');
  assert.equal(trace(project(), { ...endpoint(), pinId: 'missing' }).boundaries[0]!.reason, 'missing');
});
