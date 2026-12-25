import assert from 'node:assert/strict';
import test from 'node:test';
import { WirePanel, readSessionTemplate } from '../src/wirePanel.ts';
import { DomainCoordinator, type ProjectState } from '../src/docIndex.ts';
import { PinPreviewGate, type PlanPin, type WorkspacePort } from '../src/workspacePort.ts';

// Minimal event host for delegated native-control handlers. No test-only API on the panel.
// The browser acceptance suite separately exercises layout, focus and actual form controls.
class EventHost {
  innerHTML='';ownerDocument={activeElement:null};classList={add(){}};
  handlers=new Map<string,(e:{target:object})=>void>();
  addEventListener(name:string,fn:(e:{target:object})=>void){this.handlers.set(name,fn);}
  contains(){return true;} querySelectorAll(){return [];}
  send(kind:string,wire:string,props:Record<string,unknown>={},data:Record<string,string>={}){
    const node={tagName:kind==='click'?'BUTTON':'INPUT',type:'text',dataset:{wire,...data},closest(){return this;},...props};
    this.handlers.get(kind)!({target:node});
  }
}
function setup(){
  const pins:PlanPin[]=['left','right','third'].flatMap(instanceId=>['1','2'].map((n,i)=>({ref:{instanceId,componentId:'plug',projectId:'input',documentId:'layout',pinId:'pad-'+n,objectId:'obj-'+n,revision:'v1',generation:'load1'},label:instanceId,designator:'J',number:n,name:'signal '+n,net:'N'+n,available:true,local:{x:i,y:0}})));
  const snap={revision:'v1',projectorVersion:'synthetic',documents:[{projectId:'input',documentId:'layout',contentHash:'sample',coverage:'complete' as const,coverageDetail:[],components:[{componentId:'plug',displayName:'J',kind:'connector' as const,pins:[1,2].map(i=>({pinId:'pad-'+i,displayName:'signal '+i}))}]}],nets:[],deleted:[],ambiguous:[]};
  const p:ProjectState={projectId:'test-assembly',deviceId:'test-device',designs:[{designId:'board',displayName:'Board',currentSnapshot:snap,historySnapshots:[]}],instances:['left','right','third'].map(instanceId=>({instanceId,designId:'board',displayName:instanceId})),revision:0,layouts:[],notes:[],resources:[],schemes:[],connections:[]};
  const domain=new DomainCoordinator(p),root=new EventHost(),panel=new WirePanel(root as unknown as HTMLElement);
  let current:PlanPin|null=null;let writes=0,devicePreviews=0;const resolve:WorkspacePort['resolve']=r=>pins.find(p=>Object.entries(r).every(([k,v])=>p.ref[k as keyof typeof r]===v))??null;
  const gate=new PinPreviewGate(()=>domain,r=>!!resolve(r));
  const port:WorkspacePort={project:()=>domain.read(),current:()=>current,pins:()=>pins,resolve,previewDevice:(c,r)=>{devicePreviews++;assert.equal(r.length,2);return gate.preview(c,r);},preview:(c,r)=>{assert(!c.operations.some(op=>/deviceEvidence/i.test(op.type)),'independent evidence cannot use planning gate');for(const op of c.operations)if(op.type==='removeConnection'){for(const e of domain.read().connections.find(x=>x.connectionId===op.connectionId)!.endpoints){if(!e)continue;assert(r.some(pin=>Object.entries(e).every(([k,v])=>pin[k as keyof typeof pin]===v)),'replacement must guard old and new live endpoints');}}return gate.preview(c,r);},apply:id=>{gate.apply(id);writes++;panel.update(port);},undo:()=>{domain.undo(domain.revision);panel.update(port);},cancel:id=>gate.cancel(id),previewLines(){panel.update(port);},showEndpoint:r=>{current=resolve(r);panel.update(port);},traceDisplay:()=>[],documents:()=>[],openDocument(){},closeDocument(){}};
  panel.update(port);const click=(k:string,id?:string)=>root.send('click',k,{},id?{id}:{});
  const select=(i:number)=>{current=pins[i];panel.update(port);};const change=(k:string,v:string,i?:number,checked=false)=>root.send('change',k,{value:v,checked},i===undefined?{}:{index:String(i)});
  const text=(k:string,value:string)=>{root.send('input',k,{value});change(k,value);};
  const component=(i:number)=>{const r=pins[i].ref;return JSON.stringify([r.instanceId,r.projectId,r.documentId,r.componentId]);};
  function pair(a:number,b:number){select(a);click('from');select(b);click('to');click('preview');}
  return {pins,panel,root,domain,port,click,select,change,text,component,pair,writes:()=>writes,devicePreviews:()=>devicePreviews};
}
test('single panel: pin selection, cancel, candidate edit and separate planning confirmation use the same guarded store',()=>{
  const u=setup();u.select(0);assert.equal(u.domain.revision,0);u.pair(0,2);assert.match(u.root.innerHTML,/data-action="save"/);assert.equal(u.domain.read().connections.length,0);
  u.click('cancel');assert.doesNotMatch(u.root.innerHTML,/data-wire="preview-summary"/);assert.equal(u.writes(),0);
  u.click('preview');u.click('apply');const first=u.domain.read().connections[0];assert(first);assert.equal(first.state,'candidate');assert.equal(first.confirmation,null);assert.equal(u.domain.revision,1);
  u.click('edit-wire',first.connectionId);u.select(3);u.click('to');u.click('preview');u.click('apply');assert.equal(u.domain.read().connections.length,1);assert.equal(u.domain.read().connections[0].connectionId,first.connectionId);assert.equal(u.domain.read().connections[0].endpoints[1]?.pinId,'pad-2');
  u.click('confirm');assert.match(u.root.innerHTML,/data-action="confirm"/);assert.equal(u.domain.read().connections[0].state,'candidate');u.click('apply');assert.match(u.root.innerHTML,/data-device-effective="false" data-planning-effective="true"/);assert.equal(u.domain.read().connections[0].state,'confirmed');u.click('apply');assert.equal(u.writes(),3);
  u.click('undo');assert.equal(u.domain.read().connections[0].state,'candidate');u.click('undo');assert.deepEqual(u.domain.read().connections,[first]);u.click('undo');assert.deepEqual(u.domain.read().connections,[]);
});
test('preview refuses a replaced live projection, missing endpoints, a self-wire and a reverse duplicate',()=>{
  const u=setup();u.pair(0,0);assert.match(u.root.innerHTML,/不能连接同一端点/);u.pair(0,2);u.pins[2]={...u.pins[2],ref:{...u.pins[2].ref,generation:'load2'}};u.panel.update(u.port);assert.match(u.root.innerHTML,/预览已过期/);u.click('apply');assert.equal(u.domain.revision,0);
  u.pair(0,2);u.click('apply');u.click('new');u.pair(2,0);assert.match(u.root.innerHTML,/已有相同端点对/);assert.equal(u.domain.read().connections.length,1);
  u.panel.update(null);assert.match(u.root.innerHTML,/请先在关系画布载入/);
});
test('bulk adoption stays separate from confirmation of a chosen subset',()=>{
  const u=setup();u.click('batch');u.change('source-component',u.component(0));u.change('target-component',u.component(2));
  u.click('select-ready');u.click('batch-preview');u.click('apply');const wires=u.domain.read().connections;assert.equal(wires.length,2);assert(wires.every(c=>c.state==='candidate'));
  u.root.send('change','confirm-check',{checked:true},{id:wires[1].connectionId});u.click('confirm-selected');assert.match(u.root.innerHTML,/data-action="confirm"/);
  u.click('apply');assert.deepEqual(u.domain.read().connections.map(c=>c.state),['candidate','confirmed']);u.click('undo');assert.deepEqual(u.domain.read().connections,wires);
});
test('target switch retains locked/skipped edits; subset commits and explicit fanout undo restore one shared list',()=>{
  const u=setup(),{click,change,text}=u;click('batch');change('source-component',u.component(0));change('target-component',u.component(2));change('row-mode','locked',0);change('row-mode','skip',1);change('row-check','',0,true);text('bundle','装配线束');text('branch','主线 / 输出');click('compare');assert.match(u.root.innerHTML,/对比 · 网络名称/);
  change('target-component',u.component(4));assert.doesNotMatch(u.root.innerHTML,/value="locked" selected/);change('target-component',u.component(2));assert.match(u.root.innerHTML,/value="locked" selected/);assert.match(u.root.innerHTML,/data-status="skipped"/);
  click('batch-preview');assert.match(u.root.innerHTML,/data-action="batch"/);click('apply');const rootWire=u.domain.read().connections[0];assert.equal(rootWire.planning?.bundle,'装配线束');assert.deepEqual(rootWire.planning?.branch,['主线','输出']);assert.equal(u.domain.read().connections.length,1);
  change('target-component',u.component(4));assert.match(u.root.innerHTML,/已占用/);change('row-mode','branch',0);assert.match(u.root.innerHTML,/分线需要明确依据/);text('splice-basis','按装配草图人工复核');change('row-check','',0,true);click('batch-preview');click('apply');assert.equal(u.domain.read().connections.length,2);assert.equal(u.domain.read().connections[1].planning?.splice?.source,'按装配草图人工复核');click('undo');assert.deepEqual(u.domain.read().connections,[rootWire]);
});

test('saving an explicitly previewed one-bound draft has no effective edges; binding keeps its ID and undo restores the draft',()=>{
  const u=setup();u.select(0);u.click('from');assert.equal(u.domain.revision,0);u.click('draft-preview');assert.match(u.root.innerHTML,/data-action="draft"/);assert.equal(u.domain.read().connections.length,0);u.click('cancel');assert.equal(u.domain.revision,0);
  u.click('draft-preview');u.click('apply');const draft=u.domain.read().connections[0];assert.equal(draft.state,'draft');assert.equal(draft.endpoints[1],null);assert.equal(draft.confirmation,null);assert.match(u.root.innerHTML,/data-device-effective="false" data-planning-effective="false"/);
  u.click('new');u.click('edit-wire',draft.connectionId);assert.match(u.root.innerHTML,/待绑定 · 不形成路径/);assert.match(u.root.innerHTML,/data-wire="confirm" disabled/);u.click('confirm');assert.doesNotMatch(u.root.innerHTML,/data-action="confirm"/);
  u.select(2);u.click('to');u.click('preview');u.click('apply');assert.equal(u.domain.read().connections.length,1);const bound=u.domain.read().connections[0];assert.equal(bound.connectionId,draft.connectionId);assert.deepEqual(bound.endpoints[0],draft.endpoints[0]);assert.equal(bound.state,'candidate');assert.equal(bound.confirmation,null);
  u.click('undo');assert.deepEqual(u.domain.read().connections,[draft]);
});
test('versioned map text round-trip preserves applicability and inventory; loading requires explicit re-attestation',()=>{
  const u=setup();u.click('batch');u.change('source-component',u.component(0));u.change('target-component',u.component(2));u.change('rule','template');
  for(const [k,v] of Object.entries({templateName:'排针测试',template:'1=2',model:'socket',footprint:'two pins',face:'焊接面',skip:'2'}))u.text(k,v);
  u.change('verified','',undefined,true);u.click('template-export');const raw=u.root.innerHTML.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)![1].replaceAll('&quot;','"');const recipe=readSessionTemplate(raw);assert.deepEqual(recipe.pairs,[['1','2']]);assert.deepEqual(recipe.sourceNumbers,['1','2']);assert.deepEqual(recipe.skip,['2']);
  u.text('template-json',raw);u.click('template-load');assert.match(u.root.innerHTML,/适用条件或针脚集合未核验/);assert.equal(u.domain.revision,0);u.change('verified','',undefined,true);assert.match(u.root.innerHTML,/data-status="ready"/);
  const unknown={...JSON.parse(raw),version:2};assert.throws(()=>readSessionTemplate(JSON.stringify(unknown)),/版本/);assert.throws(()=>readSessionTemplate(JSON.stringify({...JSON.parse(raw),pairs:[['1','2'],['2','2']]})),/重复/);
});

function proofInput(u:ReturnType<typeof setup>,link:string,kind:string){
  u.change('proof-link',link);u.change('proof-kind',kind);u.text('proof-device','合成台架甲');u.text('proof-citation','自编测试核查单');u.text('proof-record','合成样例第 4 项');u.text('proof-observer','合成记录人');u.text('proof-time','2025-12-01T10:00:00.000Z');
}
test('standalone user evidence has separate record and review previews, cancellation and authoritative undo',()=>{
  const u=setup();u.select(0);u.click('from');u.select(2);u.click('to');assert.equal(u.domain.revision,0);
  proofInput(u,'@current','physical');u.click('proof-preview');assert.match(u.root.innerHTML,/data-wire="proof-review" data-action="record"/);assert.equal(u.domain.read().connections.length,0);
  u.click('apply');assert.equal(u.writes(),0);u.click('proof-cancel');assert.equal(u.domain.revision,0);
  u.click('proof-preview');u.click('proof-apply');const c=u.domain.read().connections[0];assert(c);assert.equal(c.confirmation,null);assert.equal(c.evidence.length,1);assert.equal(c.evidence[0].kind,'physical');assert.equal(c.evidence[0].attestation?.citation,'自编测试核查单');assert.match(u.root.innerHTML,/data-device-effective="false"/);
  u.change('proof-receipt',c.evidence[0].evidenceId);u.text('proof-reviewer','合成复核员');u.text('proof-reviewed-at',new Date().toISOString());u.click('proof-review-preview');assert.match(u.root.innerHTML,/data-wire="proof-review" data-action="review"/);u.click('proof-apply');assert.equal(u.writes(),1);u.click('proof-cancel');assert.equal(u.domain.read().connections[0].confirmation,null);
  u.click('proof-review-preview');u.click('proof-review-apply');assert.equal(u.devicePreviews(),4);assert.match(u.root.innerHTML,/data-device-effective="true"/);u.click('undo');assert.deepEqual(u.domain.read().connections,[c]);u.click('undo');assert.deepEqual(u.domain.read().connections,[]);
});
test('independent evidence appends to a confirmed planning record without replacing its original proof; stale preview cannot register',()=>{
  const u=setup();u.pair(0,2);u.click('apply');u.click('confirm');u.click('apply');const prior=u.domain.read().connections[0];assert.equal(prior.state,'confirmed');
  proofInput(u,prior.connectionId,'documented');u.click('proof-preview');assert.match(u.root.innerHTML,/data-action="record"/);const current=u.pins[2];u.pins[2]={...current,ref:{...current.ref,generation:'reloaded'}};u.panel.update(u.port);u.click('proof-apply');assert.deepEqual(u.domain.read().connections,[prior]);
  u.click('proof-preview');u.click('proof-apply');const changed=u.domain.read().connections[0];assert.equal(changed.connectionId,prior.connectionId);assert.equal(u.domain.read().connections.length,1);assert.deepEqual(changed.evidence[0],prior.evidence[0]);assert.deepEqual(changed.confirmation,prior.confirmation);assert.equal(changed.evidence[1].kind,'documented');assert.match(u.root.innerHTML,/data-device-effective="false" data-planning-effective="true"/);
});
