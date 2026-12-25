import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPoint, unprojectPoint, RelationCanvas, type PinRef } from '../src/relationCanvas.ts';
import { prepareBoardIntake } from '../src/docIndex.ts';
import { Studio } from '../src/studio.ts';
import { zipSync } from 'fflate';
import type { EextViewer } from '../src/docIndex.ts';

const bounds={minX:-7,minY:2,maxX:25,maxY:42};const pose={x:30,y:-15,scale:2,flipped:false},cam={x:240,y:120,scale:3};
test('known asymmetric points share one forward/inverse transform and mirror about the instance centre',()=>{
  for(const p of [{x:9,y:22},{x:-3,y:5},{x:11,y:18}])for(const flipped of [false,true]){
    const u={...pose,flipped};const pixel=projectPoint(p,bounds,u,cam);
    assert.deepEqual(pixel,{x:330+(p.x-9)*(flipped?-6:6),y:75+(p.y-22)*6});
    assert.deepEqual(unprojectPoint(pixel,bounds,u,cam),p);
  }
});
test('camera pan is in CSS pixels; restoring scale does not change the board anchor or face',()=>{
  const center={x:9,y:22},shift={...cam,x:cam.x+21,y:cam.y-7};
  const restored={...pose,flipped:true,scale:1};assert.deepEqual(projectPoint(center,bounds,restored,cam),projectPoint(center,bounds,pose,cam));
  const p=projectPoint(center,bounds,pose,cam),q=projectPoint(center,bounds,pose,shift);assert.deepEqual({x:q.x-p.x,y:q.y-p.y},{x:21,y:-7});
});
const record=(type:string,data:object,id?:string)=>JSON.stringify({type,id})+'||'+JSON.stringify(data)+'|\n';
const head=(docType:string,uuid:string,meta:object)=>record('DOCHEAD',{docType,uuid,editVersion:'4.1.126'})+record('META',meta);
const file=()=>new File([zipSync({'project2.json':new TextEncoder().encode('{"editorVersion":"4.1.126"}'),'example.epru':new TextEncoder().encode(head('BOARD','design',{title:'Board'})+head('PCB','layout',{board:'design',title:'PCB'})+record('COMPONENT',{x:10,y:20,layerId:1},'r')+record('ATTR',{key:'Designator',value:'K1',parentId:'r'},'a'))}) as Uint8Array<ArrayBuffer>],'example.epro2');
test('explicit document/instance ownership, distinct copies and stale source refusal',async()=>{
  const viewer=()=>({destroy(){},clearSelection(){}} as unknown as EextViewer);
  const studio=new Studio({} as HTMLElement,viewer);await studio.openArchive(file());const key=studio.view().sourceKey!;assert(key);
  const a=studio.relationBoard(key,'design','layout','original'),b=studio.relationBoard(key,'design','layout','copy');assert.notEqual(a.instanceId,b.instanceId);assert.notEqual(a.snapshot.snapshotRevision,b.snapshot.snapshotRevision);assert.equal(a.documents[0]!.sha256,b.documents[0]!.sha256);
  assert.throws(()=>studio.relationBoard(key,'design','wrong','third'));await studio.openArchive(file());assert.throws(()=>studio.relationBoard(key,'design','layout','old'));
});

async function pinBoard(){
  const pcb=head('BOARD','synthetic-design',{title:'Demo'})+head('PCB','synthetic-layout',{board:'synthetic-design'})+record('CANVAS',{originX:0,originY:0,unit:'mm'},'c')+record('COMPONENT',{x:40,y:30,layerId:1,angle:0},'device')+record('ATTR',{parentId:'device',key:'Designator',value:'J3'},'label')+record('ATTR',{parentId:'device',key:'Footprint',value:'demo-pkg'},'fp')+['west','east','unmapped'].map((id,i)=>record('PAD_NET',{padNet:i?'OUTPUT':'INPUT'},JSON.stringify(['PAD_NET','device','7',id]))).join('')+head('FOOTPRINT','demo-pkg',{})+['west','east'].map((id,i)=>record('PAD',{centerX:i?21:3,centerY:i?12:7,num:'7',layerId:1,padAngle:0,defaultPad:{padType:'ELLIPSE',width:4,height:4}},id)).join('');
  const bytes=(text:string)=>new TextEncoder().encode(text);const archive=new File([Uint8Array.from(zipSync({'project2.json':bytes('{"editorVersion":"4.1.126"}'),'demo.epru':bytes(pcb)}))],'demo.epro2');const input=await prepareBoardIntake(archive);assert(input.ok);const built=input.build([{boardRef:'synthetic-design',instanceId:'alpha'}]);assert(built.ok);return built.boards[0]!;
}
test('canvas and table bind exact pin identity; stale, missing and forged references cannot locate',async(t)=>{
  const board=await pinBoard(),doc='synthetic-layout';
  const restore=(key:string,value:unknown)=>{const prior=Object.getOwnPropertyDescriptor(globalThis,key);Object.defineProperty(globalThis,key,{configurable:true,value});t.after(()=>{if(prior)Object.defineProperty(globalThis,key,prior);else Reflect.deleteProperty(globalThis,key);});};restore('document',{createElement:()=>({style:{},dataset:{},remove(){}})});restore('ResizeObserver',class {observe(){} disconnect(){}});
  const el=Object.assign(new EventTarget(),{style:{},clientWidth:800,clientHeight:600,clientLeft:0,clientTop:0,getBoundingClientRect:()=>({left:0,top:0}),focus(){},append(){},setPointerCapture(){},hasPointerCapture:()=>false});const canvas=new RelationCanvas(el as unknown as HTMLElement,()=>{});t.after(()=>canvas.destroy());canvas.add(board,doc,'Demo');const click=(p:{x:number;y:number})=>{for(const k of ['pointerdown','pointerup'])el.dispatchEvent(Object.assign(new Event(k,{cancelable:true}),{pointerId:1,isPrimary:true,button:0,clientX:p.x,clientY:p.y}));};
  const a=canvas.screenAnchor('alpha','device','west');assert(a);canvas.setPickMode('pin');const start=canvas.view().camera;click(a);const v=canvas.view();assert.equal(v.pin?.pinId,'west');assert.deepEqual(v.camera,start);const eastRow=v.pinRows.find(r=>r.ref.pinId==='east')!,missing=v.pinRows.find(r=>r.ref.pinId==='unmapped')!;assert(eastRow.available&&!missing.available);assert.equal(eastRow.number,'7');assert.equal(eastRow.ref.projectId,board.snapshot.projectId);const ref:PinRef={...eastRow.ref};canvas.selectPin(ref);assert.deepEqual(canvas.view().pin,ref);assert.deepEqual(canvas.view().camera,start);canvas.locatePin();const center=canvas.screenAnchor('alpha','device','east');assert(center);assert(Math.abs(center.x-400)<1e-7&&Math.abs(center.y-300)<1e-7);
  for(const key of ['projectId','documentId','instanceId','componentId','objectId','pinId','revision','generation'] as const){canvas.showPins(ref.componentId);canvas.selectPin(ref);assert.deepEqual(canvas.view().pin,ref);canvas.selectPin({...ref,[key]:'not-in-synthetic-source'});assert.equal(canvas.view().pin,null);assert.equal(canvas.view().canLocatePin,false);}
  canvas.showPins(ref.componentId);canvas.selectPin(missing.ref);assert.equal(canvas.view().pin,null);const last=canvas.view().camera;canvas.locatePin();assert.deepEqual(canvas.view().camera,last);canvas.removeActive();canvas.add(board,doc,'Replacement');canvas.showPins(ref.componentId);canvas.selectPin(ref);assert.equal(canvas.view().pin,null);canvas.setPickMode('component');assert(!canvas.view().pinMode);
});
