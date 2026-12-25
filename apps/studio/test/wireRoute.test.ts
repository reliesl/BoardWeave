import assert from 'node:assert/strict';
import test from 'node:test';
import {WireOverlay,canReuseWirePlan,slideSegment,cutsBoard,foldKey,groupWires,nextBend,routeWire,tidyRoute,wireLanes,wireLod, type OverlayWire,type WireBoard,type WirePlan,type WirePoint,type WireOverlayState} from '../src/wireRoute.ts';
const box=(instanceId:string,minX:number,minY:number,maxX:number,maxY:number):WireBoard=>({instanceId,minX,minY,maxX,maxY});
const boardA=box('source',0,0,45,20),boardB=box('target',0,55,45,75),blocker=box('peer',39,30,54,45);
const wire=(i:number):OverlayWire=>({id:`wire-${i}`,source:{instanceId:'source',anchorId:`src/${i}`,label:`J1.${i}`,x:43,y:1+i*.4},target:{instanceId:'target',anchorId:`dst/${i}`,label:`J2.${i}`,x:43,y:56+i*.8},confirmed:i%2===0,status:i%2===0?'已确认':'草稿',provenance:'synthetic',route:{sourceSide:'right',targetSide:'right'},bundle:'控制组',branch:['接口','东侧']});
test('peer geometry invalidates only affected cached paths and failed layouts',()=>{
 const w=wire(0),far=box('peer',210,100,220,110),moved=box('peer',310,120,320,130),toMap=(bs:WireBoard[])=>new Map(bs.map(b=>[b.instanceId,b]));
 const orig=[boardA,boardB,far],alternate=[boardA,boardB,moved],obstructed=[boardA,boardB,blocker],p=routeWire(w,orig);assert.equal(p.mode,'path');
 assert.ok(canReuseWirePlan(p,toMap(orig),toMap(alternate),w));assert.equal(canReuseWirePlan(p,toMap(orig),toMap(obstructed),w),false);const detour=routeWire(w,obstructed);assert.equal(canReuseWirePlan(detour,toMap(obstructed),toMap(orig),w),false);
 const blocked=[boardA,boardB,box('peer',43,0,48,20)],f=routeWire(w,blocked);assert.equal(f.mode,'labels');assert.equal(canReuseWirePlan(f,toMap(blocked),toMap(orig),w),false);
});
test('dragging a segment moves both ends perpendicular to it in one immutable edit',()=>{
 const path=[{x:5,y:6},{x:12,y:6},{x:12,y:16},{x:19,y:16}],r={bends:[{...path[1]!,locked:true},{...path[2]!,locked:false}]},next=slideSegment(r,path,2,{x:3,y:4});assert.deepEqual(next.bends,[r.bends[0],{x:15,y:6,locked:false},{x:15,y:16,locked:false}]);assert.equal(r.bends.length,2);assert.equal(slideSegment(r,path,2,{x:0,y:3}),r);
});
test('SVG controls expand bundles without choosing a member; label selection and edits report exact identities',t=>{
 class El extends EventTarget {children:El[]=[];attrs=new Map<string,string>();style:Record<string,string>={};dataset:Record<string,string>={};removed=false;textContent='';clientWidth=900;clientHeight=600;
   append(...els:El[]){this.children.push(...els);}replaceChildren(){this.children=[];}remove(){this.removed=true;}setAttribute(k:string,v:string){this.attrs.set(k,v);}all():El[]{return [this,...this.children.flatMap(e=>e.all())];}}
 const prior=Object.getOwnPropertyDescriptor(globalThis,'document');Object.defineProperty(globalThis,'document',{configurable:true,value:{createElementNS:()=>new El()}});t.after(()=>{if(prior)Object.defineProperty(globalThis,'document',prior);else Reflect.deleteProperty(globalThis,'document');});
 const host=new El(),choices:string[]=[],edits:unknown[]=[];const overlay=new WireOverlay(host as unknown as HTMLElement,(id,r)=>edits.push([id,r]),id=>choices.push(id));const w=wire(0),w2=wire(2),s:WireOverlayState={wires:[w,w2],boards:[boardA,boardB],camera:{x:20,y:30,scale:4},lod:'bundle'};overlay.render(s);
 const attr=(k:string)=>host.all().filter(e=>e.attrs.has(k));assert.equal(attr('data-wire-overlay')[0]?.style.pointerEvents,'none');assert.equal(attr('data-wire-hit').length,1);attr('data-wire-hit')[0]!.dispatchEvent(new Event('click'));assert.deepEqual(choices,[]);assert.equal(attr('data-wire-hit').length,2);attr('data-wire-hit')[1]!.dispatchEvent(new Event('click'));assert.deepEqual(choices,[w2.id]);
 overlay.render({...s,traceIds:new Set([w2.id])});assert.equal(attr('data-wire-id').length,2,'trace must split otherwise identical folded wires');assert.equal(attr('data-wire-id')[0]!.attrs.get('opacity'),'.32');assert.equal(attr('data-wire-id')[1]!.attrs.get('data-traced'),'true');assert.equal(attr('data-wire-id')[1]!.attrs.get('data-selected'),'false');assert.equal(attr('data-trace-outline').length,1);assert.ok(host.all().some(e=>e.textContent.startsWith('追踪 · ')));assert.equal(attr('data-bend-index').length,0);
 overlay.render({...s,traceIds:new Set()});assert.equal(attr('data-wire-id').length,1);assert.equal(attr('data-wire-id')[0]!.attrs.get('opacity'),'.32');assert.equal(attr('data-trace-outline').length,0);
 overlay.render(s);assert.equal(attr('data-wire-id')[0]!.attrs.has('opacity'),false);
 overlay.render({...s,selectedId:w.id});assert.equal(attr('data-wire-id').at(-1)!.attrs.get('data-wire-id'),w.id);overlay.addBend();assert.equal(edits.length,1);const edited=(edits[0] as [string,{bends:WirePoint[]}]);assert.equal(edited[0],w.id);assert.equal(edited[1].bends.length,1);
 overlay.render({...s,wires:[w],boards:[boardA,boardB,box('peer',43,0,47,20)]});assert.equal(attr('data-wire-trunk').length,0);assert.equal(attr('data-peer-label').length,2);attr('data-peer-label')[1]!.dispatchEvent(new Event('click'));assert.equal(choices.at(-1),w.id);assert.deepEqual(attr('data-anchor-id').map(e=>[e.attrs.get('data-instance-id'),e.attrs.get('data-anchor-id')]),[[w.source.instanceId,w.source.anchorId],[w.target.instanceId,w.target.anchorId]]);overlay.destroy();assert.ok(host.children[0]!.removed);
});
const geometry=(p:WirePlan,boards:WireBoard[])=>{assert.equal(p.mode,'path',p.reason);for(let i=1;i<p.trunk.length;i++){const a=p.trunk[i-1]!,b=p.trunk[i]!;assert.ok(a.x===b.x||a.y===b.y);for(const board of boards)assert.equal(cutsBoard(a,b,board),false,board.instanceId);}};
test('W05 synthetic dense right exits nest by span; all valid trunks avoid every board',()=>{
 const boards=[boardA,boardB,blocker],wires=Array.from({length:18},(_,i)=>wire(i)),lanes=wireLanes(wires);assert.deepEqual(wireLanes([...wires].reverse()),lanes);
 let last=boardA.maxX;for(const w of wires){const p=routeWire(w,boards,lanes.get(w.id));geometry(p,boards);const [a,z]=p.guides;assert.deepEqual(a![0],{x:w.source.x,y:w.source.y});assert.deepEqual(z![0],{x:w.target.x,y:w.target.y});assert.equal(a![1]!.y,w.source.y);assert.equal(z![1]!.y,w.target.y);assert.ok(a![1]!.x>last);last=a![1]!.x;}
 const blocked=[boardA,boardB,box('moving',44.7,0,47,20)];for(const w of wires){const p=routeWire(w,blocked,lanes.get(w.id));assert.equal(p.mode,'labels');assert.match(p.reason,/受阻/);assert.deepEqual(p.trunk,[]);}
});
test('locked points survive moving conflicts, reorganization and immutable edit/undo',()=>{
 const v=wire(3),lock={x:68,y:27,locked:true},route={...v.route,bends:[lock,{x:65,y:80,locked:false}]},w={...v,route},boards=[boardA,boardB,blocker];const p=routeWire(w,boards);geometry(p,boards);
 const onSegment=(q:WirePoint)=>p.trunk.some((a,i)=>i>0&&Math.abs(Math.hypot(a.x-q.x,a.y-q.y)+Math.hypot(p.trunk[i-1]!.x-q.x,p.trunk[i-1]!.y-q.y)-Math.hypot(a.x-p.trunk[i-1]!.x,a.y-p.trunk[i-1]!.y))<1e-8);assert.ok(onSegment(lock));
 assert.equal(nextBend(route,0,'move',{x:0,y:0}),route);assert.equal(nextBend(route,0,'remove'),route);const before=structuredClone(w);const fail=routeWire(w,[...boards,box('moved',67,26,69,29)]);assert.match(fail.reason,/锁定拐点/);assert.deepEqual(w,before);assert.deepEqual(routeWire(w,boards),p);
 const unlocked=nextBend(route,0,'lock');assert.equal(unlocked.bends?.[0]?.locked,false);const moved=nextBend(unlocked,0,'move',{x:60,y:29});assert.equal(moved.bends?.[0]?.x,60);assert.deepEqual(tidyRoute(route).bends,[lock]);assert.deepEqual(nextBend(unlocked,0,'remove').bends,[route.bends[1]]);assert.deepEqual(w,before);
});
test('separate source copies, board overlap, missing anchors and capacity never fabricate a path',()=>{
 const v=wire(1);assert.equal(routeWire({...v,source:{...v.source,instanceId:'unknown'}},[boardA,boardB]).mode,'labels');assert.equal(routeWire(v,[boardA,box('target',0,10,50,75)]).mode,'labels');assert.equal(routeWire(v,[boardA,boardB],32).mode,'labels');assert.equal(routeWire({...v,target:{...v.target,x:100}},[boardA,boardB]).mode,'labels');
 for(const side of ['left','right','top','bottom','auto'] as const){const p=routeWire({...v,route:{sourceSide:side,targetSide:side}},[boardA,boardB]);geometry(p,[boardA,boardB]);const port=p.guides[0]![1]!;if(side==='top')assert.ok(port.y<boardA.minY);if(side==='bottom')assert.ok(port.y>boardA.maxY);if(side==='left')assert.ok(port.x<boardA.minX);if(side==='right')assert.ok(port.x>boardA.maxX);}
});
test('W06 visual folds do not merge statuses, unrelated branch identities, errors or selected wires',()=>{
 const wires=[0,1,2,3,4,5].map(i=>({...wire(i),confirmed:true,status:'已确认',branch:['一级',i<3?'二级甲':'二级乙']})),before=structuredClone(wires),plans=new Map(wires.map(w=>[w.id,routeWire(w,[boardA,boardB])]));const s:WireOverlayState={wires,boards:[boardA,boardB],camera:{x:0,y:0,scale:4}};
 assert.equal(groupWires(s,'bundle',plans).length,1);assert.equal(groupWires(s,'wire',plans).length,6);const expanded=new Set([foldKey('控制组'),foldKey('控制组',['一级'])]);assert.deepEqual(groupWires({...s,expanded},'summary',plans).map(g=>g.length),[3,3]);assert.deepEqual(groupWires({...s,selectedId:wires[0]!.id,expanded},'summary',plans).map(g=>g.length),[2,3,1]);
 assert.equal(groupWires({...s,folded:new Set([foldKey('控制组')])},'wire',plans).length,1);plans.set(wires[0]!.id,{mode:'labels',reason:'受阻',trunk:[],guides:[]});assert.equal(groupWires(s,'bundle',plans).length,2);assert.deepEqual(before,wires);
 assert.equal(wireLod(3.1,'summary'),'summary');assert.equal(wireLod(3.1,'bundle'),'bundle');assert.equal(wireLod(8,'wire'),'wire');assert.equal(wireLod(8,'bundle'),'bundle');
});
