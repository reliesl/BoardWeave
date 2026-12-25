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

// Equal display numbers do not collapse two independent source records.
type PadSpec = {id:string;x:number;y:number;bound?:boolean};
function pinGeometry(pads:PadSpec[],extra=''){
  const src=fixture(), ids=[...new Set(pads.filter(p=>p.bound!==false).map(p=>p.id))];
  const text=record('DOCHEAD','',{docType:'PCB',uuid:'board',editVersion:'4.1.126'})+record('CANVAS','c',{originX:0,originY:0})+record('COMPONENT','part',{x:40,y:30,layerId:1,angle:0})+record('ATTR','fp',{parentId:'part',key:'Footprint',value:'pkg'})+record('ATTR','tag',{parentId:'part',key:'Designator',value:'J3'})+ids.map(id=>record('PAD_NET',['PAD_NET','part','7',id],{padNet:'SIG'})).join('')+extra+record('DOCHEAD','',{docType:'FOOTPRINT',uuid:'pkg'})+pads.map(p=>record('PAD',p.id,{centerX:p.x,centerY:p.y,layerId:1,num:'7',defaultPad:{padType:'ELLIPSE',width:4,height:4}})).join('');return {...src,files:new Map([['test.epcb2',new TextEncoder().encode(text)]])};
}
const west={id:'west',x:7,y:3},east={id:'east',x:23,y:-11};const choice=(padId:string)=>({objectId:'part',designator:'J3',padId});
test('duplicate display numbers use distinct source pads across flips and handle replacement',()=>{
 const s=createRelationSurface(host),src=pinGeometry([west,east]);try{const p=s.mount(src),copy=s.mount({...src,instanceId:'copy'});copy.setPose({x:13,y:-2,scale:1.5,flipped:true});const a=p.anchor('part','west'),b=p.anchor('part','east');assert(a&&b);assert.notDeepEqual(a,b);
 const points: [string,{x:number;y:number}][]=[['west',a],['east',b]];
 for(const handle of [p,copy])for(const [id,pt] of points){assert.deepEqual(handle.anchor('part',id),pt);assert.deepEqual(handle.padCandidates(pt.x,pt.y),[choice(id)]);assert(handle.highlightPad('part',id));}
 assert.equal(p.highlightPad('part','7'),false);const fresh=s.mount({...src,generation:'replacement'});assert.deepEqual(p.padCandidates(a.x,a.y),[]);assert.equal(p.highlightPad('part','west'),false);assert.deepEqual(fresh.padCandidates(a.x,a.y),[choice('west')]);copy.release();assert.equal(copy.highlightPad('part','east'),false);
 }finally{s.destroy();}});
test('coincident pads on one owner produce distinct pin choices and one component',()=>{
 const s=createRelationSurface(host);try{const p=s.mount(pinGeometry([west,{...west,id:'east'}])),a=p.anchor('part','west');assert(a);assert.deepEqual([...p.padCandidates(a.x,a.y)].sort((u,v)=>u.padId.localeCompare(v.padId)),[choice('east'),choice('west')]);assert.deepEqual(p.candidates(a.x,a.y),[{objectId:'part',designator:'J3'}]);}finally{s.destroy();}});
test('unbound copper cannot silently select another pin at its position',()=>{
 const s=createRelationSurface(host);try{const p=s.mount(pinGeometry([west,east,{...west,id:'mechanical',bound:false}]));assert.deepEqual(p.padCandidates((40+7)*unit,-(30+3)*unit),[]);assert.equal(p.anchor('part','mechanical'),null);assert(!p.highlightPad('part','mechanical'));const b=p.anchor('part','east');assert(b);assert.deepEqual(p.padCandidates(b.x,b.y),[choice('east')]);}finally{s.destroy();}});
test('duplicate binding, nonunique geometry and hidden layers refuse pin selection',()=>{
 const s=createRelationSurface(host);try{const a=s.mount(pinGeometry([west,east])).anchor('part','west');assert(a);for(const src of [pinGeometry([west,east],record('PAD_NET',['PAD_NET','part','7','west'],{})),pinGeometry([west,east,{...west,x:19}]),pinGeometry([west,east],record('LAYER',['LAYER',1],{show:false}))]){const p=s.mount(src);assert.deepEqual(p.padCandidates(a.x,a.y),[]);assert.equal(p.anchor('part','west'),null);assert(!p.highlightPad('part','west'));}}finally{s.destroy();}});
