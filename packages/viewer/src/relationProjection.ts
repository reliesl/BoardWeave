// SPDX-License-Identifier: Apache-2.0
// Read-only, scoped PCB graphics. The surface owns a single scene, not one viewer per board.
import { Ellipse, Group, Leafer, Rect, Text } from 'leafer-ui';
import { openDoc } from './core/model';
import { loadFromMap } from './core/parse/container';
import { getSegments, parseAllRecords } from './core/parse/records';
import { pcbStackKey, renderDoc, type RenderObject } from './core/render/layers';
import type { OpenedDoc, Rec } from './core/types';
export interface RelationHit { readonly objectId: string; readonly designator: string }
export interface RelationPadHit extends RelationHit { readonly padId: string }
type Point = { x:number; y:number };
type Camera = Point & { scale:number };
type Pose = Camera & { flipped:boolean };
type Identity = { readonly instanceId:string; readonly documentId:string; readonly revision:string; readonly generation:string };
type Source = Identity & {files:Map<string,Uint8Array>};
export interface TraceDisplayFilter {
  readonly boardOpacity?:number; readonly componentOpacity?:number; readonly copperOpacity?:number;
  readonly silkOpacity?:number; readonly referenceOpacity?:number; readonly onlyRelevantLayers?:boolean;
  readonly restoreRelevantLayers?:boolean; readonly hiddenLayerIds?:readonly string[]; readonly revealLayerIds?:readonly string[];
}
export interface TraceDisplayRequest {
  readonly instanceId:string; readonly revision:string; readonly documentId:string;
  readonly netIds?:readonly string[]; readonly netId?:string|null;
  readonly pins:readonly {readonly objectId:string;readonly pinId:string}[];
  readonly filter?:TraceDisplayFilter;
}
export interface TraceDisplayInfo {
  readonly layers:readonly {id:string;name:string;hidden:boolean}[];
  readonly unknowns:readonly string[]; readonly highlighted:number;
  readonly counts:Readonly<Record<'pad'|'track'|'via'|'pour',number>>;
}
export interface BoardProjection extends Identity {
  /** View only; null restores paint and layer state. */
  setTrace(request:TraceDisplayRequest|null):TraceDisplayInfo;
  readonly bounds:Readonly<{minX:number;minY:number;maxX:number;maxY:number}>;
  readonly mmPerUnit:number|null;
  setPose(pose:Pose):void;
  candidates(localXmm:number,localYmm:number):readonly RelationHit[];
  /** All independently identified pads at the point; never deduplicate by display number. */
  padCandidates(localXmm:number,localYmm:number):readonly RelationPadHit[];
  highlightPad(objectId:string,padId:string):boolean;
  anchor(objectId:string,padId:string):Point|null;
  highlight(objectId:string|null):boolean;
  release():void;
}
export interface RelationSurface { setCamera(camera:Camera):void; mount(source:Source):BoardProjection; destroy():void }
function check(ok:unknown,reason:string):asserts ok {if(!ok)throw Error(reason);}
function cameraOK(c:Camera){return c && [c.x,c.y,c.scale].every(Number.isFinite)&&c.scale>0;}
function scoped(s:Source){
  check([s.instanceId,s.documentId,s.revision,s.generation].every(x=>typeof x==='string'&&x.trim()),'缺少板实例来源');
  check(s.files instanceof Map&&s.files.size===1,'仅支持一份已限定 PCB 文档');
  const [[file,bytes]]=[...s.files];check(/\.epcb2$/i.test(file)&&bytes instanceof Uint8Array&&bytes.length>0&&bytes.length<=32*1024*1024,'不支持的板文档');
  // Refuse before container expansion: this API accepts raw scoped records only.
  const nl=bytes.indexOf(10),first=parseAllRecords(new TextDecoder().decode(bytes.subarray(0,nl<0?bytes.length:nl))).lines[0];
  check(first?.outer.type==='DOCHEAD'&&first.inner?.uuid===s.documentId&&first.inner.docType==='PCB','PCB 源头身份未确认');
  check(first.inner.editVersion==='4.1.126','未知 PCB 存储尺度，不能按毫米比较');
  const segs=getSegments(file,bytes);check(segs.every(x=>!x.deleted&&['PCB','DEVICE','FOOTPRINT','SYMBOL','BLOB'].includes(x.docType))&&new Set(segs.map(x=>x.uuid)).size===segs.length&&segs.filter(x=>x.docType==='PCB').length===1,'文档范围不唯一');
  const model=loadFromMap(s.files),nodes=[...model.openables.values()].filter(n=>n.docType==='PCB');
  check(model.format==='single-doc'&&nodes.length===1&&nodes[0].uuid===s.documentId&&nodes[0].fileKey===file,'PCB 身份不匹配');
  // The renderer displays archives, but history/deletion tokens cannot witness live membership.
  const records=parseAllRecords(new TextDecoder().decode(bytes));
  const flags=['deleted','isDeleted','delete','isDelete'];
  const traceSafe=!records.bad.length && records.lines.every(({outer,inner})=>inner &&
    !['HISTORY','REMOVE','TOMBSTONE','DELETE'].includes(outer.type) && !outer.action && !outer.history && !inner.historical && !inner.isHistory &&
    flags.every(k=>[undefined,false,0].includes(outer[k]) && [undefined,false,0].includes(inner[k])));
  return {opened:openDoc(model,nodes[0]),traceSafe};
}
function append<K,V>(m:Map<K,V[]>,k:K,v:V){const a=m.get(k);if(a)a.push(v);else m.set(k,[v]);}
const one=<T>(a:T[]|undefined)=>a?.length===1?a[0]:undefined;
const pair=(a:string,b:string)=>JSON.stringify([a,b]);
const inverseStack=(k:number)=>k>=400&&k<=460?k-300:k>=100&&k<=160?k+300:k>=200&&k<=231?431-k:k;
// Keep evidence discovery independent of visibility. Only paint the native nodes already
// built for these records: no inferred segment, bounding-box fill, or connectivity test.
function traceView(opened:OpenedDoc, drawing:ReturnType<typeof renderDoc>, scope:Identity,
    pads:Map<string,RenderObject[]>, bodies:Map<string,RenderObject[]>, traceSafe:boolean) {
  const {root,layers,objects}=drawing, byLayer=new Map(layers.map(l=>[l.id,l]));
  const records=new Map<string,Rec[]>(), bindings=new Map<string,Rec[]>(), layerRows=new Map<string,Rec[]>();
  const drawn=new Map<Rec,RenderObject[]>(), caches=new Map<string,Rec[]>();
  let sourceRecords:readonly Rec[]=opened.self.recs;
  for(const r of sourceRecords){
    append(records,r.id,r);
    const a=r.idVal;
    if(!Array.isArray(a)||a[0]!==r.type)continue;
    if(r.type==='PAD_NET'&&a.length===4)append(bindings,pair(a[1],a[3]),r);
    if(r.type==='POURED'&&a.length===2&&typeof a[1]==='string')append(caches,a[1],r);
    if(r.type==='LAYER'&&a.length===2)append(layerRows,String(a[1]),r);
  }
  for(const o of objects)append(drawn,o.rec,o);
  const stable=(r:Rec)=>one(records.get(r.id))===r;
  const copper=(id:string)=>{const row=one(layerRows.get(id));return !!row&&stable(row)&&row.data.use!==false&&/^(TOP|BOTTOM|SIGNAL|PLANE|INNER\d*)$/i.test(row.data.layerType??'');};
  const face=(k:string)=>k.replace(/^(pour|nn|pn):/,'');
  const undo:Array<()=>void>=[];
  function reset(){for(let i=undo.length-1;i>=0;i--)undo[i]();undo.length=0;}
  function set<T,K extends keyof T>(o:T,k:K,v:T[K]){const old=o[k];if(old!==v){undo.push(()=>{o[k]=old;});o[k]=v;}}
  function fade(n:Group,amount:number|undefined){if(amount!==undefined&&Number.isFinite(amount))set(n,'opacity',(n.opacity??1)*Math.max(0,Math.min(1,amount)));}
  function highlight(n:Group){
    if(n instanceof Text)return;
    if(n.fill)set(n,'fill','#44f5ed');
    if(n.stroke)set(n,'stroke','#44f5ed');
    for(const c of n.children??[])highlight(c as Group);
  }
  return {dispose(){reset();records.clear();bindings.clear();layerRows.clear();drawn.clear();caches.clear();byLayer.clear();sourceRecords=[];},display(req:TraceDisplayRequest|null,live:boolean):TraceDisplayInfo {
    const counts={pad:0,track:0,via:0,pour:0};
    const info=(reason?:string):TraceDisplayInfo=>({counts,highlighted:0,layers:[],unknowns:reason?[reason]:[]});
    if(!live)return info('板投影已释放');
    if(req && (req.instanceId!==scope.instanceId||req.revision!==scope.revision||req.documentId!==scope.documentId))return info('板实例、文档或修订不匹配');
    reset();if(!req)return info();
    if(!traceSafe)return info('删除、历史或损坏的 PCB 来源未验证');
    const filter=req.filter??{},requested=new Set([...(req.netIds??[]),...(req.netId?[req.netId]:[])]), witnessed=new Set<string>();
    const relevant=new Set<string>(), displayGroups=new Set<string>(), owners=new Set<string>(), marked=new Set<RenderObject>(), unknowns=new Set<string>();
    const warn=(s:string)=>{if(unknowns.size<64)unknowns.add(s);else unknowns.add('其余未验证项已省略');};
    function mark(o:RenderObject,kind:keyof typeof counts){if(marked.has(o))return;marked.add(o);counts[kind]++;highlight(o.node);}
    for(const {objectId,pinId} of req.pins){
      const k=pair(objectId,pinId),r=one(bindings.get(k)),body=one(bodies.get(objectId));
      if(!r||!stable(r)||!body||!stable(body.rec)){warn(`焊盘归属未验证：${objectId} / ${pinId}`);continue;}
      const name=r.data.padNet;
      if(typeof name==='string'&&name.length&&requested.has(`net:${scope.documentId}:${name}`))witnessed.add(name);
      else if(requested.size){warn(`针脚网络不匹配：${objectId} / ${pinId}`);continue;}
      const o=one(pads.get(k));
      if(!o||!Number.isFinite(body.rec.data.x)||!Number.isFinite(body.rec.data.y)||![1,2].includes(body.rec.data.layerId)||!o.relationPad||
         !(o.relationPad.radius>0||o.rec.data.defaultPad?.padType==='POLYGON'&&o.selPoly?.length)){
        warn(`焊盘图形未验证：${objectId} / ${pinId}`);continue;}
      owners.add(objectId);mark(o,'pad');
      const key=o.layerKey!;
      if(key==='12'){displayGroups.add(key);warn(`通孔焊盘层跨度未验证：${pinId}`);}
      else if(o.rec.data.layerId!=null&&copper(key))relevant.add(key);
      else warn(`焊盘层未验证：${pinId}`);
    }
    if(requested.size>witnessed.size)warn('网络缺少当前文档的针脚归属依据');
    for(const r of sourceRecords){
      const d=r.data;if(!witnessed.has(d.netName)||!['LINE','ARC','VIA','FILL','POUR'].includes(r.type))continue;
      if(!stable(r)||typeof r.idVal!=='string'||!r.id){warn(`铜记录身份未验证：${r.id}`);continue;}
      let o=one(drawn.get(r));const id=String(d.layerId);
      if(r.type==='VIA'){
        if(!o||![d.centerX,d.centerY,d.viaDiameter].every(Number.isFinite)||d.viaDiameter<=0){warn(`过孔图形未验证：${r.id}`);continue;}
        mark(o,'via');displayGroups.add('12');
        // pickLayers is a picking convenience, never a physical span. Only accept an explicit list.
        const span=d.layerIds;if(Array.isArray(span)&&span.length>=2&&span.every(x=>copper(String(x))))for(const x of span)relevant.add(String(x));
        else warn(`过孔层跨度未验证：${r.id}`);
        continue;
      }
      if(!copper(id)){warn(`铜层映射未验证：${r.id}`);continue;}
      if(r.type==='POUR'){
        const fill=one(caches.get(r.id));o=fill&&stable(fill)?one(drawn.get(fill)):undefined;
        if(!o||face(o.layerKey??'')!==id||!o.node.children?.some(n=>n.fill)||
           (fill!.data.netName!=null&&fill!.data.netName!==''&&fill!.data.netName!==d.netName)){
          warn(`覆铜填充未验证：${r.id}`);continue;}
      }
      if(!o||face(o.layerKey??'')!==id||!o.node.children?.length||
         (['LINE','ARC'].includes(r.type)&&![d.startX,d.startY,d.endX,d.endY,...(r.type==='ARC'?[d.angle]:[])].every(Number.isFinite))){warn(`铜图形未验证：${r.id}`);continue;}
      relevant.add(id);mark(o,r.type==='LINE'||r.type==='ARC'?'track':'pour');
    }
    if(!req.pins.length&&!requested.size)fade(root,filter.boardOpacity);
    // Silk and designators are siblings in a layer, not independently hideable layers.
    const references=new Set(objects.filter(o=>o.rec.type==='ATTR'&&o.rec.data.key==='Designator').map(o=>o.node));
    const wrappers=new Map<Group,string>();for(const o of objects)for(const w of o.componentWrappers??[])wrappers.set(w,o.id);
    for(const l of layers){
      const id=face(l.id),rel=relevant.has(id)||displayGroups.has(id),hide=filter.hiddenLayerIds?.includes(id),reveal=filter.revealLayerIds?.includes(id);
      // The ordinary ratsnest is an inferred aid; it must not look like traced copper.
      if(l.id==='rats'||hide||(!rel&&filter.onlyRelevantLayers)){set(l,'show',false);set(l.group,'visible',false);}
      else if(rel&&(reveal||filter.restoreRelevantLayers)){set(l,'show',true);set(l.group,'visible',true);if(l.group.opacity===0)set(l.group,'opacity',1);}
      const silk=/SILK/i.test(l.type??'')||['3','4'].includes(id);
      for(const child of l.group.children??[]){const n=child as Group,owner=wrappers.get(n);
        if(references.has(n))fade(n,filter.referenceOpacity);
        else if(silk)fade(n,filter.silkOpacity);
        if(owner&&!owners.has(owner))fade(n,filter.componentOpacity);
      }
    }
    for(const o of objects){
      if(marked.has(o)||references.has(o.node))continue;
      // The generic renderer calls every LINE a track, including silk/outline strokes.
      if(o.kind==='pad'||(copper(face(o.layerKey??''))&&(o.kind==='track'||['POUR','POURED','FILL'].includes(o.rec.type))))fade(o.node,filter.copperOpacity);
    }
    const report=[...relevant,...displayGroups].map(id=>({id,
      name:displayGroups.has(id)?'通孔绘制组（不代表层跨度）':byLayer.get(id)?.name??id,
      hidden:layers.some(l=>face(l.id)===id&&(!l.show||l.group.visible===false||l.group.opacity===0))}));
    return {counts,highlighted:marked.size,layers:report,unknowns:[...unknowns]};
  }};
}
function project(world:Group,opened:OpenedDoc,identity:Identity,traceSafe:boolean,onRelease:()=>void):BoardProjection{
  const unit=.0254, drawing=renderDoc(opened,'#14161a'),{root,layers,objects}=drawing;
  const byLayer=new Map(layers.map(l=>[l.id,l]));
  // The axes are a single-view aid; a relation plane must not show one global origin per source.
  const axes=byLayer.get('axes');if(axes)axes.group.visible=false;
  const visible=(o:RenderObject)=>{if(byLayer.get(o.layerKey??'')?.show===false)return false;for(let n:Group|null=o.node;n;n=n.parent as Group|null){if(n.visible===false||n.opacity===0)return false;if(n===root)return true;}return false;};
  const names=new Map<string,string[]>(),bodies=new Map<string,RenderObject[]>(),owners=new Map<string,string[]>();
  const refs=new Map<string,string[]>();
  for(const r of opened.self.recs){if(r.type==='ATTR'&&r.data.key==='Designator'&&typeof r.data.parentId==='string'&&typeof r.data.value==='string')append(names,r.data.parentId,r.data.value);
    if(r.type==='PAD_NET'&&Array.isArray(r.idVal)){const [type,owner,num,pad]=r.idVal;if(type==='PAD_NET'&&r.idVal.length===4&&typeof owner==='string'&&typeof pad==='string'&&(typeof num==='string'||typeof num==='number')){append(refs,pair(owner,pad),String(num));append(owners,pad,owner);}}}
  const nameOwners=new Map<string,string[]>();for(const [id,a] of names){const n=one(a);if(n?.trim())append(nameOwners,n.trim().toUpperCase(),id);}
  for(const o of objects)if(o.kind==='component')append(bodies,o.id,o);
  const hit=(id:string):RelationHit|null=>{const b=one(bodies.get(id)),name=one(names.get(id));if(!b||!name?.trim()||one(nameOwners.get(name.trim().toUpperCase()))!==id||!Number.isFinite(b.rec.data.x)||!Number.isFinite(b.rec.data.y)||![1,2].includes(Number(b.rec.data.layerId))||byLayer.get(b.layerKey??'')?.show===false)return null;return {objectId:id,designator:name};};
  const pads=new Map<string,RenderObject[]>();const evidence:{o:RenderObject; owner:string|undefined}[]=[];
  for(const o of objects){const p=o.relationPad;if(!p)continue;const id=p.ownerId??one(owners.get(p.padId));const entry=id?refs.get(pair(id,p.padId)):undefined;
    const valid=!!id&&!!entry&&one(entry)===String(o.rec.data.num)&&bodies.has(id);evidence.push({o,owner:valid?id:undefined});if(valid)append(pads,pair(id!,p.padId),o);}
  const b={...opened.bbox};for(const o of objects){const v=o.bbox;if(!v||!Object.values(v).every(Number.isFinite)||byLayer.get(o.layerKey??'')?.show===false)continue;b.minX=Math.min(b.minX,v.minX);b.maxX=Math.max(b.maxX,v.maxX);b.minY=Math.min(b.minY,v.minY);b.maxY=Math.max(b.maxY,v.maxY);}
  if(!Object.values(b).every(Number.isFinite)||b.maxX<=b.minX||b.maxY<=b.minY){root.destroy();throw Error('板图边界无效');}
  const bounds=Object.freeze({minX:b.minX*unit,minY:b.minY*unit,maxX:b.maxX*unit,maxY:b.maxY*unit});const cx=(bounds.minX+bounds.maxX)/2,cy=(bounds.minY+bounds.maxY)/2;let flipped=false,live=true,mark:Rect|Ellipse|undefined,markSource:RenderObject|undefined;
  function clearMark(){ if(mark){mark.remove();mark.destroy();mark=undefined;markSource=undefined;} }
  function boundPad(id:string,pad:string){
    if(!live||!hit(id))return null;
    const o=one(pads.get(pair(id,pad)));
    return o&&visible(o)&&o.relationPad!.radius>0?o.relationPad!:null;
  }
  function padCandidates(x:number,y:number):RelationPadHit[]{
    if(!live||![x,y].every(Number.isFinite))return [];
    const hits:RelationPadHit[]=[];
    for(const {o,owner} of evidence){const p=o.relationPad!;
      if(!visible(o)||!(p.radius>0)||Math.hypot(x/unit-p.center[0],y/unit-p.center[1])>p.radius)continue;
      const h=owner&&hit(owner);
      if(!h||boundPad(h.objectId,p.padId)!==p)return []; // mixed or non-unique provenance
      hits.push({...h,padId:p.padId});
    }
    return hits;
  }
  const trace=traceView(opened,drawing,identity,pads,bodies,traceSafe);
  const projection:BoardProjection={...identity,bounds,mmPerUnit:unit,
    setTrace(req){const report=trace.display(req,live);if(mark&&markSource)mark.visible=visible(markSource);return report;},
    setPose(p){check(live&&cameraOK(p)&&typeof p.flipped==='boolean','板投影失效或变换无效');const sx=p.flipped?-p.scale:p.scale;
      if(p.flipped!==flipped){flipped=p.flipped;const key=(l:typeof layers[number])=>flipped?inverseStack(pcbStackKey(l)):pcbStackKey(l);for(const l of [...layers].sort((a,b)=>key(a)-key(b)))root.add(l.group);if(mark)root.add(mark);}
      root.x=p.x-sx*cx;root.y=p.y-p.scale*cy;root.scaleX=sx*unit;root.scaleY=p.scale*unit;},
    padCandidates,
    candidates(x,y){const hits=new Map<string,RelationHit>();for(const {objectId,designator} of padCandidates(x,y))hits.set(objectId,{objectId,designator});return [...hits.values()];},
    anchor(id,pad){const p=boundPad(id,pad);return p?{x:p.center[0]*unit,y:p.center[1]*unit}:null;},
    highlightPad(id,pad){
      clearMark();const p=boundPad(id,pad);if(!p)return false;
      // Trace the conservative source-bound disk, not the component frame or drill offset.
      const [x,y]=p.center, r=p.radius;
      mark=new Ellipse({name:'relation-selected-pad',x:x-r,y:y-r,width:2*r,height:2*r,
        stroke:'#44f5ed',strokeWidth:Math.max(.5,r*.22),fill:'rgba(68,245,237,0.25)',hittable:false});
      markSource=one(pads.get(pair(id,pad)));root.add(mark);return true;
    },
    highlight(id){if(!live)return false;clearMark();if(id===null)return true;const box=one(bodies.get(id))?.bbox;if(!box||!hit(id)||!evidence.some(e=>e.owner===id&&visible(e.o)))return false;mark=new Rect({x:box.minX,y:box.minY,width:box.maxX-box.minX,height:box.maxY-box.minY,stroke:'#44f5ed',strokeWidth:5,hittable:false});root.add(mark);return true;},
    release(){if(!live)return;trace.dispose();clearMark();live=false;root.remove();root.destroy();bodies.clear();pads.clear();owners.clear();refs.clear();names.clear();nameOwners.clear();byLayer.clear();evidence.length=objects.length=layers.length=0;drawing.nodeIndex.clear();drawing.constantTexts.length=drawing.constantStrokes.length=0;onRelease();}};
  projection.setPose({x:0,y:0,scale:1,flipped:false});world.add(root);return Object.freeze(projection);
}
export function createRelationSurface(host:HTMLElement):RelationSurface{
  const scene=new Leafer({view:host,type:'draw'}),world=new Group({name:'relation-world'}),active=new Map<string,BoardProjection>();scene.add(world);let live=true;
  return {setCamera(c){check(live&&cameraOK(c),'共享镜头失效或无效');world.x=c.x;world.y=c.y;world.scaleX=world.scaleY=c.scale;},
    mount(s){check(live,'绘制表面已释放');const {opened,traceSafe}=scoped(s),{instanceId,documentId,revision,generation}=s;const p=project(world,opened,{instanceId,documentId,revision,generation},traceSafe,()=>{if(active.get(instanceId)===p)active.delete(instanceId);});active.get(instanceId)?.release();active.set(instanceId,p);return p;},
    destroy(){if(!live)return;live=false;for(const p of active.values())p.release();active.clear();scene.destroy();}};
}
