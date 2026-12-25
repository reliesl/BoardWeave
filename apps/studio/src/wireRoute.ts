// Display-only coordinates: relation mm, +Y down. No electrical edges are inferred here.
export interface WirePoint { x:number; y:number }
export type WireSide='auto'|'left'|'right'|'top'|'bottom';
export interface WireBend extends WirePoint { locked?:boolean }
export interface WireRoute { unit?:'relation-mm';sourceSide?:WireSide; targetSide?:WireSide; bends?:readonly WireBend[] }
export interface WireBoard { instanceId:string; minX:number; minY:number; maxX:number; maxY:number }
export interface WireAnchor extends WirePoint { instanceId:string; anchorId:string; label:string }
export interface OverlayWire { id:string; source:WireAnchor; target:WireAnchor; status:string; provenance:string; confirmed:boolean; route?:WireRoute; bundle?:string; branch?:readonly string[] }
export type WireLod='summary'|'bundle'|'wire';
export interface WireOverlayState { boards:readonly WireBoard[]; wires:readonly OverlayWire[]; camera:WirePoint & {scale:number}; selectedId?:string|null; traceIds?:ReadonlySet<string>; lod?:WireLod|'auto'; folded?:ReadonlySet<string>; expanded?:ReadonlySet<string> }
export const foldKey=(bundle:string,branch:readonly string[]=[])=>JSON.stringify([bundle,...branch]);
export interface WirePlan { mode:'path'|'labels'; reason:string; trunk:WirePoint[]; guides:WirePoint[][] }
const clearance=.7,straight=1.35,pitch=.7;
const point=(x:number,y:number):WirePoint=>({x,y});
const eq=(a:WirePoint,b:WirePoint)=>a.x===b.x&&a.y===b.y;
const finite=(p:WirePoint)=>Number.isFinite(p.x)&&Number.isFinite(p.y);
const dist=(a:WirePoint,b:WirePoint)=>Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
const failure=(reason:string):WirePlan=>({mode:'labels',reason,trunk:[],guides:[]});
const expand=(b:WireBoard,n:number):WireBoard=>({...b,minX:b.minX-n,minY:b.minY-n,maxX:b.maxX+n,maxY:b.maxY+n});
const inside=(b:WireBoard,p:WirePoint)=>b.minX<p.x&&p.x<b.maxX&&b.minY<p.y&&p.y<b.maxY;
const contains=(b:WireBoard,p:WirePoint)=>b.minX<=p.x&&p.x<=b.maxX&&b.minY<=p.y&&p.y<=b.maxY;
const overlap=(a:WireBoard,b:WireBoard)=>a.minX<b.maxX&&b.minX<a.maxX&&a.minY<b.maxY&&b.minY<a.maxY;
// Open rectangle: a path may follow the *expanded* clearance boundary.
export function cutsBoard(a:WirePoint,b:WirePoint,r:WireBoard):boolean {
  if(eq(a,b))return inside(r,a);
  if(a.x===b.x)return r.minX<a.x&&a.x<r.maxX&&Math.min(a.y,b.y)<r.maxY&&Math.max(a.y,b.y)>r.minY;
  if(a.y===b.y)return r.minY<a.y&&a.y<r.maxY&&Math.min(a.x,b.x)<r.maxX&&Math.max(a.x,b.x)>r.minX;
  return true;
}
function simplify(path:WirePoint[]){const out:WirePoint[]=[];for(const p of path){const b=out.at(-1);if(b&&eq(b,p))continue;const a=out.at(-2);if(a&&b&&((a.x===b.x&&b.x===p.x)||(a.y===b.y&&b.y===p.y))&&dist(a,b)+dist(b,p)===dist(a,p))out.pop();out.push(point(p.x,p.y));}return out;}
const walkable=(a:WirePoint,b:WirePoint,blocks:readonly WireBoard[])=>!blocks.some(r=>cutsBoard(a,b,r));
/** A* on the orthogonal visibility grid. Turn cost discourages unnecessary bends.
 * Size is bounded by canvas board membership (8); endpoint boards remain obstacles. */
function channel(start:WirePoint,end:WirePoint,blocks:WireBoard[]):WirePoint[]|null {
  if(blocks.some(r=>inside(r,start)||inside(r,end)))return null;
  for(const corner of [point(start.x,end.y),point(end.x,start.y)])if(walkable(start,corner,blocks)&&walkable(corner,end,blocks))return simplify([start,corner,end]);
  const axes=(v:number[])=>[...new Set(v)].sort((a,b)=>a-b);
  const xs=axes([start.x,end.x,...blocks.flatMap(b=>[b.minX,b.maxX])]),ys=axes([start.y,end.y,...blocks.flatMap(b=>[b.minY,b.maxY])]);
  const nx=xs.length,n=nx*ys.length,coord=(i:number)=>point(xs[i%nx]!,ys[Math.floor(i/nx)]!);
  const first=ys.indexOf(start.y)*nx+xs.indexOf(start.x),last=ys.indexOf(end.y)*nx+xs.indexOf(end.x);
  const costs=new Float64Array(2*n).fill(Infinity),prev=new Int32Array(2*n).fill(-1),open=new Set<number>();
  for(const dir of [0,1]){costs[first*2+dir]=0;open.add(first*2+dir);}
  while(open.size){let cur=-1,score=Infinity;for(const i of open){const f=costs[i]!+dist(coord(i>>1),end);if(f<score){score=f;cur=i;}}if(cur<0)break;open.delete(cur);
    const at=cur>>1,a=coord(at),col=at%nx;if(at===last){const path=[];for(let i=cur;i!==-1;i=prev[i]!)path.push(coord(i>>1));return simplify(path.reverse());}
    for(const [next,dir] of [[col>0?at-1:-1,0],[col<nx-1?at+1:-1,0],[at-nx,1],[at+nx,1]] as const){if(next<0||next>=n)continue;const b=coord(next);if(!walkable(a,b,blocks))continue;
      const to=next*2+dir,c=costs[cur]!+dist(a,b)+(dir!==(cur&1)?1.5:0);if(c<costs[to]!){costs[to]=c;prev[to]=cur;open.add(to);}}
  }return null;
}
type Side=Exclude<WireSide,'auto'>;
function port(b:WireBoard,a:WirePoint,side:Side,offset:number){switch(side){case 'left':return point(b.minX-offset,a.y);case 'right':return point(b.maxX+offset,a.y);case 'top':return point(a.x,b.minY-offset);case 'bottom':return point(a.x,b.maxY+offset);}}
function sides(b:WireBoard,a:WirePoint,peer:WirePoint,side:WireSide='auto'):Side[]{return side!=='auto'?[side]:(['right','left','bottom','top'] as Side[]).sort((u,v)=>{
  const score=(s:Side)=>dist(a,port(b,a,s,0))*2+dist(port(b,a,s,straight),peer);return score(u)-score(v);});}
export function routeWire(w:OverlayWire,boards:readonly WireBoard[],lane=0):WirePlan {
  const a=w.source,z=w.target,r=w.route??{},src=boards.find(b=>b.instanceId===a.instanceId),dst=boards.find(b=>b.instanceId===z.instanceId);
  if(!src||!dst||!finite(a)||!finite(z)||!contains(src,a)||!contains(dst,z))return failure('实例锚点不可定位');
  if(src!==dst&&overlap(src,dst))return failure('两端板体重叠');
  const blocks=boards.map(b=>expand(b,clearance)),bends=r.bends??[];
  if(bends.some(p=>!finite(p)||blocks.some(b=>inside(b,p))))return failure(bends.some(p=>p.locked&&(!finite(p)||blocks.some(b=>inside(b,p))))?'锁定拐点与障碍冲突':'人工拐点与障碍冲突');
  if(lane>31)return failure('外围通道已满');
  const reach=straight+lane*pitch;
  for(const s of sides(src,a,z,r.sourceSide))for(const t of sides(dst,z,a,r.targetSide)){
    const p=port(src,a,s,reach),q=port(dst,z,t,reach);
    if(blocks.some(b=>(b.instanceId!==src.instanceId&&cutsBoard(a,p,b))||(b.instanceId!==dst.instanceId&&cutsBoard(z,q,b))))continue;
    // Prefer independent lanes around peer boards as well as at the ports. If that extra
    // clearance does not fit, try the common minimum-clearance display corridor.
    const preferred=lane?blocks.map(b=>b.instanceId===src.instanceId||b.instanceId===dst.instanceId?b:expand(b,lane*pitch)):blocks;
    const stops=[p,...bends,q],path:WirePoint[]=[];let ok=true;
    for(let i=1;i<stops.length;i++){const from=stops[i-1]!,to=stops[i]!;const seg=channel(from,to,preferred)??(preferred!==blocks?channel(from,to,blocks):null);if(!seg){ok=false;break;}for(const pt of seg)if(!path.length||!eq(path.at(-1)!,pt))path.push(pt);}
    // Retain explicit bend vertices, including collinear ones: they are user editing handles.
    if(ok)return {mode:'path',reason:'',trunk:path,guides:[[point(a.x,a.y),p],[point(z.x,z.y),q]]};
  }return failure('出线方向受阻，通道不足');
}
// Stable inner-to-outer assignment independent of input order.
export function wireLanes(wires:readonly OverlayWire[]):Map<string,number>{const buckets=new Map<string,OverlayWire[]>(),lanes=new Map<string,number>();
  for(const w of wires){const key=JSON.stringify([[w.source.instanceId,w.route?.sourceSide??'auto'],[w.target.instanceId,w.route?.targetSide??'auto']].sort((a,b)=>cmp(JSON.stringify(a),JSON.stringify(b))));const g=buckets.get(key)??[];g.push(w);buckets.set(key,g);}
  for(const g of buckets.values())g.sort((a,b)=>dist(a.source,a.target)-dist(b.source,b.target)||cmp(a.id,b.id)).forEach((w,i)=>lanes.set(w.id,i));return lanes;
}
export function wireLod(scale:number,previous?:WireLod):WireLod {if(scale<(previous==='summary'?3.5:2.7))return 'summary';if(scale>(previous==='wire'?7:8.8))return 'wire';return 'bundle';}
function groupKey(w:OverlayWire,state:WireOverlayState,lod:WireLod){if(w.id===state.selectedId)return ['wire',w.id];
  const pair=[w.source.instanceId,w.target.instanceId].sort(),name=w.bundle,branch=w.branch??[];
  if(name){let opened=false;for(let depth=0;depth<=branch.length;depth++){const key=foldKey(name,branch.slice(0,depth));if(state.folded?.has(key))return ['fold',key,...pair];if(state.expanded?.has(key))opened=true;else if(opened&&depth>0)return ['branch',key,...pair];}
    if(opened)return ['wire',w.id];if(lod==='bundle')return ['bundle',name,...pair];}
  return lod==='summary'&&name?['pair',...pair]:['wire',w.id];
}
export function groupWires(state:WireOverlayState,lod:WireLod,plans:ReadonlyMap<string,WirePlan>):OverlayWire[][] {
  const groups=new Map<string,OverlayWire[]>();for(const w of state.wires){const plan=plans.get(w.id);const key=JSON.stringify([groupKey(w,state,lod),state.traceIds?.has(w.id)??false,w.confirmed,w.status,plan?.reason]);const g=groups.get(key)??[];g.push(w);groups.set(key,g);}return [...groups.values()].map(g=>g.sort((a,b)=>cmp(a.id,b.id))).sort((a,b)=>Number(a[0]!.id===state.selectedId)-Number(b[0]!.id===state.selectedId)||Number(state.traceIds?.has(a[0]!.id)??false)-Number(state.traceIds?.has(b[0]!.id)??false));
}
export function nextBend(route:WireRoute,index:number,action:'remove'|'lock'|'move',pos?:WirePoint):WireRoute {
  const bends=[...(route.bends??[])],old=bends[index];if(!old)return route;
  if(action==='lock')bends[index]={...old,locked:!old.locked};else if(old.locked)return route;else if(action==='remove')bends.splice(index,1);else if(pos&&finite(pos))bends[index]={...old,...pos};else return route;return {...route,unit:'relation-mm',bends};
}
export const tidyRoute=(route:WireRoute):WireRoute=>({...route,unit:'relation-mm',bends:(route.bends??[]).filter(p=>p.locked)});
/** Move a complete span perpendicular to its axis. Locked vertices remain fixed, with new elbows
 * on either side as needed. Returns metadata only; the host owns the undo transaction. */
export function slideSegment(route:WireRoute,path:readonly WirePoint[],edge:number,delta:WirePoint):WireRoute {
  const a=path[edge-1],b=path[edge];if(!a||!b||!finite(delta)||eq(a,b))return route;
  const dx=a.x===b.x?delta.x:0,dy=a.y===b.y?delta.y:0;if(!dx&&!dy)return route;
  const bends=[...(route.bends??[])];let n=0;for(let i=0;i<edge-1;i++)while(n<bends.length&&eq(bends[n]!,path[i]!))n++;
  const left=bends[n]&&eq(bends[n]!,a)?bends[n]:undefined;if(left?.locked)n++;else if(left)bends.splice(n,1);
  if(bends[n]&&eq(bends[n]!,b)&&!bends[n]!.locked)bends.splice(n,1);
  bends.splice(n,0,{x:a.x+dx,y:a.y+dy,locked:false},{x:b.x+dx,y:b.y+dy,locked:false});return {...route,unit:'relation-mm',bends};
}
const svgNS='http://www.w3.org/2000/svg';
function svg<K extends keyof SVGElementTagNameMap>(tag:K,attrs:Record<string,string|number>={}){const el=document.createElementNS(svgNS,tag);for(const [key,v] of Object.entries(attrs))el.setAttribute(key,String(v));return el;}
const points=(p:readonly WirePoint[])=>p.map(v=>`${v.x},${v.y}`).join(' ');
const poly=(path:WirePoint[],attrs:Record<string,string|number>)=>svg('polyline',{points:points(path),fill:'none','vector-effect':'non-scaling-stroke','stroke-linejoin':'round','stroke-linecap':'round',...attrs});
const mid=(a:WirePoint,b:WirePoint)=>point((a.x+b.x)/2,(a.y+b.y)/2);
function longest(p:WirePoint[]){let i=1;for(let j=2;j<p.length;j++)if(dist(p[j-1]!,p[j]!)>dist(p[i-1]!,p[i]!))i=j;return i;}
function caption(parent:SVGElement,p:WirePoint,text:string,k:number){const el=svg('text',{x:p.x,y:p.y,'font-size':11/k,'font-family':'var(--font-ui,system-ui)','font-weight':600,fill:'var(--text,#e3e6e9)',stroke:'var(--bg,#14171a)','stroke-width':3.5/k,'stroke-linejoin':'round','paint-order':'stroke'});el.textContent=text;parent.append(el);return el;}
function chooseControl(el:SVGElement,title:string,choose:()=>void,hit:string){el.setAttribute('role','button');el.setAttribute('tabindex','0');el.setAttribute('aria-label',title);el.style.pointerEvents=hit;el.style.cursor='pointer';el.addEventListener('pointerdown',e=>e.stopPropagation());el.addEventListener('click',e=>{e.stopPropagation();choose();});el.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();choose();}});}
interface Cached { signature:string; plan:WirePlan; boards:Map<string,WireBoard> }
// Reuse legal routes past unrelated board motion. Failed routes retry on any obstacle change.
export function canReuseWirePlan(p:WirePlan,previous:ReadonlyMap<string,WireBoard>,boards:ReadonlyMap<string,WireBoard>,w:OverlayWire){
  for(const id of new Set([...boards.keys(),...previous.keys()])){const old=previous.get(id),now=boards.get(id);if(old&&now&&old.minX===now.minX&&old.maxX===now.maxX&&old.minY===now.minY&&old.maxY===now.maxY)continue;
    if(id===w.source.instanceId||id===w.target.instanceId||p.mode==='labels')return false;
    for(const r of [old,now])if(r){const outer=expand(r,clearance+.001);for(const path of [...p.guides,p.trunk])if(path.some((pt,i)=>i>0&&cutsBoard(path[i-1]!,pt,outer)))return false;}
  }return true;
}
export class WireOverlay {
  private root=svg('svg',{'data-wire-overlay':'','aria-label':'二维接线路由 · 仅供关系显示',role:'group'});
  private state:WireOverlayState|null=null; private plans=new Map<string,WirePlan>(); private cache=new Map<string,Cached>();
  private previous?:WireLod;private activeBend=-1;private drag:AbortController|null=null;
  private host:HTMLElement;private onEdit:(id:string,route:WireRoute)=>void;private onChoose:(id:string)=>void;private onGroup?: (ids:readonly string[])=>void;
  constructor(host:HTMLElement,onEdit:(id:string,route:WireRoute)=>void,onChoose:(id:string)=>void,onGroup?:(ids:readonly string[])=>void){this.host=host;this.onEdit=onEdit;this.onChoose=onChoose;this.onGroup=onGroup;Object.assign(this.root.style,{position:'absolute',inset:'0',width:'100%',height:'100%',overflow:'hidden',pointerEvents:'none',zIndex:'1'});host.append(this.root);}
  private selection(){return this.state?.wires.find(w=>w.id===this.state?.selectedId);}
  private edit(action:'lock'|'remove'){const w=this.selection();if(!w)return;const r=w.route??{},i=this.index(r),v=nextBend(r,i,action);if(r!==v)this.onEdit(w.id,v);}
  private index(r:WireRoute){const last=(r.bends?.length??0)-1;return this.activeBend>=0?Math.min(this.activeBend,last):last;}
  addBend(){const w=this.selection();if(!w)return;const p=this.plans.get(w.id)?.trunk??[];if(p.length<2)return;const i=longest(p);this.insert(w,p,i,mid(p[i-1]!,p[i]!));}
  private insert(w:OverlayWire,p:WirePoint[],edge:number,at:WirePoint){const r=w.route??{},bends=[...(r.bends??[])];let n=0;
    for(let i=1;i<=edge;i++){const a=p[i-1]!,b=i===edge?mid(p[i-1]!,p[i]!):p[i]!;while(n<bends.length&&Math.abs(dist(a,bends[n]!)+dist(bends[n]!,b)-dist(a,b))<1e-7)n++;}
    bends.splice(n,0,{...at,locked:false});this.activeBend=n;this.onEdit(w.id,{...r,unit:'relation-mm',bends});}
  removeBend(){this.edit('remove');} toggleBendLock(){this.edit('lock');} tidy(){const w=this.selection();if(w)this.onEdit(w.id,tidyRoute(w.route??{}));}
  moveSegment(edgeIndex:number,dxMM:number,dyMM:number){const w=this.selection();if(!w)return;const r=w.route??{},next=slideSegment(r,this.plans.get(w.id)?.trunk??[],edgeIndex,point(dxMM,dyMM));if(next!==r)this.onEdit(w.id,next);}
  render(s:WireOverlayState,reveal?:ReadonlySet<string>){this.drag?.abort();this.drag=null;if(this.state?.selectedId!==s.selectedId)this.activeBend=-1;this.state=s;const c=s.camera,k=c.scale;
    this.root.replaceChildren();if(!(k>0&&Number.isFinite(k)))return;this.previous=wireLod(k,this.previous);const lod=s.lod&&s.lod!=='auto'?s.lod:this.previous;this.root.dataset.lod=lod;
    const stage=svg('g',{transform:`translate(${c.x} ${c.y}) scale(${k})`});this.root.append(stage);const lanes=wireLanes(s.wires),boards=new Map(s.boards.map(b=>[b.instanceId,{...b}]));const cache=new Map<string,Cached>();this.plans.clear();
    for(const w of s.wires){const lane=lanes.get(w.id)!,signature=JSON.stringify([w.source.instanceId,w.source.x,w.source.y,w.target.instanceId,w.target.x,w.target.y,w.route,lane]);const old=this.cache.get(w.id);const plan=old?.signature===signature&&canReuseWirePlan(old.plan,old.boards,boards,w)?old.plan:routeWire(w,s.boards,lane);this.plans.set(w.id,plan);cache.set(w.id,{signature,plan,boards});}this.cache=cache;
    const occupied:{x:number;y:number;width:number}[]=[];
    const place=(p:WirePoint,text:string)=>{const width=Array.from(text).reduce((n,ch)=>n+(ch.charCodeAt(0)>255?11:6.6),0),x=p.x*k+c.x,y=p.y*k+c.y;let yy=Math.max(14,Math.min(this.host.clientHeight-3,y-5));const xx=Math.max(3,Math.min(this.host.clientWidth-width-3,x+6));for(let j=0;j<occupied.length+1;j++){if(!occupied.some(b=>xx<b.x+b.width+4&&b.x<xx+width+4&&Math.abs(b.y-yy)<14))break;yy=yy+15<this.host.clientHeight?yy+15:14;}occupied.push({x:xx,y:yy,width});return point((xx-c.x)/k,(yy-c.y)/k);};
    // Draw groups and only the selected editing handles.
    for(const members of groupWires(s,lod,this.plans).flatMap(g=>reveal?.has(g[0]!.id)?g.map(w=>[w]):[g])){const w=members[0]!,p=this.plans.get(w.id)!,selected=w.id===s.selectedId,count=members.length,traced=s.traceIds?.has(w.id)??false;
      const choose=()=>{if(count===1)this.onChoose(w.id);else {const ids=members.map(m=>m.id);if(this.onGroup)this.onGroup(ids);else this.render(s,new Set(ids));}};
      const g=svg('g',{'data-wire-id':w.id,'data-route-mode':p.mode,'data-member-count':count,'data-confirmed':String(w.confirmed),'data-wire-status':w.status,'data-selected':String(selected),'data-traced':String(traced)});stage.append(g);
      const title=svg('title');title.textContent=`${w.source.label} ↔ ${w.target.label} · ${w.status} · ${w.provenance}${p.reason?' · '+p.reason:''}`;g.append(title);
      const color=selected?'var(--info,#6f9fd8)':w.confirmed?'var(--ok,#59b87c)':'var(--partial,#d7a34a)',width=selected?3:count>1?3.4:1.8;
      if(s.traceIds!==undefined&&!traced)g.setAttribute('opacity',selected?'.68':'.32');else if(!traced&&s.selectedId&&!selected)g.setAttribute('opacity','.58');
      if(p.mode==='path'){
        for(const guide of p.guides)g.append(poly(guide,{stroke:color,'stroke-width':1,'stroke-dasharray':'2 3',opacity:.8}));
        if(traced){const dash=w.confirmed?'none':'6 4';g.append(poly(p.trunk,{'data-trace-outline':'',stroke:color,'stroke-width':width+5,'stroke-dasharray':dash}),poly(p.trunk,{stroke:'var(--bg,#14171a)','stroke-width':width+2.5}));}
        g.append(poly(p.trunk,{'data-wire-trunk':'',stroke:color,'stroke-width':width,'stroke-dasharray':w.confirmed?'none':'6 4'}));
        const hit=poly(p.trunk,{'data-wire-hit':'',stroke:'transparent','stroke-width':Math.min(10,2*clearance*k)});g.append(hit);chooseControl(hit,count>1?`展开 ${count} 根导线`:title.textContent,choose,'stroke');
        if(selected)this.dragControl(hit,w,(pt)=>{let idx=1,best=Infinity;for(let i=1;i<p.trunk.length;i++){const a=p.trunk[i-1]!,b=p.trunk[i]!,d=dist(a,pt)+dist(pt,b)-dist(a,b);if(d<best){idx=i;best=d;}}return idx;},(idx,pos,origin)=>{const r=w.route??{},next=slideSegment(r,p.trunk,idx,point(pos.x-origin.x,pos.y-origin.y));if(next!==r)this.onEdit(w.id,next);});
        if(p.trunk.length>=2&&(traced||selected||count>1||lod!=='wire'||!w.confirmed)){const i=longest(p.trunk),key=groupKey(w,s,lod),names=new Set(members.map(m=>m.bundle).filter(Boolean));let label=w.status;
          if(count>1){const section=(key[0]==='branch'||key[0]==='fold')?(JSON.parse(key[1]!) as string[]).join(' / '):lod==='summary'?`${names.size} 束`:w.bundle??'板间汇总';label=`${section} · ${count} 芯 · ${w.status}`;}
          else if(selected)label=`${w.source.label} ↔ ${w.target.label} · ${w.status} · ${w.provenance}`;
          if(traced)label='追踪 · '+label;caption(g,place(mid(p.trunk[i-1]!,p.trunk[i]!),label),label,k);}
      }
      for(const [anchor,peer] of [[w.source,w.target],[w.target,w.source]] as const){const marker=svg('g',{'data-anchor-id':anchor.anchorId,'data-instance-id':anchor.instanceId});g.append(marker);if(!finite(anchor))continue;
        marker.append(svg('circle',{cx:anchor.x,cy:anchor.y,r:(selected?4:2.5)/k,fill:'var(--bg,#14171a)',stroke:color,'stroke-width':selected?2:1,'vector-effect':'non-scaling-stroke'}));
        if(p.mode==='labels'){if(traced)marker.append(svg('circle',{cx:anchor.x,cy:anchor.y,r:7/k,fill:'none',stroke:color,'stroke-width':1.5,'vector-effect':'non-scaling-stroke'}));const label=`${traced?'追踪 · ':''}${anchor.label} ↔ ${peer.label} · ${w.status} · ${p.reason}${count>1?' ×'+count:''}`;const at=place(anchor,label);const t=caption(marker,at,label,k);t.setAttribute('data-peer-label',peer.anchorId);chooseControl(t,count>1?`展开 ${count} 根导线`:title.textContent,choose,'visiblePainted');}
      }
      if(selected)for(const [i,b] of (w.route?.bends??[]).entries())this.handle(g,w,i,b,k,color);
    }
  }
  private handle(g:SVGElement,w:OverlayWire,i:number,b:WireBend,k:number,color:string){if(!finite(b))return;const el=svg('circle',{cx:b.x,cy:b.y,r:5/k,'data-bend-index':i,'data-locked':String(!!b.locked),stroke:color,fill:b.locked?color:'var(--bg,#14171a)','stroke-width':2,'vector-effect':'non-scaling-stroke'});g.append(el);chooseControl(el,`拐点 ${i+1} · ${b.locked?'已锁定':'可拖动'}`,()=>{this.activeBend=i;},'all');el.addEventListener('focus',()=>{this.activeBend=i;});el.addEventListener('pointerdown',()=>{this.activeBend=i;});el.addEventListener('keydown',e=>{if(e.key==='Delete'){e.preventDefault();this.removeBend();}else if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)&&!b.locked){e.preventDefault();e.stopPropagation();this.onEdit(w.id,nextBend(w.route??{},i,'move',point(b.x+Number(e.key==='ArrowRight')-Number(e.key==='ArrowLeft'),b.y+Number(e.key==='ArrowDown')-Number(e.key==='ArrowUp'))));}});if(!b.locked)this.dragControl(el,w,()=>i,(idx,pos)=>this.onEdit(w.id,nextBend(w.route??{},idx,'move',pos)));}
  private dragControl(el:SVGElement,w:OverlayWire,start:(p:WirePoint)=>number,end:(i:number,p:WirePoint,origin:WirePoint)=>void){el.addEventListener('pointerdown',ev=>{if(ev.button!==0||!this.state||this.drag)return;ev.stopPropagation();const c=this.state.camera,bounds=this.root.getBoundingClientRect(),world=(e:PointerEvent)=>point((e.clientX-bounds.left-c.x)/c.scale,(e.clientY-bounds.top-c.y)/c.scale),idx=start(world(ev));const ac=new AbortController();this.drag=ac;const signal=ac.signal;el.setPointerCapture(ev.pointerId);const ghost=svg('circle',{r:5/c.scale,fill:'none',stroke:'var(--info,#6f9fd8)','stroke-width':2,'vector-effect':'non-scaling-stroke','pointer-events':'none'});let moved=false;
    const finish=()=>{ghost.remove();if(el.hasPointerCapture(ev.pointerId))el.releasePointerCapture(ev.pointerId);this.drag=null;};signal.addEventListener('abort',finish,{once:true});
    el.addEventListener('pointermove',e=>{if(e.pointerId!==ev.pointerId)return;e.stopPropagation();if(!moved&&Math.hypot(e.clientX-ev.clientX,e.clientY-ev.clientY)<3)return;moved=true;const p=world(e);ghost.setAttribute('cx',String(p.x));ghost.setAttribute('cy',String(p.y));el.parentElement?.append(ghost);},{signal});
    el.addEventListener('pointerup',e=>{if(e.pointerId!==ev.pointerId)return;e.stopPropagation();ac.abort();if(moved&&this.selection()?.id===w.id)end(idx,world(e),world(ev));},{signal});el.addEventListener('pointercancel',()=>ac.abort(),{signal});el.addEventListener('lostpointercapture',()=>ac.abort(),{signal});window.addEventListener('keydown',e=>{if(e.key==='Escape')ac.abort();},{signal});});}
  destroy(){this.drag?.abort();this.cache.clear();this.plans.clear();this.state=null;this.root.remove();}
}
