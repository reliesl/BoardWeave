import type { Connection, EndpointRevision, EvidenceRecord, InstanceEndpointRef, ProjectState } from './model.ts';
import { endpointKey } from './identity.ts';
import { requireDomain, sourceKey, validateProject } from './validation.ts';
function resolveEndpoint(project: ProjectState, endpoint: InstanceEndpointRef) {
  const instance = project.instances.find(i => i.instanceId === endpoint.instanceId);
  const s = project.designs.find(d => d.designId === instance?.designId)?.currentSnapshot;
  if (!s) return { status: 'missing', revision: '' };
  const key = sourceKey(endpoint);
  if (s.deleted.some(e => sourceKey(e) === key)) return { status: 'deleted', revision: '' };
  if (s.ambiguous.some(e => sourceKey(e) === key)) return { status: 'ambiguous', revision: '' };
  const doc = s.documents.find(d => d.projectId === endpoint.projectId && d.documentId === endpoint.documentId);
  if (!doc || doc.coverage === 'failed') return { status: 'uncovered', revision: '' };
  const found = doc.components.some(c => c.componentId === endpoint.componentId && c.pins.some(p => p.pinId === endpoint.pinId));
  return { status: found ? 'unique' : doc.coverage === 'partial' ? 'uncovered' : 'missing', revision: s.revision };
}

export type ConnectionMode = 'device' | 'planning';
export interface ConnectionStatus { effective: boolean; reasons: string[]; evidence: EvidenceRecord[] }
export interface EffectiveConnection { connectionId: string; endpoints: readonly [InstanceEndpointRef, InstanceEndpointRef]; evidence: EvidenceRecord[] }
function text(value: unknown): asserts value is string { requireDomain(typeof value === 'string' && value.trim().length > 0, 'INVALID_INPUT', 'Nonempty string required'); }
function validTime(at: string): boolean {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(at) && Number.isFinite(Date.parse(at)) && new Date(at).toISOString().slice(0, 19) === at.slice(0, 19);
}
function modeCheck(mode: unknown): void { requireDomain(mode === 'device' || mode === 'planning', 'INVALID_INPUT', 'Connection mode'); }
function pairKey(c: Connection): string | null { return c.endpoints.every(e => e !== null) ? JSON.stringify(c.endpoints.map(e => endpointKey(e!)).sort()) : null; }
function pairs(project: ProjectState): void {
  const seen = new Set<string>();
  for (const c of project.connections) {
    const key = pairKey(c); if (!key) continue;
    requireDomain(endpointKey(c.endpoints[0]!) !== endpointKey(c.endpoints[1]!), 'SELF_CONNECTION', 'Self connection');
    requireDomain(!seen.has(key), 'DUPLICATE_CONNECTION', 'Duplicate undirected endpoint pair'); seen.add(key);
  }
}
function matches(actual: readonly EndpointRevision[], expected: readonly EndpointRevision[]): boolean {
  return actual.length === expected.length && actual.every((v, i) => v.revision === expected[i]!.revision && endpointKey(v.endpoint) === endpointKey(expected[i]!.endpoint));
}
function status(project: ProjectState, c: Connection, mode: ConnectionMode): ConnectionStatus {
  const reasons: string[] = [];
  if (c.state !== 'confirmed') reasons.push('not-confirmed');
  const current: EndpointRevision[] = [];
  for (const endpoint of c.endpoints) {
    if (!endpoint) { reasons.push('unbound'); continue; }
    const binding = resolveEndpoint(project, endpoint);
    if (binding.status !== 'unique') reasons.push(binding.status);
    else current.push({ endpoint, revision: binding.revision });
  }
  const confirmation = c.confirmation;
  if (!confirmation) reasons.push('no-confirmation');
  else {
    if (!validTime(confirmation.at)) reasons.push('invalid-confirmation-time');
    if (!matches(confirmation.endpoints, current)) reasons.push('stale-confirmation');
    if (!confirmation.evidenceIds.length) reasons.push('no-evidence');
    if (new Set(confirmation.evidenceIds).size !== confirmation.evidenceIds.length) reasons.push('duplicate-evidence');
  }
  const evidence = c.evidence.filter(e => confirmation?.evidenceIds.includes(e.evidenceId));
  for (const e of evidence) {
    if (!validTime(e.recordedAt)) reasons.push('invalid-evidence-time');
    if (e.applicableDeviceId !== project.deviceId) reasons.push('device-mismatch');
    if (!matches(e.endpoints, current)) reasons.push('stale-evidence');
  }
  const selected = evidence.filter(e => mode === 'planning' || e.kind !== 'planning');
  if (evidence.length && !selected.length) reasons.push('planning-only');
  return { effective: reasons.length === 0, reasons: [...new Set(reasons)], evidence: structuredClone(selected) };
}
export function connectionStatus(project: ProjectState, id: string, mode: ConnectionMode = 'device'): ConnectionStatus {
  validateProject(project); text(id); modeCheck(mode); pairs(project);
  const c = project.connections.find(c => c.connectionId === id); requireDomain(c, 'MISSING_REFERENCE', 'Connection');
  return status(project, c, mode);
}
// One project validation for batch consumers such as tracing.
export function connectionStatuses(project: ProjectState, mode: ConnectionMode = 'device'): { connectionId: string; status: ConnectionStatus }[] {
  validateProject(project); modeCheck(mode); pairs(project);
  return project.connections.map(c => ({ connectionId: c.connectionId, status: status(project, c, mode) }));
}
export function effectiveConnections(project: ProjectState, mode: ConnectionMode = 'device'): EffectiveConnection[] {
  validateProject(project); modeCheck(mode); pairs(project);
  return project.connections.flatMap(c => {
    const result = status(project, c, mode);
    return result.effective ? [{ connectionId: c.connectionId, endpoints: structuredClone(c.endpoints) as [InstanceEndpointRef, InstanceEndpointRef], evidence: result.evidence }] : [];
  });
}
export function confirmConnection(project: ProjectState, id: string, by: string, at: string, evidenceIds: readonly string[]): ProjectState {
  validateProject(project); pairs(project); text(id); text(by); text(at);
  requireDomain(validTime(at), 'INVALID_INPUT', 'Valid UTC calendar confirmation timestamp required');
  requireDomain(Array.isArray(evidenceIds) && Object.getPrototypeOf(evidenceIds) === Array.prototype && evidenceIds.length > 0 && Reflect.ownKeys(evidenceIds).length === evidenceIds.length + 1, 'INVALID_INPUT', 'Dense evidence ID array required');
  for (let i = 0; i < evidenceIds.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(evidenceIds, String(i));
    requireDomain(descriptor && Object.hasOwn(descriptor, 'value'), 'INVALID_INPUT', 'Data-only evidence IDs'); text(descriptor.value);
  }
  requireDomain(new Set(evidenceIds).size === evidenceIds.length, 'DUPLICATE_ID', 'Evidence IDs');
  const c = project.connections.find(c => c.connectionId === id); requireDomain(c, 'MISSING_REFERENCE', 'Connection');
  const endpoints = c.endpoints.map(e => {
    requireDomain(e, 'UNBOUND_ENDPOINT', 'Unbound endpoint'); const b = resolveEndpoint(project, e);
    requireDomain(b.status === 'unique', 'INVALID_BINDING', 'Current unique endpoint required'); return { endpoint: e, revision: b.revision };
  }) as [EndpointRevision, EndpointRevision];
  for (const id of evidenceIds) {
    const e = c.evidence.find(e => e.evidenceId === id); requireDomain(e, 'MISSING_REFERENCE', 'Evidence');
    requireDomain(validTime(e.recordedAt) && e.applicableDeviceId === project.deviceId && matches(e.endpoints, endpoints), 'INAPPLICABLE_EVIDENCE', 'Evidence must match device, ordered endpoints and revisions');
  }
  return structuredClone({ ...project, connections: project.connections.map(v => v === c ? { ...c, state: 'confirmed', confirmation: { by, at, endpoints, evidenceIds } } : v) });
}
