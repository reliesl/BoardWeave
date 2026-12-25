import type { BoardProjection, RelationSurface } from './docIndex.ts';
import type { PinRef, PlanPin, WorkspacePort } from './workspacePort.ts';

type Point={x:number;y:number};
type Side='source'|'target';
type LocalMount={projection:BoardProjection;surface:RelationSurface;release():void};
type Pick=(side:Side,pin:PlanPin)=>void;
export type LocalView={center:Point;scale:number;rotation:number;flipped:boolean};

// Work in the same CSS pixel / local-mm transform for pointer events and paint.
function rotate(p:Point,degrees:number):Point {
  const quarter=((degrees/90)%4+4)%4;
  switch(quarter){case 1:return {x:-p.y,y:p.x};case 2:return {x:-p.x,y:-p.y};case 3:return {x:p.y,y:-p.x};default:return {...p};}
}
export function localToPixel(local:Point,view:LocalView,size:Point):Point {
  const q=rotate({x:(local.x-view.center.x)*view.scale*(view.flipped?-1:1),y:(local.y-view.center.y)*view.scale},view.rotation);
  return {x:size.x/2+q.x,y:size.y/2+q.y};
}
export function pixelToLocal(pixel:Point,view:LocalView,size:Point):Point {
  const q=rotate({x:pixel.x-size.x/2,y:pixel.y-size.y/2},-view.rotation);
  return {x:view.center.x+q.x/view.scale*(view.flipped?-1:1),y:view.center.y+q.y/view.scale};
}
const scope=(r:PinRef)=>JSON.stringify([r.instanceId,r.projectId,r.documentId,r.componentId,r.objectId,r.revision,r.generation]);
const identity=(r:PinRef)=>JSON.stringify([scope(r),r.pinId]);
const label=(p:PlanPin)=>`${p.label} / ${p.designator} · ${p.number||'针号未知'} · ${p.net||'网络未知'}`;
const bound=(n:number)=>Math.min(640,Math.max(.1,n));
export function fitLocal(points:readonly Point[],size:Point):LocalView|null {
  if(!points.length||points.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)))return null;
  const xs=points.map(p=>p.x),ys=points.map(p=>p.y),x1=Math.min(...xs),x2=Math.max(...xs),y1=Math.min(...ys),y2=Math.max(...ys);
  return {center:{x:(x1+x2)/2,y:(y1+y2)/2},scale:bound(.72*Math.min(size.x/Math.max(2.5,x2-x1),size.y/Math.max(2.5,y2-y1))),rotation:0,flipped:false};
}

class Pane {
  readonly root:HTMLElement;
  private title:HTMLElement; private viewport:HTMLElement; private scene:HTMLElement; private actions:HTMLElement;
  private status:HTMLElement; private choices:HTMLElement; private resize:ResizeObserver;
  private mount:LocalMount|null=null; private key=''; private port:WorkspacePort|null=null;
  private pins:readonly PlanPin[]=[]; private view:LocalView={center:{x:0,y:0},scale:1,rotation:0,flipped:false};
  private selected:PinRef|null=null; private drag:{id:number;at:Point;center:Point;moved:boolean}|null=null;
  constructor(privateSide:Side,host:HTMLElement,onPick:(p:PlanPin)=>void){
    const doc=host.ownerDocument;this.root=doc.createElement('section');host.append(this.root);this.root.dataset.pairSide=privateSide;
    this.title=doc.createElement('h4');this.viewport=doc.createElement('div');this.scene=doc.createElement('div');this.actions=doc.createElement('div');this.status=doc.createElement('p');this.choices=doc.createElement('div');
    this.viewport.className='bw-pair-viewport';this.viewport.dataset.pair='viewport';this.viewport.style.cssText='position:relative;overflow:hidden;block-size:clamp(160px,25vh,280px);touch-action:none;background:#14161a';
    this.viewport.tabIndex=0;this.viewport.setAttribute('aria-label',(privateSide==='source'?'源':'目标')+'端 PCB 局部视图，可用方向键平移');
    this.scene.dataset.pair='scene';this.scene.style.cssText='position:absolute;left:50%;top:50%;pointer-events:none;transform-origin:center';this.viewport.append(this.scene);
    this.actions.className='bw-wire-actions';this.status.setAttribute('role','status');this.status.dataset.pair='status';this.choices.dataset.pair='choices';
    for(const [id,name] of [['zoom-in','放大'],['zoom-out','缩小'],['rotate','旋转 90°'],['flip','翻面'],['fit','适应连接器']]){
      const b=doc.createElement('button');b.type='button';b.textContent=name;b.dataset.pair=id;b.onclick=()=>{
        if(!this.mount)return;
        if(id==='zoom-in'||id==='zoom-out')this.view.scale=bound(this.view.scale*(id==='zoom-in'?1.3:1/1.3));
        if(id==='rotate')this.view.rotation=(this.view.rotation+90)%360;
        if(id==='flip')this.view.flipped=!this.view.flipped;
        if(id==='fit')this.fit();this.choices.replaceChildren();this.paint();this.report();
      };this.actions.append(b);
    }
    this.root.append(this.title,this.viewport,this.actions,this.status,this.choices);
    this.resize=new ResizeObserver(()=>{if(this.mount)this.paint();});this.resize.observe(this.viewport);
    this.viewport.onkeydown=e=>{const d:Record<string,Point>={ArrowLeft:{x:32,y:0},ArrowRight:{x:-32,y:0},ArrowUp:{x:0,y:32},ArrowDown:{x:0,y:-32}};if(!this.mount||!d[e.key])return;e.preventDefault();this.pan(this.view.center,d[e.key]);};
    const at=(e:PointerEvent)=>{const r=this.viewport.getBoundingClientRect();return {x:e.clientX-r.left-this.viewport.clientLeft,y:e.clientY-r.top-this.viewport.clientTop};};
    this.viewport.onpointerdown=e=>{if(!this.mount||!e.isPrimary||e.button!==0)return;this.viewport.focus({preventScroll:true});this.viewport.setPointerCapture(e.pointerId);this.drag={id:e.pointerId,at:at(e),center:{...this.view.center},moved:false};};
    this.viewport.onpointermove=e=>{const d=this.drag;if(!d||d.id!==e.pointerId)return;const q=at(e),v={x:q.x-d.at.x,y:q.y-d.at.y};if(Math.hypot(v.x,v.y)>4)d.moved=true;if(d.moved)this.pan(d.center,v);};
    this.viewport.onpointercancel=()=>{this.drag=null;};this.viewport.onlostpointercapture=()=>{this.drag=null;};
    this.viewport.onpointerup=e=>{const d=this.drag;this.drag=null;if(!d||d.id!==e.pointerId)return;if(this.viewport.hasPointerCapture(e.pointerId))this.viewport.releasePointerCapture(e.pointerId);
      const q=at(e);if(!d.moved&&Math.hypot(q.x-d.at.x,q.y-d.at.y)<=4)this.pick(q,onPick);};
    this.title.textContent=privateSide==='source'?'源端局部 PCB':'目标端局部 PCB';
  }
  update(port:WorkspacePort,pins:readonly PlanPin[]){
    this.port=port;this.pins=pins;
    const live=pins.find(p=>p.available&&p.local&&port.resolve(p.ref)?.available);const key=live?scope(live.ref):'';
    if(key&&key===this.key&&this.mount)return;
    this.release();if(!live||pins.some(p=>scope(p.ref)!==key)){this.status.textContent='本端缺少唯一、可核实的连接器焊盘。';return;}
    let mounted:LocalMount|null=null;
    try{
      if(!port.mountLocal)throw new Error('当前工作区不提供局部 PCB 投影');
      this.sizeScene();mounted=port.mountLocal(this.scene,live.ref);const p=mounted.projection,r=live.ref;
      if(p.instanceId!==r.instanceId||p.documentId!==r.documentId||p.revision!==r.revision||p.generation!==r.generation)throw new Error('局部投影与端点修订不匹配');
      this.mount=mounted;this.key=key;if(!this.fit())throw new Error('没有源封装锚点，不能定位到连接器');
      this.paint();this.report();
    }catch(e){mounted?.release();this.mount=null;this.key='';this.status.textContent=`未显示局部 PCB：${e instanceof Error?e.message:String(e)}`;}
  }
  private size():Point{return {x:Math.max(1,this.viewport.clientWidth),y:Math.max(1,this.viewport.clientHeight)};}
  private sizeScene(){const s=this.size(),n=Math.max(s.x,s.y);this.scene.style.width=`${n}px`;this.scene.style.height=`${n}px`;this.scene.style.transform=`translate(-50%, -50%) rotate(${this.view.rotation}deg)`;return n;}
  private fit(){if(!this.mount)return false;const points=this.pins.flatMap(p=>{const a=p.available&&p.local&&this.mount!.projection.anchor(p.ref.objectId,p.ref.pinId);return a?[a]:[];});
    const fitted=fitLocal(points,this.size());if(!fitted)return false;this.view=fitted;return true;}
  private paint(){const m=this.mount;if(!m)return;const n=this.sizeScene(),b=m.projection.bounds,{center,scale,flipped,rotation}=this.view;
    m.projection.setPose({x:0,y:0,scale:1,flipped});m.surface.setCamera({x:n/2-scale*(flipped?-1:1)*(center.x-(b.minX+b.maxX)/2),y:n/2-scale*(center.y-(b.minY+b.maxY)/2),scale});
    const a=this.viewport.dataset;a.flipped=String(flipped);a.rotation=String(rotation);a.scale=String(scale);a.instanceId=m.projection.instanceId;a.generation=m.projection.generation;
    if(this.selected){const anchor=m.projection.anchor(this.selected.objectId,this.selected.pinId);if(anchor){const q=localToPixel(anchor,this.view,this.size());a.anchorX=String(q.x);a.anchorY=String(q.y);return;}}delete a.anchorX;delete a.anchorY;
  }
  private report(){const pin=this.selected&&this.pins.find(p=>identity(p.ref)===identity(this.selected!));const first=this.pins[0];
    this.status.textContent=`${pin?label(pin):first?`${first.label} / ${first.designator}`:'无端点'} · PCB ${this.view.flipped?'背面':'正面'} · ${this.view.rotation}° · ${this.view.scale.toFixed(1)} 像素/毫米。观察方向不改变配对规则。`;}
  private pan(center:Point,delta:Point){const shift=rotate(delta,-this.view.rotation);this.view.center={x:center.x-shift.x/this.view.scale*(this.view.flipped?-1:1),y:center.y-shift.y/this.view.scale};this.paint();}
  private pick(point:Point,onPick:(p:PlanPin)=>void){const m=this.mount;if(!m||!this.port)return;const local=pixelToLocal(point,this.view,this.size());const hits=m.projection.padCandidates(local.x,local.y);
    const candidates=this.pins.filter(p=>p.available&&this.port!.resolve(p.ref)?.available&&hits.some(h=>h.objectId===p.ref.objectId&&h.padId===p.ref.pinId));
    this.choices.replaceChildren();const choose=(p:PlanPin)=>{if(!this.port?.resolve(p.ref)?.available||!this.select(p.ref))return;onPick(p);};
    if(hits.length===1&&candidates.length===1){choose(candidates[0]);return;}
    if(!candidates.length){this.status.textContent='此处没有当前连接器可核实的焊盘；可改用逐针表。';return;}
    this.status.textContent=`命中 ${hits.length} 个焊盘；请选择属于本端连接器的确切引脚。`;
    for(const p of candidates){const b=this.root.ownerDocument.createElement('button');b.type='button';b.dataset.pair='candidate';b.dataset.pinId=p.ref.pinId;b.textContent=`${label(p)} · 引脚 ${p.ref.pinId}`;b.onclick=()=>choose(p);this.choices.append(b);}
  }
  select(ref:PinRef|null){const m=this.mount;if(!m)return false;
    // Repainting the surrounding table must not erase a pending overlap choice or reset either camera.
    if(ref&&this.selected&&identity(ref)===identity(this.selected)&&this.port?.resolve(ref)?.available)return true;
    if(!ref&&!this.selected)return false;
    this.choices.replaceChildren();
    const ok=!!ref&&scope(ref)===this.key&&this.pins.some(p=>identity(p.ref)===identity(ref))&&!!this.port?.resolve(ref)?.available&&m.projection.highlightPad(ref.objectId,ref.pinId);
    this.selected=ok?ref:null;if(!ok)m.projection.highlight(null);this.viewport.dataset.pinId=this.selected?.pinId||'';this.paint();this.report();return ok;}
  private release(){this.mount?.release();this.mount=null;this.key='';this.selected=null;this.drag=null;this.choices.replaceChildren();for(const k of ['flipped','rotation','scale','pinId','instanceId','generation','anchorX','anchorY'])delete this.viewport.dataset[k];}
  close(){this.resize.disconnect();this.release();this.root.remove();}
}

/** A local camera/selection pair; never contains a connection store or a domain command. */
export class PairViews {
  private host:HTMLElement;private source:Pane|null=null;private target:Pane|null=null;private onPick:Pick=()=>{};
  constructor(host:HTMLElement){this.host=host;host.classList.add('bw-pair-grid');}
  update(port:WorkspacePort,sources:readonly PlanPin[],targets:readonly PlanPin[],onPick:Pick){
    this.onPick=onPick;this.source??=new Pane('source',this.host,p=>this.onPick('source',p));this.target??=new Pane('target',this.host,p=>this.onPick('target',p));
    this.source.update(port,sources);this.target.update(port,targets);
  }
  select(from:PinRef|null,to:PinRef|null){this.source?.select(from);this.target?.select(to);}
  close(){this.source?.close();this.target?.close();this.source=this.target=null;}
}
