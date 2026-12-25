// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { Group, Leafer } from 'leafer-ui';
import { createRelationSurface, type TraceDisplayRequest } from '../src/relationProjection';
const row=(type:string,id:unknown,data:object)=>`${JSON.stringify({type,id})}||${JSON.stringify(data)}|\n`;
const shape={padType:'RECT',width:28,height:24};
function fixture(extra='') {
  const doc=row('DOCHEAD','',{docType:'PCB',uuid:'board',editVersion:'4.1.126'})+row('CANVAS','canvas',{originX:0,originY:0})+
    row('LAYER',['LAYER',1],{layerName:'Face',layerType:'TOP',show:false,activateTransparency:.6})+row('LAYER',['LAYER',2],{layerName:'Back',layerType:'BOTTOM'})+
    row('LAYER',['LAYER',15],{layerName:'Buried',layerType:'SIGNAL'})+row('LAYER',['LAYER',3],{layerName:'Legend',layerType:'TOP_SILK'})+
    row('COMPONENT','part',{x:40,y:30,layerId:1})+row('ATTR','fp',{parentId:'part',key:'Footprint',value:'pkg'})+row('ATTR','ref',{parentId:'part',key:'Designator',value:'J1',layerId:3,x:45,y:32})+
    row('PAD_NET',['PAD_NET','part','1','left'],{padNet:'A'})+row('PAD_NET',['PAD_NET','part','1','right'],{padNet:'B'})+
    row('LINE','line',{netName:'A',layerId:15,startX:2,startY:4,endX:12,endY:15,width:1})+
    row('LINE','other',{netName:'B',layerId:2,startX:2,startY:4,endX:22,endY:15,width:1})+
    row('VIA','via',{netName:'A',centerX:3,centerY:6,viaDiameter:4,holeDiameter:2})+
    row('POUR','pour',{layerId:1,netName:'A',path:[[0,0,'L',20,0,20,20,0,0]]})+
    row('POURED',['POURED','pour'],{pourFill:[{fill:true,path:[[0,0,'L',2,0,2,2,0,0]]}]})+
    row('POUR','outlineOnly',{layerId:2,netName:'A',path:[[4,4,'L',8,4,8,8,4,4]]})+extra+
    row('DOCHEAD','',{docType:'FOOTPRINT',uuid:'pkg'})+['left','right'].map((id,i)=>row('PAD',id,{centerX:4+i*7,centerY:3,layerId:1,num:'1',defaultPad:shape})).join('');
  return {instanceId:'unit',revision:'version',generation:'token',documentId:'board',files:new Map([['board.epcb2',new TextEncoder().encode(doc)]])};
}
const request:TraceDisplayRequest={instanceId:'unit',revision:'version',documentId:'board',netId:'net:board:A',pins:[{objectId:'part',pinId:'left'}]};
const host={} as HTMLElement;
// Observe the real mounted groups created by renderDoc without exporting a mutable scene handle.
function observe(){let world:Group|undefined;const add=Leafer.prototype.add;Leafer.prototype.add=function(...args:Parameters<typeof add>){world=args[0] as Group;return add.apply(this,args);};
  try {const surface=createRelationSurface(host);return {surface,world:world!};}finally{Leafer.prototype.add=add;}}
function nodes(n:Group):Group[]{return [n,...(n.children??[]).flatMap(c=>nodes(c as Group))];}
const state=(n:Group)=>nodes(n).map(c=>[c.name,c.x,c.y,c.scaleX,c.scaleY,c.opacity,c.visible,c.fill,c.stroke]);
test('paint uses actual copper ink, exact pin membership and generated pour fill; restores nondefault paint and hidden layers',()=>{
  const {surface:s,world}=observe();try{const p=s.mount(fixture());p.setPose({flipped:true,x:17,y:9,scale:2});s.setCamera({x:11,y:18,scale:3});
    const before=state(world),top=nodes(world).find(n=>n.name==='layer:1')!,back=nodes(world).find(n=>n.name==='layer:2')!;
    const labels=nodes(world).find(n=>n.name==='layer:nn:1');assert(labels);assert.deepEqual(nodes(labels).map(n=>(n as Group & {text?:string}).text).filter(Boolean).sort(),['A','B']);
    const first=p.setTrace(request);assert.deepEqual(first.counts,{pad:1,track:1,via:1,pour:1});assert(first.unknowns.some(x=>x.includes('层跨度未验证')));assert(first.unknowns.some(x=>x.includes('填充未验证')));
    assert.equal(first.layers.find(l=>l.id==='1')?.hidden,true);assert.equal(top.visible,false);assert(nodes(top).some(n=>n.fill==='#44f5ed'));assert(!nodes(back).some(n=>n.stroke==='#44f5ed'));
    const filter={onlyRelevantLayers:true,referenceOpacity:.3,silkOpacity:.2,copperOpacity:.25,revealLayerIds:['1'],hiddenLayerIds:['15']};const second=p.setTrace({...request,filter});assert.deepEqual(second.counts,first.counts);assert.equal(second.layers.find(l=>l.id==='15')?.hidden,true);assert.equal(top.visible,true);assert.equal(back.visible,false);
    p.setTrace({...request,filter});const after=state(world);p.setTrace({...request,filter});assert.deepEqual(state(world),after);p.setTrace(null);assert.deepEqual(state(world),before);
  }finally{s.destroy();}});
test('board, placed artwork, unrelated copper, silk and reference independently follow reversible filters',()=>{
  const extra=row('COMPONENT','spare',{x:80,y:13,layerId:1})+row('ATTR','spare-fp',{parentId:'spare',key:'Footprint',value:'pkg'})+row('LINE','silk',{layerId:3,startX:0,startY:0,endX:10,endY:10});
  const {surface:s,world}=observe();try{const p=s.mount(fixture(extra)),all=nodes(world),root=all.find(n=>n.name==='doc:board')!,leg=all.find(n=>n.name==='layer:3')!,spare=all.find(n=>n.name==='comp:spare#1')!,back=all.find(n=>n.name==='layer:2')!;
    const original=state(world);const filter={silkOpacity:.2,referenceOpacity:.8,componentOpacity:.35,copperOpacity:.4,boardOpacity:.1};p.setTrace({...request,filter});
    assert.equal(spare.opacity,.35);assert(leg.children.some(n=>n.opacity===.2));assert(leg.children.some(n=>n.opacity===.8));assert(back.children.some(n=>Math.abs((n.opacity??1)-.28)<1e-6||n.opacity===.4));assert.notEqual(root.opacity,.1);
    p.setTrace({...request,netId:null,pins:[],filter});assert.equal(root.opacity,.1);p.setTrace(null);assert.deepEqual(state(world),original);
  }finally{s.destroy();}});
test('scope, ambiguous pin, explicit via layers, alias rejection and absent layer mapping fail closed',()=>{
  const s=createRelationSurface(host);try{const p=s.mount(fixture(row('LINE','unmapped',{netName:'A',layerId:25,startX:5,startY:2,endX:35,endY:7})+row('VIA','bounded',{netName:'A',centerX:8,centerY:6,viaDiameter:4,holeDiameter:2,layerIds:[1,15]})));
    for(const foreign of [{instanceId:'copy'},{documentId:'another'},{revision:'stale'},{netId:'net:another:A'},{netId:'A'},{pins:[{objectId:'part',pinId:'1'}]}])assert.equal(p.setTrace({...request,...foreign}).highlighted,0);
    const yes=p.setTrace(request);assert.equal(yes.counts.via,2);assert(yes.unknowns.some(s=>s.includes('层映射未验证')));assert(!yes.layers.some(l=>l.id==='25'));assert(!yes.layers.some(l=>l.id==='2'));
    const multi=p.setTrace({...request,netId:null,netIds:['net:board:A','net:board:B'],pins:[...request.pins,{objectId:'part',pinId:'right'}]});assert.equal(multi.counts.track,2);assert.equal(multi.counts.pad,2);
    const copy=s.mount({...fixture(),instanceId:'copy'});assert.equal(copy.setTrace(request).highlighted,0);const bad=s.mount(fixture(row('PAD_NET',['PAD_NET','part','1','left'],{padNet:'A'})));assert.equal(bad.setTrace(request).highlighted,0);assert.equal(p.setTrace(request).highlighted,0);
    const history=s.mount(fixture(row('LINE','dead',{deleted:true,netName:'A'}))).setTrace(request);assert.equal(history.highlighted,0);assert(history.unknowns.some(x=>x.includes('历史')));
  }finally{s.destroy();}});
