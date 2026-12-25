import test from 'node:test';
import assert from 'node:assert/strict';
import { pairRows, prepareDraft, prepareWires, planningConfirmation, type RowEdit } from '../src/wirePlan.ts';
import type { PlanPin } from '../src/workspacePort.ts';
import type { ProjectState } from '../src/docIndex.ts';
import { DomainCoordinator } from '../../../packages/domain-core/src/transactions.ts';
import { effectiveConnections } from '../../../packages/domain-core/src/connections.ts';

// Original connector: two rows of twenty pads. Port IDs and printed numbers intentionally differ.
const ids=['source','left','middle','right'];
const pins=(instanceId:string):PlanPin[]=>Array.from({length:40},(_,i)=>({label:instanceId,designator:'J',number:String(i+1),name:`function-${i+1}`,net:`N${i+1}`,available:true,local:{x:(i%20)*2,y:Math.floor(i/20)*3},ref:{projectId:'pcb',documentId:'layout',componentId:'cmp:layout:c',instanceId,pinId:`pad-${i}`,objectId:'c',revision:`mount:${instanceId}`,generation:`generation:${instanceId}`}}));
const source=pins('source'),left=pins('left'),middle=pins('middle'),right=pins('right');
const state:ProjectState={revision:0,projectId:'system',deviceId:'assembly',instances:ids.map(instanceId=>({instanceId,displayName:instanceId,designId:'board'})),designs:[{displayName:'Board',designId:'board',historySnapshots:[],currentSnapshot:{revision:'shared-domain',projectorVersion:'synthetic',nets:[],ambiguous:[],deleted:[],documents:[{projectId:'pcb',documentId:'layout',coverage:'complete',coverageDetail:[],contentHash:'test',components:[{componentId:'cmp:layout:c',displayName:'J',kind:'connector',pins:source.map(p=>({pinId:p.ref.pinId,displayName:p.name}))}]}]}}],notes:[],schemes:[],resources:[],connections:[],layouts:[]};
const live=[...source,...left,...middle,...right],at='2026-02-18T00:00:00Z';
const one=(state:ProjectState,a:PlanPin,b:PlanPin,extra:Partial<RowEdit>={})=>pairRows(state,[a],[b],{kind:'number'},[{source:a.ref,target:b.ref,mode:'manual',...extra}]);
const opts=(batchId:string)=>({batchId,at});

test('W03 40 original numbers vs shuffled physical layout; range, reverse, explicit holes, manual/locked/deferred rows',()=>{
  const reordered=[...left].reverse();const num=pairRows(state,source,reordered,{kind:'number'});assert.equal(num.filter(r=>r.status==='ready').length,40);assert.deepEqual(num.map(r=>r.target?.number),source.map(p=>p.number));
  const edits:RowEdit[]=[{mode:'locked',source:source[0]!.ref,target:left[17]!.ref},{mode:'reserved',source:source[1]!.ref},{mode:'defer',source:source[2]!.ref}];
  const reverse=pairRows(state,source,reordered,{kind:'sequence',reverse:true,start:4,end:9,skip:['5']},edits);
  assert.equal(reverse[0]!.target?.number,'18');assert.equal(reverse[1]!.status,'reserved');assert.equal(reverse[2]!.status,'deferred');assert.deepEqual(reverse.slice(3,9).map(r=>r.target?.number),['37',undefined,'35','34','33','32']);assert.match(reverse[3]!.provenance,/sequence\/v1/);
  const holes=pairRows(state,source.slice(0,4),left.filter(p=>p.number!=='2'),{kind:'sequence'});assert.deepEqual(holes.map(r=>r.target?.number),['1',undefined,'3','4']);
  const labels=['A1','01','1'];const original=pairRows(state,source.slice(0,3).map((p,i)=>({...p,number:labels[i]!})),left.slice(0,3).map((p,i)=>({...p,number:labels[i]!})).reverse(),{kind:'number'});assert.deepEqual(original.map(r=>r.target?.number),labels);
});
test('W03 local row/column order, mirrors, rotations, missing coordinates and duplicates; observations do not rewrite numbering',()=>{
  for(const rotation of [0,90,180,270] as const){const turn=(rotation===90||rotation===270);const targets=left.map(p=>({...p,local:turn?{x:p.local!.y,y:p.local!.x}:p.local}));
    const rows=pairRows(state,source,targets,{kind:'geometry',basis:'pcb-local',rotation});assert.equal(rows.filter(r=>r.status==='ready').length,40);
    assert.equal(rows.find(r=>r.source===source[0])!.target!.number,({0:'1',90:'21',180:'40',270:'20'})[rotation]);}
  const mirror=pairRows(state,source,left,{kind:'geometry',basis:'pcb-local',mirrorX:true,mirrorY:true});assert.equal(mirror.find(r=>r.source===source[0])!.target!.number,'40');
  const column=pairRows(state,source,left,{kind:'geometry',basis:'pcb-local',axis:'y',start:2,end:2});assert.equal(column.find(r=>r.status==='ready')!.source.number,'21');
  assert(pairRows(state,source,left,{kind:'geometry'}).every(r=>r.status==='conflict'));
  for(const point of [null,left[1]!.local])assert(pairRows(state,source,left.map((p,i)=>i?p:{...p,local:point}),{kind:'geometry',basis:'pcb-local'}).every(r=>r.status==='conflict'));
});
test('W03 names require unique evidence, show alternative mapping; locked user resolves; reject bad template/unknown versions',()=>{
  const ss=source.slice(0,4),ts=left.slice(0,4).map((p,i)=>({...p,net:['RETURN','B','C','N1'][i]!,name:i===3?'OUTPUT':p.name}));
  const mismatch=pairRows(state,ss,ts,{kind:'number'});assert.equal(mismatch[0]!.status,'conflict');assert.match(mismatch[0]!.reason,/编号建议 1.*建议 4/);
  assert.equal(one(state,ss[0]!,ts[3]!)[0]!.status,'ready');
  const alias=pairRows(state,[{...ss[0]!,name:'OUT'}],ts,{kind:'function',aliases:[{from:'OUT',to:'OUTPUT',source:'checked drawing v2'}]});assert.equal(alias[0]!.target!.number,'4');assert.match(alias[0]!.provenance,/checked drawing v2/);
  assert.equal(pairRows(state,[{...ss[0]!,net:'GND'}],ts.map(p=>({...p,net:'GND'})),{kind:'net'})[0]!.status,'conflict');
  const template={version:1 as const,name:'original',pairs:[['1','3'],['2','2']] as const,conditions:{model:'demo',footprint:'dual-row',face:'PCB top'},verified:true,skip:['3','4']};
  const mapped=pairRows(state,ss,ts,{kind:'template',template});assert.deepEqual(mapped.map(r=>r.target?.number),['3','2',undefined,undefined]);assert.equal(mapped[2]!.status,'skipped');
  for(const change of [{version:9},{verified:false},{pairs:[['1','90']]},{pairs:[['1','1'],['2','1']]}])assert(pairRows(state,ss,ts,{kind:'template',template:{...template,...change} as typeof template}).every(r=>r.status==='conflict'));
});
test('W03 observed conditions and inventory trump attestation; coordinate dust and ordinal gaps are not mappings',()=>{
  const s=source.slice(0,4),t=left.slice(0,4);
  const template={version:1 as const,name:'verified layout',pairs:[['1','1']] as const,conditions:{model:'part A',footprint:'4 pads',face:'PCB top'},verified:true,sourceNumbers:['1','2','3','4'],targetNumbers:['1','2','3','4']};
  assert.equal(pairRows(state,s,t,{kind:'template',template,observedConditions:{model:'part B'}})[0]!.status,'conflict');
  assert.equal(pairRows(state,s,t.slice(0,3),{kind:'template',template})[0]!.status,'conflict');
  const attested=pairRows(state,s,t,{kind:'template',template});assert.equal(attested[0]!.status,'ready');assert.match(attested[0]!.provenance,/用户核验/);assert.equal(state.connections.length,0);
  const leadHole=pairRows(state,s,t.slice(1),{kind:'sequence'});assert.deepEqual(leadHole.map(r=>r.target?.number),[undefined,'2','3','4']);
  const tailHole=pairRows(state,s,t.slice(0,3),{kind:'sequence',reverse:true});assert.deepEqual(tailHole.map(r=>r.target?.number),[undefined,'3','2','1']);
  const mixed=s.map((p,i)=>({...p,number:['A1','A3','B1','B3'][i]!}));assert(pairRows(state,mixed,t,{kind:'sequence'}).every(r=>r.status==='conflict'));
  const noisy=left.map((p,i)=>({...p,local:{x:p.local!.x+Math.sin(i)*1e-7,y:p.local!.y+Math.cos(i)*1e-7}}));assert(pairRows(state,source,noisy,{kind:'geometry',basis:'pcb-local'}).every(r=>r.target?.number===r.source.number));
  assert.throws(()=>prepareWires({...state,revision:1},attested,live,opts('stale-base')),/工程修订/);
});
test('W04 direct then batch: reversed duplicate refused, edited candidate retains ID, partial adoption and undo restore both records and occupancy',()=>{
  const h=new DomainCoordinator(state);const add=prepareWires(h.read(),one(state,source[0]!,left[0]!),live,opts('single'));h.execute(add.command);
  const before=h.read(),id=before.connections[0]!.connectionId;
  assert.equal(one(before,left[0]!,source[0]!)[0]!.status,'conflict');assert.match(one(before,source[0]!,middle[0]!)[0]!.reason,/single\/1/);
  const edit=one(before,source[0]!,middle[3]!,{mode:'replace',replaces:[id]});const other=one(before,source[1]!,middle[1]!);
  const batch=prepareWires(before,[...edit,...other],live,opts('batch'));const preview=h.preview(batch.command);assert.deepEqual(h.read(),before);const after=h.applyPreview(before.revision,preview.token);
  assert.equal(after.connections.length,2);assert.equal(after.connections.find(c=>c.connectionId===id)!.endpoints[1]!.instanceId,'middle');
  h.undo(after.revision);assert.deepEqual(h.read().connections,before.connections);assert.equal(one(h.read(),source[1]!,middle[1]!)[0]!.status,'ready');
});
test('W06 20 → 8/6/6 organization has 20 independent pairs; explicit same-pin branch needs parent and evidence and stays planning-only',()=>{
  const h=new DomainCoordinator(state);
  for(const [part,start,end,targets] of [['group-a',0,8,left],['group-b',8,14,middle],['group-c',14,20,right]] as const){const cur=h.read(),rows=pairRows(cur,source.slice(start,end),targets,{kind:'number'});h.execute(prepareWires(cur,rows,live,{...opts(part),bundle:'Harness',branch:['Trunk',part]}).command);}
  const before=h.read();assert.equal(before.connections.length,20);assert(before.connections.every(c=>!c.planning?.splice));
  const emptyBranch=one(before,source[0]!,right[23]!,{mode:'branch',evidence:' '});assert.equal(emptyBranch[0]!.status,'conflict');
  const noParent=one(before,source[39]!,right[23]!,{mode:'branch',evidence:'drawing A'});assert.equal(noParent[0]!.status,'conflict');
  const branch=one(before,source[0]!,right[23]!,{mode:'branch',evidence:'planning diagram branch X'});const saved=h.execute(prepareWires(before,branch,live,opts('split')).command);
  assert(saved.connections.at(-1)!.planning!.splice);assert.equal(effectiveConnections(saved,'planning').length,0);
  assert.throws(()=>h.execute(planningConfirmation(saved,['split/1'],'author',at)),/splice parent/);
  const confirmed=h.execute(planningConfirmation(saved,['split/1','group-a/1'],'author',at));assert.equal(effectiveConnections(confirmed,'planning').length,2);assert.equal(effectiveConnections(confirmed,'device').length,0);
  assert.deepEqual(h.undo(confirmed.revision).connections,saved.connections);assert.deepEqual(h.undo(h.revision).connections,before.connections);
});
test('One-bound draft reserves its real source only; explicit completion retains ID and provenance, undo restores draft',()=>{
  const h=new DomainCoordinator(state),a=source[0]!,b=left[1]!;
  assert.throws(()=>prepareDraft(state,a,live.filter(p=>p!==a),opts('draft')),/失效/);
  const cmd=prepareDraft(state,a,live,{...opts('draft'),bundle:'reserved loom'});const token=h.preview(cmd);h.cancelPreview(token.token);assert.equal(h.read().connections.length,0);
  const saved=h.execute(cmd),d=saved.connections[0]!;assert.equal(d.state,'draft');assert.equal(d.endpoints[1],null);assert.deepEqual(d.evidence,[]);assert.equal(d.confirmation,null);assert.deepEqual(effectiveConnections(saved,'planning'),[]);
  assert.throws(()=>prepareDraft(saved,a,live,opts('another')),/占用/);assert.throws(()=>prepareDraft(saved,b,live,opts('draft')),/重复/);assert.throws(()=>planningConfirmation(saved,[d.connectionId],'test',at));
  assert.equal(one(saved,a,b)[0]!.status,'conflict');assert.equal(one(saved,a,b,{mode:'branch',evidence:'not a parent'})[0]!.status,'conflict');
  const complete={mode:'replace' as const,replaces:[d.connectionId]};assert.equal(one(saved,b,a,complete)[0]!.status,'conflict');assert.equal(one(saved,{...a,ref:{...a.ref,generation:'replacement'}},b,complete)[0]!.status,'conflict');
  const rows=one(saved,a,b,complete);assert.equal(rows[0]!.status,'ready');const filled=h.execute(prepareWires(saved,rows,live,opts('complete')).command),candidate=filled.connections[0]!;
  assert.equal(candidate.connectionId,d.connectionId);assert.equal(candidate.state,'candidate');assert.deepEqual(candidate.planning?.draftOrigin,d.planning?.draftOrigin);assert.equal(candidate.planning?.bundle,d.planning?.bundle);assert.match(candidate.planning!.rule,/manual-draft/);assert.deepEqual(candidate.evidence.map(e=>e.kind),['planning']);assert(!effectiveConnections(filled,'device').length);
  assert.deepEqual(h.undo(filled.revision).connections,saved.connections);
});
test('W07 stale generation/revision/object rejects entire plan; domain and copy mount revisions are kept distinct',()=>{
  const rows=pairRows(state,source.slice(0,2),left,{kind:'number'});
  for(const field of ['instanceId','projectId','documentId','componentId','objectId','pinId','generation','revision'] as const){const changed=live.map(p=>p===left[1]?{...p,ref:{...p.ref,[field]:'changed'}}:p);assert.throws(()=>prepareWires(state,rows,changed,opts('stale')),/引用已过期/);}
  const h=new DomainCoordinator(state);const cmd=prepareWires(state,rows,live,opts('good')).command;const preview=h.preview(cmd);assert.equal(h.read().connections.length,0);h.cancelPreview(preview.token);assert.throws(()=>h.applyPreview(0,preview.token));const saved=h.execute(cmd);assert.equal(saved.connections[1]!.evidence[0]!.endpoints[1].revision,'shared-domain');assert.throws(()=>h.execute(cmd));
});
