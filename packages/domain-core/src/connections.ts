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

// A Studio planning save has stricter gates than an imported legacy draft. Display
// metadata alone never authorizes a shared terminal or supplies device evidence.
export function validateWireDraft(project:ProjectState,c:Connection):void {
  const [a,b]=c.endpoints,o=c.planning?.draftOrigin;
  requireDomain(c.state==='draft'&&a&&b===null&&o&&validTime(o.at)&&!c.planning?.splice&&c.evidence.length===0&&c.confirmation===null,'INVALID_BINDING','A planning draft has one real source, no destination, evidence or confirmation');
  const binding=resolveEndpoint(project,a);
  requireDomain(binding.status==='unique'&&binding.revision===o.revision,'INVALID_BINDING','Planning draft source is stale');
}
export function validateWireCandidate(project:ProjectState,c:Connection):void {
  const a=c.endpoints[0],b=c.endpoints[1];
  requireDomain(a&&b&&c.state==='candidate'&&c.confirmation===null,'INVALID_BINDING','Bound planning candidate required');
  const revisions=[a,b].map(endpoint=>{const result=resolveEndpoint(project,endpoint);requireDomain(result.status==='unique','INVALID_BINDING','Current unique pin required');return {endpoint,revision:result.revision};});
  requireDomain(c.evidence.length>0&&c.evidence.every(e=>e.kind==='planning'&&e.applicableDeviceId===project.deviceId&&validTime(e.recordedAt)&&matches(e.endpoints,revisions)),'INAPPLICABLE_EVIDENCE','Current planning evidence required');
}
export function validateWireOccupancy(project:ProjectState):void {
  const uses=new Map<string,Connection[]>();
  for(const c of project.connections){
    const splice=c.planning?.splice;
    if(splice)requireDomain(c.endpoints[0]&&splice.id===endpointKey(c.endpoints[0]),'INVALID_BINDING','Splice must reference its exact source endpoint');
    for(const e of c.endpoints)if(e){const k=endpointKey(e);const group=uses.get(k)??[];group.push(c);uses.set(k,group);}
  }
  for(const [endpoint,group] of uses){
    // Existing imported electrical data keeps its M0 semantics. An organizational
    // edit to a documented/physical line must not manufacture a new electrical rule.
    if(!group.some(c=>c.planning&&(c.planning.draftOrigin||c.planning.splice||c.evidence.some(e=>e.kind==='planning'))))continue;
    const roots=group.filter(c=>c.planning?.splice?.id!==endpoint);
    requireDomain(roots.length===1&&(group.length===1||roots[0]!.endpoints.every(Boolean)),'INVALID_BINDING','Occupied endpoint requires a rooted, evidenced planning splice');
  }
}
export type ConnectionMode = 'device' | 'planning';
export interface ConnectionStatus { effective: boolean; reasons: string[]; evidence: EvidenceRecord[] }
export interface EffectiveConnection { connectionId: string; endpoints: readonly [InstanceEndpointRef, InstanceEndpointRef]; evidence: EvidenceRecord[] }
function text(value: unknown): asserts value is string { requireDomain(typeof value === 'string' && value.trim().length > 0, 'INVALID_INPUT', 'Nonempty string required'); }
function validTime(at: string): boolean {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(at) && Number.isFinite(Date.parse(at)) && new Date(at).toISOString().slice(0, 19) === at.slice(0, 19);
}
// The session equipment name is a user assertion, not the synthetic workspace deviceId.
// Legacy evidence without an attestation retains its original M0 device scope.
function applicable(project:ProjectState,e:EvidenceRecord):boolean {
  if(e.attestation)return e.kind!=='planning'&&project.deviceContext?.deviceId===e.applicableDeviceId;
  return e.applicableDeviceId===project.deviceId&&(e.kind==='planning'||!project.deviceContext||project.deviceContext.deviceId===e.applicableDeviceId);
}
function meaningful(s:string):boolean {
  return typeof s==='string'&&s===s.trim()&&s.length<=2048&&/[\p{L}\p{N}]/u.test(s)&&!/[\u0000-\u001f]/.test(s)&&!/^(?:unknown|none|n\/a|na|tbd|todo|null|undefined|relation-workspace|未知|待填|待定|无|未提供)$/i.test(s);
}
function independent(e:EvidenceRecord):boolean {
  const a=e.attestation;return !!a&&(e.kind==='physical'||e.kind==='documented')&&[e.applicableDeviceId,a.observer,a.citation,a.locator].every(meaningful)&&validTime(a.observedAt)&&validTime(e.recordedAt)&&Date.parse(a.observedAt)<=Date.parse(e.recordedAt)&&e.source===`${a.citation} · ${a.locator}`;
}
export function recordDeviceProof(project:ProjectState,connectionId:string,e:EvidenceRecord):ProjectState {
  requireDomain(independent(e),'INAPPLICABLE_EVIDENCE','Provide equipment identity, observer, source, precise location and valid observation time');
  const oldContext=project.deviceContext;
  requireDomain(!oldContext||oldContext.deviceId===e.applicableDeviceId,'INAPPLICABLE_EVIDENCE','This workspace is bound to a different named device');
  requireDomain(!project.connections.some(c=>c.evidence.some(old=>old.kind!=='planning'&&old.applicableDeviceId!==e.applicableDeviceId)),'INAPPLICABLE_EVIDENCE','Existing device evidence cannot be reassigned');
  const endpoints=e.endpoints.map(x=>x.endpoint) as [InstanceEndpointRef,InstanceEndpointRef];
  const [a,b]=endpoints.map(endpointKey);requireDomain(a!==b,'SELF_CONNECTION','Proof needs two different terminals');
  for(const x of e.endpoints){const live=resolveEndpoint(project,x.endpoint);requireDomain(live.status==='unique'&&live.revision===x.revision,'INVALID_BINDING','Observed endpoints must match the current snapshots');}
  const prior=project.connections.find(c=>c.connectionId===connectionId);
  if(prior){
    requireDomain((prior.state==='confirmed'||prior.state==='candidate')&&prior.endpoints.every((v,i)=>v&&endpointKey(v)===endpointKey(endpoints[i]!)),'INVALID_BINDING','Evidence must match the ordered, bound connection');
    requireDomain(!prior.evidence.some(old=>old.evidenceId===e.evidenceId||(old.kind===e.kind&&old.source===e.source&&old.attestation?.observedAt===e.attestation!.observedAt&&old.attestation.observer===e.attestation!.observer)),'DUPLICATE_ID','Evidence already registered');
  }else requireDomain(!project.connections.some(c=>c.endpoints.some(v=>v&&(endpointKey(v)===a||endpointKey(v)===b))),'INVALID_BINDING','Evidence registration cannot infer a splice or duplicate an existing pair');
  const c:Connection=prior?{...prior,evidence:[...prior.evidence,e]}:{connectionId,state:'candidate',endpoints,evidence:[e],confirmation:null};
  return structuredClone({...project,deviceContext:oldContext??{deviceId:e.applicableDeviceId,namedBy:e.attestation!.observer,namedAt:e.recordedAt},connections:prior?project.connections.map(w=>w===prior?c:w):[...project.connections,c]});
}
export function reviewDeviceProof(project:ProjectState,connectionId:string,evidenceId:string,by:string,at:string):ProjectState {
  const c=project.connections.find(w=>w.connectionId===connectionId),e=c?.evidence.find(w=>w.evidenceId===evidenceId);
  requireDomain(c&&(c.state==='candidate'||c.state==='confirmed')&&e&&independent(e)&&applicable(project,e)&&meaningful(by)&&validTime(at)&&Date.parse(at)>=Date.parse(e.recordedAt),'INAPPLICABLE_EVIDENCE','Review requires an independently registered current device record and named reviewer');
  requireDomain(!c.confirmation?.evidenceIds.includes(evidenceId),'ALREADY_CONFIRMED','Evidence already reviewed');
  if(c.planning?.splice){const parent=spliceParent(project,c);requireDomain(parent&&status(project,parent,'device').effective,'INVALID_BINDING','Dependent branch needs independently reviewed device evidence on its parent');}
  const confirmed=confirmSelected(project,connectionId,by,at,[...(c.confirmation?.evidenceIds??[]),evidenceId],true);
  if(!c.confirmation)return confirmed;
  return {...confirmed,connections:confirmed.connections.map(w=>w.connectionId===connectionId?{...w,confirmationHistory:[...(c.confirmationHistory??[]),structuredClone(c.confirmation!)]}:w)};
}
function modeCheck(mode: unknown): void { requireDomain(mode === 'device' || mode === 'planning', 'INVALID_INPUT', 'Connection mode'); }
function pairKey(c: Connection): string | null { return c.endpoints.every(e => e !== null) ? JSON.stringify(c.endpoints.map(e => endpointKey(e!)).sort()) : null; }
function pairs(project: ProjectState): void {
  if(project.connections.some(c=>c.planning))validateWireOccupancy(project);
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
function directStatus(project: ProjectState, c: Connection, mode: ConnectionMode): ConnectionStatus {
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
    if(e.attestation&&(!independent(e)||!confirmation||!meaningful(confirmation.by)||Date.parse(confirmation.at)<Date.parse(e.recordedAt)))reasons.push('invalid-attestation');
    if (!applicable(project,e)) reasons.push('device-mismatch');
    if (!matches(e.endpoints, current)) reasons.push('stale-evidence');
  }
  const selected = evidence.filter(e => mode === 'planning' || e.kind !== 'planning');
  if (evidence.length && !selected.length) reasons.push('planning-only');
  return { effective: reasons.length === 0, reasons: [...new Set(reasons)], evidence: structuredClone(selected) };
}
function spliceParent(project:ProjectState,c:Connection){
  const id=c.planning?.splice?.id;
  return id?project.connections.find(w=>w!==c&&w.planning?.splice?.id!==id&&w.endpoints.some(e=>e&&endpointKey(e)===id)):undefined;
}
function status(project:ProjectState,c:Connection,mode:ConnectionMode):ConnectionStatus{
  const result=directStatus(project,c,mode);if(!c.planning?.splice||!result.effective)return result;
  // A saved planning branch cannot outlive the evidence chain that authorized its fanout.
  // Imported cyclic/partial chains terminate as review boundaries, never as traversal edges.
  const seen=new Set<string>([c.connectionId]);let child=c;
  while(child.planning?.splice){
    const parent=spliceParent(project,child);
    if(!parent||seen.has(parent.connectionId)||!directStatus(project,parent,mode).effective){return {...result,effective:false,reasons:[...result.reasons,'splice-parent-not-effective']};}
    seen.add(parent.connectionId);child=parent;
  }
  return result;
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
  return confirmSelected(project,id,by,at,evidenceIds,false);
}
function confirmSelected(project:ProjectState,id:string,by:string,at:string,evidenceIds:readonly string[],independentReview:boolean):ProjectState {
  validateProject(project); pairs(project); text(id); text(by); text(at);
  requireDomain(validTime(at), 'INVALID_INPUT', 'Valid UTC calendar confirmation timestamp required');
  requireDomain(Array.isArray(evidenceIds) && Object.getPrototypeOf(evidenceIds) === Array.prototype && evidenceIds.length > 0 && Reflect.ownKeys(evidenceIds).length === evidenceIds.length + 1, 'INVALID_INPUT', 'Dense evidence ID array required');
  for (let i = 0; i < evidenceIds.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(evidenceIds, String(i));
    requireDomain(descriptor && Object.hasOwn(descriptor, 'value'), 'INVALID_INPUT', 'Data-only evidence IDs'); text(descriptor.value);
  }
  requireDomain(new Set(evidenceIds).size === evidenceIds.length, 'DUPLICATE_ID', 'Evidence IDs');
  const c = project.connections.find(c => c.connectionId === id); requireDomain(c, 'MISSING_REFERENCE', 'Connection');
  if(c.planning?.splice){
    const root=spliceParent(project,c);
    requireDomain(root&&status(project,root,'planning').effective,'INVALID_BINDING','Confirm the splice parent first');
  }
  const endpoints = c.endpoints.map(e => {
    requireDomain(e, 'UNBOUND_ENDPOINT', 'Unbound endpoint'); const b = resolveEndpoint(project, e);
    requireDomain(b.status === 'unique', 'INVALID_BINDING', 'Current unique endpoint required'); return { endpoint: e, revision: b.revision };
  }) as [EndpointRevision, EndpointRevision];
  for (const id of evidenceIds) {
    const e = c.evidence.find(e => e.evidenceId === id); requireDomain(e, 'MISSING_REFERENCE', 'Evidence');
    requireDomain(!e.attestation||independentReview,'INVALID_INPUT','Use explicit independent evidence review');
    requireDomain(validTime(e.recordedAt) && applicable(project,e) && matches(e.endpoints, endpoints), 'INAPPLICABLE_EVIDENCE', 'Evidence must match device, ordered endpoints and revisions');
  }
  return structuredClone({ ...project, connections: project.connections.map(v => v === c ? { ...c, state: 'confirmed', confirmation: { by, at, endpoints, evidenceIds } } : v) });
}
