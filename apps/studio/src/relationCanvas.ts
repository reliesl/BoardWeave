// One camera maps the relation plane (mm, +Y down) to CSS pixels. None of
// these display transforms change a source board or an assembly placement.
import { createRelationSurface, DomainCoordinator, resolveScopedDevice, scopedObjectId } from './docIndex.ts';
import type { BoardProjection, ScopedBoard, ProjectState, InstanceEndpointRef, Command } from './docIndex.ts';
import { resolveSchematicLink } from './schematicLink.ts';
import { createViewer, endpointKey, connectionStatuses } from './docIndex.ts';
import { PinPreviewGate, type WorkspacePort, type PlanPin, type WirePreviewLine, type WorkspaceTraceRequest, type TraceDisplayInfo } from './workspacePort.ts';
import { WireOverlay, type WireRoute, type WireOverlayState, type OverlayWire, type WireAnchor } from './wireRoute.ts';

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
  // Counts committed user actions for this membership baseline, not camera changes.
  private moves = 0;
  private historyLabels:string[]=[];
  private gate=new PinPreviewGate(()=>this.coordinator,r=>!!this.resolvePin(r));
  private drafts:readonly WirePreviewLine[]=[];
  private pinCache:PlanPin[]|null=null;
  private projectCache:ProjectState|null=null;
  private overlay:WireOverlay|null=null;
  private wireId:string|null=null;
  private validityState:ProjectState|null=null;
  private deviceValidity=new Map<string,boolean>();
  private planValidity=new Map<string,boolean>();
  private onWireChoose:((id:string)=>void)|null=null;
  private lod:WireOverlayState['lod']='auto';
  private folded=new Set<string>();
  private expanded=new Set<string>();
  private traceHome:{camera:Camera;pin:PinRef|null;active:string|null}|null=null;
  private traceRevision:number|null=null;private traceIds:ReadonlySet<string>|undefined;
  private docViewer:ReturnType<typeof createViewer>|null=null;
  private docTicket=0;
  private docHost:HTMLElement|null=null;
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
    this.invalidateWorkspacePreview();this.resetTrace();this.closePeripheral();this.pinCache=null;this.historyLabels=[];
    const previous=this.project();this.projectCache=null;
    // Membership changes begin a new editing baseline. The coordinator owns
    // committed relation positions; it is never given a fabricated wire or pose.
    const entries=[...this.entries.values()];if(!entries.length){this.coordinator=null;this.moves=0;return;}
    const designs=new Map<string,ProjectState['designs'][number]>();for(const e of entries)if(!designs.has(e.board.boardRef))designs.set(e.board.boardRef,{designId:e.board.boardRef,displayName:e.label,currentSnapshot:previous?.designs.find(d=>d.designId===e.board.boardRef)?.currentSnapshot??e.board.domain,historySnapshots:[]});
    const state: ProjectState={projectId:entries[0].board.snapshot.projectId,deviceId:previous?.deviceId??'relation-workspace',...(previous?.deviceContext?{deviceContext:previous.deviceContext}:{}),revision:(this.coordinator?.revision??0)+1,designs:[...designs.values()],
      instances:entries.map(e=>({instanceId:e.board.instanceId,designId:e.board.boardRef,displayName:e.label})),connections:previous?.connections??[],notes:previous?.notes??[],resources:previous?.resources??[],schemes:previous?.schemes??[],
      layouts:[{layoutId:'relation',positions:entries.map(e=>({instanceId:e.board.instanceId,point:{x:e.pose.x,y:e.pose.y}}))}]};
    this.coordinator=new DomainCoordinator(state);this.moves=0;
  }
  private syncLayout(p:ProjectState){for(const row of p.layouts[0]?.positions??[]){const e=this.entries.get(row.instanceId);if(e)Object.assign(e.pose,row.point);}}
  private layout(id:string,point:Point){const c=this.coordinator;if(!c||!Number.isFinite(point.x)||!Number.isFinite(point.y))return;
    const state=c.read(),layout=state.layouts[0];if(!layout)return;const previous=layout.positions.find(p=>p.instanceId===id);if(!previous||(previous.point.x===point.x&&previous.point.y===point.y))return;
    const next=c.execute({expectedRevision:c.revision,label:'移动板实例',operations:[{type:'setLayouts',value:[{...layout,positions:layout.positions.map(p=>p.instanceId===id?{instanceId:id,point}:p)}]}]});
    this.invalidateWorkspacePreview();this.resetTrace();this.pendingPins=[];this.syncLayout(next);this.moves++;this.historyLabels.push('移动实例');this.message='已移动一个板实例，可撤销。';
  }
  undo(){this.cancelGesture();if(!this.moves||!this.coordinator)return;this.invalidateWorkspacePreview();this.resetTrace();this.pendingPins=[];this.syncLayout(this.coordinator.undo(this.coordinator.revision));this.moves--;this.message='已撤销：'+(this.historyLabels.pop()??'最近一次操作')+'。';this.refresh();}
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
  removeActive(){this.cancelGesture();const e=this.active&&this.entries.get(this.active);if(!e)return;if(this.project()?.connections.some(c=>c.endpoints.some(p=>p?.instanceId===e.board.instanceId))){throw Error('实例仍被规划接线引用，请先撤销或明确移除相关规划。');}this.dropHighlight();this.entries.delete(e.board.instanceId);e.projection.release();e.badge.remove();this.active=this.entries.keys().next().value??null;this.rebuildMembership();this.message='已移出画布；源板未改动。';this.refresh();}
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
    this.drawWires();
    // The label follows drag previews and resizes even when the inspector isn't repainted.
    const r=this.pin, hit=r&&this.resolvePin(r);this.pinBadge.hidden=!hit;
    if(r&&hit){const at=projectPoint(hit.anchor,hit.e.projection.bounds,hit.e.pose,this.camera);this.pinBadge.style.left=at.x+'px';this.pinBadge.style.top=at.y+'px';this.pinBadge.textContent=hit.designator+' · '+stated(hit.record.number);}
  }
  private invalidateWorkspacePreview(){this.gate.cancel();this.drafts=[];}
  private project(){const c=this.coordinator;if(!this.alive||!c)return null;
    if(!this.projectCache||this.projectCache.revision!==c.revision)this.projectCache=c.read();return this.projectCache;
  }
  private planPins():readonly PlanPin[]{
    if(!this.alive)return [];if(this.pinCache)return this.pinCache;
    const pins:PlanPin[]=[];for(const e of this.entries.values())for(const d of e.board.index.devicesByDocument.get(e.projection.documentId)??[]){
      for(const p of this.rows(e,d.deviceId))pins.push({...p,label:e.label,designator:stated(d.designator),local:e.projection.anchor(p.ref.objectId,p.ref.pinId)});
    }return this.pinCache=pins;
  }
  private findPin(ref:InstanceEndpointRef){return this.planPins().find(p=>p.ref.instanceId===ref.instanceId&&p.ref.documentId===ref.documentId&&p.ref.componentId===ref.componentId&&p.ref.pinId===ref.pinId&&p.ref.projectId===ref.projectId)??null;}
  private resolvePlan(ref:PinRef){const p=this.findPin(ref);return p&&samePin(p.ref,ref)&&this.resolvePin(ref)?p:null;}
  private liveCommand(command:Command,refs:readonly PinRef[]){
    const state=this.project();if(!state)throw Error('工程已关闭。');
    const keys=new Set(refs.map(r=>endpointKey({instanceId:r.instanceId,projectId:r.projectId,documentId:r.documentId,componentId:r.componentId,pinId:r.pinId})));
    for(const op of command.operations){
      if(op.type==='recordDeviceEvidence'||op.type==='reviewDeviceEvidence')throw Error('独立设备依据必须通过专用登记或复核入口。');
      if(op.type==='addConnection'){
        const c=op.connection,unboundDraft=c.state==='draft'&&c.endpoints[0]!==null&&c.endpoints[1]===null&&c.evidence.length===0;
        if(!c.planning||c.confirmation||c.evidence.some(e=>e.kind!=='planning')||!c.endpoints.every(p=>p?keys.has(endpointKey(p)):unboundDraft))throw Error('端点未核实；只有显式草稿允许终点待绑定。');
      }else if('connectionId' in op){const c=state.connections.find(c=>c.connectionId===op.connectionId);if(!c||c.evidence.some(e=>e.kind!=='planning'))throw Error('此入口不改变设备依据。');
        if(!c.endpoints.every(p=>p?keys.has(endpointKey(p)):c.state==='draft'))throw Error('待修改接线的原端点未重新核实。');
        if(op.type==='setConnectionEndpoints'&&!op.endpoints.every(p=>p&&keys.has(endpointKey(p))))throw Error('新端点未核实。');
      }else throw Error('规划面板不能修改快照、装配或其他工程数据。');
    }
  }
  private checkEvidenceCommand(cmd:Command,refs:readonly PinRef[]){
    const p=this.project(),op=cmd.operations[0];if(!p||cmd.operations.length!==1||!op||(op.type!=='recordDeviceEvidence'&&op.type!=='reviewDeviceEvidence'))throw Error('设备依据须单独预览、单独应用。');
    const ends=op.type==='recordDeviceEvidence'?op.evidence.endpoints.map(e=>e.endpoint):p.connections.find(c=>c.connectionId===op.connectionId)?.endpoints;
    if(!ends||ends.length!==2||refs.length!==2||!ends.every(e=>e&&refs.some(r=>r.projectId===e.projectId&&r.instanceId===e.instanceId&&r.documentId===e.documentId&&r.componentId===e.componentId&&r.pinId===e.pinId)))throw Error('设备依据与本次核对的两端不一致。');
  }
  private linked(r:PinRef){const e=this.entries.get(r.instanceId),pin=this.findPin(r);
    if(!e||!pin||!samePin(pin.ref,r)||!this.alive||e.projection.generation!==r.generation||e.projection.revision!==r.revision)return {ok:false as const,reason:'源端点已失效。'};
    return resolveSchematicLink(e.board,r);
  }
  private documentRows(instanceId:string){const e=this.entries.get(instanceId);return (e?.board.index.documents??[]).map(d=>({id:d.documentId,title:stated(d.title),kind:d.docType,available:d.state==='parsed'&&!!e?.board.documents.some(p=>p.documentId===d.documentId)}));}
  private closePeripheral(){++this.docTicket;this.docViewer?.destroy();this.docViewer=null;if(this.docHost){this.docHost.replaceChildren();this.docHost.hidden=true;delete this.docHost.dataset.instanceId;delete this.docHost.dataset.documentId;delete this.docHost.dataset.objectId;delete this.docHost.dataset.status;}}
  private async inspectDocument(instanceId:string,documentId:string,linked?:{ref:PinRef;locate:boolean}){const entry=this.entries.get(instanceId),doc=entry?.board.documents.find(d=>d.documentId===documentId),host=this.docHost;
    if(!this.alive||!entry||!doc||!host)throw Error('来源文档不可用，不能打开。');this.closePeripheral();const ticket=this.docTicket;
    const title=document.createElement('p'),mount=document.createElement('div');mount.className='bw-document-view';host.hidden=false;host.dataset.instanceId=instanceId;host.dataset.documentId='';host.dataset.objectId='';host.dataset.status='loading';host.append(title,mount);const name=this.documentRows(instanceId).find(d=>d.id===documentId)?.title??documentId;title.textContent=entry.label+' / '+name+' · 正在读取来源文档';
    try{const viewer=createViewer(mount,{lang:'zh',chrome:{left:false,right:false,toolbar:true,annotations:false}});this.docViewer=viewer;const receipt=await viewer.loadScopedAndWait({files:new Map([[doc.fileName,new TextEncoder().encode(doc.text)]]),openDocumentId:documentId},'peripheral-'+ticket);
      if(ticket!==this.docTicket)return;if(receipt.status!=='loaded'||receipt.documentId!==doc.documentId)throw Error('未能核实所打开的源文档。');host.dataset.documentId=receipt.documentId;host.dataset.status='opened';title.textContent=entry.label+' / '+name+' · 来源文档 '+documentId+'（仅查阅，不扩充原路径）';
      if(linked){const mapping=this.linked(linked.ref);if(!mapping.ok||mapping.documentId!==doc.documentId)throw Error('对应关系已失效。');
        const target=entry.board.index.deviceById.get(mapping.componentId);if(!target||target.designator.kind!=='value')throw Error('原理图器件没有已核实的位号。');
        const expected={documentId,objectId:mapping.objectId,designator:target.designator.value},generation='peripheral-'+ticket;
        const selected=viewer.highlightCurrent(expected,generation);if(selected.status!=='highlighted'||selected.objectId!==expected.objectId||selected.documentId!==documentId)throw Error('原理图未命中已验证的器件。');
        if(linked.locate&&viewer.locateCurrent(expected,generation).status!=='located')throw Error('原理图器件当前不可定位。');
        host.dataset.objectId=selected.objectId;host.dataset.status=linked.locate?'located':'highlighted';title.textContent=entry.label+' / '+name+' · 来源文档 '+documentId+' · 已核对器件 '+expected.designator+' / '+expected.objectId+'。仅器件对应；不推断原理图引脚或网络。';
      }
    }catch(err){if(ticket===this.docTicket){this.docViewer?.destroy();this.docViewer=null;host.dataset.status='failed';host.dataset.objectId='';host.dataset.documentId='';title.textContent='打开文档失败：'+(err instanceof Error?err.message:String(err));}}}
  private resetTrace(){if(this.traceRevision===null&&!this.traceHome)return;for(const e of this.entries.values())e.projection.setTrace(null);this.traceRevision=null;this.traceIds=undefined;this.pinCache=null;
    const home=this.traceHome;this.traceHome=null;if(home){this.camera={...home.camera};this.dropHighlight();this.active=home.active&&this.entries.has(home.active)?home.active:null;if(home.pin&&this.active===home.pin.instanceId)this.applyPin(home.pin);}}
  private displayTrace(req:WorkspaceTraceRequest|null):TraceDisplayInfo[]{
    if(!req){this.resetTrace();this.closePeripheral();this.paint();return [];}
    if(!this.coordinator||this.coordinator.revision!==req.projectRevision)throw Error('追踪修订已过期，请重新计算。');
    const requests=new Map(req.boards.map(b=>[b.instanceId,b]));if(requests.size!==req.boards.length)throw Error('实例显示请求重复。');
    for(const b of req.boards){const e=this.entries.get(b.instanceId);if(!e||e.projection.documentId!==b.documentId||e.projection.revision!==b.revision)throw Error('显示目标已失效。');}
    if(!this.traceHome)this.traceHome={camera:{...this.camera},pin:this.pin?{...this.pin}:null,active:this.active};this.traceRevision=req.projectRevision;this.traceIds=new Set(req.connectionIds??[]);
    const result:TraceDisplayInfo[]=[];try{for(const [id,e] of this.entries){const b=requests.get(id);const info=e.projection.setTrace(b??null);if(b)result.push({...info,instanceId:id,documentId:e.projection.documentId});}}catch(err){this.resetTrace();throw err;}
    this.pinCache=null;this.paint();return result;
  }
  /** One port per canvas lifetime. Tickets never survive an archive reload. */
  workspace(docHost:HTMLElement,onWireChoose:(id:string)=>void):WorkspacePort {
    this.docHost=docHost;this.onWireChoose=onWireChoose;
    if(!this.overlay)this.overlay=new WireOverlay(this.host,(id,route)=>this.editRoute(id,route),id=>{this.wireId=id;this.onWireChoose?.(id);this.refresh();});
    return {project:()=>this.project(),current:()=>this.pin?this.resolvePlan(this.pin):null,pins:()=>this.planPins(),resolve:r=>this.resolvePlan(r),
      schematic:r=>this.linked(r),openLinked:(r,locate=false)=>{const m=this.linked(r);if(!m.ok)throw Error(m.reason);void this.inspectDocument(r.instanceId,m.documentId,{ref:{...r},locate}).catch(err=>{this.message=String(err);this.refresh();});},
      previewDevice:(c,refs)=>{this.checkEvidenceCommand(c,refs);return this.gate.preview(c,refs);},preview:(c,refs)=>{this.liveCommand(c,refs);return this.gate.preview(c,refs);},apply:id=>{const rev=this.coordinator?.revision;const next=this.gate.apply(id);this.drafts=[];if(next.revision!==rev){this.resetTrace();this.moves++;this.historyLabels.push('规划变更');}this.refresh();},cancel:id=>{this.gate.cancel(id);this.drafts=[];this.paint();},undo:()=>this.undo(),
      previewLines:lines=>{this.drafts=lines.map(l=>({from:{...l.from},to:{...l.to}}));this.paint();},showEndpoint:(ref,locate)=>{if(!this.resolvePlan(ref))throw Error('针位没有可用的当前来源锚点。');this.dropHighlight();if(!this.applyPin(ref))throw Error('所选端点失效。');if(locate)this.locatePin();else this.refresh();},
      traceDisplay:r=>this.displayTrace(r),documents:id=>this.documentRows(id),openDocument:(id,doc)=>{void this.inspectDocument(id,doc).catch(err=>{this.message='打开来源文档失败：'+(err instanceof Error?err.message:String(err));this.refresh();});},closeDocument:()=>this.closePeripheral(),mountLocal:(host,r)=>{
        if(!this.resolvePlan(r))throw Error('局部视图的源端点已经失效。');const e=this.entries.get(r.instanceId)!,doc=e.board.documents.find(d=>d.documentId===r.documentId)!;
        const surface=createRelationSurface(host);try{const projection=surface.mount({instanceId:r.instanceId,documentId:r.documentId,revision:r.revision,generation:r.generation,files:new Map([[doc.fileName,new TextEncoder().encode(doc.text)]])});return {surface,projection,release:()=>surface.destroy()};}catch(err){surface.destroy();throw err;}
      }};
  }
  private wireAnchor(ref:InstanceEndpointRef|null):WireAnchor|null {if(!ref)return null;const e=this.entries.get(ref.instanceId),p=this.findPin(ref);if(!e||!p||!p.local)return null;return {...projectPoint(p.local,e.projection.bounds,e.pose,{x:0,y:0,scale:1}),instanceId:ref.instanceId,anchorId:endpointKey({projectId:ref.projectId,documentId:ref.documentId,componentId:ref.componentId,pinId:ref.pinId,instanceId:ref.instanceId}),label:e.label+' / '+p.designator+' · '+p.number};}
  private drawWires(){if(!this.overlay)return;const state=this.project(),wires:OverlayWire[]=[];
    if(this.validityState!==state){const validity=(mode:'device'|'planning')=>new Map((state?.connections.length?connectionStatuses(state,mode):[]).map(r=>[r.connectionId,r.status.effective]));this.deviceValidity=validity('device');this.planValidity=validity('planning');this.validityState=state;}
    for(const c of state?.connections??[]){const a=this.wireAnchor(c.endpoints[0]),b=this.wireAnchor(c.endpoints[1]);if(!a||!b)continue;const device=this.deviceValidity.get(c.connectionId),plan=this.planValidity.get(c.connectionId),selected=c.evidence.filter(e=>c.confirmation?.evidenceIds.includes(e.evidenceId));
      const status=device?(selected.some(e=>e.kind==='physical')?'实物核验依据':'资料所载依据'):plan?'已确认规划':c.state==='pending'?'需复核':c.evidence.some(e=>e.kind!=='planning')?'设备依据待复核':'规划候选';wires.push({id:c.connectionId,source:a,target:b,status,confirmed:!!device||!!plan,provenance:selected.map(e=>e.source).join('；')||c.planning?.rule||'独立依据尚待复核',bundle:c.planning?.bundle,branch:c.planning?.branch,route:c.planning?.route});}
    this.drafts.forEach((l,i)=>{const a=this.wireAnchor(l.from),b=this.wireAnchor(l.to);if(a&&b)wires.push({id:'preview:'+i,source:a,target:b,confirmed:false,status:'预览',provenance:'未写入'});});
    const boards=[...this.entries.values()].map(e=>{const b=e.projection.bounds,rx=(b.maxX-b.minX)*e.pose.scale/2,ry=(b.maxY-b.minY)*e.pose.scale/2;return {instanceId:e.board.instanceId,minX:e.pose.x-rx,minY:e.pose.y-ry,maxX:e.pose.x+rx,maxY:e.pose.y+ry};});
    this.overlay.render({boards,wires,camera:this.camera,selectedId:this.wireId,traceIds:this.traceIds,lod:this.lod,folded:this.folded,expanded:this.expanded});
  }
  private editRoute(id:string,route:WireRoute){const p=this.project(),c=p?.connections.find(c=>c.connectionId===id);if(!this.coordinator||!p||!c||!c.planning)return;
    const next=this.coordinator.execute({expectedRevision:p.revision,label:'调整显示通道',operations:[{type:'setConnectionPlanning',connectionId:id,planning:{...c.planning,route:{...route,unit:'relation-mm'}}}]});if(next.revision!==p.revision){this.invalidateWorkspacePreview();this.resetTrace();this.moves++;this.historyLabels.push('调整线路');}this.refresh();}
  setWireSide(id:string,field:'sourceSide'|'targetSide',value:WireRoute['sourceSide']){const conn=this.project()?.connections.find(c=>c.connectionId===id);if(!conn?.planning)throw Error('请先选择有来源的接线。');this.editRoute(id,{...conn.planning.route,[field]:value});}
  chooseWire(id:string){this.wireId=id;this.paint();}
  wireControls(){return this.overlay;}
  wireDetail(lod:WireOverlayState['lod']){this.lod=lod;this.paint();}
  foldWireGroup(key:string,fold:boolean){this.folded.delete(key);this.expanded.delete(key);(fold?this.folded:this.expanded).add(key);this.paint();}
  closeWorkspace(){this.invalidateWorkspacePreview();this.resetTrace();this.closePeripheral();this.paint();}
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
  destroy(){if(!this.alive)return;this.invalidateWorkspacePreview();this.resetTrace();this.closePeripheral();this.overlay?.destroy();this.overlay=null;this.alive=false;this.gesture=null;this.handlers.abort();this.observer.disconnect();this.dropHighlight();for(const e of this.entries.values()){e.projection.release();e.badge.remove();}this.entries.clear();this.coordinator=null;this.pinBadge.remove();this.surface.destroy();}
}
