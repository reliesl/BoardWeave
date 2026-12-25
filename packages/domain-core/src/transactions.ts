import type { BoardInstance, BoardSnapshot, Connection, EvidenceRecord, InstanceEndpointRef, NoteRecord, NoteTarget, ProjectState } from './model.ts';
import { addInstance, endpointKey } from './identity.ts';
import { connectionStatuses, confirmConnection, recordDeviceProof, reviewDeviceProof, validateWireCandidate, validateWireDraft } from './connections.ts';
import { DomainError, requireDomain, validateConnection, validateEndpoint, validateEvidence, validateInstance, validatePlanning, validateProject, validateSnapshot } from './validation.ts';

// Every operation is explicit data. There is no callback, no prototype and no implicit merge.
export type Operation =
  | { readonly type: 'updateSnapshot'; readonly designId: string; readonly snapshot: BoardSnapshot }
  | { readonly type: 'addInstance'; readonly instance: BoardInstance }
  | { readonly type:'recordDeviceEvidence';readonly connectionId:string;readonly evidence:EvidenceRecord }
  | { readonly type:'reviewDeviceEvidence';readonly connectionId:string;readonly evidenceId:string;readonly by:string;readonly at:string }
  | { readonly type: 'addConnection'; readonly connection: Connection }
  | { readonly type: 'setConnectionPlanning'; readonly connectionId: string; readonly planning: NonNullable<Connection['planning']> }
  | { readonly type: 'setConnectionEndpoints'; readonly connectionId: string; readonly endpoints: readonly [InstanceEndpointRef | null, InstanceEndpointRef | null] }
  | { readonly type: 'confirmConnection'; readonly connectionId: string; readonly by: string; readonly at: string; readonly evidenceIds: readonly string[] }
  | { readonly type: 'removeConnection'; readonly connectionId: string }
  | { readonly type: 'setNotes'; readonly value: readonly NoteRecord[] }
  | { readonly type: 'setResources'; readonly value: ProjectState['resources'] }
  | { readonly type: 'setLayouts'; readonly value: ProjectState['layouts'] }
  | { readonly type: 'setSchemes'; readonly value: ProjectState['schemes'] };
export interface Command {
  readonly expectedRevision: number;
  readonly label: string;
  readonly operations: readonly Operation[];
}

const OPERATION_KEYS: Record<string, readonly string[]> = {
  updateSnapshot: ['designId', 'snapshot'],
  recordDeviceEvidence:['connectionId','evidence'],
  reviewDeviceEvidence:['connectionId','evidenceId','by','at'],
  addInstance: ['instance'],
  addConnection: ['connection'],
  setConnectionPlanning: ['connectionId', 'planning'],
  setConnectionEndpoints: ['connectionId', 'endpoints'],
  confirmConnection: ['connectionId', 'by', 'at', 'evidenceIds'],
  removeConnection: ['connectionId'],
  setNotes: ['value'],
  setResources: ['value'],
  setLayouts: ['value'],
  setSchemes: ['value'],
};

function identifier(value: unknown, field: string): void {
  requireDomain(typeof value === 'string' && value.trim().length > 0, 'INVALID_INPUT', `${field} must be a nonempty string`);
}
// Reject accessors, holes, symbols and foreign prototypes before any value is read.
export function dataOnly(value: unknown, ancestors = new Set<object>()): void {
  if (value === null) return;
  if (typeof value !== 'object') {
    requireDomain(['string', 'number', 'boolean'].includes(typeof value), 'INVALID_INPUT', 'Data only');
    return;
  }
  requireDomain(!ancestors.has(value), 'INVALID_INPUT', 'Cyclic data');
  const array = Array.isArray(value);
  requireDomain(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype), 'INVALID_INPUT', 'Plain data required');
  ancestors.add(value);
  if (array) requireDomain(Reflect.ownKeys(value).length === value.length + 1, 'INVALID_INPUT', 'Dense array');
  for (const key of Reflect.ownKeys(value)) {
    requireDomain(typeof key === 'string' && !['__proto__', 'constructor', 'prototype'].includes(key), 'INVALID_INPUT', 'Data key');
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    requireDomain(Object.hasOwn(descriptor, 'value') && (descriptor.enumerable || (array && key === 'length')), 'INVALID_INPUT', 'Data property');
    dataOnly(descriptor.value, ancestors);
  }
  ancestors.delete(value);
}
export function fields(value: object, keys: readonly string[]): void {
  requireDomain(Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'INVALID_INPUT', 'Unexpected fields');
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}';
  return JSON.stringify(value);
}

// Host-supplied JSON is untrusted: a malformed byte must be a coded rejection, not a SyntaxError.
function parseJson(text: string, label: string): unknown {
  try { return JSON.parse(text); } catch { throw new DomainError('INVALID_INPUT', `${label} is not valid JSON`); }
}
// Payload shapes are checked here so a malformed command always fails as DomainError, never as TypeError.
function checkPayload(operation: Operation): void {
  switch (operation.type) {
    case 'updateSnapshot': identifier(operation.designId, 'Design ID'); validateSnapshot(operation.snapshot); return;
    case 'recordDeviceEvidence': identifier(operation.connectionId,'Connection ID'); validateEvidence(operation.evidence); return;
    case 'reviewDeviceEvidence': identifier(operation.connectionId,'Connection ID'); identifier(operation.evidenceId,'Evidence ID'); identifier(operation.by,'Reviewer'); identifier(operation.at,'Review time'); return;
    case 'addInstance': validateInstance(operation.instance); return;
    case 'addConnection': validateConnection(operation.connection); return;
    case 'setConnectionPlanning': identifier(operation.connectionId, 'Connection ID'); validatePlanning(operation.planning); return;
    case 'setConnectionEndpoints':
      identifier(operation.connectionId, 'Connection ID');
      requireDomain(Array.isArray(operation.endpoints) && operation.endpoints.length === 2, 'INVALID_INPUT', 'Endpoint pair');
      for (const endpoint of operation.endpoints) if (endpoint !== null) validateEndpoint(endpoint);
      return;
    case 'confirmConnection':
      identifier(operation.connectionId, 'Connection ID'); identifier(operation.by, 'Confirmer');
      requireDomain(typeof operation.at === 'string', 'INVALID_INPUT', 'Confirmation timestamp');
      requireDomain(Array.isArray(operation.evidenceIds), 'INVALID_INPUT', 'Evidence IDs');
      return;
    case 'removeConnection': identifier(operation.connectionId, 'Connection ID'); return;
    case 'setNotes':
      requireDomain(Array.isArray(operation.value), 'INVALID_INPUT', 'Notes');
      for (const note of operation.value) {
        requireDomain(note !== null && typeof note === 'object' && Array.isArray(note.targets), 'INVALID_INPUT', 'Note targets');
        for (const item of note.targets) {
          requireDomain(item !== null && typeof item === 'object' && (item.status === 'resolved' || item.status === 'orphaned'), 'INVALID_INPUT', 'Note target status');
          const target = item.target;
          requireDomain(target !== null && typeof target === 'object', 'INVALID_INPUT', 'Note target');
          if (target.kind === 'endpoint') validateEndpoint(target.endpoint);
          else requireDomain(['instance', 'design', 'connection', 'resource'].includes(target.kind), 'INVALID_INPUT', 'Note target kind');
        }
      }
      return;
    case 'setResources': case 'setLayouts': case 'setSchemes':
      requireDomain(Array.isArray(operation.value), 'INVALID_INPUT', 'Collection');
      return;
  }
}
export function prepareCommand(value: unknown): Command {
  dataOnly(value);
  requireDomain(value !== null && typeof value === 'object', 'INVALID_INPUT', 'Command');
  const command = value as Command;
  fields(command, ['expectedRevision', 'label', 'operations']);
  requireDomain(Number.isSafeInteger(command.expectedRevision) && command.expectedRevision >= 0, 'INVALID_INPUT', 'Expected revision');
  requireDomain(typeof command.label === 'string' && command.label.trim().length > 0, 'INVALID_INPUT', 'Command label');
  requireDomain(Array.isArray(command.operations) && command.operations.length > 0, 'INVALID_INPUT', 'At least one operation');
  for (const operation of command.operations) {
    requireDomain(operation !== null && typeof operation === 'object', 'INVALID_INPUT', 'Operation');
    const type: unknown = (operation as { type?: unknown }).type;
    requireDomain(typeof type === 'string' && Object.hasOwn(OPERATION_KEYS, type), 'INVALID_INPUT', 'Known operation type');
    fields(operation, ['type', ...OPERATION_KEYS[type]!]);
  }
  const prepared = structuredClone(command);
  for (const operation of prepared.operations) checkPayload(operation);
  return prepared;
}

// A snapshot revision is immutable content for one design, even after undo and redo are cleared.
export type RegistryEntry = readonly [key: string, snapshot: string];
export class SnapshotRegistry {
  readonly #entries = new Map<string, string>();
  constructor(designs: readonly { designId: string; snapshots: readonly BoardSnapshot[] }[]) {
    for (const design of designs) for (const snapshot of design.snapshots) this.retain(design.designId, snapshot);
  }
  static of(project: ProjectState): SnapshotRegistry {
    return new SnapshotRegistry(project.designs.map(design => ({ designId: design.designId, snapshots: [design.currentSnapshot, ...design.historySnapshots] })));
  }
  // Plain data so a host can persist the registry beside the project; restoring it is how a reload keeps the guarantee.
  serialize(): readonly RegistryEntry[] {
    return [...this.#entries.entries()].map(([key, snapshot]) => [key, snapshot] as const);
  }
  static restore(entries: unknown): SnapshotRegistry {
    dataOnly(entries);
    requireDomain(Array.isArray(entries), 'INVALID_INPUT', 'Registry entries');
    const registry = new SnapshotRegistry([]);
    for (const entry of entries) {
      requireDomain(Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string', 'INVALID_INPUT', 'Registry entry');
      const [key, value] = entry as [string, string];
      const parsedKey: unknown = parseJson(key, 'Registry key');
      requireDomain(Array.isArray(parsedKey) && parsedKey.length === 2 && typeof parsedKey[0] === 'string' && parsedKey[1] !== undefined && typeof parsedKey[1] === 'string' && parsedKey[1].length > 0, 'INVALID_INPUT', 'Registry key');
      // Only the canonical key is accepted: a reformatted key would otherwise be stored but never matched by check().
      requireDomain(JSON.stringify(parsedKey) === key, 'INVALID_INPUT', 'Registry key is not canonical');
      const snapshot: unknown = parseJson(value, 'Registry snapshot');
      validateSnapshot(snapshot);
      requireDomain(snapshot.revision === parsedKey[1], 'INVALID_INPUT', 'Registry revision');
      // Duplicates go through check()/retain() so two entries for one revision cannot silently disagree.
      registry.retain(parsedKey[0], snapshot);
    }
    return registry;
  }
  check(designId: string, snapshot: BoardSnapshot): void {
    const existing = this.#entries.get(JSON.stringify([designId, snapshot.revision]));
    requireDomain(existing === undefined || existing === canonical(snapshot), 'SNAPSHOT_REVISION_CONFLICT', `Snapshot revision ${snapshot.revision} already has different content`);
  }
  retain(designId: string, snapshot: BoardSnapshot): void {
    this.check(designId, snapshot);
    this.#entries.set(JSON.stringify([designId, snapshot.revision]), canonical(snapshot));
  }
  checkProject(project: ProjectState): void {
    for (const design of project.designs) for (const snapshot of [design.currentSnapshot, ...design.historySnapshots]) this.check(design.designId, snapshot);
  }
  retainProject(project: ProjectState): void {
    for (const design of project.designs) for (const snapshot of [design.currentSnapshot, ...design.historySnapshots]) this.retain(design.designId, snapshot);
  }
}

function clone<T>(value: T): T { return structuredClone(value); }
export function validateState(value: unknown): asserts value is ProjectState {
  validateProject(value);
  connectionStatuses(value, 'planning');
}
function endpointLive(project: ProjectState, endpoint: InstanceEndpointRef): boolean {
  const instance = project.instances.find(item => item.instanceId === endpoint.instanceId);
  const design = project.designs.find(item => item.designId === instance?.designId);
  const document = design?.currentSnapshot.documents.find(item => item.projectId === endpoint.projectId && item.documentId === endpoint.documentId);
  if (!document || document.coverage === 'failed') return false;
  return document.components.some(component => component.componentId === endpoint.componentId && component.pins.some(pin => pin.pinId === endpoint.pinId));
}
function targetLive(project: ProjectState, target: NoteTarget): boolean {
  switch (target.kind) {
    case 'endpoint': return endpointLive(project, target.endpoint);
    case 'instance': return project.instances.some(item => item.instanceId === target.instanceId);
    case 'design': return project.designs.some(item => item.designId === target.designId);
    case 'connection': return project.connections.some(item => item.connectionId === target.connectionId);
    case 'resource': return project.resources.some(item => item.resourceId === target.resourceId);
  }
}
// Note status is derived, never trusted from the caller: a vanished target becomes orphaned and returns to resolved when it exists again.
function reconcileNotes(project: ProjectState): ProjectState {
  return {
    ...project,
    notes: project.notes.map(note => ({
      ...note,
      targets: note.targets.map(item => ({ ...item, status: targetLive(project, item.target) ? 'resolved' as const : 'orphaned' as const })),
    })),
  };
}
function downgradeConnections(project: ProjectState): ProjectState {
  const effective = new Map(connectionStatuses(project, 'planning').map(item => [item.connectionId, item.status.effective]));
  return {
    ...project,
    connections: project.connections.map(connection => connection.state === 'confirmed' && effective.get(connection.connectionId) !== true ? { ...connection, state: 'pending' as const } : connection),
  };
}
function requireNoSpliceDependents(project:ProjectState,c:Connection){
  const terminals=c.endpoints.flatMap(e=>e?[endpointKey(e)]:[]).filter(k=>k!==c.planning?.splice?.id);
  requireDomain(!project.connections.some(w=>w!==c&&w.planning?.splice&&terminals.includes(w.planning.splice.id)),'INVALID_BINDING','Remove dependent splices before replacing their rooted parent');
}
function applyOperation(project: ProjectState, operation: Operation, registry: SnapshotRegistry): ProjectState {
  switch (operation.type) {
    case 'updateSnapshot': {
      const design = project.designs.find(item => item.designId === operation.designId);
      requireDomain(design, 'MISSING_REFERENCE', 'Design');
      registry.check(operation.designId, operation.snapshot);
      if (canonical(design.currentSnapshot) === canonical(operation.snapshot)) return project;
      const history = [design.currentSnapshot, ...design.historySnapshots].filter(item => item.revision !== operation.snapshot.revision);
      const next: ProjectState = { ...project, designs: project.designs.map(item => item.designId === operation.designId ? { ...item, currentSnapshot: clone(operation.snapshot), historySnapshots: history } : item) };
      return downgradeConnections(reconcileNotes(next));
    }
    case 'recordDeviceEvidence': return reconcileNotes(recordDeviceProof(project,operation.connectionId,operation.evidence));
    case 'reviewDeviceEvidence': return reviewDeviceProof(project,operation.connectionId,operation.evidenceId,operation.by,operation.at);
    case 'addInstance': return reconcileNotes(addInstance(project, operation.instance));
    case 'addConnection': {
      requireDomain(operation.connection.state === 'draft' || operation.connection.state === 'candidate', 'INVALID_INPUT', 'Only draft or candidate connections can be added');
      requireDomain(!operation.connection.evidence.some(e=>e.attestation)&&!operation.connection.confirmationHistory?.length,'INVALID_INPUT','Register independent evidence separately');
      requireDomain(operation.connection.confirmation === null, 'INVALID_INPUT', 'Added connection has no confirmation');
      requireDomain(!project.connections.some(item => item.connectionId === operation.connection.connectionId), 'DUPLICATE_ID', 'Connection');
      if(operation.connection.planning){
        requireDomain(operation.connection.evidence.every(e=>e.kind==='planning'),'INAPPLICABLE_EVIDENCE','A wiring plan cannot introduce device evidence');
        if(operation.connection.state==='candidate')validateWireCandidate(project,operation.connection);
        else validateWireDraft(project,operation.connection);
      }
      return reconcileNotes({ ...project, connections: [...project.connections, clone(operation.connection)] });
    }
    case 'setConnectionPlanning': {
      const c=project.connections.find(item=>item.connectionId===operation.connectionId);
      requireDomain(c,'MISSING_REFERENCE','Connection');
      // A display-only edit cannot create, erase, or reclassify a splice or its provenance.
      requireDomain(canonical(c.planning?.draftOrigin??null)===canonical(operation.planning.draftOrigin??null) && canonical(c.planning?.splice??null)===canonical(operation.planning.splice??null) && (!c.planning || c.planning.rule===operation.planning.rule),'INVALID_INPUT','Routing cannot change wiring evidence');
      return {...project,connections:project.connections.map(item=>item===c?{...item,planning:clone(operation.planning)}:item)};
    }
    case 'setConnectionEndpoints': {
      const connection = project.connections.find(item => item.connectionId === operation.connectionId);
      requireDomain(connection, 'MISSING_REFERENCE', 'Connection');
      requireDomain(connection.state === 'draft' || connection.state === 'candidate', 'CONFIRMED_CONNECTION', 'Only an unconfirmed connection can be rebound');
      requireDomain(!connection.evidence.some(e=>e.attestation),'INVALID_INPUT','Independent evidence has fixed endpoints');
      requireNoSpliceDependents(project,connection);
      requireDomain(!connection.planning,'INVALID_INPUT','Re-preview planned endpoints and their evidence together');
      return reconcileNotes({ ...project, connections: project.connections.map(item => item.connectionId === operation.connectionId ? { ...item, state: 'draft' as const, endpoints: clone(operation.endpoints) } : item) });
    }
    case 'confirmConnection': {
      const connection = project.connections.find(item => item.connectionId === operation.connectionId);
      requireDomain(connection, 'MISSING_REFERENCE', 'Connection');
      requireDomain(connection.state !== 'confirmed', 'ALREADY_CONFIRMED', 'A confirmed connection keeps its recorded confirmation');
      return reconcileNotes(confirmConnection(project, operation.connectionId, operation.by, operation.at, operation.evidenceIds));
    }
    case 'removeConnection': {
      const connection = project.connections.find(item => item.connectionId === operation.connectionId);
      requireDomain(connection, 'MISSING_REFERENCE', 'Connection');
      requireNoSpliceDependents(project,connection);
      // Pending links may be retired explicitly; the removal is the user's recorded decision, not a silent side effect.
      requireDomain(connection.state !== 'confirmed', 'CONFIRMED_CONNECTION', 'Confirmed connections keep their audit trail');
      return reconcileNotes({ ...project, connections: project.connections.filter(item => item.connectionId !== operation.connectionId) });
    }
    case 'setNotes': return reconcileNotes({ ...project, notes: clone(operation.value) });
    case 'setResources': return reconcileNotes({ ...project, resources: clone(operation.value) });
    case 'setLayouts': return { ...project, layouts: clone(operation.value) };
    case 'setSchemes': return { ...project, schemes: clone(operation.value) };
  }
}
// Pure: the input state is never mutated, and a failing operation leaves no partial result.
export function applyCommand(state: ProjectState, command: Command, registry: SnapshotRegistry): ProjectState {
  validateState(state);
  const prepared = prepareCommand(command);
  requireDomain(prepared.expectedRevision === state.revision, 'STALE_REVISION', `Expected revision ${prepared.expectedRevision}, current ${state.revision}`);
  requireDomain(!prepared.operations.some(o=>o.type==='recordDeviceEvidence'||o.type==='reviewDeviceEvidence')||prepared.operations.length===1,'INVALID_INPUT','Independent evidence registration and review are separate standalone actions');
  const saved = new Set(prepared.operations.flatMap(o=>o.type==='addConnection'&&o.connection.planning?[o.connection.connectionId]:[]));
  requireDomain(!prepared.operations.some(o=>o.type==='confirmConnection'&&saved.has(o.connectionId)),'INVALID_INPUT','Saving and confirming a planning candidate are separate actions');
  for(const op of prepared.operations){
    if(op.type!=='addConnection')continue;
    const c=op.connection,old=state.connections.find(w=>w.connectionId===c.connectionId);
    if(old?.state==='draft'&&old.planning?.draftOrigin){
      validateWireDraft(state,old);
      requireDomain(c.state==='candidate'&&c.endpoints[0]&&endpointKey(c.endpoints[0])===endpointKey(old.endpoints[0]!)&&canonical(c.planning?.draftOrigin??null)===canonical(old.planning.draftOrigin),'INVALID_BINDING','Completing a planning draft must retain its source and origin');
    }
  }
  let next = clone(state);
  for (const operation of prepared.operations) next = applyOperation(next, operation, registry);
  // A command that changes nothing is not applied: no revision is consumed and no undo step is created.
  if (canonical(next) === canonical(state)) return clone(state);
  const result: ProjectState = { ...next, revision: state.revision + 1 };
  validateState(result);
  return clone(result);
}

export interface Preview {
  readonly token: string;
  readonly baseRevision: number;
  readonly label: string;
  readonly resultRevision: number;
  readonly changes: readonly string[];
}
function describe(before: ProjectState, after: ProjectState): string[] {
  const changes: string[] = [];
  if(before.deviceContext?.deviceId!==after.deviceContext?.deviceId)changes.push('device context explicitly named');
  for (const design of after.designs) {
    const previous = before.designs.find(item => item.designId === design.designId);
    if (!previous) changes.push(`design:${design.designId} added`);
    else if (previous.currentSnapshot.revision !== design.currentSnapshot.revision) changes.push(`design:${design.designId} snapshot ${previous.currentSnapshot.revision} -> ${design.currentSnapshot.revision}`);
    else if (canonical(previous.currentSnapshot) !== canonical(design.currentSnapshot)) changes.push(`design:${design.designId} snapshot content changed`);
    else if (previous.historySnapshots.length !== design.historySnapshots.length) changes.push(`design:${design.designId} history changed`);
  }
  for (const design of before.designs) if (!after.designs.some(item => item.designId === design.designId)) changes.push(`design:${design.designId} removed`);
  for (const instance of after.instances) {
    const previous = before.instances.find(item => item.instanceId === instance.instanceId);
    if (!previous) changes.push(`instance:${instance.instanceId} added`);
    else if (previous.designId !== instance.designId) changes.push(`instance:${instance.instanceId} design changed`);
    else if (previous.displayName !== instance.displayName) changes.push(`instance:${instance.instanceId} renamed`);
  }
  for (const instance of before.instances) if (!after.instances.some(item => item.instanceId === instance.instanceId)) changes.push(`instance:${instance.instanceId} removed`);
  for (const connection of after.connections) {
    const previous = before.connections.find(item => item.connectionId === connection.connectionId);
    if (!previous) changes.push(`connection:${connection.connectionId} added (${connection.state})`);
    else {
      if(canonical(previous.planning??null)!==canonical(connection.planning??null))changes.push(`connection:${connection.connectionId} planning changed`);
      if (previous.state !== connection.state) changes.push(`connection:${connection.connectionId} ${previous.state} -> ${connection.state}`);
      if (canonical(previous.endpoints) !== canonical(connection.endpoints)) changes.push(`connection:${connection.connectionId} endpoints changed`);
      if (canonical(previous.evidence) !== canonical(connection.evidence)) changes.push(`connection:${connection.connectionId} evidence changed`);
      if (canonical(previous.confirmation) !== canonical(connection.confirmation)) changes.push(`connection:${connection.connectionId} confirmation changed`);
    }
  }
  for (const connection of before.connections) if (!after.connections.some(item => item.connectionId === connection.connectionId)) changes.push(`connection:${connection.connectionId} removed`);
  for (const note of after.notes) {
    const previous = before.notes.find(item => item.recordId === note.recordId);
    if (!previous) { changes.push(`note:${note.recordId} added`); continue; }
    if (previous.text !== note.text) changes.push(`note:${note.recordId} text changed`);
    if (previous.seenAtRevision !== note.seenAtRevision) changes.push(`note:${note.recordId} seen revision changed`);
    const was = new Map(previous.targets.map(item => [canonical(item.target), item.status]));
    const now = new Set<string>();
    for (const item of note.targets) {
      const key = canonical(item.target);
      now.add(key);
      const beforeStatus = was.get(key);
      if (beforeStatus === undefined) changes.push(`note:${note.recordId} target added`);
      else if (beforeStatus !== item.status) changes.push(`note:${note.recordId} target ${item.status}`);
    }
    for (const key of was.keys()) if (!now.has(key)) changes.push(`note:${note.recordId} target removed`);
  }
  for (const note of before.notes) if (!after.notes.some(item => item.recordId === note.recordId)) changes.push(`note:${note.recordId} removed`);
  for (const resource of after.resources) {
    const previous = before.resources.find(item => item.resourceId === resource.resourceId);
    if (!previous) changes.push(`resource:${resource.resourceId} added`);
    else if (previous.sourceHash !== resource.sourceHash) changes.push(`resource:${resource.resourceId} hash changed`);
    else if (previous.kind !== resource.kind || previous.displayName !== resource.displayName) changes.push(`resource:${resource.resourceId} description changed`);
  }
  for (const resource of before.resources) if (!after.resources.some(item => item.resourceId === resource.resourceId)) changes.push(`resource:${resource.resourceId} removed`);
  for (const layout of after.layouts) {
    const previous = before.layouts.find(item => item.layoutId === layout.layoutId);
    if (!previous) changes.push(`layout:${layout.layoutId} added`);
    else if (canonical(previous.positions) !== canonical(layout.positions)) changes.push(`layout:${layout.layoutId} positions changed`);
  }
  for (const layout of before.layouts) if (!after.layouts.some(item => item.layoutId === layout.layoutId)) changes.push(`layout:${layout.layoutId} removed`);
  for (const scheme of after.schemes) {
    const previous = before.schemes.find(item => item.schemeId === scheme.schemeId);
    if (!previous) changes.push(`scheme:${scheme.schemeId} added`);
    else if (previous.displayName !== scheme.displayName) changes.push(`scheme:${scheme.schemeId} renamed`);
    else if (canonical(previous.placements) !== canonical(scheme.placements)) changes.push(`scheme:${scheme.schemeId} placements changed`);
  }
  for (const scheme of before.schemes) if (!after.schemes.some(item => item.schemeId === scheme.schemeId)) changes.push(`scheme:${scheme.schemeId} removed`);
  return changes;
}

// One writer owns the state. Preview is isolated; apply is atomic; undo and redo are explicit.
export class DomainCoordinator {
  #state: ProjectState;
  #undo: ProjectState[] = [];
  #redo: ProjectState[] = [];
  #registry: SnapshotRegistry;
  #preview: { token: string; baseRevision: number; candidate: ProjectState } | null = null;
  #counter = 0;

  constructor(initial: unknown, registry?: SnapshotRegistry) {
    validateState(initial);
    this.#state = clone(initial);
    // A host that persisted the registry passes it back in; otherwise the guarantee starts at the loaded project.
    const restored = registry ?? SnapshotRegistry.of(initial);
    restored.checkProject(this.#state);
    restored.retainProject(this.#state);
    this.#registry = restored;
  }
  get revision(): number { return this.#state.revision; }
  read(): ProjectState { return clone(this.#state); }
  execute(command: Command): ProjectState {
    const next = applyCommand(this.#state, command, this.#registry);
    if (next.revision === this.#state.revision) return this.read();
    this.#registry.retainProject(next);
    this.#undo.push(this.#state);
    this.#redo = [];
    this.#preview = null;
    this.#state = next;
    return this.read();
  }
  preview(command: Command): Preview {
    const candidate = applyCommand(this.#state, command, this.#registry);
    const token = `preview-${++this.#counter}`;
    this.#preview = { token, baseRevision: this.#state.revision, candidate };
    return { token, baseRevision: this.#state.revision, label: command.label, resultRevision: candidate.revision, changes: describe(this.#state, candidate) };
  }
  applyPreview(expectedRevision: number, token: string): ProjectState {
    const preview = this.#preview;
    requireDomain(preview !== null && preview.token === token, 'STALE_PREVIEW', 'Preview token is not current');
    requireDomain(expectedRevision === this.#state.revision, 'STALE_REVISION', `Expected revision ${expectedRevision}, current ${this.#state.revision}`);
    requireDomain(preview.baseRevision === this.#state.revision, 'STALE_PREVIEW', 'Preview base revision changed');
    this.#registry.checkProject(preview.candidate);
    this.#preview = null;
    if (preview.candidate.revision === this.#state.revision) return this.read();
    this.#registry.retainProject(preview.candidate);
    this.#undo.push(this.#state);
    this.#redo = [];
    this.#state = clone(preview.candidate);
    return this.read();
  }
  cancelPreview(token?: string): void {
    if (token !== undefined) requireDomain(this.#preview !== null && this.#preview.token === token, 'STALE_PREVIEW', 'Preview token is not current');
    this.#preview = null;
  }
  undo(expectedRevision: number): ProjectState {
    requireDomain(expectedRevision === this.#state.revision, 'STALE_REVISION', `Expected revision ${expectedRevision}, current ${this.#state.revision}`);
    const previous = this.#undo.pop();
    requireDomain(previous !== undefined, 'NOTHING_TO_UNDO', 'No undo step');
    const restored: ProjectState = { ...clone(previous), revision: this.#state.revision + 1 };
    validateState(restored);
    this.#redo.push(this.#state);
    this.#state = restored;
    this.#preview = null;
    return this.read();
  }
  redo(expectedRevision: number): ProjectState {
    requireDomain(expectedRevision === this.#state.revision, 'STALE_REVISION', `Expected revision ${expectedRevision}, current ${this.#state.revision}`);
    const next = this.#redo.pop();
    requireDomain(next !== undefined, 'NOTHING_TO_REDO', 'No redo step');
    const restored: ProjectState = { ...clone(next), revision: this.#state.revision + 1 };
    validateState(restored);
    this.#undo.push(this.#state);
    this.#state = restored;
    this.#preview = null;
    return this.read();
  }
}
