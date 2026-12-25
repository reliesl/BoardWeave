// Local, structured reads. Only the trusted host retains issue/revoke and the
// project provider. A request cannot supply its own project, policy or clock.
import { connectionStatus, connectionStatuses, DomainError, endpointKey, trace, tracePaths, scopeTraceProject, validateProject, type InstanceEndpointRef, type ProjectState } from './docIndex.ts';

const tools = ['project-understanding', 'component-analysis', 'signal-tracing', 'wiring-review'] as const;
const fields = ['names', 'nets', 'evidence'] as const;
type Tool = typeof tools[number];
type Field = typeof fields[number];
export interface ReadPolicy {
  readonly task: string;
  readonly projectId: string;
  readonly revision: number;
  readonly instances: readonly string[];
  readonly tools: readonly Tool[];
  readonly fields: readonly Field[];
  readonly expiresAt: number; // absolute time in milliseconds
  readonly budget: number;
}
type Reason = 'unauthorized' | 'expired' | 'stale-project' | 'stale-source' | 'forbidden' | 'scope'
  | 'invalid-reference' | 'no-egress' | 'schema' | 'budget' | 'unsupported' | 'invalid-project';
class Refusal extends Error { constructor(readonly reason: Reason) { super(reason); } }
function need(ok: unknown, why: Reason): asserts ok { if (!ok) throw new Refusal(why); }
const denied = (reason: Reason) => ({ ok: false as const, reason });

// Copy own enumerable data values. Unknown fields (including symbols), getters,
// exotic prototypes and arrays with holes or extra properties are not envelopes.
function record(input: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  need(input !== null && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype, 'schema');
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    need(typeof key === 'string' && (required.includes(key) || optional.includes(key)), 'schema');
    const d = Object.getOwnPropertyDescriptor(input, key);
    need(d && d.enumerable && Object.hasOwn(d, 'value'), 'schema');
    out[key] = d.value;
  }
  need(required.every(k => Object.hasOwn(out, k)), 'schema');
  return out;
}
function list(input: unknown, max: number): unknown[] {
  need(Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype && input.length <= max
    && Reflect.ownKeys(input).length === input.length + 1, 'schema');
  return Array.from({ length: input.length }, (_, i) => {
    const d = Object.getOwnPropertyDescriptor(input, String(i));
    need(d && d.enumerable && Object.hasOwn(d, 'value'), 'schema'); return d.value;
  });
}
function id(x: unknown): string { need(typeof x === 'string' && x.length <= 2048 && x.trim().length > 0, 'schema'); return x; }
function ids(x: unknown, max: number): string[] {
  const a = list(x, max).map(id); need(new Set(a).size === a.length, 'schema'); return a;
}
function integer(x: unknown, min: number, max: number, why: Reason): number {
  need(typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max, why); return x;
}
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const ordered = <T>(xs: readonly T[], key: (x: T) => string) => [...xs].sort((a, b) => compare(key(a), key(b)));
function subset<T extends string>(xs: readonly string[], options: readonly T[]): xs is readonly T[] {
  return xs.every(x => (options as readonly string[]).includes(x));
}
function payload(wire: unknown) {
  need(wire !== null && typeof wire === 'object', 'schema');
  const wrapped = Object.hasOwn(wire, 'payload');
  const e = record(wire, wrapped ? ['format', 'payload'] : ['request']);
  need(!wrapped || e.format === 1, 'schema');
  return record(wrapped ? e.payload : e.request, ['task', 'projectId', 'revision', 'tool', 'target', 'fields', 'args']);
}

type Context = { project: ProjectState; policy: ReadPolicy; requested: readonly Field[] };
type ComponentRef = Omit<InstanceEndpointRef, 'pinId'> & { pinId?: string };
function componentRef(raw: unknown, requirePin: boolean): ComponentRef {
  const r = record(raw, ['instanceId', 'projectId', 'documentId', 'componentId'], ['pinId']);
  const ref = { instanceId: id(r.instanceId), projectId: id(r.projectId), documentId: id(r.documentId), componentId: id(r.componentId) };
  return requirePin || Object.hasOwn(r, 'pinId') ? { ...ref, pinId: id(r.pinId) } : ref;
}
function lookup(ctx: Context, ref: ComponentRef, revision: unknown) {
  const { project, policy } = ctx;
  need(policy.instances.includes(ref.instanceId), 'invalid-reference');
  const instance = project.instances.find(i => i.instanceId === ref.instanceId);
  const design = project.designs.find(d => d.designId === instance?.designId);
  need(instance && design, 'invalid-reference');
  const snapshot = design.currentSnapshot;
  need(id(revision) === snapshot.revision, 'stale-source');
  const doc = snapshot.documents.find(d => d.projectId === ref.projectId && d.documentId === ref.documentId);
  const comp = doc?.components.find(c => c.componentId === ref.componentId);
  need(doc && doc.coverage !== 'failed' && comp, 'invalid-reference');
  need(ref.pinId === undefined || comp.pins.some(p => p.pinId === ref.pinId), 'invalid-reference');
  return { instance, design, snapshot, doc, comp };
}
function overview(ctx: Context, args: unknown) {
  record(args, []);
  const { project, policy, requested } = ctx;
  let remaining = policy.budget;
  const instances = ordered(project.instances.filter(i => policy.instances.includes(i.instanceId)), i => i.instanceId).map(i => {
    const s = project.designs.find(d => d.designId === i.designId)!.currentSnapshot;
    remaining -= 1 + s.documents.length; need(remaining >= 0, 'budget');
    const documents = ordered(s.documents, d => JSON.stringify([d.projectId, d.documentId])).map(d => ({
      projectId: d.projectId, documentId: d.documentId, coverage: d.coverage, contentHash: d.contentHash,
    }));
    return { instanceId: i.instanceId, designId: i.designId, snapshot: s.revision, documents, freshness: 'unknown' as const,
      ...(requested.includes('names') ? { name: i.displayName } : {}) };
  });
  return { instances };
}
function component(ctx: Context, args: unknown) {
  const a = record(args, ['ref', 'snapshot']), ref = componentRef(a.ref, false);
  const { instance, design, snapshot, doc, comp } = lookup(ctx, ref, a.snapshot);
  const selected = ref.pinId === undefined ? comp.pins : comp.pins.filter(p => p.pinId === ref.pinId);
  need(selected.length <= ctx.policy.budget, 'budget');
  const names = ctx.requested.includes('names'), nets = ctx.requested.includes('nets');
  const netByPin = new Map<string, {netId: string; name: string} | {recorded: true}>();
  if (nets) for (const net of snapshot.nets) for (const m of net.members) {
    if (m.projectId === ref.projectId && m.documentId === doc.documentId && m.componentId === comp.componentId) {
      // Some exported net IDs include the net name. A membership-only grant
      // discloses that a net is recorded, never that name-bearing identifier.
      netByPin.set(m.pinId, names ? { netId: net.netId, name: net.displayName } : { recorded: true });
    }
  }
  const pins = ordered(selected, p => p.pinId).map(p => ({ pinId: p.pinId, ...(names ? { name: p.displayName } : {}),
    ...(nets ? { net: netByPin.get(p.pinId) ?? null } : {}) }));
  return { instanceId: instance.instanceId, designId: design.designId, projectId: doc.projectId, documentId: doc.documentId,
    componentId: comp.componentId, snapshot: snapshot.revision, contentHash: doc.contentHash, coverage: doc.coverage, pins,
    ...(names ? { name: comp.displayName } : {}) };
}
// Filter BEFORE traversal. A path may not leave an allowed instance and then
// re-enter elsewhere. Hidden connections must not even contribute a boundary.
function scopedGraph({ project, policy }: Context): ProjectState {
  // Filtering must also drop a dependent splice when its rooted line is not visible.
  return scopeTraceProject(project,policy.instances);
}
function boundPin(ctx: Context, raw: unknown, snapshot: unknown): InstanceEndpointRef {
  const ref = componentRef(raw, true);
  need(ref.pinId !== undefined, 'schema'); lookup(ctx, ref, snapshot);
  return { ...ref, pinId: ref.pinId };
}
function signal(ctx: Context, args: unknown) {
  const a = record(args, ['ref', 'snapshot', 'limit'], ['mode','operation','target','targetSnapshot','maxPaths','maxDepth']);
  const mode = Object.hasOwn(a, 'mode') ? a.mode : 'device';
  need(mode === 'device' || mode === 'planning', 'schema');
  const limit = integer(a.limit, 1, ctx.policy.budget, 'budget');
  const start = boundPin(ctx, a.ref, a.snapshot), graph = scopedGraph(ctx);
  if(Object.hasOwn(a,'operation')){
    const op=a.operation;need(op==='all'||op==='local'||op==='cross'||op==='two-point','schema');
    need((op==='two-point')===Object.hasOwn(a,'target')&&(op==='two-point')===Object.hasOwn(a,'targetSnapshot'),'schema');
    const target=op==='two-point'?boundPin(ctx,a.target,a.targetSnapshot):undefined;
    const maxPaths=integer(a.maxPaths??Math.min(8,limit),1,ctx.policy.budget,'budget'),maxDepth=integer(a.maxDepth??Math.min(12,limit),1,ctx.policy.budget,'budget');
    const r=tracePaths(graph,{start,...(target?{target}:{}),operation:op,mode,maxVisited:limit,maxPaths,maxDepth,maxScans:Math.max(5000,256*limit),maxMs:1500});
    const budget=ctx.policy.budget,proof=ctx.requested.includes('evidence'),net=ctx.requested.includes('nets')&&ctx.requested.includes('names');
    need(r.boundaries.length<=budget&&r.edges.length<=budget&&r.paths.reduce((n,p)=>n+p.nodes.length+p.connections.length,0)<=budget&&(!proof||r.edges.reduce((n,e)=>n+e.evidence.length,0)<=budget),'budget');
    // Opaque per-response indices, never the node key (it may include a name-bearing net ID).
    const ord=new Map(r.nodes.map((n,i)=>[n.id,i]));const groups=r.nodes.map((n,index)=>({index,instanceId:n.instanceId,revision:n.revision,members:n.members,...(net?{netId:n.netId}:{})}));
    const edges=r.edges.map(e=>({from:e.from,to:e.to,source:{type:'evidence' as const,...(proof?{connectionId:e.connectionId,evidence:e.evidence.map(v=>({evidenceId:v.evidenceId,kind:v.kind,bindings:v.endpoints.map(k=>({endpoint:k.endpoint,revision:k.revision}))}))}:{})}}));
    return {mode,state:r.truncated?'truncated':r.outcome,operation:op,ruleVersion:r.ruleVersion,endpoints:r.endpoints,groups,edges,paths:r.paths.map(p=>({groups:p.nodes.map(n=>ord.get(n)!),...(proof?{connections:p.connections}:{steps:p.connections.length})})),boundaries:r.boundaries.map(b=>({reason:b.reason,...(b.endpoint?{endpoint:b.endpoint}:{}),...(proof&&b.connectionId?{connectionId:b.connectionId}:{})})),truncated:r.truncated};
  }
  need(!['target','targetSnapshot','maxPaths','maxDepth'].some(k=>Object.hasOwn(a,k)),'schema');
  const result = trace(graph, start, { mode, maxVisited: limit });
  need(result.edges.length <= ctx.policy.budget && result.boundaries.length <= ctx.policy.budget, 'budget');
  let evidenceBudget = ctx.policy.budget;
  const showEvidence = ctx.requested.includes('evidence');
  const showNetId = ctx.requested.includes('nets') && ctx.requested.includes('names');
  const endpoints = ordered(result.endpoints.map(item => item.endpoint), endpointKey);
  const edges = result.edges.map(e => {
    const s = e.source;
    if (showEvidence && s.type === 'evidence') { evidenceBudget -= s.evidence.length; need(evidenceBudget >= 0, 'budget'); }
    const source = s.type === 'net'
      ? { type: s.type, instanceId: s.instanceId, revision: s.revision, ...(showNetId ? { netId: s.netId } : {}) }
      : s.type === 'evidence'
        ? { type: s.type, ...(showEvidence ? { connectionId: s.connectionId, evidence: ordered(s.evidence, v => v.evidenceId)
          .map(v => ({ evidenceId: v.evidenceId, kind: v.kind, bindings: ordered(v.endpoints, r => endpointKey(r.endpoint)).map(r => ({ endpoint: { ...r.endpoint }, revision: r.revision })) })) } : {}) }
        : { type: s.type };
    const [from, to] = ordered([e.from, e.to], endpointKey);
    return { from, to, source };
  });
  const boundaries = result.boundaries.map(b => ({ endpoint: b.endpoint, reason: b.reason,
    ...(showEvidence && b.connectionId !== undefined ? { connectionId: b.connectionId } : {}) }));
  const uncertain = boundaries.some(b => ['partial','uncovered','missing','deleted','ambiguous','unknown-component'].includes(b.reason));
  const state = result.truncated ? 'truncated' : edges.length ? 'reachable' : uncertain ? 'unknown' : 'no-valid-path';
  return { mode, state, endpoints, edges: ordered(edges, e => JSON.stringify([endpointKey(e.from), endpointKey(e.to), e.source])),
    boundaries: ordered(boundaries, b => JSON.stringify([endpointKey(b.endpoint), b.reason, b.connectionId])), truncated: result.truncated };
}
function review(ctx: Context, args: unknown) {
  const slots = list(record(args, ['pair']).pair, 2); need(slots.length === 2, 'schema');
  const checked = slots.map(slot => {
    if (slot === null) return null;
    const v = record(slot, ['ref', 'snapshot']); return boundPin(ctx, v.ref, v.snapshot);
  });
  const graph = scopedGraph(ctx), issues: string[] = [];
  connectionStatuses(graph); // an already inconsistent graph is not a fault in the proposed pair
  // Validate a local proposal with the same rules as the coordinator. Do not
  // confirm it, install it on the live state, or expose existing record IDs.
  const used = new Set(graph.connections.map(c => c.connectionId));
  let id = 'read-review'; while (used.has(id)) id += '_';
  const probe = { connectionId: id, state: 'draft' as const, endpoints: [checked[0], checked[1]] as const, evidence: [], confirmation: null };
  try {
    const status = connectionStatus({ ...graph, connections: [...graph.connections, probe] }, id);
    if (status.reasons.includes('unbound')) issues.push('unbound');
  } catch (e) {
    if (!(e instanceof DomainError) || !['DUPLICATE_CONNECTION','SELF_CONNECTION'].includes(e.code)) throw e;
    issues.push(e.code === 'DUPLICATE_CONNECTION' ? 'duplicate' : 'self');
  }
  return { issues, electrical: 'unsupported' as const };
}
function dispatch(ctx: Context, tool: Tool, args: unknown) {
  switch (tool) {
    case 'project-understanding': return { tool, value: overview(ctx, args) };
    case 'component-analysis': return { tool, value: component(ctx, args) };
    case 'signal-tracing': return { tool, value: signal(ctx, args) };
    case 'wiring-review': return { tool, value: review(ctx, args) };
  }
}

/** The host must supply a validated, immutable state and replace it on every
 * change (including reload). Handles belong to this host and never go on wire. */
export function createReadQueryHost(currentProject: () => ProjectState, clock: () => number = Date.now) {
  type Lease = { project: ProjectState; epoch: number; policy: ReadPolicy };
  const leases = new WeakMap<object, Lease>();
  let observed: ProjectState | undefined, epoch = 0, highWater = -Infinity;
  function readState() {
    const state = currentProject();
    if (observed !== state) { observed = state; epoch++; }
    return state;
  }
  function time() {
    const now = clock(); need(Number.isFinite(now), 'expired');
    highWater = Math.max(highWater, now); return highWater;
  }
  function issue(input: ReadPolicy): object {
    const p = record(input, ['task','projectId','revision','instances','tools','fields','expiresAt','budget']);
    const project = readState(); validateProject(project);
    const task = id(p.task), projectId = id(p.projectId), revision = integer(p.revision, 0, Number.MAX_SAFE_INTEGER, 'schema');
    need(projectId === project.projectId && revision === project.revision, 'stale-project');
    const instances = ids(p.instances, 128), enabled = ids(p.tools, tools.length), visible = ids(p.fields, fields.length);
    need(instances.length && instances.every(k => project.instances.some(i => i.instanceId === k)), 'invalid-reference');
    need(enabled.length && subset(enabled, tools) && subset(visible, fields), 'schema');
    const budget = integer(p.budget, 1, 128, 'budget'), expiresAt = integer(p.expiresAt, 1, Number.MAX_SAFE_INTEGER, 'schema');
    need(time() < expiresAt, 'expired');
    const token = Object.freeze({});
    leases.set(token, { project, epoch, policy: { task, projectId, revision, instances, tools: enabled, fields: visible, budget, expiresAt } });
    return token;
  }
  function requireLive(token: object, lease: Lease) {
    const p = readState();
    try {
      need(time() < lease.policy.expiresAt, 'expired');
      need(leases.get(token) === lease, 'unauthorized');
      need(epoch === lease.epoch && p === lease.project && p.projectId === lease.policy.projectId
        && p.revision === lease.policy.revision, 'stale-project');
    } catch (error) { leases.delete(token); throw error; }
  }
  function readQuery(token: unknown, wire: unknown) {
    if (typeof token !== 'object' || token === null) return denied('unauthorized');
    const lease = leases.get(token); if (!lease) return denied('unauthorized');
    try {
      requireLive(token, lease);
      const q = payload(wire), p = lease.policy;
      need(q.task === p.task && q.projectId === p.projectId, 'scope');
      need(q.revision === p.revision, 'stale-project'); need(q.target === 'memory', 'no-egress');
      const tool = tools.find(t => t === q.tool); need(tool, 'unsupported'); need(p.tools.includes(tool), 'forbidden');
      const requested = ids(q.fields, fields.length); need(subset(requested, p.fields), 'forbidden');
      const result = dispatch({ project: lease.project, policy: p, requested }, tool, q.args);
      requireLive(token, lease); // same immutable state implies the same resolved references
      return { ok: true as const, revision: p.revision, ...result };
    } catch (error) {
      // Do not return project details, request text, or a partly computed value.
      if (leases.has(token)) {
        try { requireLive(token, lease); } catch (later) { return denied(later instanceof Refusal ? later.reason : 'invalid-project'); }
      } else if (!(error instanceof Refusal && ['expired', 'stale-project'].includes(error.reason))) return denied('unauthorized');
      return denied(error instanceof Refusal ? error.reason : 'invalid-project');
    }
  }
  return { issue, revoke(token: object) { leases.delete(token); }, readQuery };
}
