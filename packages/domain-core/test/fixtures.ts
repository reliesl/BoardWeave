import type { BoardSnapshot, InstanceEndpointRef, ProjectState } from '../src/model.ts';
// Original synthetic identities; no external EDA samples.
export function endpoint(instanceId = 'board-1', componentId = 'socket-a', documentId = 'sheet-a'): InstanceEndpointRef {
  return { instanceId, projectId: 'source-alpha', documentId, componentId, pinId: '1' };
}
export function snapshot(revision = 'r1'): BoardSnapshot {
  return { revision, projectorVersion: 'synthetic-v1', documents: [{ projectId: 'source-alpha', documentId: 'sheet-a', contentHash: `hash-${revision}`, coverage: 'complete', coverageDetail: [], components: ['socket-a', 'socket-b'].map(componentId => ({ componentId, displayName: 'Same label', kind: 'connector', pins: [{ pinId: '1', displayName: 'GND' }] })) }], nets: [{ netId: 'net-a', displayName: 'GND', members: [{ projectId: 'source-alpha', documentId: 'sheet-a', componentId: 'socket-a', pinId: '1' }] }], deleted: [], ambiguous: [] };
}
export function project(): ProjectState {
  return { projectId: 'assembly-alpha', deviceId: 'device-alpha', revision: 0, designs: [{ designId: 'design-a', displayName: 'Board', currentSnapshot: snapshot(), historySnapshots: [] }], instances: [{ instanceId: 'board-1', designId: 'design-a', displayName: 'First' }], connections: [], notes: [], resources: [], layouts: [], schemes: [{ schemeId: 'scheme-a', displayName: 'First scheme', placements: [{ instanceId: 'board-1', placement: { state: 'unplaced' } }] }] };
}
