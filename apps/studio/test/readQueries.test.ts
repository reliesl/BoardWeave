import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReadQueryHost, type ReadPolicy } from '../src/readQueries.ts';
import type { ProjectState, InstanceEndpointRef } from '../src/docIndex.ts';

// Names are deliberately not identities: two instances use the same design.
const src = { projectId: 'source', documentId: 'sheet', componentId: 'socket' };
const endpoint = (instanceId: string, pinId = '1'): InstanceEndpointRef => ({ ...src, instanceId, pinId });
function project(): ProjectState {
  return { projectId: 'assembly', deviceId: 'device', revision: 3,
    instances: ['alpha','beta'].map(instanceId => ({ instanceId, designId: 'design', displayName: instanceId === 'alpha' ? 'Main' : 'PRIVATE-LABEL' })),
    designs: [{ designId: 'design', displayName: 'Board', historySnapshots: [], currentSnapshot: { revision: 's1', projectorVersion: 'example',
      documents: [{ projectId: 'source', documentId: 'sheet', coverage: 'complete', coverageDetail: [], contentHash: 'content-a', components: [
        { componentId: 'socket', kind: 'connector', displayName: 'J9', pins: ['1','2','3'].map(pinId => ({pinId, displayName: 'contact '+pinId})) },
      ] }], nets: [{ netId: 'sheet:PRIVATE-NET', displayName: 'PRIVATE-NET', members: ['1','2'].map(pinId => ({...src, pinId})) }], deleted: [], ambiguous: [] } }],
    connections: [], notes: [], layouts: [], resources: [], schemes: [] };
}
const policy: ReadPolicy = { task:'inspect', projectId:'assembly',revision:3,instances:['alpha'],tools:['project-understanding','component-analysis'],fields:['names','nets'],expiresAt:100,budget:32 };
const ask = (tool: string, args: unknown, fields: string[] = []) => ({task:'inspect', projectId:'assembly',revision:3,target:'memory',tool,fields,args});
const cmp = (instanceId='alpha') => ask('component-analysis',{ref:endpoint(instanceId), snapshot:'s1'},['names','nets']);
function setup(p=project(), rule=policy) {
  const env={p,now:1};const host=createReadQueryHost(()=>env.p,()=>env.now),token=host.issue(rule);
  const read=(q:ReturnType<typeof ask>)=>{const a=host.readQuery(token,{request:q});assert.deepEqual(a,host.readQuery(token,{format:1,payload:q}));return a;};
  return {env,host,token,read};
}
test('scope and source: independent expected receipts for both wire forms',()=>{
  const {read,env}=setup(),before=JSON.stringify(env.p);
  assert.deepEqual(read(ask('project-understanding',{})),{ok:true,revision:3,tool:'project-understanding',value:{instances:[{instanceId:'alpha',designId:'design',snapshot:'s1',freshness:'unknown',documents:[{projectId:'source',documentId:'sheet',contentHash:'content-a',coverage:'complete'}]}]}});
  assert.deepEqual(read(cmp()),{ok:true,revision:3,tool:'component-analysis',value:{instanceId:'alpha',designId:'design',...src,snapshot:'s1',contentHash:'content-a',coverage:'complete',name:'J9',pins:[{pinId:'1',name:'contact 1',net:{netId:'sheet:PRIVATE-NET',name:'PRIVATE-NET'}}]}});
  const none=read(ask('component-analysis',{ref:endpoint('alpha','3'),snapshot:'s1'},['nets']));assert(none.ok&&none.tool==='component-analysis');assert.deepEqual(none.value.pins,[{pinId:'3',net:null}]);assert.equal(JSON.stringify(env.p),before);
});
test('field and instance scope: hidden or nonexistent targets have identical denials',()=>{
  const {read}=setup(project(),{...policy,fields:['nets']});
  assert.deepEqual(read(cmp()),{ok:false,reason:'forbidden'});
  const query=(i:string)=>ask('component-analysis',{ref:endpoint(i),snapshot:'s1'},['nets']);
  assert.deepEqual(read(query('beta')),read(query('absent')));assert.deepEqual(read(query('beta')),{ok:false,reason:'invalid-reference'});
  const r=read(query('alpha'));assert(r.ok&&r.tool==='component-analysis');assert.deepEqual(r.value.pins,[{pinId:'1',net:{recorded:true}}]);assert(!JSON.stringify(r).includes('PRIVATE-NET'));
});
test('capabilities are host-local, not wire objects; policy arrays and output are detached',()=>{
  const instances=['alpha'];const {host,token,read}=setup(project(),{...policy,instances});instances.push('beta');
  const q={request:cmp()};for(const invalid of [{},structuredClone(token),null,policy,setup().token])assert.deepEqual(host.readQuery(invalid,q),{ok:false,reason:'unauthorized'});
  const first=read(cmp());assert(first.ok&&first.tool==='component-analysis');first.value.pins.pop();assert.notDeepEqual(read(cmp()),first);
  assert.deepEqual(read(cmp('beta')),{ok:false,reason:'invalid-reference'});host.revoke(token);assert.deepEqual(host.readQuery(token,q),{ok:false,reason:'unauthorized'});
});
test('expiry is exclusive, and observed expiry or project replacement is terminal',()=>{
  const q={request:cmp()};for(const event of ['time','reload']){const {host,env,token}=setup(),original=env.p;
    if(event==='time')env.now=100;else env.p=structuredClone(env.p);
    assert.deepEqual(host.readQuery(token,q),{ok:false,reason:event==='time'?'expired':'stale-project'});
    env.p=original;env.now=0;assert.deepEqual(host.readQuery(token,q),{ok:false,reason:'unauthorized'});
  }
});
test('response-time revocation, expiry or replaced state yields no partial result',()=>{
  for(const event of ['revoke','expire','replace']){let calls=0,token:object,p=project();const host=createReadQueryHost(()=>{
    if(++calls===3){if(event==='revoke')host.revoke(token);if(event==='replace')p=structuredClone(p);}return p;
  },()=>event==='expire'&&calls===3?100:1);token=host.issue(policy);
    assert.deepEqual(host.readQuery(token,{request:cmp()}),{ok:false,reason:event==='revoke'?'unauthorized':event==='expire'?'expired':'stale-project'});
  }
});
test('unknown fields, output destinations, stale references and oversized requests fail closed',()=>{
  const {host,token,read}=setup();const q=cmp();const denied=(wire:unknown,reason:string)=>assert.deepEqual(host.readQuery(token,wire),{ok:false,reason});
  denied({request:q,policy},'schema');denied({format:2,payload:q},'schema');denied({request:{...q,target:'remote'}},'no-egress');
  denied({request:{...q,revision:2}},'stale-project');denied({request:{...q,task:'another'}},'scope');denied({request:{...q,projectId:'other'}},'scope');
  denied({request:{...q,args:{snapshot:'s0',ref:endpoint('alpha')}}},'stale-source');denied({request:{...q,tool:'not-a-tool'}},'unsupported');
  denied({request:{...q,tool:'signal-tracing'}},'forbidden');denied({request:{...q,args:{snapshot:'s1',ref:{...endpoint('alpha'),extra:1}}}},'schema');
  assert.deepEqual(setup(project(),{...policy,budget:1}).read(ask('project-understanding',{})),{ok:false,reason:'budget'});
  assert.deepEqual(read(ask('component-analysis',{snapshot:'s1',ref:endpoint('alpha','99')})),{ok:false,reason:'invalid-reference'});
});
