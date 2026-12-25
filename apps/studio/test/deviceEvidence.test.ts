import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectState } from '../src/docIndex.ts';
import type { PlanPin } from '../src/workspacePort.ts';
import { prepareDeviceEvidence, reviewDeviceEvidence, type DeviceInput } from '../src/deviceEvidence.ts';
import { pairRows, planningConfirmation, prepareWires } from '../src/wirePlan.ts';
import { DomainCoordinator, type Operation } from '../../../packages/domain-core/src/transactions.ts';
import { connectionStatus } from '../../../packages/domain-core/src/connections.ts';

// Original bench example only; no imported project or user assets.
const pin=(instanceId:string):PlanPin=>({ref:{instanceId,projectId:'schematic',documentId:'terminal',componentId:'cmp:terminal:J',pinId:'p1',objectId:'J',generation:`mount-${instanceId}`,revision:`view-${instanceId}`},label:instanceId,designator:'J',number:'1',name:'A',net:'Signal',local:{x:0,y:0},available:true});
const [a,b,c]=['first','second','third'].map(pin) as [PlanPin,PlanPin,PlanPin];const pins=[a,b,c];
const project:ProjectState={deviceId:'relation-workspace',projectId:'example',revision:0,instances:pins.map(p=>({instanceId:p.ref.instanceId,displayName:p.label,designId:'layout'})),designs:[{designId:'layout',displayName:'layout',historySnapshots:[],currentSnapshot:{revision:'rev1',projectorVersion:'example',deleted:[],ambiguous:[],nets:[],documents:[{projectId:'schematic',documentId:'terminal',contentHash:'content',coverage:'complete',coverageDetail:[],components:[{componentId:'cmp:terminal:J',displayName:'J',kind:'connector',pins:[{pinId:'p1',displayName:'A'}]}]}]}}],notes:[],resources:[],schemes:[],layouts:[],connections:[]};
const at='2025-11-23T13:00:00Z';const input:DeviceInput={kind:'documented',deviceId:'Test chassis 42',observer:'Bench engineer',citation:'Harness drawing rev B',locator:'sheet 4, table 2 row 5',observedAt:'2025-11-22T09:22:00Z'};
const record=(s:ProjectState,from=a,to=b,change:Partial<DeviceInput>={},id='proof')=>prepareDeviceEvidence(s,from,to,pins,{...input,...change},{id,at});
const cmd=(h:DomainCoordinator,...operations:Operation[])=>({expectedRevision:h.revision,label:'test',operations});
const review=(h:DomainCoordinator,id='device/proof',proof='proof')=>h.execute(reviewDeviceEvidence(h.read(),id,proof,'Independent reviewer',at));
const plan=(h:DomainCoordinator,from:PlanPin,to:PlanPin,id:string,splice=false)=>{const s=h.read(),rows=pairRows(s,[from],[to],{kind:'number'},[{source:from.ref,target:to.ref,mode:splice?'branch':'manual',...(splice?{evidence:'Planning instruction only'}:{})}]);return h.execute(prepareWires(s,rows,pins,{batchId:id,at}).command);};

test('Explicitly named equipment is session-bound, independent registration and review are separate and undoable',()=>{
  const h=new DomainCoordinator(project),pending=h.preview(record(h.read()));assert(!h.read().deviceContext);h.cancelPreview(pending.token);
  assert.throws(()=>h.execute(cmd(h,...record(h.read()).operations,{type:'reviewDeviceEvidence',connectionId:'device/proof',evidenceId:'proof',by:'reviewer',at})),/separate/);assert.equal(h.revision,0);
  const s=h.execute(record(h.read()));assert.equal(s.deviceId,'relation-workspace');assert.equal(s.deviceContext?.deviceId,input.deviceId);assert.deepEqual(s.connections[0]!.evidence[0]!.attestation,{citation:input.citation,locator:input.locator,observer:input.observer,observedAt:input.observedAt});assert(!connectionStatus(s,'device/proof','device').effective);
  assert.throws(()=>h.execute(cmd(h,{type:'confirmConnection',connectionId:'device/proof',evidenceIds:['proof'],by:'reviewer',at})),/independent evidence review/);
  assert.throws(()=>h.execute(record(h.read(),a,b,{deviceId:'Another chassis'},'extra')),/different named device/);
  assert.throws(()=>h.execute(record(h.read(),a,b,{},'extra')),/already registered/);
  const confirmed=review(h);assert(connectionStatus(confirmed,'device/proof').effective);assert.throws(()=>review(h),/already reviewed/);
  assert.deepEqual(h.undo(h.revision).connections,s.connections);assert(!h.undo(h.revision).deviceContext);assert.deepEqual(h.redo(h.revision).deviceContext,s.deviceContext);
});
test('Previously confirmed planning can acquire a separately reviewed record on reversed selection; old intent and confirmation survive',()=>{
  const h=new DomainCoordinator(project);plan(h,a,b,'planned');h.execute(planningConfirmation(h.read(),['planned/1'],'Planner',at));const planOnly=h.read(),old=planOnly.connections[0]!;
  assert(!connectionStatus(planOnly,'planned/1').effective);const added=h.execute(record(planOnly,b,a));assert.equal(added.connections.length,1);assert.deepEqual(added.connections[0]!.confirmation,old.confirmation);assert(!connectionStatus(added,'planned/1').effective);
  assert.deepEqual(added.connections[0]!.evidence[1]!.endpoints.map(e=>e.endpoint),old.endpoints);assert.deepEqual(added.connections[0]!.planning,old.planning);
  const final=review(h,'planned/1');assert.deepEqual(final.connections[0]!.confirmationHistory,[old.confirmation]);assert.deepEqual(connectionStatus(final,'planned/1','device').evidence.map(e=>e.kind),['documented']);assert.deepEqual(connectionStatus(final,'planned/1','planning').evidence.map(e=>e.kind),['planning','documented']);
});
test('A planning splice never borrows device proof from its root and recording a new pair never infers a shared terminal',()=>{
  const h=new DomainCoordinator(project);plan(h,a,b,'parent');h.execute(planningConfirmation(h.read(),['parent/1'],'Planner',at));assert.throws(()=>record(h.read(),a,c),/分线/);
  plan(h,a,c,'leaf',true);h.execute(planningConfirmation(h.read(),['leaf/1'],'Planner',at));h.execute(record(h.read(),a,c,{kind:'physical',citation:'Inspection card 18',locator:'terminal A to C'},'leaf-proof'));
  assert.throws(()=>review(h,'leaf/1','leaf-proof'),/parent/);h.execute(record(h.read(),a,b,{},'parent-proof'));review(h,'parent/1','parent-proof');assert(!connectionStatus(h.read(),'leaf/1','device').effective);
  const ok=review(h,'leaf/1','leaf-proof');assert(connectionStatus(ok,'leaf/1','device').effective);assert.equal(connectionStatus(ok,'leaf/1','device').evidence[0]!.kind,'physical');
});
test('Unbound or stale pin identity, non-applicable dates, placeholder attribution and stale revision are hard rejections',()=>{
  const h=new DomainCoordinator(project);
  for(const change of [{deviceId:'relation-workspace'},{deviceId:' '},{observer:'???'},{citation:'TBD'},{locator:'未知'},{observedAt:'tomorrow'},{observedAt:'2025-12-09T01:00:00Z'},{kind:'planning'}])assert.throws(()=>h.preview(record(h.read(),a,b,change as Partial<DeviceInput>)));
  for(const key of ['pinId','instanceId','projectId','documentId','componentId','generation','revision','objectId'] as const)assert.throws(()=>record(h.read(),{...a,ref:{...a.ref,[key]:'gone'}}),/失效/);
  assert.throws(()=>record(h.read(),a,a));assert.equal(h.revision,0);h.execute(record(h.read()));assert.throws(()=>h.execute(reviewDeviceEvidence(h.read(),'device/proof','proof','unknown',at)));assert.throws(()=>h.execute(reviewDeviceEvidence(h.read(),'device/proof','proof','reviewer','2025-11-20T00:00:00Z')));
  const reviewCmd=reviewDeviceEvidence(h.read(),'device/proof','proof','reviewer',at);const prev=h.preview(reviewCmd);h.execute(cmd(h,{type:'updateSnapshot',designId:'layout',snapshot:{...project.designs[0]!.currentSnapshot,revision:'rev2'}}));assert.throws(()=>h.applyPreview(prev.baseRevision,prev.token));assert.throws(()=>review(h),/revisions/);assert(!connectionStatus(h.read(),'device/proof','device').effective);
});
