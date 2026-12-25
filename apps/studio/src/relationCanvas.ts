// One camera maps the relation plane (mm, +Y down) to CSS pixels. None of
// these display transforms change a source board or an assembly placement.
import { createRelationSurface, DomainCoordinator, resolveScopedDevice, scopedObjectId } from './docIndex.ts';
import type { BoardProjection, ScopedBoard, ProjectState } from './docIndex.ts';

type Point = { x: number; y: number };
type Box = { minX: number; minY: number; maxX: number; maxY: number };
type Camera = Point & { scale: number };
type Pose = Camera & { flipped: boolean };
export interface PinRef {
  readonly instanceId:string; readonly projectId:string; readonly documentId:string;
  readonly componentId:string; readonly objectId:string; readonly pinId:string;
  readonly revision:string; readonly generation:string;
}
const samePin=(a:PinRef,b:PinRef)=>a.instanceId===b.instanceId && a.projectId===b.projectId && a.documentId===b.documentId &&
  a.componentId===b.componentId && a.objectId===b.objectId && a.pinId===b.pinId && a.revision===b.revision && a.generation===b.generation;
const stated=(v:{kind:string;value?:string})=>v.kind==='value'&&v.value?.trim()?v.value:'未知';
interface PinRow {ref:PinRef; number:string; name:string; net:string; available:boolean}
interface PinChoice extends PinRow {label:string;designator:string;face:string}
interface Entry { board: ScopedBoard; projection: BoardProjection; label: string; badge: HTMLElement; pose: Pose }
interface Gesture { pointer: number; start: Point; at: Point; kind: 'pan'|'board'|'ambiguous'; id?: string; moved: boolean }
const mid = (b: Box): Point => ({ x: b.minX / 2 + b.maxX / 2, y: b.minY / 2 + b.maxY / 2 });
const inside = (p: Point, b: Box) => p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
export function projectPoint(p: Point, b: Box, pose: Pose, camera: Camera): Point {
  const c = mid(b), k = pose.scale;
  return { x: camera.x + (pose.x + (p.x-c.x)*k*(pose.flipped?-1:1))*camera.scale,
    y: camera.y + (pose.y + (p.y-c.y)*k)*camera.scale };
}
export function unprojectPoint(p: Point, b: Box, pose: Pose, camera: Camera): Point {
  const c = mid(b); return { x: c.x + ((p.x-camera.x)/camera.scale-pose.x)/pose.scale*(pose.flipped?-1:1),
    y: c.y + ((p.y-camera.y)/camera.scale-pose.y)/pose.scale };
}
export class RelationCanvas {
  private readonly surface: ReturnType<typeof createRelationSurface>;
  private entries = new Map<string, Entry>();
  private camera: Camera = { x:0, y:0, scale:1 };
  private active: string | null = null;
  private selected: {instanceId:string; documentId:string; objectId:string; designator:string; revision:string} | null = null;
  private pinMode=false;
  private pin:PinRef|null=null;
  private pendingPins:PinChoice[]=[];
  private tableObject:string|null=null;
  private gesture: Gesture | null = null;
  private coordinator: DomainCoordinator | null = null;
  private moves = 0;
  private alive = true;
  private source: string | null = null;
  private message = '选择板设计和 PCB 后添加到画布。';
  private handlers = new AbortController();
  private observer: ResizeObserver;
  private readonly pinBadge: HTMLElement;
  constructor(private host: HTMLElement, private changed: ()=>void) {
    this.surface=createRelationSurface(host);
    this.pinBadge=document.createElement('span');this.pinBadge.className='relation-pin-focus';this.pinBadge.hidden=true;host.append(this.pinBadge);
    const opt={signal:this.handlers.signal}; host.tabIndex=0; host.style.touchAction='none';
    host.addEventListener('pointerdown',this.down,opt); host.addEventListener('pointermove',this.move,opt);
    host.addEventListener('pointerup',this.up,opt); host.addEventListener('pointercancel',this.cancel,opt);
    host.addEventListener('lostpointercapture',this.cancel,opt);
    host.addEventListener('keydown',e=>{if(e.key==='Escape'&&this.gesture){this.cancelGesture();e.preventDefault();}},opt);
    host.addEventListener('wheel',e=>{if(this.gesture)return; e.preventDefault();const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?host.clientHeight:1);this.zoomAt(this.point(e),Math.exp(-clamp(delta,-480,480)*.0015));},{...opt,passive:false});
    this.observer=new ResizeObserver(()=>{if(this.alive)this.paint();});this.observer.observe(host);
  }
  view(){const e=this.active?this.entries.get(this.active):undefined;
    const devices=e && this.pinMode ? (e.board.index.devicesByDocument.get(e.projection.documentId)??[]).map(d=>({componentId:d.deviceId,objectId:scopedObjectId(e.projection.documentId,d.deviceId)??d.deviceId,designator:stated(d.designator)})) : [];
    return { pinMode:this.pinMode, pin:this.pin?{...this.pin}:null, pinRows:e&&this.pinMode?this.rows(e,this.tableObject):[], devices, tableObject:this.tableObject,
      pendingPins:this.pendingPins.map(p=>({...p,ref:{...p.ref}})), canLocatePin:!!this.pin&&!!this.resolvePin(this.pin), instances:[...this.entries].map(([id,e])=>({id,label:e.label,documentId:e.projection.documentId,generation:e.projection.generation,bounds:{...e.projection.bounds},...e.pose})),
    activeId:this.active, selection:this.selected?{...this.selected}:null, canUndo:this.moves>0, message:this.message,camera:{...this.camera},layoutRevision:this.coordinator?.revision??0 };}
  add(board:ScopedBoard,documentId:string,label:string){
    if(!this.alive||this.entries.size>=8||this.entries.has(board.instanceId))throw Error('实例无效、重复或画布已达 8 个实例上限。');
    if(this.source!==null&&this.source!==board.provenance.archiveSha256)throw Error('工程来源已变化，请重新打开关系画布。');
    const doc=board.documents.find(d=>d.documentId===documentId);
    if(!doc||board.boardRef!==board.snapshot.boardDesignId||board.instanceId!==board.snapshot.boardInstanceId||board.index.documentById.get(documentId)?.docType!=='pcb')throw Error('来源未核实，不能添加此 PCB。');
    const projection=this.surface.mount({instanceId:board.instanceId,documentId,revision:board.snapshot.snapshotRevision,generation:crypto.randomUUID(),files:new Map([[doc.fileName,new TextEncoder().encode(doc.text)]])});
    let badge: HTMLElement|undefined;
    try {
      if(!projection.mmPerUnit||!Number.isFinite(projection.mmPerUnit))throw Error('板单位未知，不能在真实比例画布中比较。');
      this.cancelGesture();const b=projection.bounds; const width=b.maxX-b.minX;
      const right=Math.max(...[...this.entries.values()].map(e=>e.pose.x+(e.projection.bounds.maxX-e.projection.bounds.minX)*e.pose.scale/2));
      const pose={x:this.entries.size?right+8+width/2:0,y:0,scale:1,flipped:false};
      badge=document.createElement('span');badge.className='relation-board-label';badge.style.pointerEvents='none';this.host.append(badge);
      this.entries.set(board.instanceId,{board,projection,label,badge,pose});this.rebuildMembership();this.source=board.provenance.archiveSha256;
    }catch(error){this.entries.delete(board.instanceId);badge?.remove();projection.release();throw error;}
    this.dropHighlight();this.active=board.instanceId;this.message='实例已加入；布局撤销从当前实例集合开始。';this.fitAll();
  }
  private rebuildMembership(){
    // Membership changes begin a new editing baseline. The coordinator owns
    // committed relation positions; it is never given a fabricated wire or pose.
    const entries=[...this.entries.values()];if(!entries.length){this.coordinator=null;this.moves=0;return;}
    const designs=new Map<string,ProjectState['designs'][number]>();for(const e of entries)if(!designs.has(e.board.boardRef))designs.set(e.board.boardRef,{designId:e.board.boardRef,displayName:e.label,currentSnapshot:e.board.domain,historySnapshots:[]});
    const state: ProjectState={projectId:entries[0].board.snapshot.projectId,deviceId:'relation-workspace',revision:(this.coordinator?.revision??0)+1,designs:[...designs.values()],
      instances:entries.map(e=>({instanceId:e.board.instanceId,designId:e.board.boardRef,displayName:e.label})),connections:[],notes:[],resources:[],schemes:[],
      layouts:[{layoutId:'relation',positions:entries.map(e=>({instanceId:e.board.instanceId,point:{x:e.pose.x,y:e.pose.y}}))}]};
    this.coordinator=new DomainCoordinator(state);this.moves=0;
  }
  private syncLayout(p:ProjectState){for(const row of p.layouts[0]?.positions??[]){const e=this.entries.get(row.instanceId);if(e)Object.assign(e.pose,row.point);}}
  private layout(id:string,point:Point){const c=this.coordinator;if(!c||!Number.isFinite(point.x)||!Number.isFinite(point.y))return;
    const state=c.read(),layout=state.layouts[0];if(!layout)return;const previous=layout.positions.find(p=>p.instanceId===id);if(!previous||(previous.point.x===point.x&&previous.point.y===point.y))return;
    const next=c.execute({expectedRevision:c.revision,label:'移动板实例',operations:[{type:'setLayouts',value:[{...layout,positions:layout.positions.map(p=>p.instanceId===id?{instanceId:id,point}:p)}]}]});
    this.pendingPins=[];this.syncLayout(next);this.moves++;this.message='已移动一个板实例，可撤销。';
  }
  undo(){this.cancelGesture();if(!this.moves||!this.coordinator)return;this.pendingPins=[];this.syncLayout(this.coordinator.undo(this.coordinator.revision));this.moves--;this.message='已撤销一次布局移动。';this.refresh();}
  private dropHighlight(){if(this.selected)this.entries.get(this.selected.instanceId)?.projection.highlight(null);this.selected=null;this.pin=null;this.tableObject=null;this.pendingPins=[];}
  setPickMode(mode:'component'|'pin'){if(this.pinMode===(mode==='pin'))return;this.cancelGesture();this.dropHighlight();this.pinMode=mode==='pin';this.message=this.pinMode?'点击有来源的焊盘，或选择器件查阅引脚表。':'点击有来源的焊盘区域可选中器件。';this.refresh();}
  private rows(e:Entry,componentId:string|null):PinRow[]{
    if(!componentId)return [];const device=e.board.index.deviceById.get(componentId), doc=e.projection.documentId;
    if(!device||device.documentId!==doc||device.pins.kind!=='present')return [];
    const objectId=scopedObjectId(doc,componentId);if(!objectId)return [];
    return device.pins.items.map(p=>({ref:{instanceId:e.board.instanceId,projectId:e.board.snapshot.projectId,documentId:doc,componentId,objectId,pinId:p.pinId,revision:e.board.snapshot.snapshotRevision,generation:e.projection.generation},
      number:stated(p.number),name:stated(p.name),net:stated(p.netName),available:!!e.projection.anchor(objectId,p.pinId)}));
  }
  private resolvePin(ref:PinRef){const e=this.entries.get(ref.instanceId);if(!this.alive||!this.pinMode||!e||e.projection.instanceId!==ref.instanceId||this.source!==e.board.provenance.archiveSha256||
      ref.generation!==e.projection.generation||ref.revision!==e.projection.revision||ref.revision!==e.board.snapshot.snapshotRevision||ref.projectId!==e.board.snapshot.projectId||ref.documentId!==e.projection.documentId||scopedObjectId(ref.documentId,ref.componentId)!==ref.objectId)return null;
    const device=e.board.index.deviceById.get(ref.componentId);if(!device||device.documentId!==ref.documentId||device.pins.kind!=='present'||device.pins.items.filter(p=>p.pinId===ref.pinId).length!==1||device.designator.kind!=='value')return null;
    const designator=device.designator.value, gate=resolveScopedDevice(e.board,{documentId:ref.documentId,snapshotRevision:ref.revision,designator});if(gate.status!=='allowed'||gate.deviceId!==ref.componentId)return null;
    const record=device.pins.items.find(p=>p.pinId===ref.pinId)!;
    const anchor=e.projection.anchor(ref.objectId,ref.pinId);return anchor?{e,anchor,designator,record}:null;
  }
  showPins(componentId:string){this.dropHighlight();const e=this.active?this.entries.get(this.active):undefined;if(e&&this.pinMode&&e.board.index.deviceById.get(componentId)?.documentId===e.projection.documentId)this.tableObject=componentId;this.message=this.tableObject?'已列出来源记录。选择可定位的引脚行以高亮。':'请选择当前实例的器件。';this.refresh();}
  private applyPin(ref:PinRef){const resolved=this.resolvePin(ref);if(!resolved)return false;const {e,designator}=resolved;
    if(!e.projection.highlightPad(ref.objectId,ref.pinId))return false;
    this.active=ref.instanceId;this.pin={...ref};this.tableObject=ref.componentId;
    this.selected={instanceId:ref.instanceId,documentId:ref.documentId,objectId:ref.objectId,designator,revision:ref.revision};return true;
  }
  selectPin(ref:PinRef){const allowed=this.pendingPins.some(p=>samePin(p.ref,ref))||(this.active===ref.instanceId&&this.tableObject===ref.componentId);
    this.dropHighlight();if(allowed&&this.applyPin(ref))this.message='已高亮所选焊盘；镜头未移动。';else this.message='引脚来源已失效或无唯一可见锚点，请重新选针。';this.refresh();}
  locatePin(){const r=this.pin,hit=r&&this.resolvePin(r);if(!r||!hit||this.active!==r.instanceId||!hit.e.projection.highlightPad(r.objectId,r.pinId)){this.dropHighlight();this.message='当前引脚不可定位，请重新选择。';this.refresh();return;}
    const e=hit.e,world=projectPoint(hit.anchor,e.projection.bounds,e.pose,{x:0,y:0,scale:1}),scale=Math.max(this.camera.scale,Math.min(500,32/e.pose.scale));
    this.camera={x:this.host.clientWidth/2-world.x*scale,y:this.host.clientHeight/2-world.y*scale,scale};this.message='已定位到当前实例的所选焊盘。';this.refresh();}
  private pickPin(p:Point){const boards=this.under(p), choices:PinChoice[]=[];let uncertain=false;
    for(const {e,local} of boards){const hits=e.projection.padCandidates(local.x,local.y);if(!hits.length){uncertain=true;continue;}
      for(const h of hits){const componentId='cmp:'+e.projection.documentId+':'+h.objectId;
        const row=this.rows(e,componentId).find(q=>q.ref.pinId===h.padId);if(!row||!this.resolvePin(row.ref)){uncertain=true;continue;}
        choices.push({...row,label:e.label,designator:h.designator,face:e.pose.flipped?'背面':'正面'});}}
    if(choices.length===1&&!uncertain&&this.applyPin(choices[0].ref)){this.message='已按铜焊盘选中对应引脚；镜头未移动。';return;}
    if(choices.length&&(!uncertain||boards.length>1)){this.pendingPins=choices;this.message='命中区域有重叠，请按实例和源引脚选择；未自动高亮。';}
    else this.message='此处没有唯一可核实的引脚。';
  }
  activate(id:string){if(!this.entries.has(id))return;this.cancelGesture();if(this.active!==id)this.dropHighlight();this.active=id;this.refresh();}
  removeActive(){this.cancelGesture();const e=this.active&&this.entries.get(this.active);if(!e)return;this.dropHighlight();this.entries.delete(e.board.instanceId);e.projection.release();e.badge.remove();this.active=this.entries.keys().next().value??null;this.rebuildMembership();this.message='已移出画布；源板未改动。';this.refresh();}
  moveActive(dx:number,dy:number){this.cancelGesture();const e=this.active&&this.entries.get(this.active);if(!e)return;this.layout(e.board.instanceId,{x:e.pose.x+dx,y:e.pose.y+dy});this.refresh();}
  zoomActive(factor:number){this.cancelGesture();const e=this.active&&this.entries.get(this.active);if(!e||!Number.isFinite(factor)||factor<=0)return;this.pendingPins=[];e.pose.scale=clamp(e.pose.scale*factor,.125,8);this.refresh();}
  resetActiveScale(){this.cancelGesture();const e=this.active&&this.entries.get(this.active);if(e){this.pendingPins=[];e.pose.scale=1;this.refresh();}}
  flipActive(){this.cancelGesture();const e=this.active&&this.entries.get(this.active);if(e){this.pendingPins=[];e.pose.flipped=!e.pose.flipped;this.refresh();}}
  panCamera(dx:number,dy:number){this.cancelGesture();this.pendingPins=[];this.camera={...this.camera,x:this.camera.x+dx,y:this.camera.y+dy};this.refresh();}
  private zoomAt(p:Point,factor:number){if(!Number.isFinite(factor)||factor<=0)return;const old=this.camera,k=clamp(old.scale*factor,.1,500),m=k/old.scale;
    this.pendingPins=[];this.camera={x:p.x-(p.x-old.x)*m,y:p.y-(p.y-old.y)*m,scale:k};this.refresh();}
  zoomCamera(factor:number){this.cancelGesture();this.zoomAt({x:this.host.clientWidth/2,y:this.host.clientHeight/2},factor);}
  fitAll(){this.cancelGesture();this.pendingPins=[];const items=[...this.entries.values()];const w=this.host.clientWidth,h=this.host.clientHeight;if(items.length&&w>0&&h>0){let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;for(const e of items){const b=e.projection.bounds,rx=(b.maxX-b.minX)*e.pose.scale/2,ry=(b.maxY-b.minY)*e.pose.scale/2;left=Math.min(left,e.pose.x-rx);right=Math.max(right,e.pose.x+rx);top=Math.min(top,e.pose.y-ry);bottom=Math.max(bottom,e.pose.y+ry);}const k=clamp(Math.min(Math.max(1,w-72)/Math.max(1,right-left),Math.max(1,h-104)/Math.max(1,bottom-top)),.1,500);this.camera={x:w/2-k*(left+right)/2,y:h/2+10-k*(top+bottom)/2,scale:k};}this.refresh();}
  private paint(){this.surface.setCamera(this.camera);for(const e of this.entries.values()){const b=e.projection.bounds,p=e.pose;e.projection.setPose(p);const left=this.camera.x+(p.x-(b.maxX-b.minX)*p.scale/2)*this.camera.scale,top=this.camera.y+(p.y-(b.maxY-b.minY)*p.scale/2)*this.camera.scale;
    e.badge.textContent=`${e.label} · ${p.flipped?'背面':'正面'} · ×${Number(p.scale.toFixed(2))}`;e.badge.style.left=`${left}px`;e.badge.style.top=`${top}px`;e.badge.dataset.active=String(this.active===e.board.instanceId);}
    // The label follows drag previews and resizes even when the inspector isn't repainted.
    const r=this.pin, hit=r&&this.resolvePin(r);this.pinBadge.hidden=!hit;
    if(r&&hit){const at=projectPoint(hit.anchor,hit.e.projection.bounds,hit.e.pose,this.camera);this.pinBadge.style.left=at.x+'px';this.pinBadge.style.top=at.y+'px';this.pinBadge.textContent=hit.designator+' · '+stated(hit.record.number);}
  }
  private refresh(){if(this.alive){this.paint();this.changed();}}
  private point(event:{clientX:number;clientY:number}):Point {const r=this.host.getBoundingClientRect();return {x:event.clientX-r.left-this.host.clientLeft,y:event.clientY-r.top-this.host.clientTop};}
  private under(p:Point){return [...this.entries.values()].map(e=>({e,local:unprojectPoint(p,e.projection.bounds,e.pose,this.camera)})).filter(v=>inside(v.local,v.e.projection.bounds));}
  private pick(p:Point){this.dropHighlight();if(this.pinMode){this.pickPin(p);return;}const hits=this.under(p);if(hits.length!==1){this.message=hits.length?'板实例重叠，未选择器件。':'未命中板实例。';return;}const {e,local}=hits[0];this.active=e.board.instanceId;const found=e.projection.candidates(local.x,local.y);if(found.length!==1){this.message=found.length?'器件命中不唯一，未高亮。':'未命中可确认的器件。';return;}const hit=found[0],revision=e.board.snapshot.snapshotRevision,documentId=e.projection.documentId;
    const check=resolveScopedDevice(e.board,{snapshotRevision:revision,documentId,designator:hit.designator});if(check.status!=='allowed'||scopedObjectId(documentId,check.deviceId)!==hit.objectId||e.projection.revision!==revision||!e.projection.highlight(hit.objectId)){this.message='器件来源、可见性或修订不一致，未高亮。';return;}
    this.selected={instanceId:this.active,documentId,objectId:hit.objectId,designator:hit.designator,revision};this.message=`已选 ${e.label} / ${hit.designator}；镜头未移动。`;
  }
  /** Return only a known source pin on this live instance, never a bbox midpoint. */
  screenAnchor(instanceId:string,objectId:string,padId:string):Point|null {const e=this.entries.get(instanceId);if(!this.alive||!e)return null;const d=e.board.index.deviceById.get(`cmp:${e.projection.documentId}:${objectId}`);if(!d||d.pins.kind!=='present'||!d.pins.items.some(p=>p.pinId===padId))return null;const anchor=e.projection.anchor(objectId,padId);return anchor?projectPoint(anchor,e.projection.bounds,e.pose,this.camera):null;}
  private down=(ev:PointerEvent)=>{if(this.gesture||!ev.isPrimary||(ev.button!==0&&ev.button!==1))return;const p=this.point(ev),hits=this.under(p),e=hits.length===1?hits[0].e:null;const pan=ev.button===1||!hits.length;this.host.focus({preventScroll:true});this.gesture={pointer:ev.pointerId,start:p,at:pan?{...this.camera}:e?{...e.pose}:{x:0,y:0},kind:pan?'pan':e?'board':'ambiguous',id:e?.board.instanceId,moved:false};this.host.setPointerCapture(ev.pointerId);ev.preventDefault();};
  private move=(ev:PointerEvent)=>{const g=this.gesture;if(!g||g.pointer!==ev.pointerId)return;const p=this.point(ev),dx=p.x-g.start.x,dy=p.y-g.start.y;if(!g.moved&&Math.hypot(dx,dy)<4)return;g.moved=true;this.pendingPins=[];if(g.kind==='pan'){this.camera.x=g.at.x+dx;this.camera.y=g.at.y+dy;}else if(g.kind==='board'){const e=this.entries.get(g.id!)!;this.active=e.board.instanceId;if(this.selected?.instanceId!==this.active)this.dropHighlight();e.pose.x=g.at.x+dx/this.camera.scale;e.pose.y=g.at.y+dy/this.camera.scale;}this.paint();};
  private up=(ev:PointerEvent)=>{const g=this.gesture;if(!g||g.pointer!==ev.pointerId)return;this.gesture=null;if(g.moved&&g.kind==='board'){const e=this.entries.get(g.id!)!;this.layout(g.id!,{x:e.pose.x,y:e.pose.y});}else if(!g.moved&&ev.button===0)this.pick(this.point(ev));if(this.host.hasPointerCapture(ev.pointerId))this.host.releasePointerCapture(ev.pointerId);this.refresh();};
  private cancel=(ev:PointerEvent)=>{if(this.gesture?.pointer===ev.pointerId)this.cancelGesture();};
  private cancelGesture(){const g=this.gesture;if(!g)return;this.gesture=null;if(g.kind==='board'){const e=this.entries.get(g.id!);if(e){e.pose.x=g.at.x;e.pose.y=g.at.y;}}else if(g.kind==='pan'){this.camera.x=g.at.x;this.camera.y=g.at.y;}if(this.host.hasPointerCapture(g.pointer))this.host.releasePointerCapture(g.pointer);this.refresh();}
  destroy(){if(!this.alive)return;this.alive=false;this.gesture=null;this.handlers.abort();this.observer.disconnect();this.dropHighlight();for(const e of this.entries.values()){e.projection.release();e.badge.remove();}this.entries.clear();this.coordinator=null;this.pinBadge.remove();this.surface.destroy();}
}
