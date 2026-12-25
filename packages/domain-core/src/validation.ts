import type { BoardSnapshot, BoardDesign, BoardInstance, Connection, InstanceEndpointRef, ProjectState } from './model.ts';

export class DomainError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'DomainError'; this.code = code; }
}
export function requireDomain(ok: unknown, code: string, message: string): asserts ok {
  if (!ok) throw new DomainError(code, message);
}
type Check = (value: unknown, path: string) => void;
const text: Check = (v, p) => requireDomain(typeof v === 'string', 'INVALID_INPUT', p);
const id: Check = (v, p) => requireDomain(typeof v === 'string' && v.trim().length > 0, 'INVALID_INPUT', p);
const finite: Check = (v, p) => requireDomain(typeof v === 'number' && Number.isFinite(v), 'INVALID_INPUT', p);
const revision: Check = (v, p) => requireDomain(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0, 'INVALID_INPUT', p);
const choice = (...values: readonly string[]): Check => (v, p) => requireDomain(values.includes(v as string), 'INVALID_INPUT', p);
function dataValue(value: object, key: string, path: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  requireDomain(descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable, 'INVALID_INPUT', path);
  return descriptor.value;
}
const array = (check: Check): Check => (v, p) => {
  requireDomain(Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype, 'INVALID_INPUT', p);
  requireDomain(Reflect.ownKeys(v).length === v.length + 1, 'INVALID_INPUT', `${p}: dense array without extra fields required`);
  for (let i = 0; i < v.length; i++) check(dataValue(v, String(i), `${p}[${i}]`), `${p}[${i}]`);
};
const object = (fields: Record<string, Check>): Check => (v, p) => {
  requireDomain(v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype, 'INVALID_INPUT', p);
  const record = v as Record<string, unknown>;
  requireDomain(Reflect.ownKeys(record).length === Object.keys(fields).length && Object.keys(fields).every(k => Object.hasOwn(record, k)), 'INVALID_INPUT', `${p}: fields`);
  for (const [key, check] of Object.entries(fields)) check(dataValue(record, key, `${p}.${key}`), `${p}.${key}`);
};
const nullable = (check: Check): Check => (v, p) => { if (v !== null) check(v, p); };
const pair = (check: Check): Check => (v, p) => { array(check)(v, p); requireDomain((v as unknown[]).length === 2, 'INVALID_INPUT', p); };
const sourceFields = { projectId: id, documentId: id, componentId: id, pinId: id };
const source = object(sourceFields);
const endpoint = object({ ...sourceFields, instanceId: id });
const endpointRevision = object({ endpoint, revision: id });
const snapshot = object({
  revision: id, projectorVersion: id,
  documents: array(object({ projectId: id, documentId: id, contentHash: id, coverage: choice('complete', 'partial', 'failed'), coverageDetail: array(id),
    components: array(object({ componentId: id, displayName: text, kind: choice('connector', 'unknown'), pins: array(object({ pinId: id, displayName: text })) })) })),
  nets: array(object({ netId: id, displayName: text, members: array(source) })), deleted: array(source), ambiguous: array(source),
});
const design = object({ designId: id, displayName: text, currentSnapshot: snapshot, historySnapshots: array(snapshot) });
const instance = object({ instanceId: id, designId: id, displayName: text });
const evidence = optionalObject({ evidenceId: id, kind: choice('planning', 'documented', 'physical'), applicableDeviceId: id, endpoints: pair(endpointRevision), source: id, recordedAt: id },{attestation:object({observer:id,citation:id,locator:id,observedAt:id})});
export function validateEvidence(v:unknown):void {evidence(v,'evidence');}
const confirmation = object({ by: id, at: id, endpoints: pair(endpointRevision), evidenceIds: array(id) });
// Optional fields still pass the same strict plain-data/descriptor checks as required ones.
function optionalObject(required:Record<string,Check>, optional:Record<string,Check>):Check {
  return (v,p)=>{
    requireDomain(v!==null && typeof v==='object','INVALID_INPUT',p);
    const fields={...required};
    for(const [name,check] of Object.entries(optional)) if(Object.hasOwn(v,name))fields[name]=check;
    object(fields)(v,p);
  };
}
const side=choice('auto','left','right','top','bottom');
const planning=optionalObject({rule:id},{draftOrigin:object({at:id,revision:id,objectId:id,pinRevision:id,generation:id}),bundle:id,branch:array(id),splice:object({id,source:id}),
  route:optionalObject({unit:choice('relation-mm')},{sourceSide:side,targetSide:side,bends:array(optionalObject({x:finite,y:finite},{locked:(v,p)=>requireDomain(typeof v==='boolean','INVALID_INPUT',p)}))})});
export function validatePlanning(value:unknown):void { planning(value,'planning'); }
const connection = optionalObject({ connectionId: id, state: choice('draft', 'candidate', 'confirmed', 'pending'), endpoints: pair(nullable(endpoint)), evidence: array(evidence), confirmation: nullable(confirmation) }, {planning,confirmationHistory:array(confirmation)});
const target: Check = (v, p) => {
  requireDomain(v !== null && typeof v === 'object', 'INVALID_INPUT', p);
  const kind = dataValue(v, 'kind', `${p}.kind`);
  const checks: Record<string, Check> = {
    endpoint: object({ kind: choice('endpoint'), endpoint }), instance: object({ kind: choice('instance'), instanceId: id }),
    design: object({ kind: choice('design'), designId: id }), connection: object({ kind: choice('connection'), connectionId: id }), resource: object({ kind: choice('resource'), resourceId: id }),
  };
  requireDomain(typeof kind === 'string' && Object.hasOwn(checks, kind), 'INVALID_INPUT', p);
  checks[kind]!(v, p);
};
const vector = object({ x: finite, y: finite, z: finite });
const placement: Check = (v, p) => {
  requireDomain(v !== null && typeof v === 'object', 'INVALID_INPUT', p);
  if (dataValue(v, 'state', `${p}.state`) === 'unplaced') object({ state: choice('unplaced') })(v, p);
  else object({ state: choice('placed'), transform: object({ position: vector, rotationDeg: vector }) })(v, p);
};
const project = optionalObject({ projectId: id, deviceId: id, revision,
  designs: array(design), instances: array(instance), connections: array(connection),
  notes: array(object({ recordId: id, text, seenAtRevision: revision, targets: array(object({ target, status: choice('resolved', 'orphaned') })) })),
  resources: array(object({ resourceId: id, kind: choice('step-model', 'image', 'document', 'mesh-cache', 'other'), sourceHash: id, displayName: text })),
  layouts: array(object({ layoutId: id, positions: array(object({ instanceId: id, point: object({ x: finite, y: finite }) })) })),
  schemes: array(object({ schemeId: id, displayName: text, placements: array(object({ instanceId: id, placement })) })),
},{deviceContext:object({deviceId:id,namedBy:id,namedAt:id})});
export function sourceKey(ref: { projectId: string; documentId: string; componentId: string; pinId: string }): string {
  return JSON.stringify([ref.projectId, ref.documentId, ref.componentId, ref.pinId]);
}
export function unique<T>(items: readonly T[], key: (item: T) => string): void {
  const keys = items.map(key); requireDomain(new Set(keys).size === keys.length, 'DUPLICATE_ID', 'Duplicate scoped identity');
}
export function validateSnapshot(value: unknown): asserts value is BoardSnapshot {
  snapshot(value, 'snapshot'); const s = value as BoardSnapshot;
  unique(s.documents, d => JSON.stringify([d.projectId, d.documentId]));
  const pins = new Set<string>();
  for (const d of s.documents) {
    requireDomain(d.coverage === 'complete' ? d.coverageDetail.length === 0 : d.coverageDetail.length > 0, 'INVALID_INPUT', 'Coverage detail');
    unique(d.components, c => c.componentId);
    for (const c of d.components) {
      unique(c.pins, p => p.pinId);
      for (const p of c.pins) pins.add(sourceKey({ ...d, ...c, ...p }));
    }
  }
  unique(s.deleted, sourceKey); unique(s.ambiguous, sourceKey); unique(s.nets, n => n.netId);
  const invalid = new Set([...s.deleted, ...s.ambiguous].map(sourceKey));
  requireDomain(invalid.size === s.deleted.length + s.ambiguous.length, 'INVALID_INPUT', 'Conflicting binding states');
  for (const k of invalid) requireDomain(!pins.has(k), 'INVALID_INPUT', 'Binding state conflicts with live pin');
  const assigned = new Set<string>();
  for (const net of s.nets) for (const member of net.members) {
    const k = sourceKey(member); requireDomain(pins.has(k), 'MISSING_REFERENCE', 'Net member');
    requireDomain(!assigned.has(k), 'DUPLICATE_ID', 'Pin belongs to multiple nets'); assigned.add(k);
  }
}
export function validateDesign(value: unknown): asserts value is BoardDesign {
  design(value, 'design'); const d = value as BoardDesign;
  const snapshots = [d.currentSnapshot, ...d.historySnapshots]; unique(snapshots, s => s.revision); snapshots.forEach(validateSnapshot);
}
export function validateInstance(value: unknown): asserts value is BoardInstance { instance(value, 'instance'); }
export function validateConnection(value: unknown): asserts value is Connection { connection(value, 'connection'); }
export function validateEndpoint(value: unknown): asserts value is InstanceEndpointRef { endpoint(value, 'endpoint'); }
// Structural/reference integrity only; confirmation/evidence applicability is a separate policy.
export function validateProject(value: unknown): asserts value is ProjectState {
  project(value, 'project'); const p = value as ProjectState;
  p.designs.forEach(validateDesign);
  unique(p.designs, d => d.designId); unique(p.instances, i => i.instanceId); unique(p.connections, c => c.connectionId);
  unique(p.notes, n => n.recordId); unique(p.resources, r => r.resourceId); unique(p.layouts, l => l.layoutId); unique(p.schemes, s => s.schemeId);
  const instances = new Set(p.instances.map(i => i.instanceId));
  for (const i of p.instances) requireDomain(p.designs.some(d => d.designId === i.designId), 'MISSING_REFERENCE', 'Instance design');
  for (const c of p.connections) {
    unique(c.evidence, e => e.evidenceId);
    for(const e of c.evidence)if(e.attestation)requireDomain(e.kind!=='planning'&&p.deviceContext?.deviceId===e.applicableDeviceId,'INAPPLICABLE_EVIDENCE','Independent evidence requires its exact equipment context');
    for(const prior of c.confirmationHistory??[])for(const id of prior.evidenceIds)requireDomain(c.evidence.some(e=>e.evidenceId===id),'MISSING_REFERENCE','Historical evidence');
    if (c.state !== 'pending') for (const e of c.endpoints) if (e) requireDomain(instances.has(e.instanceId), 'MISSING_REFERENCE', 'Connection instance');
    if (c.state === 'confirmed') requireDomain(c.confirmation !== null && c.endpoints.every(e => e !== null), 'MISSING_REFERENCE', 'Confirmed connection');
    // Draft and candidate are pre-confirmation states: carrying a confirmation there would be an unrecorded claim.
    if (c.state === 'draft' || c.state === 'candidate') requireDomain(c.confirmation === null, 'INVALID_INPUT', 'Unconfirmed connection carries no confirmation');
    if (c.confirmation) for (const evidenceId of c.confirmation.evidenceIds) requireDomain(c.evidence.some(e => e.evidenceId === evidenceId), 'MISSING_REFERENCE', 'Confirmation evidence');
  }
  for (const n of p.notes) for (const item of n.targets) {
    if (item.status === 'orphaned') continue;
    const t = item.target;
    let exists = false;
    switch (t.kind) {
      case 'instance': exists = instances.has(t.instanceId); break;
      case 'design': exists = p.designs.some(d => d.designId === t.designId); break;
      case 'resource': exists = p.resources.some(r => r.resourceId === t.resourceId); break;
      case 'connection': exists = p.connections.some(c => c.connectionId === t.connectionId); break;
      case 'endpoint': {
        const i = p.instances.find(i => i.instanceId === t.endpoint.instanceId);
        const d = p.designs.find(d => d.designId === i?.designId);
        exists = d?.currentSnapshot.documents.some(doc => doc.coverage !== 'failed' && doc.projectId === t.endpoint.projectId && doc.documentId === t.endpoint.documentId && doc.components.some(c => c.componentId === t.endpoint.componentId && c.pins.some(pin => pin.pinId === t.endpoint.pinId))) ?? false;
        break;
      }
    }
    requireDomain(exists, 'MISSING_REFERENCE', 'Resolved note target');
  }
  for (const l of p.layouts) { unique(l.positions, x => x.instanceId); l.positions.forEach(x => requireDomain(instances.has(x.instanceId), 'MISSING_REFERENCE', 'Layout instance')); }
  for (const s of p.schemes) { unique(s.placements, x => x.instanceId); s.placements.forEach(x => requireDomain(instances.has(x.instanceId), 'MISSING_REFERENCE', 'Scheme instance')); }
}
