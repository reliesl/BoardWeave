import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPoint, unprojectPoint } from '../src/relationCanvas.ts';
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
