import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainCoordinator, type Command, type Operation } from '../src/transactions.ts';
import { connectionStatus } from '../src/connections.ts';
import { endpointKey } from '../src/identity.ts';
import type { Connection, WirePlanning } from '../src/model.ts';
import { endpoint, project } from './fixtures.ts';

const at='2026-03-01T04:00:00Z';
const base=()=>({...project(),instances:['board-1','board-2','board-3'].map(instanceId=>({instanceId,designId:'design-a',displayName:instanceId}))});
function candidate(id='line',dest='board-2'):Connection {
  const endpoints=[endpoint(),endpoint(dest)] as const;
  return {connectionId:id,endpoints,state:'candidate',confirmation:null,planning:{rule:'manual/v1'},evidence:[{evidenceId:`${id}/plan`,kind:'planning',applicableDeviceId:'device-alpha',source:'explicit draft',recordedAt:at,endpoints:[{endpoint:endpoints[0],revision:'r1'},{endpoint:endpoints[1],revision:'r1'}]}]};
}
const cmd=(expectedRevision:number,...operations:Operation[]):Command=>({expectedRevision,label:'wiring test',operations});
const add=(connection:Connection):Operation=>({type:'addConnection',connection});
const confirm=(id:string):Operation=>({type:'confirmConnection',connectionId:id,by:'designer',at,evidenceIds:[`${id}/plan`]});

test('Planning candidate and confirmation are separate operations in different transactions; invalid device/time/revision evidence rolls back',()=>{
  const h=new DomainCoordinator(base()),c=candidate();
  assert.throws(()=>h.execute(cmd(0,add(c),confirm('line'))),/separate actions/);
  for(const patch of [{recordedAt:'2026-02-30T04:00:00Z'},{kind:'physical' as const},{applicableDeviceId:'other'},{endpoints:c.evidence[0]!.endpoints.map(e=>({...e,revision:'old'})) as unknown as typeof c.evidence[0]['endpoints']}]){
    assert.throws(()=>h.preview(cmd(0,add({...c,evidence:[{...c.evidence[0]!,...patch}]}))),/evidence/);
  }
  assert.equal(h.read().revision,0);assert.equal(h.read().connections.length,0);
  h.execute(cmd(0,add(c)));assert(!connectionStatus(h.read(),'line','planning').effective);
  const confirmed=h.execute(cmd(1,confirm('line')));assert(connectionStatus(confirmed,'line','planning').effective);assert(!connectionStatus(confirmed,'line','device').effective);
});

test('Raw commands cannot forge evidence or a replacement source while completing a one-ended planning draft',()=>{
  const h=new DomainCoordinator(base()),c=candidate(),origin={at,revision:'r1',objectId:'socket-a',pinRevision:'mount',generation:'live'};
  const draft:Connection={...c,state:'draft',endpoints:[endpoint(),null],evidence:[],planning:{rule:'draft',draftOrigin:origin}};
  for(const invalid of [{...draft,evidence:c.evidence},{...draft,endpoints:[null,null]},{...draft,endpoints:c.endpoints},{...draft,planning:{rule:'draft',draftOrigin:{...origin,revision:'old'}}}])assert.throws(()=>h.execute(cmd(0,add(invalid as Connection))));
  h.execute(cmd(0,add(draft)));assert.throws(()=>h.execute(cmd(1,add({...draft,connectionId:'duplicate'}))),/rooted/);assert.throws(()=>h.execute(cmd(1,confirm('line'))));
  const remove:Operation={type:'removeConnection',connectionId:'line'};
  assert.throws(()=>h.execute(cmd(1,remove,add(c))),/retain its source and origin/);
  const swapped:Connection={...c,endpoints:[c.endpoints[1],c.endpoints[0]],planning:{rule:'completion',draftOrigin:origin}};
  assert.throws(()=>h.execute(cmd(1,remove,add(swapped))),/retain its source and origin/);assert.equal(h.revision,1);
});
test('Domain-only planned self, reversed duplicate and implicit mutual overlap reject the entire transaction',()=>{
  const h=new DomainCoordinator(base()),c=candidate();const self=candidate('self','board-1');
  assert.throws(()=>h.execute(cmd(0,add(self))));
  const other=candidate('reverse');const [a,b]=other.endpoints;const e=other.evidence[0]!;
  const reverse:Connection={...other,endpoints:[b,a],evidence:[{...e,endpoints:[e.endpoints[1],e.endpoints[0]]}]};
  assert.throws(()=>h.execute(cmd(0,add(c),add(reverse))));assert.equal(h.revision,0);assert.equal(h.read().connections.length,0);
});
test('W05 W06 metadata edit previews locked independent exits in relation-mm; undo restores exact route without changing ordered endpoints or evidence',()=>{
  const h=new DomainCoordinator(base()),c=candidate();h.execute(cmd(0,add(c)));const confirmed=h.execute(cmd(1,confirm('line')));
  const route:WirePlanning={rule:'manual/v1',bundle:'Test loom',branch:['root','left'],route:{unit:'relation-mm',sourceSide:'right',targetSide:'right',bends:[{x:6.5,y:-2,locked:true},{x:6.5,y:24,locked:false}]}};
  const preview=h.preview(cmd(2,{type:'setConnectionPlanning',connectionId:'line',planning:route}));assert(preview.changes.includes('connection:line planning changed'));
  assert.deepEqual(h.read(),confirmed);const applied=h.applyPreview(2,preview.token);assert.deepEqual(applied.connections[0],{...confirmed.connections[0],planning:route});
  assert.deepEqual(connectionStatus(applied,'line','planning'),connectionStatus(confirmed,'line','planning'));assert.deepEqual(h.undo(3).connections,confirmed.connections);assert.deepEqual(h.redo(4).connections,applied.connections);
  for(const invalid of [{...route,rule:'changed'},{...route,splice:{id:endpointKey(endpoint()),source:'routing cannot imply this'}},{...route,route:{unit:'mm'}},{...route,route:{unit:'relation-mm',bends:[{x:NaN,y:1}]}},{...route,route:{unit:'relation-mm',unknown:true}}]){
    assert.throws(()=>h.execute(cmd(5,{type:'setConnectionPlanning',connectionId:'line',planning:invalid as WirePlanning})));assert.equal(h.revision,5);
  }
});

test('W06 additional outgoing edge requires exact splice source and parent; replacing/removing parent cannot detach dependencies',()=>{
  const initial=base();const h=new DomainCoordinator({...initial,designs:[...initial.designs,{...initial.designs[0]!,designId:'dest-only'}],instances:initial.instances.map(i=>i.instanceId==='board-2'?{...i,designId:'dest-only'}:i)});const c=candidate(),other=candidate('branch','board-3');const split={...other,planning:{rule:'explicit/v1',splice:{id:endpointKey(endpoint()),source:'author diagram'}}};
  assert.throws(()=>h.execute(cmd(0,add(split))),/rooted/);
  assert.throws(()=>h.execute(cmd(0,add(c),add(other))),/rooted/);
  assert.throws(()=>h.execute(cmd(0,add(c),add({...split,planning:{...split.planning,splice:{id:endpointKey(endpoint('board-2')),source:'wrong terminal'}}}))),/exact source/);
  assert.equal(h.revision,0);const both=h.execute(cmd(0,add(c),add(split)));
  assert.throws(()=>h.execute(cmd(1,{type:'removeConnection',connectionId:'line'})),/rooted/);
  assert.throws(()=>h.execute(cmd(1,{type:'removeConnection',connectionId:'line'},add(c))),/dependent/);
  assert.throws(()=>h.execute(cmd(1,{type:'setConnectionPlanning',connectionId:'branch',planning:{...split.planning,splice:{...split.planning.splice,source:'changed basis'}}})),/cannot change/);
  assert.throws(()=>h.execute(cmd(1,confirm('branch'))),/parent/);assert.deepEqual(h.read(),both);
  const ok=h.execute(cmd(1,confirm('line'),confirm('branch')));assert(connectionStatus(ok,'branch','planning').effective);assert(!connectionStatus(ok,'branch','device').effective);
  const stale=h.execute(cmd(2,{type:'updateSnapshot',designId:'dest-only',snapshot:{...initial.designs[0]!.currentSnapshot,revision:'review-required'}}));
  assert.equal(stale.connections.find(w=>w.connectionId==='branch')!.state,'pending');assert(!connectionStatus(stale,'branch','planning').effective);
});
