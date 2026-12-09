import type { InstanceEndpointRef, ProjectState, EvidenceRecord } from './model.ts';
import { endpointKey } from './identity.ts';
import { connectionStatuses, effectiveConnections } from './connections.ts';
import type { ConnectionMode } from './connections.ts';
import { requireDomain, sourceKey, validateEndpoint, validateProject } from './validation.ts';
export type TraceSource = { type: 'net'; instanceId: string; revision: string; netId: string } | { type: 'evidence'; connectionId: string; evidence: EvidenceRecord[] } | { type: 'start' };
export interface TraceOptions { mode?: ConnectionMode; maxVisited?: number }
export interface TraceResult {
  endpoints: { endpoint: InstanceEndpointRef; sources: TraceSource[] }[];
  edges: { from: InstanceEndpointRef; to: InstanceEndpointRef; source: TraceSource }[];
  boundaries: { endpoint: InstanceEndpointRef; reason: string; connectionId?: string }[];
  truncated: boolean;
}
export function trace(project: ProjectState, start: InstanceEndpointRef, options: TraceOptions = {}): TraceResult {
  validateProject(project); validateEndpoint(start);
  requireDomain(options !== null && typeof options === 'object' && Object.getPrototypeOf(options) === Object.prototype, 'INVALID_INPUT', 'Trace options');
  requireDomain(Reflect.ownKeys(options).every(k => k === 'mode' || k === 'maxVisited'), 'INVALID_INPUT', 'Trace option fields');
  for (const key of Reflect.ownKeys(options)) requireDomain(Object.hasOwn(Object.getOwnPropertyDescriptor(options, key)!, 'value'), 'INVALID_INPUT', 'Data-only trace options');
  const mode = Object.hasOwn(options, 'mode') ? options.mode : 'device', budget = Object.hasOwn(options, 'maxVisited') ? options.maxVisited : 1000;
  requireDomain(mode === 'device' || mode === 'planning', 'INVALID_INPUT', 'Trace mode');
  requireDomain(typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0, 'INVALID_INPUT', 'Positive visit budget');
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const effective = effectiveConnections(project, mode).sort((a, b) => compare(a.connectionId, b.connectionId));
  const statuses = new Map(connectionStatuses(project, mode).map(s => [s.connectionId, s.status]));
  const inactive = project.connections.map(c => ({ c, status: statuses.get(c.connectionId)! })).filter(x => !x.status.effective).sort((a, b) => compare(a.c.connectionId, b.c.connectionId));
  const result: TraceResult = { endpoints: [], edges: [], boundaries: [], truncated: false };
  const visited = new Map<string, TraceResult['endpoints'][number]>();
  const edgeKeys = new Set<string>(), boundaryKeys = new Set<string>();
  const boundary = (endpoint: InstanceEndpointRef, reason: string, connectionId?: string) => {
    const key = JSON.stringify([endpointKey(endpoint), reason, connectionId]); if (boundaryKeys.has(key)) return; boundaryKeys.add(key);
    result.boundaries.push(connectionId === undefined ? { endpoint, reason } : { endpoint, reason, connectionId });
  };
  const enqueue = (endpoint: InstanceEndpointRef, source: TraceSource): boolean => {
    const key = endpointKey(endpoint), old = visited.get(key);
    if (old) { if (!old.sources.some(s => JSON.stringify(s) === JSON.stringify(source))) old.sources.push(source); return true; }
    if (visited.size >= budget) { result.truncated = true; return false; }
    const entry = { endpoint, sources: [source] }; visited.set(key, entry); result.endpoints.push(entry); return true;
  };
  const connect = (from: InstanceEndpointRef, to: InstanceEndpointRef, source: TraceSource) => {
    if (endpointKey(from) === endpointKey(to)) return;
    if (!enqueue(to, source)) { boundary(from, 'budget-exhausted'); return; }
    const key = JSON.stringify([...[endpointKey(from), endpointKey(to)].sort(), source]);
    if (!edgeKeys.has(key)) { edgeKeys.add(key); result.edges.push({ from, to, source }); }
  };
  enqueue(start, { type: 'start' });
  for (let cursor = 0; cursor < result.endpoints.length; cursor++) {
    const endpoint = result.endpoints[cursor]!.endpoint, key = endpointKey(endpoint);
    for (const { c, status } of inactive) if (c.endpoints.some(e => e && endpointKey(e) === key)) for (const reason of status.reasons) boundary(endpoint, reason, c.connectionId);
    const instance = project.instances.find(i => i.instanceId === endpoint.instanceId);
    const snapshot = project.designs.find(d => d.designId === instance?.designId)?.currentSnapshot;
    if (!snapshot) { boundary(endpoint, 'missing'); continue; }
    const sk = sourceKey(endpoint);
    if (snapshot.deleted.some(e => sourceKey(e) === sk)) { boundary(endpoint, 'deleted'); continue; }
    if (snapshot.ambiguous.some(e => sourceKey(e) === sk)) { boundary(endpoint, 'ambiguous'); continue; }
    const doc = snapshot.documents.find(d => d.projectId === endpoint.projectId && d.documentId === endpoint.documentId);
    if (!doc || doc.coverage === 'failed') { boundary(endpoint, 'uncovered'); continue; }
    if (doc.coverage === 'partial') boundary(endpoint, 'partial');
    const component = doc.components.find(c => c.componentId === endpoint.componentId);
    if (!component?.pins.some(p => p.pinId === endpoint.pinId)) { boundary(endpoint, doc.coverage === 'partial' ? 'uncovered' : 'missing'); continue; }
    if (component.kind === 'unknown') boundary(endpoint, 'unknown-component');
    const net = snapshot.nets.find(n => n.members.some(m => sourceKey(m) === sk));
    if (net) for (const member of [...net.members].sort((a, b) => compare(sourceKey(a), sourceKey(b)))) {
      const target = { ...member, instanceId: endpoint.instanceId };
      // Snapshot integrity guarantees member identity exists, but failed coverage is not a binding.
      const targetDoc = snapshot.documents.find(d => d.projectId === member.projectId && d.documentId === member.documentId);
      if (!targetDoc || targetDoc.coverage === 'failed') { boundary(target, 'uncovered'); continue; }
      connect(endpoint, target, { type: 'net', instanceId: endpoint.instanceId, revision: snapshot.revision, netId: net.netId });
    }
    for (const c of effective) {
      const [a, b] = c.endpoints;
      if (endpointKey(a) === key || endpointKey(b) === key) connect(endpoint, endpointKey(a) === key ? b : a, { type: 'evidence', connectionId: c.connectionId, evidence: c.evidence });
    }
  }
  return structuredClone(result);
}
