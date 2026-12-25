import test from 'node:test';
import assert from 'node:assert/strict';
import { PairViews, fitLocal, localToPixel, pixelToLocal } from '../src/pairViews.ts';
import type { PlanPin, WorkspacePort } from '../src/workspacePort.ts';

const size={x:472,y:213};
test('local connector camera fits only its pad cluster; inverse picking agrees with asymmetric rotations and back face',()=>{
  assert.equal(fitLocal([],size),null);assert.equal(fitLocal([{x:NaN,y:2}],size),null);
  const fit=fitLocal([{x:219,y:-41},{x:231,y:-43}],size)!;assert.deepEqual(fit.center,{x:225,y:-42});
  for(const rotation of [0,90,180,270])for(const flipped of [false,true]){
    const v={...fit,rotation,flipped},p={x:222,y:-40},q=localToPixel(p,v,size);assert.deepEqual(pixelToLocal(q,v,size),p);
    if(rotation===90){assert(q.x<size.x/2);assert.equal(q.y>size.y/2,flipped);}
  }
});
class ElementStub {
  children:ElementStub[]=[];parent:ElementStub|null=null;dataset:Record<string,string>={};style={};classList={add(){}};
  textContent='';clientWidth=400;clientHeight=200;clientLeft=0;clientTop=0;
  ownerDocument:{createElement:()=>ElementStub};onclick=()=>{};onpointerdown=(_e:unknown)=>{};onpointerup=(_e:unknown)=>{};
  constructor(){this.ownerDocument={createElement:()=>new ElementStub()};}
  setAttribute(){} append(...children:ElementStub[]){for(const c of children){this.children.push(c);c.parent=this;}}
  replaceChildren(){this.children=[];}remove(){if(this.parent)this.parent.children=this.parent.children.filter(c=>c!==this);}
  focus(){}setPointerCapture(){}hasPointerCapture(){return true;}releasePointerCapture(){}getBoundingClientRect(){return {left:25,top:17};}
  find(k:string):ElementStub{const walk=(e:ElementStub):ElementStub|undefined=>e.dataset.pair===k?e:e.children.map(walk).find(Boolean);const n=walk(this);assert(n,k);return n;}
}
function pin(instanceId:string,n:string,x:number):PlanPin{return {ref:{instanceId,projectId:'src',documentId:'pcb',componentId:'part',objectId:'shape',pinId:n,revision:'r',generation:'g'},local:{x,y:4},label:instanceId,designator:'J',number:n,name:'port',net:'bus',available:true};}
test('separate local mounts keep cameras, reject mixed hits, require overlap choice, release only the replaced scoped view',t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'ResizeObserver');Object.defineProperty(globalThis,'ResizeObserver',{configurable:true,value:class{observe(){}disconnect(){}}});
  t.after(()=>{if(prior)Object.defineProperty(globalThis,'ResizeObserver',prior);else Reflect.deleteProperty(globalThis,'ResizeObserver');});
  const host=new ElementStub(),views=new PairViews(host as unknown as HTMLElement);const sources=[pin('a','a1',4),pin('a','a2',8)],targets=[pin('b','b1',14),pin('b','b2',18)],all=[...sources,...targets];
  let candidates=[{objectId:'shape',padId:'a1',designator:'J'}];const releases:string[]=[],mounted:string[]=[],marked:string[]=[],chosen:string[]=[],coords:{x:number;y:number}[]=[];
  const port={resolve:(r:PlanPin['ref'])=>all.find(p=>p.ref===r)??null,mountLocal:(_el:HTMLElement,r:PlanPin['ref'])=>{mounted.push(r.instanceId);return {surface:{setCamera(){}},projection:{...r,bounds:{minX:-10,maxX:50,minY:1,maxY:20},anchor:(o:string,id:string)=>all.find(p=>p.ref.instanceId===r.instanceId&&p.ref.objectId===o&&p.ref.pinId===id)?.local??null,setPose(){},highlight(){},highlightPad:(o:string,id:string)=>{marked.push(r.instanceId+'/'+o+'/'+id);return true;},padCandidates:(x:number,y:number)=>{coords.push({x,y});return candidates;}},release:()=>releases.push(r.instanceId)};}} as unknown as WorkspacePort;
  const pick=(s:string,p:PlanPin)=>{chosen.push(s+'/'+p.ref.pinId);};views.update(port,sources,targets,pick);assert.deepEqual(mounted,['a','b']);views.select(sources[0].ref,targets[0].ref);
  const [left,right]=host.children,lv=left.find('viewport'),rv=right.find('viewport'),initial={...rv.dataset};left.find('rotate').onclick();left.find('flip').onclick();left.find('zoom-in').onclick();assert.deepEqual(rv.dataset,initial);assert.deepEqual(marked,['a/shape/a1','b/shape/b1']);
  const click=()=>{const e={clientX:25+Number(lv.dataset.anchorX),clientY:17+Number(lv.dataset.anchorY),pointerId:1,isPrimary:true,button:0};lv.onpointerdown(e);lv.onpointerup(e);};
  click();assert.deepEqual(chosen,['source/a1']);assert(Math.abs(coords[0].x-4)<1e-10&&Math.abs(coords[0].y-4)<1e-10);
  candidates=[{objectId:'other',padId:'a1',designator:'Else'}];click();assert.equal(chosen.length,1);
  candidates=[{objectId:'shape',padId:'a1',designator:'J'},{objectId:'shape',padId:'a2',designator:'J'}];click();assert.equal(chosen.length,1);const menu=left.find('choices');assert.equal(menu.children.length,2);menu.children[1].onclick();assert.equal(chosen[1],'source/a2');
  const before={...lv.dataset};views.update(port,sources,targets,pick);assert.deepEqual(lv.dataset,before);assert.equal(mounted.length,2);const third=pin('c','c1',6);all.push(third);views.update(port,sources,[third],pick);assert.deepEqual(releases,['b']);assert.deepEqual(lv.dataset,before);views.close();assert.deepEqual(releases,['b','a','c']);assert.equal(host.children.length,0);
});
