import { connectionStatuses, effectiveConnections, type ConnectionMode } from './connections.ts';
import { endpointKey } from './identity.ts';
import type { BoardSnapshot, EvidenceRecord, InstanceEndpointRef as Pin, ProjectState, SourceNet } from './model.ts';
import { requireDomain, sourceKey, validateEndpoint, validateProject } from './validation.ts';
export type TraceOperation='all'|'local'|'cross'|'two-point';
export interface PathTraceQuery {start:Pin;target?:Pin;operation?:TraceOperation;mode?:ConnectionMode;allowedInstanceIds?:readonly string[];maxVisited?:number;maxPaths?:number;maxDepth?:number;maxScans?:number;maxMs?:number}
export interface PathNode {id:string;instanceId:string;revision:string;projectorVersion:string;documents:{projectId:string;documentId:string;contentHash:string;coverage:string}[];netId:string|null;members:Pin[]}
export interface PathEdge {bundle?:string;branch?:readonly string[];connectionId:string;from:Pin;to:Pin;fromNode:string;toNode:string;evidence:EvidenceRecord[]}
export interface TracePath {nodes:string[];connections:string[]}
export interface PathTraceResult {ruleVersion:'M2.4/1';projectId:string;revision:number;operation:TraceOperation;mode:ConnectionMode;start:Pin|null;target?:Pin;budget:typeof defaults;endpoints:Pin[];nodes:PathNode[];edges:PathEdge[];paths:TracePath[];stoppedConnections:{connectionId:string;reasons:string[];evidence:EvidenceRecord[]}[];branches:{nodeId:string;connections:string[]}[];boundaries:{reason:string;endpoint?:Pin;connectionId?:string;documentId?:string}[];truncated:boolean;outcome:'reachable'|'not-found'|'unknown'|'partial'|'complete'}
const defaults={maxVisited:5000,maxPaths:12,maxDepth:64,maxScans:250000,maxMs:5000};
const ceilings={maxVisited:50000,maxPaths:128,maxDepth:256,maxScans:1000000,maxMs:10000};
const fields=new Set(['start','target','operation','mode','allowedInstanceIds',...Object.keys(defaults)]);
const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
const docKey=(p:{projectId:string;documentId:string})=>JSON.stringify([p.projectId,p.documentId]);
interface Index {docs:Map<string,BoardSnapshot['documents'][number]>;pins:Map<string,string>;nets:Map<string,SourceNet>;invalid:Map<string,string>;gaps:string[]}
/** Project the current, authorised electrical graph before applying M0 status rules.
 * Splices inherit the visibility of their root and all intervening splices. An
 * orphan is omitted, not reported as a broken visible connection. */
export function scopeTraceProject(project:ProjectState,allowedIds:readonly string[]|ReadonlySet<string>):ProjectState {
 const allowed=new Set(allowedIds), instances=project.instances.filter(i=>allowed.has(i.instanceId));
 const designs=new Set(instances.map(i=>i.designId));
 const visible=(p:Pin|null)=>!p||allowed.has(p.instanceId);
 const candidates=project.connections.flatMap(c=>{
  if(!c.endpoints.every(visible)||c.confirmation?.endpoints.some(x=>!visible(x.endpoint)))return [];
  const evidence=c.evidence.filter(e=>e.endpoints.every(x=>visible(x.endpoint))),proofs=new Set(evidence.map(e=>e.evidenceId));
  if(c.confirmation?.evidenceIds.some(id=>!proofs.has(id)))return [];
  return [{...c,evidence}];
 });
 const waiting=new Map<string,typeof candidates>(),rooted:typeof candidates=[],accepted=new Set<string>();
 for(const c of candidates){const splice=c.planning?.splice;if(!splice){rooted.push(c);continue;}const group=waiting.get(splice.id);if(group)group.push(c);else waiting.set(splice.id,[c]);}
 for(let i=0;i<rooted.length;i++){
  const c=rooted[i]!;accepted.add(c.connectionId);
  if(!c.endpoints.every(Boolean))continue;
  for(const e of c.endpoints){const key=endpointKey(e!);if(key===c.planning?.splice?.id)continue;
   const children=waiting.get(key);if(!children)continue;waiting.delete(key);for(const child of children)rooted.push(child);
  }
 }
 return {projectId:project.projectId,deviceId:project.deviceId,...(project.deviceContext?{deviceContext:{...project.deviceContext}}:{}),revision:project.revision,instances,designs:project.designs.filter(d=>designs.has(d.designId)).map(d=>({...d,historySnapshots:[]})),connections:candidates.filter(c=>accepted.has(c.connectionId)),notes:[],layouts:[],schemes:[],resources:[]};
}
/** Ephemeral membership index: one vertex per network, not one edge per pad pair. */
export function tracePaths(project:ProjectState,query:PathTraceQuery):PathTraceResult {
 requireDomain(query&&Object.getPrototypeOf(query)===Object.prototype&&Reflect.ownKeys(query).every(k=>typeof k==='string'&&fields.has(k)&&Object.hasOwn(Object.getOwnPropertyDescriptor(query,k)!,'value')),'INVALID_INPUT','Trace query fields');validateEndpoint(query.start);if(query.target!==undefined)validateEndpoint(query.target);
 const {operation='all',mode='device',start,target}=query;requireDomain(['all','local','cross','two-point'].includes(operation)&&(mode==='device'||mode==='planning')&&(operation!=='two-point'||target),'INVALID_INPUT','Trace operation');
 const budget={...defaults};for(const k of Object.keys(budget) as (keyof typeof budget)[]){const n=Object.hasOwn(query,k)?query[k]:budget[k];requireDomain(typeof n==='number','INVALID_INPUT','Trace budget');requireDomain(Number.isSafeInteger(n)&&n>=(k==='maxDepth'||k==='maxMs'?0:1),'INVALID_INPUT','Trace budget');budget[k]=Math.min(n,ceilings[k]);}
 if(query.allowedInstanceIds!==undefined){const ids=query.allowedInstanceIds;requireDomain(Array.isArray(ids)&&Object.getPrototypeOf(ids)===Array.prototype&&Reflect.ownKeys(ids).length===ids.length+1,'INVALID_INPUT','Trace scope');for(let i=0;i<ids.length;i++){const d=Object.getOwnPropertyDescriptor(ids,String(i));requireDomain(d&&Object.hasOwn(d,'value')&&typeof d.value==='string'&&d.value.trim(),'INVALID_INPUT','Trace scope');}}const allowed=query.allowedInstanceIds?new Set(query.allowedInstanceIds):null,permitted=(p:Pin)=>!allowed||allowed.has(p.instanceId);
 const r:PathTraceResult={ruleVersion:'M2.4/1',projectId:project.projectId,revision:project.revision,operation,mode,start:permitted(start)?start:null,...(target&&permitted(target)?{target}:{}),budget,endpoints:[],nodes:[],edges:[],paths:[],stoppedConnections:[],branches:[],boundaries:[],truncated:false,outcome:'unknown'};
 const reasons=new Set<string>();function boundary(reason:string,endpoint?:Pin,connectionId?:string,documentId?:string){const key=JSON.stringify([reason,endpoint&&endpointKey(endpoint),connectionId,documentId]);if(reasons.has(key))return;reasons.add(key);r.boundaries.push({reason,...(endpoint?{endpoint}:{}),...(connectionId?{connectionId}:{}),...(documentId?{documentId}:{})});}
 if(allowed)boundary('unauthorized-scope');if(!permitted(start)||(target&&!permitted(target)))return structuredClone(r);
 // Scope projection belongs outside the query deadline: hidden branch count must
 // not alter whether an otherwise identical visible graph hits its time budget.
 const state=allowed?scopeTraceProject(project,allowed):project,connections=state.connections;
 let at=start,scans=0;const deadline=performance.now()+budget.maxMs,stop=Symbol();function limit(reason:string){r.truncated=true;boundary(reason,at);}function tick(cost=1){scans+=cost;if(scans>budget.maxScans){limit('scan-limit');throw stop;}if(performance.now()>=deadline){limit('time-limit');throw stop;}}
 const nodeById=new Map<string,PathNode>(),seen=new Map<string,string>(),adjacency=new Map<string,PathEdge[]>(),parent=new Map<string,{node:string;edge:string}>();function route(node:string){const path:TracePath={nodes:[node],connections:[]};while(parent.has(node)){const p=parent.get(node)!;path.connections.push(p.edge);node=p.node;path.nodes.push(node);}path.nodes.reverse();path.connections.reverse();return path;}
 const startKey=endpointKey(start),targetKey=target&&endpointKey(target);
 try {
  tick();const instances=new Map(state.instances.map(i=>[i.instanceId,i.designId])),designs=new Map(state.designs.map(d=>[d.designId,d.currentSnapshot]));
  const indices=new Map<BoardSnapshot,Index>();function index(s:BoardSnapshot){let idx=indices.get(s);if(idx)return idx;idx={docs:new Map(),pins:new Map(),nets:new Map(),invalid:new Map(),gaps:[]};
   for(const d of s.documents){tick();idx.docs.set(docKey(d),d);if(d.coverage!=='complete')idx.gaps.push(d.documentId);for(const c of d.components)for(const p of c.pins){tick();idx.pins.set(sourceKey({projectId:d.projectId,documentId:d.documentId,componentId:c.componentId,pinId:p.pinId}),c.kind);}}
   for(const n of s.nets)for(const m of n.members){tick();idx.nets.set(sourceKey(m),n);}for(const m of s.deleted){tick();idx.invalid.set(sourceKey(m),'deleted');}for(const m of s.ambiguous){tick();idx.invalid.set(sourceKey(m),'ambiguous');}indices.set(s,idx);return idx;
  }
  const checked=new Set<string>();function lookup(p:Pin){const s=designs.get(instances.get(p.instanceId)??'');if(!s){boundary('missing',p);return;}const idx=index(s),sk=sourceKey(p),doc=idx.docs.get(docKey(p)),kind=idx.pins.get(sk);
   if(!checked.has(p.instanceId)){for(const id of idx.gaps){tick();boundary('coverage-gap',p,undefined,id);}checked.add(p.instanceId);}
   const invalid=idx.invalid.get(sk)??(!doc||doc.coverage==='failed'?'uncovered':!kind?doc.coverage==='partial'?'uncovered':'missing':null);if(invalid){boundary(invalid,p);return;}if(doc!.coverage==='partial')boundary('partial',p);if(kind==='unknown')boundary('unknown-component',p);
   const net=idx.nets.get(sk),id=JSON.stringify([p.instanceId,s.revision,net?'net':'pin',net?.netId??sk]);return {id,s,net};
  }
  type Link={bundle?:string;branch?:readonly string[];connectionId:string;endpoints:readonly(Pin|null)[];evidence:EvidenceRecord[];reasons:string[]};const wires=new Map<string,Link[]>(),stopped=new Set<string>();
  // Gate the synchronous M0 validation/status calls by input volume before entering
  // them. They are atomic; the monotonic deadline is checked again on return.
  tick(state.instances.length+state.connections.length+state.notes.length+state.resources.length);
  function sizeSnapshot(s:BoardSnapshot){tick(s.deleted.length+s.ambiguous.length+1);for(const d of s.documents){tick(d.coverageDetail.length+1);for(const c of d.components)tick(c.pins.length+1);}for(const n of s.nets)tick(n.members.length+1);}
  for(const d of state.designs){sizeSnapshot(d.currentSnapshot);for(const h of d.historySnapshots)sizeSnapshot(h);}for(const c of state.connections)tick(c.evidence.length+1);
  if(!connections.length){validateProject(state);tick();}else {const effective=new Map(effectiveConnections(state,mode).map(c=>[c.connectionId,c]));tick();const statuses=new Map(connectionStatuses(state,mode).map(c=>[c.connectionId,c.status]));tick();
   for(const c of [...connections].sort((a,b)=>cmp(a.connectionId,b.connectionId))){tick();const link:Link={connectionId:c.connectionId,endpoints:c.endpoints,evidence:effective.get(c.connectionId)?.evidence??statuses.get(c.connectionId)!.evidence,reasons:statuses.get(c.connectionId)!.reasons,...(c.planning?.bundle?{bundle:c.planning.bundle}:{}),...(c.planning?.branch?{branch:c.planning.branch}:{})};for(const p of c.endpoints)if(p){const k=endpointKey(p);if(!wires.has(k))wires.set(k,[]);wires.get(k)!.push(link);}}
  }
  const queue:{pin:Pin;depth:number}[]=[],queued=new Set<string>(),edges=new Set<string>(),cited=new Set<string>();
  function addPin(p:Pin,id:string){const k=endpointKey(p);if(seen.has(k))return true;if(seen.size>=budget.maxVisited){limit('visit-limit');return false;}seen.set(k,id);r.endpoints.push(p);const node=nodeById.get(id)!;node.members.push(p);const key=JSON.stringify([id,docKey(p)]);if(!cited.has(key)){const snap=designs.get(instances.get(p.instanceId)!)!,d=indices.get(snap)!.docs.get(docKey(p))!;node.documents.push({projectId:d.projectId,documentId:d.documentId,contentHash:d.contentHash,coverage:d.coverage});cited.add(key);}return true;}
  function enter(p:Pin,depth:number,origin?:{node:string;edge:string}){const found=lookup(p);if(!found)return;const {id,s,net}=found;if(!nodeById.has(id)){if(seen.size>=budget.maxVisited){limit('visit-limit');return;}const node={id,instanceId:p.instanceId,revision:s.revision,projectorVersion:s.projectorVersion,documents:[],netId:net?.netId??null,members:[]};nodeById.set(id,node);r.nodes.push(node);if(origin)parent.set(id,origin);}if(!addPin(p,id))return;if(!queued.has(id)){queued.add(id);queue.push({pin:p,depth});}return id;}
  enter(start,0);
  for(let q=0;q<queue.length;q++){const {pin,depth}=queue[q]!;at=pin;tick();const id=seen.get(endpointKey(pin))!,node=nodeById.get(id)!,net=lookup(pin)?.net;
   if(net){const members:{key:string;pin:Pin}[]=[];for(const m of net.members){tick();members.push({key:sourceKey(m),pin:{...m,instanceId:pin.instanceId}});}members.sort((a,b)=>cmp(a.key,b.key));for(const m of members){tick();if(lookup(m.pin)&&!addPin(m.pin,id))break;}}
   for(const member of node.members){at=member;const mk=endpointKey(member);for(const link of wires.get(mk)??[]){tick();if(link.reasons.length){if(!stopped.has(link.connectionId)){stopped.add(link.connectionId);r.stoppedConnections.push({connectionId:link.connectionId,reasons:link.reasons,evidence:link.evidence});}for(const reason of link.reasons)boundary(reason,member,link.connectionId);continue;}if(edges.has(link.connectionId))continue;const [a,b]=link.endpoints as [Pin,Pin],other=endpointKey(a)===mk?b:a;
    if(operation==='local'&&other.instanceId!==start.instanceId){boundary('local-scope',member,link.connectionId);continue;}const otherInfo=lookup(other);if(!otherInfo)continue;if(!queued.has(otherInfo.id)&&depth>=budget.maxDepth){limit('depth-limit');continue;}
    const next=enter(other,depth+1,{node:id,edge:link.connectionId});if(!next)continue;const edge={connectionId:link.connectionId,from:member,to:other,fromNode:id,toNode:next,evidence:link.evidence,...(link.bundle?{bundle:link.bundle}:{}),...(link.branch?{branch:link.branch}:{})};edges.add(link.connectionId);r.edges.push(edge);for(const n of new Set([id,next])){if(!adjacency.has(n))adjacency.set(n,[]);adjacency.get(n)!.push(edge);}
   }}
  }
  if(operation==='two-point'&&target&&targetKey&&!seen.has(targetKey))lookup(target);
  if(operation==='two-point'&&targetKey&&seen.has(targetKey)){
   const dest=seen.get(targetKey)!,first=route(dest);r.paths.push(first);const firstId=JSON.stringify(first.connections),nodes=[seen.get(startKey)!],ids:string[]=[],inPath=new Set(nodes),frames=[0];
   while(frames.length){at=nodeById.get(nodes.at(-1)!)!.members[0]!;tick();const id=nodes.at(-1)!,i=frames.length-1,links=adjacency.get(id)??[];
    if(id===dest||frames[i]!>=links.length){if(id===dest&&JSON.stringify(ids)!==firstId){if(r.paths.length>=budget.maxPaths){limit('path-limit');break;}r.paths.push({nodes:[...nodes],connections:[...ids]});}inPath.delete(nodes.pop()!);ids.pop();frames.pop();continue;}
    const edge=links[frames[i]!]!;frames[i]=frames[i]!+1;const n=edge.fromNode===id?edge.toNode:edge.fromNode;if(inPath.has(n))continue;if(ids.length>=budget.maxDepth){limit('depth-limit');continue;}nodes.push(n);inPath.add(n);ids.push(edge.connectionId);frames.push(0);
   }
  }
 }catch(e){if(e!==stop)throw e;}
 if(operation==='two-point'&&targetKey&&seen.has(targetKey)&&!r.paths.length)r.paths.push(route(seen.get(targetKey)!));
 // A branch means at least two onward choices from this node's first (BFS)
 // arrival. A reverse or parallel edge back to the arrival network is not an
 // onward choice. Parallel edges to a forward network remain distinct witnesses.
 // DFS intervals on the discovery tree also exclude shortcuts back to earlier
 // ancestors, without walking the path once per edge.
 const children=new Map<string,string[]>(),entry=new Map<string,number>(),exit=new Map<string,number>();let order=0;
 for(const [id,p] of parent){const list=children.get(p.node);if(list)list.push(id);else children.set(p.node,[id]);}
 const root=seen.get(startKey),stack:{id:string;closing:boolean}[]=root?[{id:root,closing:false}]:[];
 while(stack.length){const {id,closing}=stack.pop()!;if(closing){exit.set(id,order++);continue;}entry.set(id,order++);stack.push({id,closing:true});for(const child of children.get(id)??[])stack.push({id:child,closing:false});}
 for(const [nodeId,links] of adjacency){const onward=links.filter(e=>{const other=e.fromNode===nodeId?e.toNode:e.fromNode;return !(entry.get(other)!<=entry.get(nodeId)!&&exit.get(other)!>=exit.get(nodeId)!);});if(onward.length>1)r.branches.push({nodeId,connections:onward.map(e=>e.connectionId)});}
 const gap=r.boundaries.some(b=>!['planning-only','local-scope'].includes(b.reason));r.outcome=operation==='two-point'?(r.paths.length?'reachable':gap?'unknown':'not-found'):gap?'partial':'complete';return structuredClone(r);
}
