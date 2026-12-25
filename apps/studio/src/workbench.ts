import { WirePanel } from './wirePanel.ts';
import { TracePanel } from './tracePanel.ts';
import { foldKey, type WireSide } from './wireRoute.ts';
import type { WorkspacePort } from './workspacePort.ts';
import type { RelationCanvas } from './relationCanvas.ts';

type Mode='closed'|'wires'|'trace';
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='')=>{const n=document.createElement(tag);n.textContent=text;return n;};
const button=(host:HTMLElement,text:string,fn:()=>void)=>{const b=el('button',text);b.type='button';b.className='button';b.onclick=fn;host.append(b);return b;};
const menu=(host:HTMLElement,title:string,options:readonly [string,string][],change:(v:string)=>void)=>{const l=el('label',title),s=el('select');s.setAttribute('aria-label',title);for(const [v,t] of options)s.add(new Option(t,v));l.append(s);host.append(l);s.onchange=()=>change(s.value);return s;};
const directions:[string,string][]=[['auto','自动'],['left','向左'],['right','向右'],['top','向上'],['bottom','向下']];

/** Persistent controls share the canvas session; no second assembly or connection table. */
export class WorkspaceBench {
  private canvas:RelationCanvas|null=null;private port:WorkspacePort|null=null;private mode:Mode='closed';
  private readonly root=el('section');private readonly wires=el('div');private readonly trace=el('div');private readonly document=el('section');
  private readonly route=el('details');private readonly wirePanel=new WirePanel(this.wires);private readonly tracePanel=new TracePanel(this.trace);
  private readonly tabs=new Map<Mode,HTMLButtonElement>();private readonly wireList:HTMLSelectElement;private readonly sourceSide:HTMLSelectElement;private readonly targetSide:HTMLSelectElement;
  private readonly foldList:HTMLSelectElement;private readonly message=el('p');private selected='';
  private perform(fn:()=>void){try{this.message.textContent='';fn();}catch(e){this.message.textContent=e instanceof Error?e.message:String(e);}this.paint();}
  constructor(private readonly panel:HTMLElement,entry:HTMLElement){
    const modes=el('div');modes.className='bw-work-modes';modes.setAttribute('role','group');modes.setAttribute('aria-label','工程工作台');entry.append(modes);
    for(const [k,t] of [['wires','接线与线束'],['trace','信号追踪'],['closed','收起工作台']] as const){const b=button(modes,t,()=>this.switch(k));b.dataset.workspace=k;this.tabs.set(k,b);}
    this.root.className='bw-workbench';this.root.hidden=true;this.wires.classList.add('bw-wires');this.trace.classList.add('bw-trace');this.document.className='bw-peripheral';this.document.hidden=true;
    this.message.setAttribute('role','status');this.message.className='bw-route-status';this.root.append(this.document,this.wires,this.trace,this.route,this.message);panel.append(this.root);
    this.route.className='bw-route-tools';this.route.append(el('summary','二维显示通道 · 拐点与线束层级'));const tools=el('div');tools.className='bw-wire-fields';this.route.append(tools);
    this.wireList=menu(tools,'编辑显示线路',[],id=>this.perform(()=>{this.selected=id;this.canvas?.chooseWire(id);if(id)this.wirePanel.selectWire(id);}));
    this.sourceSide=menu(tools,'起点出线方向',directions,v=>this.perform(()=>this.canvas?.setWireSide(this.selected,'sourceSide',v as WireSide)));
    this.targetSide=menu(tools,'终点出线方向',directions,v=>this.perform(()=>this.canvas?.setWireSide(this.selected,'targetSide',v as WireSide)));
    menu(tools,'显示层级',[['auto','随缩放'],['summary','板间汇总'],['bundle','线束'],['wire','单线']],v=>this.perform(()=>this.canvas?.wireDetail(v as 'auto'|'summary'|'bundle'|'wire')));
    this.foldList=menu(tools,'线束或分支',[],()=>{});button(tools,'折叠所选分支',()=>this.perform(()=>{if(this.foldList.value)this.canvas?.foldWireGroup(this.foldList.value,true);}));button(tools,'展开所选分支',()=>this.perform(()=>{if(this.foldList.value)this.canvas?.foldWireGroup(this.foldList.value,false);}));
    for(const [title,action] of [['添加拐点','addBend'],['删除拐点','removeBend'],['锁定或解锁拐点','toggleBendLock'],['整理所选线路','tidy']] as const){button(tools,title,()=>this.perform(()=>{if(!this.selected)throw Error('请先选择要调整的线路。');this.canvas?.wireControls()?.[action]();}));}
    this.route.append(el('p','通道仅表示二维关系，不是实际线缆长度。拖动线段调整走向，锁定的拐点不会自动移动；无法避障时显示两端标签。'));
  }
  private switch(next:Mode){if(next===this.mode)return;this.detach();this.mode=next;
    if(next!=='closed'&&this.canvas){this.canvas.setPickMode('pin');this.port=this.canvas.workspace(this.document,id=>{this.selected=id;if(this.mode==='wires')this.wirePanel.selectWire(id);});}
    this.paint();
  }
  private detach(){this.wirePanel.update(null);this.tracePanel.update(null);this.canvas?.closeWorkspace();this.port=null;this.selected='';this.message.textContent='';}
  sync(canvas:RelationCanvas|null){if(canvas!==this.canvas){this.detach();this.mode='closed';this.canvas=canvas;}this.paint();}
  private paint(){const on=this.mode!=='closed'&&!!this.canvas;this.root.hidden=!on;this.panel.classList.toggle('bw-open',on);for(const [k,b] of this.tabs){b.disabled=!this.canvas;b.setAttribute('aria-pressed',String(this.mode===k));}
    if(!on)return;this.wires.hidden=this.route.hidden=this.mode!=='wires';this.trace.hidden=this.mode!=='trace';
    if(this.mode==='trace'){this.tracePanel.update(this.port);return;}this.wirePanel.update(this.port);const conns=this.port?.project()?.connections??[],pins=this.port?.pins()??[];
    const label=(r:NonNullable<(typeof conns)[number]['endpoints'][number]>)=>{const p=pins.find(x=>x.ref.instanceId===r.instanceId&&x.ref.documentId===r.documentId&&x.ref.componentId===r.componentId&&x.ref.pinId===r.pinId);return p?p.label+' / '+p.designator+' · '+p.number:'端点未核实';};
    const fill=(s:HTMLSelectElement,options:[string,string][])=>{const prev=s.value;if(s.options.length!==options.length||options.some(([k,t],i)=>s.options[i]?.value!==k||s.options[i]?.text!==t)){s.replaceChildren(...options.map(([k,t])=>new Option(t,k)));s.value=prev;}};
    fill(this.wireList,[['','选择接线'],...conns.map(c=>[c.connectionId,c.endpoints.map(p=>p?label(p):'未绑定').join(' ↔ ')] as [string,string])]);const c=conns.find(c=>c.connectionId===this.selected);if(!c)this.selected='';this.wireList.value=this.selected;this.sourceSide.disabled=this.targetSide.disabled=!c;this.sourceSide.value=c?.planning?.route?.sourceSide??'auto';this.targetSide.value=c?.planning?.route?.targetSide??'auto';
    const groups=new Map<string,string>();for(const c of conns){if(!c.planning?.bundle)continue;const parts=c.planning.branch??[];for(let n=0;n<=parts.length;n++){const part=parts.slice(0,n);groups.set(foldKey(c.planning.bundle,part),[c.planning.bundle,...part].join(' / '));}}fill(this.foldList,[['','选择分组'],...groups]);
  }
}
