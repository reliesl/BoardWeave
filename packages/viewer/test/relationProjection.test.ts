// SPDX-License-Identifier: Apache-2.0
// These tests check scene geometry and ownership, not actual canvas pixels.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRelationSurface } from '../src/relationProjection';
const record=(type:string,id:unknown,data:object)=>JSON.stringify({type,id})+'||'+JSON.stringify(data)+'|\n';
const coords=[[2,3],[17,5],[4,21]], unit=.0254;
function fixture(extra='',version='4.1.126',display='mm'){
  const docs=record('DOCHEAD','',{docType:'PCB',uuid:'board',editVersion:version})+record('CANVAS','c',{originX:5,originY:9,unit:display})+
    record('COMPONENT','comp',{x:105,y:69,angle:90,layerId:2})+record('ATTR','f',{parentId:'comp',key:'Footprint',value:'package'})+record('ATTR','d',{parentId:'comp',key:'Designator',value:'K1'})+
    coords.map((_,i)=>record('PAD_NET',['PAD_NET','comp',String(i),'pad'+i],{padNet:''})).join('')+extra+
    record('DOCHEAD','',{docType:'FOOTPRINT',uuid:'package'})+record('CANVAS','c',{originX:1,originY:2})+coords.map(([x,y],i)=>record('PAD','pad'+i,{centerX:x,centerY:y,layerId:1,num:String(i),padAngle:35,padOffsetX:1,padOffsetY:2,defaultPad:{padType:'ELLIPSE',width:3,height:3},hole:{width:1,height:1,holeType:'ROUND'}})).join('');
  return {instanceId:'a',documentId:'board',revision:'r',generation:'g',files:new Map([['test.epcb2',new TextEncoder().encode(docs)]])};
}
const close=(x:number,y:number)=>assert(Math.abs(x-y)<1e-8,`${x} != ${y}`);
const host={} as HTMLElement;
test('projected copper anchors use the PCB and footprint origins, bottom placement and not drill offsets',()=>{
  const s=createRelationSurface(host),p=s.mount(fixture()),second=s.mount({...fixture('',undefined,'mil'),instanceId:'b'});
  for(const [i,[x,y]] of coords.entries()){const a=p.anchor('comp','pad'+i);assert(a);close(a.x,(100+(y-2))*unit);close(a.y,(-60-(x-1))*unit);assert.deepEqual(p.candidates(a.x,a.y),[{objectId:'comp',designator:'K1'}]);assert.deepEqual(second.anchor('comp','pad'+i),a);}
  assert.deepEqual(p.candidates(-1000,0),[]);assert.equal(p.anchor('comp','missing'),null);assert(p.highlight('comp'));p.release();assert.equal(p.highlight(null),false);assert.equal(p.anchor('comp','pad0'),null);assert.throws(()=>p.setPose({x:0,y:0,scale:1,flipped:false}));assert(second.anchor('comp','pad0'));s.destroy();assert.equal(second.anchor('comp','pad0'),null);
});
test('rejects unknown unit contract, wrong document and repeated document identity',()=>{
  const s=createRelationSurface(host),live=s.mount(fixture());for(const bad of [fixture('','99'),{...fixture(),documentId:'other'},fixture(record('DOCHEAD','',{docType:'PCB',uuid:'board'}))])assert.throws(()=>s.mount(bad));assert(live.anchor('comp','pad1'));const fresh=s.mount({...fixture(),generation:'g2'});assert.equal(live.anchor('comp','pad1'),null);assert(fresh.anchor('comp','pad1'));s.destroy();
});
test('hidden or ambiguous sources do not grant a pick',()=>{
  const s=createRelationSurface(host);for(const extra of [record('LAYER',['LAYER',12],{show:false}),record('ATTR','e',{parentId:'comp',key:'Designator',value:'OTHER'}),record('PAD_NET',['PAD_NET','comp','0','pad0'],{})]){const p=s.mount(fixture(extra));assert.equal(p.anchor('comp','pad0'),null);assert.deepEqual(p.candidates(99*unit,-59*unit),[]);}s.destroy();
});
test('coincident copper with different owners returns all candidates',()=>{
  const extra=record('COMPONENT','other',{x:105,y:69,angle:90,layerId:2})+record('ATTR','f2',{parentId:'other',key:'Footprint',value:'package'})+record('ATTR','d2',{parentId:'other',key:'Designator',value:'K2'})+coords.map((_,i)=>record('PAD_NET',['PAD_NET','other',String(i),'pad'+i],{})).join('');const s=createRelationSurface(host),p=s.mount(fixture(extra)),a=p.anchor('comp','pad0');assert(a);assert.deepEqual(p.candidates(a.x,a.y).map(h=>h.objectId).sort(),['comp','other']);s.destroy();
});
