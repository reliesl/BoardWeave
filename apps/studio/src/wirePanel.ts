import { prepareDeviceEvidence, reviewDeviceEvidence, type DeviceInput } from './deviceEvidence.ts';
import { PairViews } from './pairViews.ts';
import { connectionStatuses } from './docIndex.ts';
import type { Command, InstanceEndpointRef, ProjectState } from './docIndex.ts';
type Connection = ProjectState['connections'][number];
import type { PinRef } from './relationCanvas.ts';
import type { PlanPin, WorkspacePort } from './workspacePort.ts';
import { pairRows, planningConfirmation, prepareDraft, prepareWires, type PairRule, type RowEdit, type WireRow } from './wirePlan.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const componentKey = (r:InstanceEndpointRef) => JSON.stringify([r.instanceId,r.projectId,r.documentId,r.componentId]);
const endpointKey = (r:InstanceEndpointRef) => JSON.stringify([componentKey(r),r.pinId]);
const refKey = (r:PinRef) => JSON.stringify([endpointKey(r),r.objectId,r.revision,r.generation]);
const refLabel = (r:InstanceEndpointRef) => `${r.instanceId} / ${r.documentId} / ${r.componentId} / ${r.pinId}`;
const pinLabel = (p:PlanPin) => `${p.label} · ${p.designator} / ${p.number || '针号未知'} · ${p.net || '网络未知'}`;
const branchParts = (s:string) => s.split('/').map(x=>x.trim()).filter(Boolean);
const ruleNames:Record<PairRule['kind'],string>={number:'相同针号',sequence:'针序',geometry:'空间排列',net:'网络名称',function:'功能名称',template:'针号模板'};
const modes = {auto:'随规则',manual:'手动指定',locked:'人工锁定',skip:'不接',reserved:'预留',defer:'待确认',replace:'修改已有候选',branch:'显式分线'};
const states = {ready:'可预览',conflict:'冲突',skipped:'不接',reserved:'预留',deferred:'待确认'};
const wireStates = {candidate:'候选',draft:'草稿',pending:'需复核',confirmed:'已确认'};
const planningCandidate=(c:Connection)=>c.state==='candidate'&&c.evidence.length>0&&c.evidence.every(e=>e.kind==='planning');
const button=(key:string,text:string,disabled=false,extra='')=>`<button type="button" data-wire="${key}"${disabled?' disabled':''} ${extra}>${esc(text)}</button>`;
const option=(value:string,label:string,selected:string)=>`<option value="${esc(value)}"${value===selected?' selected':''}>${esc(label)}</option>`;
const field=(key:string,label:string,value:string,extra='')=>`<label>${esc(label)} <input data-wire="${key}" value="${esc(value)}" ${extra}></label>`;
const select=(key:string,label:string,options:string,extra='')=>`<label>${esc(label)} <select data-wire="${key}" ${extra}>${options}</select></label>`;
const attrs=(r:InstanceEndpointRef)=>`data-project-id="${esc(r.projectId)}" data-pin-id="${esc(r.pinId)}" data-instance-id="${esc(r.instanceId)}" data-document-id="${esc(r.documentId)}" data-component-id="${esc(r.componentId)}"`;
type EditDraft = {edits:Map<string,RowEdit>;checked:Map<string,PinRef>;bundle:string;branch:string;basis:string};
type Pending = {token:string;rev:number;refs:readonly PinRef[];action:'save'|'batch'|'confirm'|'draft';lines:readonly {from:PinRef;to:PinRef}[];ids:string[]};

const proofKinds={documented:'设备资料',physical:'实物核查'};
const emptyProof=()=>({link:'',device:'',kind:'',citation:'',record:'',observer:'',time:'',receipt:'',reviewer:'',reviewedAt:''});
type ProofForm=ReturnType<typeof emptyProof>;
const proofFields:Record<string,keyof ProofForm>={'proof-link':'link','proof-device':'device','proof-kind':'kind','proof-citation':'citation','proof-record':'record','proof-observer':'observer','proof-time':'time','proof-receipt':'receipt','proof-reviewer':'reviewer','proof-reviewed-at':'reviewedAt'};
type ProofPreview={action:'record'|'review';token:string;rev:number;refs:[PinRef,PinRef];form:ProofForm;id:string;previous:string};
const currentPair='@current';

type SessionTemplate={version:1;name:string;conditions:{model:string;footprint:string;face:string};pairs:[string,string][];skip:string[];sourceNumbers:string[];targetNumbers:string[]};
/** The portable form contains pin-number recipes and applicability conditions, never live references. */
export function readSessionTemplate(text:string):SessionTemplate {
  if(text.length>65536)throw new Error('模板超过 64 KiB');
  let value:unknown;try{value=JSON.parse(text);}catch{throw new Error('模板不是有效 JSON');}
  const object=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  const word=(x:unknown):x is string=>typeof x==='string'&&!!x.trim()&&x.length<=512;
  const strings=(x:unknown):x is string[]=>Array.isArray(x)&&x.length<=1024&&x.every(word);
  const keys=(o:Record<string,unknown>,names:string[])=>Object.keys(o).length===names.length&&names.every(k=>Object.hasOwn(o,k));
  if(!object(value)||!keys(value,['schema','version','name','conditions','pairs','skip','sourceNumbers','targetNumbers'])||value.schema!=='boardweave.pin-map'||value.version!==1||!word(value.name))throw new Error('不支持的模板结构或版本');
  const {conditions,pairs,skip,sourceNumbers,targetNumbers}=value;
  if(!object(conditions)||!keys(conditions,['model','footprint','face'])||!word(conditions.model)||!word(conditions.footprint)||!word(conditions.face))throw new Error('必须声明模板型号、封装及端面');
  if(!strings(skip)||!strings(sourceNumbers)||!strings(targetNumbers)||!sourceNumbers.length||!targetNumbers.length||!Array.isArray(pairs)||!pairs.length||pairs.length>1024)throw new Error('模板映射或针号清单无效');
  const usedSource=new Set<string>(),usedTarget=new Set<string>();const mappings:[string,string][]=[];
  for(const item of pairs){if(!strings(item)||item.length!==2)throw new Error('每个映射须包含两个源针号文本');
    const [a,b]=item;if(usedSource.has(a)||usedTarget.has(b)||sourceNumbers.filter(x=>x===a).length!==1||targetNumbers.filter(x=>x===b).length!==1)throw new Error('映射存在重复、缺失或歧义针号');
    usedSource.add(a);usedTarget.add(b);mappings.push([a,b]);}
  if(new Set(skip).size!==skip.length||skip.some(x=>usedSource.has(x)||sourceNumbers.filter(n=>n===x).length!==1))throw new Error('跳针与映射或针号清单冲突');
  return {version:1,name:value.name,conditions:{model:conditions.model,footprint:conditions.footprint,face:conditions.face},pairs:mappings,skip,sourceNumbers,targetNumbers};
}

/** Only drafts, focus and a port-issued preview token live here. Lists and occupancy are projections of project(). */
export class WirePanel {
  private port:WorkspacePort|null=null;
  private mode:'single'|'batch'='single';
  private from:PinRef|null=null; private to:PinRef|null=null;
  private source=''; private target=''; private editing='';
  private drafts=new Map<string,EditDraft>(); private pending:Pending|null=null;
  private proof=emptyProof();private proofPreview:ProofPreview|null=null;
  private notice=''; private compare=false; private rule:PairRule['kind']='number';
  private reverse=false; private begin=''; private end=''; private skip=''; private basis=false;
  private axis:'x'|'y'='x'; private transform='none'; private offset='';
  private templateJSON='';private imported:SessionTemplate|null=null;
  private template=''; private templateName=''; private verified=false;
  private model=''; private footprint=''; private face=''; private aliasFrom=''; private aliasTo=''; private aliasSource='';
  private groupState=new Map<string,boolean>(); private confirmIds=new Set<string>();
  private rows:WireRow[]=[]; private targets:PlanPin[]=[]; private pins:readonly PlanPin[]=[];
  private localOpen=false;
  private localSlots:{head:HTMLElement;host:HTMLElement;tail:HTMLElement;views:PairViews}|null=null;
  private localSelection:{from:PinRef|null;to:PinRef|null}={from:null,to:null};
  private localRowChoices:string[]=[];
  private root:HTMLElement;
  constructor(root:HTMLElement){
    this.root=root;root.classList.add('bw-wire-panel');
    root.addEventListener('click',e=>{const node=(e.target as Element)?.closest<HTMLButtonElement>('button[data-wire]');if(node&&!node.disabled&&root.contains(node))this.run(()=>this.click(node));});
    root.addEventListener('change',e=>{const n=e.target as HTMLInputElement|HTMLSelectElement;if(n.dataset.wire)this.run(()=>this.change(n));});
    root.addEventListener('input',e=>{const n=e.target as HTMLInputElement;if((n.tagName==='TEXTAREA'||n.tagName==='INPUT')&&n.type!=='checkbox')this.text(n);});
    root.addEventListener('toggle',e=>{const n=e.target as HTMLDetailsElement;if(n.tagName==='DETAILS'&&root.contains(n)&&n.dataset.disclosure)this.groupState.set(n.dataset.disclosure,n.open);},true);
  }
  update(port:WorkspacePort|null):void {
    if(!port&&this.port){this.from=this.to=null;this.editing='';this.pending=null;this.proofPreview=null;this.proof=emptyProof();this.notice='';this.source=this.target='';this.drafts.clear();this.confirmIds.clear();this.groupState.clear();}
    this.port=port;this.render();
  }
  /** Invoked only by an explicit wire selection, never from update(). */
  selectWire(id:string):void {
    const c=this.port?.project()?.connections.find(x=>x.connectionId===id);if(!c)return;
    this.invalidate();this.editing=id;this.mode='single';
    const refs=c.endpoints.map(e=>e?this.pins.find(x=>endpointKey(x.ref)===endpointKey(e))?.ref??null:null);
    [this.from,this.to]=refs;this.notice=`已选择${wireStates[c.state]}接线。`;this.render();
  }
  private closeLocal(){
    this.localOpen=false;this.localSlots?.views.close();this.localSlots=null;
    this.localSelection={from:null,to:null};this.localRowChoices=[];
  }
  private revealLocalRow(side:'source'|'target',pin:PlanPin){
    const rows=this.rows.filter(r=>{const p=side==='source'?r.source:r.target;return p&&refKey(p.ref)===refKey(pin.ref);});
    const row=rows.length===1?rows[0]:null;
    this.localSelection={from:row?.source.ref??(side==='source'?pin.ref:null),to:row?.target?.ref??(side==='target'?pin.ref:null)};
    this.localRowChoices=rows.length>1?rows.map(r=>refKey(r.source.ref)):[];
    this.notice=row?'已高亮配对行；未更改接线。':rows.length?'多行引用该目标，请选择要核对的源行。':'该针尚未分配到任何配对行。';
    this.port?.showEndpoint(pin.ref,false);this.render();
    if(row){const btn=[...this.root.querySelectorAll<HTMLButtonElement>('button[data-wire="highlight"]')].find(b=>b.dataset.key===endpointKey(row.source.ref));btn?.focus({preventScroll:true});btn?.scrollIntoView({block:'nearest'});}
  }
  private draft(){const k=JSON.stringify([this.source,this.target]);let d=this.drafts.get(k);if(!d){d={edits:new Map(),checked:new Map(),bundle:'',branch:'',basis:''};this.drafts.set(k,d);}return d;}
  private run(fn:()=>void){try{fn();}catch(err){this.notice=`未应用：${err instanceof Error?err.message:String(err)}。请核对端点与占用后重新预览。`;}this.render();}
  private clearPreview(){const p=this.pending;this.pending=null;if(p){this.port?.cancel(p.token);this.port?.previewLines([]);}}
  private clearProof(){const v=this.proofPreview;this.proofPreview=null;if(v)this.port?.cancel(v.token);}
  private invalidate(){this.clearPreview();this.clearProof();this.notice='';}
  private requirePin(r:PinRef|null){const p=r&&this.port?.resolve(r);if(!p?.available)throw new Error('端点缺失或已过期，请重新选针');return p;}
  private proposal():PairRule {
    const kind=this.rule, parts=this.template.split(/[,，\n]/).filter(x=>x.trim());
    const pairs:[string,string][]=this.imported?.pairs??parts.map(x=>{const p=x.split('=').map(y=>y.trim());return [p[0]||'',p.length===2?p[1]:''];});
    return {kind,aliases:this.aliasSource.trim()&&this.aliasFrom.trim()&&this.aliasTo.trim()?[{from:this.aliasFrom.trim(),to:this.aliasTo.trim(),source:this.aliasSource.trim()}]:[],reverse:this.reverse,start:this.begin?Number(this.begin):undefined,end:this.end?Number(this.end):undefined,offset:this.offset?Number(this.offset):undefined,skip:this.skip.split(/[,，]/).map(x=>x.trim()).filter(Boolean),axis:this.axis,basis:this.basis?'pcb-local':undefined,mirrorX:this.transform==='mx',mirrorY:this.transform==='my',rotation:(['90','180','270'].includes(this.transform)?Number(this.transform):0) as 0|90|180|270,template:kind==='template'?{version:1,name:this.templateName.trim(),pairs,sourceNumbers:this.imported?.sourceNumbers,targetNumbers:this.imported?.targetNumbers,skip:this.imported?.skip,conditions:{model:this.model.trim(),footprint:this.footprint.trim(),face:this.face.trim()},verified:this.verified}:undefined};
  }
  private stage(cmd:Command,refs:PinRef[],action:Pending['action'],lines:Pending['lines'],ids:string[]){
    this.clearPreview();refs.forEach(r=>this.requirePin(r));const token=this.port!.preview(cmd,refs);
    this.pending={token,rev:cmd.expectedRevision,refs,action,lines,ids};this.port!.previewLines(lines);this.notice=action==='draft'?'草稿预览：仅保留起点，未写入。':`规划预览：${lines.length} 条，尚未写入。`;
  }
  private build(rows:WireRow[],action:'save'|'batch'){
    const port=this.port!, p=port.project()!,d=this.draft();if(!rows.length)throw new Error('请先勾选需要采用的行');
    const bad=rows.find(r=>r.status!=='ready'||!r.target);if(bad)throw new Error(`${pinLabel(bad.source)}：${bad.reason}`);
    const result=prepareWires(p,rows,port.pins(),{batchId:crypto.randomUUID(),at:new Date().toISOString(),...(action==='batch'&&d.bundle.trim()?{bundle:d.bundle.trim()}:{}),...(action==='batch'&&d.branch.trim()?{branch:branchParts(d.branch)}:{})});
    if(result.adopted.length!==rows.length)throw new Error('所选集合并非全部可用，请复核');
    const lines=result.adopted.map(r=>({from:r.source.ref,to:r.target!.ref}));
    // Rebinding removes the previous pair before adding its replacement in the same
    // domain command. Include the old pair's live receipts, not only the visible new line.
    const receipts=lines.flatMap(l=>[l.from,l.to]);
    for(const row of result.adopted)for(const id of row.edit?.replaces??[]){
      const old=p.connections.find(c=>c.connectionId===id);
      if(!old)throw new Error('被替换的候选已不存在');
      for(const endpoint of old.endpoints){
        if(!endpoint&&old.state==='draft')continue;
        const matches=endpoint?this.pins.filter(pin=>endpointKey(pin.ref)===endpointKey(endpoint)):[];
        if(matches.length!==1)throw new Error('原候选端点不再唯一，请重新核对');
        receipts.push(this.requirePin(matches[0].ref).ref);
      }
    }
    this.stage(result.command,[...new Map(receipts.map(r=>[refKey(r),r])).values()],action,lines,[]);
  }
  private click(n:HTMLButtonElement){const k=n.dataset.wire,port=this.port,p=port?.project();if(!p||!port)return;
    if(k==='proof-cancel'){this.clearProof();this.notice='设备依据预览已取消；记录与生效状态均未改变。';return;}
    if(k==='proof-apply'||k==='proof-review-apply'){
      const v=this.proofPreview;if(!v||(k==='proof-apply')!==(v.action==='record'))return;
      this.proofPreview=null;
      try{if(v.rev!==p.revision)throw new Error('工程修订已变化，请重新预览');v.refs.forEach(r=>this.requirePin(r));port.apply(v.token);}
      catch(err){port.cancel(v.token);throw err;}
      const latest=port.project();const saved=latest?.connections.find(c=>c.evidence.some(e=>e.evidenceId===v.id));
      this.proof=emptyProof();this.proof.link=saved?.connectionId??'';
      this.notice=v.action==='record'?'已登记独立依据；本次登记不会使连接生效。请另行选择该依据并复核。':'已确认采用用户提供的设备依据；未验证电气兼容性。';return;
    }
    if(k==='proof-preview'||k==='proof-review-preview'){
      this.invalidate();if(!port.previewDevice)throw new Error('当前工作区不开放设备依据登记');
      const f={...this.proof};const c=p.connections.find(c=>c.connectionId===f.link);
      const chosen=c?.endpoints.map(e=>{const found=e?this.pins.filter(x=>endpointKey(x.ref)===endpointKey(e)):[];return found.length===1?found[0].ref:null;});
      const a=this.requirePin(f.link===currentPair?this.from:chosen?.[0]??null),b=this.requirePin(f.link===currentPair?this.to:chosen?.[1]??null);
      let cmd:Command,id:string;const action=k==='proof-preview'?'record':'review';
      if(action==='record'){
        if(f.kind!=='documented'&&f.kind!=='physical')throw new Error('请选择资料或实物核查，规划意图不能作为设备依据');
        const input:DeviceInput={kind:f.kind,deviceId:f.device.trim(),observer:f.observer.trim(),citation:f.citation.trim(),locator:f.record.trim(),observedAt:f.time.trim()};
        if(Object.values(input).some(v=>!v))throw new Error('请填写设备标识、可定位的来源、记录编号、观察人和 UTC 观察时间');
        id=crypto.randomUUID();cmd=prepareDeviceEvidence(p,a,b,port.pins(),input,{id,at:new Date().toISOString()});
      }else{
        if(!c||!c.evidence.some(e=>e.evidenceId===f.receipt&&e.kind!=='planning'&&e.attestation))throw new Error('请选择已登记的独立依据');
        if(!f.reviewer.trim()||!f.reviewedAt.trim())throw new Error('请填写复核人和 UTC 复核时间');
        id=f.receipt;cmd=reviewDeviceEvidence(p,c.connectionId,id,f.reviewer.trim(),f.reviewedAt.trim());
      }
      const refs:[PinRef,PinRef]=[a.ref,b.ref],token=port.previewDevice(cmd,refs);
      const entry=c??p.connections.find(w=>w.endpoints.every(e=>e&&[endpointKey(a.ref),endpointKey(b.ref)].includes(endpointKey(e))));
      const old=entry?connectionStatuses(p,'device').find(x=>x.connectionId===entry.connectionId)?.status.effective:false;
      this.proofPreview={action,token,rev:cmd.expectedRevision,refs,form:f,id,previous:`${entry?wireStates[entry.state]:'无既有接线'}；已登记 ${entry?.evidence.filter(e=>e.kind!=='planning').length??0} 条设备依据；设备路径${old?'有效':'未生效'}`};
      this.notice='已生成设备依据变更对照，尚未写入。';return;
    }
    if(k==='cancel'){this.clearPreview();this.notice='预览已取消，未写入工程。';return;}
    if(k==='apply'){
      const v=this.pending;if(!v)return;this.pending=null;
      try{if(v.rev!==p.revision)throw new Error('基础修订已改变');v.refs.forEach(r=>this.requirePin(r));port.apply(v.token);}catch(error){try{port.cancel(v.token);}catch{/* Superseded tokens do not own the new preview. */}throw error;}finally{port.previewLines([]);}
      if(v.action==='batch'){const d=this.draft();for(const l of v.lines){d.checked.delete(endpointKey(l.from));d.edits.delete(endpointKey(l.from));}}
      if(v.action==='confirm')for(const id of v.ids)this.confirmIds.delete(id);
      if(v.action==='save'){const l=v.lines[0];this.editing=port.project()?.connections.find(c=>c.endpoints.every(r=>r&&[endpointKey(l.from),endpointKey(l.to)].includes(endpointKey(r))))?.connectionId||'';}
      if(v.action==='draft'){this.editing=v.ids[0];this.notice='已保留起点。终点待绑定；草稿不参与设备或规划路径。';return;}
      this.notice=v.action==='confirm'?'已确认规划意图；未新增设备证据。':`已保存 ${v.lines.length} 条会话候选；尚未确认规划。`;return;
    }
    this.invalidate();
    if(k==='undo'){port.undo();this.notice='已撤销上一次工程操作。';return;}
    if(k==='single'||k==='batch'){this.mode=k;return;}
    if(k==='local-views'){this.localOpen=!this.localOpen;return;}
    if(k==='from'||k==='to'){const pin=port.current();if(!pin?.available)throw new Error('请先选择一个可用的真实针脚');this[k]=pin.ref;return;}
    if(k==='new'){this.editing='';this.from=this.to=null;return;}
    if(k==='template-export'){
      const proposal=this.proposal(),recipe=proposal.template;if(!recipe||!this.verified)throw new Error('请先核对模板条件与针脚集合');
      const packet={schema:'boardweave.pin-map',version:1,name:recipe.name,conditions:recipe.conditions,pairs:recipe.pairs,skip:recipe.skip??proposal.skip??[],sourceNumbers:recipe.sourceNumbers??this.pins.filter(p=>componentKey(p.ref)===this.source).map(p=>p.number),targetNumbers:recipe.targetNumbers??this.targets.map(p=>p.number)};
      const json=JSON.stringify(packet,null,2);readSessionTemplate(json);this.templateJSON=json;this.notice='已生成版本 1 的模板文本，可复制保留；未写入工程。';return;
    }
    if(k==='template-load'){
      const t=readSessionTemplate(this.templateJSON);this.imported=t;this.templateName=t.name;this.template=t.pairs.map(p=>p.join('=')).join(', ');
      this.model=t.conditions.model;this.footprint=t.conditions.footprint;this.face=t.conditions.face;this.skip=t.skip.join(', ');this.verified=false;this.rule='template';
      this.notice='已载入模板。请核对本次型号、封装、端面与针号清单；尚未采用任何行。';return;
    }
    if(k==='draft-preview'){
      if(this.to||this.editing)throw new Error('仅新建、尚未选取终点的接线可保存待绑定草稿');
      const pin=this.requirePin(this.from),batchId=crypto.randomUUID();
      this.stage(prepareDraft(p,pin,port.pins(),{batchId,at:new Date().toISOString()}),[pin.ref],'draft',[],[`${batchId}/1`]);return;
    }
    if(k==='preview'){
      const a=this.requirePin(this.from),b=this.requirePin(this.to);
      const edit:RowEdit=this.editing?{source:a.ref,target:b.ref,mode:'replace',replaces:[this.editing]}:{source:a.ref,target:b.ref,mode:'manual'};
      this.build(pairRows(p,[a],[b],{kind:'number'},[edit]),'save');return;
    }
    if(k==='edit-wire'||k==='confirm'){
      const id=n.dataset.id||this.editing,c=p.connections.find(x=>x.connectionId===id);if(!c)throw new Error('未找到当前记录');
      const refs=c.endpoints.map(r=>this.pins.find(pin=>r&&endpointKey(pin.ref)===endpointKey(r))?.ref);
      if(k==='edit-wire'&&c.state==='draft'&&refs[0]&&!c.endpoints[1]){this.mode='single';this.editing=id;this.from=refs[0];this.to=null;this.notice='已选择待绑定草稿，请选取终点。';return;}
      if(!refs[0]||!refs[1])throw new Error('端点未绑定，请先复核');
      if(k==='edit-wire'){if(!planningCandidate(c))throw new Error('包含设备依据的接线不能在规划入口改写');this.mode='single';this.editing=id;this.from=refs[0];this.to=refs[1];this.notice='已选择已有候选；修改将保留连接标识。';return;}
      this.stage(planningConfirmation(p,[id],'本地用户',new Date().toISOString()),[refs[0],refs[1]],'confirm',[{from:refs[0],to:refs[1]}],[id]);return;
    }
    if(k==='confirm-selected'){
      const ids=[...this.confirmIds];if(!ids.length)throw new Error('请先勾选需要确认的候选');
      const lines=ids.map(id=>{const c=p.connections.find(x=>x.connectionId===id);if(!c||!planningCandidate(c))throw new Error('所选纯规划候选已变化');
        const pins=c.endpoints.map(e=>e&&this.pins.find(t=>endpointKey(t.ref)===endpointKey(e)));
        if(!pins[0]||!pins[1])throw new Error('所选接线端点缺失');return {from:pins[0].ref,to:pins[1].ref};});
      this.stage(planningConfirmation(p,ids,'本地用户',new Date().toISOString()),lines.flatMap(l=>[l.from,l.to]),'confirm',lines,ids);return;
    }
    if(k==='select-ready'||k==='clear-checks'){const d=this.draft();d.checked.clear();if(k==='select-ready')for(const r of this.rows)if(r.status==='ready')d.checked.set(endpointKey(r.source.ref),r.source.ref);return;}
    if(k==='compare'){this.compare=!this.compare;return;}
    if(k==='batch-preview'){const d=this.draft();const chosen=this.rows.filter(r=>d.checked.has(endpointKey(r.source.ref)));
      if(chosen.length!==d.checked.size||chosen.some(r=>refKey(d.checked.get(endpointKey(r.source.ref))!)!==refKey(r.source.ref)))throw new Error('所选针脚已过期，请重新勾选');
      this.build(chosen,'batch');return;}
    if(k==='highlight'){const row=this.rows[Number(n.dataset.index)];if(row){this.localSelection={from:row.source.ref,to:row.target?.ref??null};this.localRowChoices=[];this.localSlots?.views.select(this.localSelection.from,this.localSelection.to);port.showEndpoint(row.source.ref,false);port.previewLines(row.target?[{from:row.source.ref,to:row.target.ref}]:[]);}return;}
    if(k==='endpoint'){const pin=this.pins.find(x=>refKey(x.ref)===n.dataset.ref);if(pin)port.showEndpoint(pin.ref,false);return;}
  }
  private text(n:HTMLInputElement){const k=n.dataset.wire,d=this.draft(),v=n.value;
    if(k&&Object.hasOwn(proofFields,k)){this.proof[proofFields[k]]=v;return;}
    if(k==='template-json'){this.templateJSON=v;return;}
    if(k==='template')this.imported=null;
    if(k==='skip'&&this.imported)this.imported={...this.imported,skip:v.split(/[,，]/).map(x=>x.trim()).filter(Boolean)};
    if(k==='bundle')d.bundle=v;else if(k==='branch')d.branch=v;else if(k==='splice-basis'){d.basis=v;for(const [key,e] of d.edits)if(e.mode==='branch')d.edits.set(key,{...e,evidence:v.trim()});}
    else if(k==='begin'||k==='end'||k==='offset'||k==='skip'||k==='template'||k==='templateName'||k==='model'||k==='face'||k==='footprint'||k==='aliasFrom'||k==='aliasTo'||k==='aliasSource')this[k]=v;
  }
  private change(n:HTMLInputElement|HTMLSelectElement){this.invalidate();const k=n.dataset.wire,v=n.value,d=this.draft();
    if(k&&Object.hasOwn(proofFields,k)){if(k==='proof-link'){this.proof=emptyProof();}this.proof[proofFields[k]]=v;return;}
    if(k==='source-component'){this.verified=false;this.source=v;if(this.source===this.target)this.target='';return;}
    if(k==='target-component'){this.verified=false;this.target=v;return;}
    if(k==='confirm-check'){if((n as HTMLInputElement).checked)this.confirmIds.add(n.dataset.id!);else this.confirmIds.delete(n.dataset.id!);return;}
    if(['template','templateName','model','face','footprint'].includes(k??''))this.verified=false;
    if(k==='rule'){this.rule=v as PairRule['kind'];return;}
    if(k==='reverse'||k==='basis'||k==='verified'){this[k]=(n as HTMLInputElement).checked;return;}
    if(k==='axis'){this.axis=v as 'x'|'y';return;}if(k==='transform'){this.transform=v;return;}
    const row=this.rows[Number(n.dataset.index)];if(!row)return;const key=endpointKey(row.source.ref);
    if(k==='row-check'){if((n as HTMLInputElement).checked)d.checked.set(key,row.source.ref);else d.checked.delete(key);return;}
    if(k==='row-target'||k==='row-mode'){
      const old=d.edits.get(key);if(k==='row-mode'&&v==='auto'){d.edits.delete(key);d.checked.delete(key);return;}
      const mode=k==='row-mode'?v as RowEdit['mode']:old?.mode==='locked'||old?.mode==='branch'||old?.mode==='replace'?old.mode:'manual';
      let target=k==='row-target'?this.targets.find(p=>refKey(p.ref)===v)?.ref:old?.target??row.target?.ref;
      if(k==='row-target'&&!target){d.edits.set(key,{source:row.source.ref,mode:'defer'});d.checked.delete(key);return;}
      if(!target&&mode==='locked')throw new Error('请先指定目标针，再锁定');
      if(mode==='skip'||mode==='reserved'||mode==='defer')target=undefined;
      const prev=this.port!.project()!.connections.filter(c=>planningCandidate(c)&&c.endpoints.some(e=>e&&endpointKey(e)===key));
      const edit:RowEdit={source:row.source.ref,mode,...(target?{target}:{}),...(mode==='branch'?{evidence:d.basis.trim()}:{}),...(mode==='replace'&&prev.length===1?{replaces:[prev[0].connectionId]}:{})};
      d.edits.set(key,edit);d.checked.delete(key);
    }
  }
  private render(){const port=this.port,p=port?.project();const root=this.root,active=root.ownerDocument.activeElement as HTMLInputElement|null;
    const focus=active&&root.contains(active)&&!this.localSlots?.host.contains(active)?[active.dataset.wire||active.dataset.disclosure,active.dataset.key||active.dataset.id||active.dataset.ref||'']:null;
    const caret=active?.tagName==='INPUT'&&active.type==='text'?[active.selectionStart,active.selectionEnd]:null;
    for(const det of root.querySelectorAll<HTMLDetailsElement>('details[data-disclosure]'))this.groupState.set(det.dataset.disclosure!,det.open);
    const scroll=Array.from(root.querySelectorAll<HTMLElement>('.bw-wire-scroll'),n=>[n.scrollLeft,n.scrollTop]);
    if(!p||!port){this.closeLocal();root.innerHTML='<p class="bw-wire-status">请先在关系画布载入板实例，再选择真实针脚。</p>';return;}
    if(this.editing&&!p.connections.some(c=>c.connectionId===this.editing))this.editing='';
    for(const id of this.confirmIds)if(!p.connections.some(c=>c.connectionId===id&&planningCandidate(c)))this.confirmIds.delete(id);
    this.pins=port.pins();const current=port.current();const pending=this.pending;
    const stale=!!pending&&(pending.rev!==p.revision||pending.refs.some(r=>!port.resolve(r)?.available));
    let content='';try{content=this.mode==='batch'?this.batch(p):this.single(p,current);}catch(e){content=`<p role="alert">无法读取配对结果：${esc(e instanceof Error?e.message:e)}</p>`;}
    const preview=pending?`<section class="bw-wire-preview" data-wire="preview-summary" data-action="${pending.action}"><h4>${pending.action==='draft'?'待绑定草稿预览':(pending.action==='confirm'?'确认规划意图':'规划预览')+' · '+pending.lines.length+' 条'}</h4>${pending.action==='draft'?`<p>起点：${this.describe(pending.refs[0])} → 终点：待绑定。此草稿不连通。</p>`:''}${pending.lines.map(l=>`<p><span data-side="from" ${attrs(l.from)} data-object-id="${esc(l.from.objectId)}" data-revision="${esc(l.from.revision)}" data-generation="${esc(l.from.generation)}">${this.describe(l.from)}</span> → <span data-side="to" ${attrs(l.to)} data-object-id="${esc(l.to.objectId)}" data-revision="${esc(l.to.revision)}" data-generation="${esc(l.to.generation)}">${this.describe(l.to)}</span></p>`).join('')}<p>${stale?'预览已过期，请取消后重新核对。':'仅记录接线意图；方向、电压、协议、隔离与规格未验证。'}</p><div class="bw-wire-actions">${button('apply',pending.action==='draft'?'保存待绑定草稿':pending.action==='confirm'?'确认规划':pending.action==='batch'?'应用所选':'保存规划',stale)}${button('cancel','取消预览')}</div></section>`:'';
    const html=`<div class="bw-wire-actions">${button('single','单条接线',false,`aria-pressed="${this.mode==='single'}"`)}${button('batch','连接器配对',false,`aria-pressed="${this.mode==='batch'}"`)}${button('undo','撤销上次操作',p.revision===0)}</div>${content}${preview}<p class="bw-wire-status" role="status" data-wire="status">${esc(this.notice||'普通选针不建线；所有接线需先预览。')}</p>${this.list(p)}${this.deviceForm(p)}`;
    const marker='<!--pair-local-->';
    if(this.mode==='batch'&&this.localOpen&&html.includes(marker)){
      if(!this.localSlots){
        const head=root.ownerDocument.createElement('div'),host=root.ownerDocument.createElement('div'),tail=root.ownerDocument.createElement('div');
        root.replaceChildren(head,host,tail);this.localSlots={head,host,tail,views:new PairViews(host)};
      }
      const slot=this.localSlots,split=html.indexOf(marker);slot.head.innerHTML=html.slice(0,split);slot.tail.innerHTML=html.slice(split+marker.length);
      slot.views.update(port,this.pins.filter(p=>componentKey(p.ref)===this.source),this.targets,(side,pin)=>this.revealLocalRow(side,pin));
      slot.views.select(this.localSelection.from,this.localSelection.to);
    }else{if(this.localSlots)this.closeLocal();root.innerHTML=html;}
    Array.from(root.querySelectorAll<HTMLElement>('.bw-wire-scroll')).forEach((n,i)=>{if(scroll[i]){n.scrollLeft=scroll[i][0];n.scrollTop=scroll[i][1];}});
    if(focus){const target=Array.from(root.querySelectorAll<HTMLElement>('[data-wire],[data-disclosure]')).find(n=>(n.dataset.wire||n.dataset.disclosure)===focus[0]&&(n.dataset.key||n.dataset.id||n.dataset.ref||'')===focus[1]&&!n.hasAttribute('disabled'))??root.querySelector<HTMLElement>('[data-wire=proof-apply]:not(:disabled),[data-wire=proof-review-apply]:not(:disabled)')??root.querySelector<HTMLElement>('[data-wire=apply]:not(:disabled)')??root.querySelector<HTMLElement>('[data-wire=preview]:not(:disabled)')??root.querySelector<HTMLElement>('[data-wire=single]');target?.focus({preventScroll:true});if(caret&&target?.tagName==='INPUT'&&(target as HTMLInputElement).type==='text')(target as HTMLInputElement).setSelectionRange(caret[0],caret[1]);}
  }
  private describe(r:PinRef|null){if(!r)return '尚未选取';const pin=this.port?.resolve(r);return pin?`${esc(pinLabel(pin))} <small>${esc(refLabel(r))} · 修订 ${esc(r.revision)}</small>`:`已过期 · ${esc(refLabel(r))}`;}
  private single(p:ProjectState,current:PlanPin|null){const edit=p.connections.find(c=>c.connectionId===this.editing),isDraft=edit?.state==='draft',readOnly=!!edit&&!isDraft&&!planningCandidate(edit);return `<h3>${isDraft?'补全待绑定草稿':readOnly?'查看所选接线':edit?'修改所选接线':'规划一条接线'}</h3><p>当前针：${current?esc(pinLabel(current)):'未选择'}</p><dl><dt>起点</dt><dd>${this.describe(this.from)}</dd><dt>终点</dt><dd>${isDraft&&!this.to?'待绑定 · 不形成路径':this.describe(this.to)}</dd></dl><div class="bw-wire-actions">${button('from','取当前针为起点',!current?.available||readOnly||isDraft)}${button('to','取当前针为终点',!current?.available||readOnly)}${button('preview','预览规划',readOnly||!this.from||!this.to||!!this.pending)}${this.from&&!this.to&&!edit?button('draft-preview','预览待绑定草稿',!!this.pending):''}${edit?button('confirm','预览确认规划',!planningCandidate(edit)||!!this.pending):''}${edit?button('new','另建一条'):''}</div>`;}
  private disclosure(id:string,title:string,body:string,initial=false){return `<details data-disclosure="${esc(id)}" ${this.groupState.get(id)??initial?'open':''}><summary class="bw-wire-group" data-disclosure="${esc(id)}:summary">${esc(title)}</summary>${body}</details>`;}
  private batch(p:ProjectState){
    const components=new Map<string,PlanPin[]>();for(const pin of this.pins){const k=componentKey(pin.ref);if(!components.has(k))components.set(k,[]);components.get(k)!.push(pin);}
    const choices=(selected:string,exclude='')=>option('','请选择连接器',selected)+Array.from(components).filter(([k])=>k!==exclude).map(([k,pp])=>option(k,`${pp[0].label} / ${pp[0].designator} · ${pp[0].ref.instanceId} · ${pp.length} 针`,selected)).join('');
    const sources=components.get(this.source)||[],targets=components.get(this.target)||[];this.targets=targets;
    const d=this.draft(),rule=this.proposal(),edits=Array.from(d.edits.values());this.rows=sources.length&&targets.length?pairRows(p,sources,targets,rule,edits):[];
    const live=new Map(this.pins.map(pin=>[endpointKey(pin.ref),pin]));const occupancy=new Map<string,string[]>();for(const c of p.connections){for(const i of [0,1]){const e=c.endpoints[i],other=c.endpoints[1-i];if(!e)continue;const key=endpointKey(e),pin=other&&live.get(endpointKey(other));occupancy.set(key,[...(occupancy.get(key)||[]),`${pin?pinLabel(pin):other?refLabel(other):'未绑定'}（${wireStates[c.state]}）`]);}}
    const rowEdits=new Map(edits.map(e=>[endpointKey(e.source),e]));
    const otherRule:PairRule={kind:rule.kind==='net'?'number':'net'};
    const alternate=new Map((this.compare&&sources.length&&targets.length?pairRows(p,sources,targets,otherRule):[]).map(row=>[endpointKey(row.source.ref),row]));
    const table=this.rows.map((r,i)=>{const key=endpointKey(r.source.ref),e=rowEdits.get(key),attr=`data-index="${i}" data-key="${esc(key)}"`,other=alternate.get(key);const checked=d.checked.has(key);const chosen=e?.target||r.target?.ref;const selected=chosen?refKey(chosen):'';
      return `<tr data-wire-row data-inspected="${!!this.localSelection.from&&refKey(this.localSelection.from)===refKey(r.source.ref)}" ${attrs(r.source.ref)} data-number="${esc(r.source.number)}" data-status="${esc(r.status)}"><td><input type="checkbox" data-wire="row-check" ${attr} aria-label="采用 ${esc(pinLabel(r.source))}" ${checked?'checked':''} ${r.status!=='ready'&&!checked?'disabled':''}></td><th scope="row">${button('highlight',pinLabel(r.source),!r.source.available,attr)}<small>${esc(r.source.name||'功能未知')}</small></th><td><select data-wire="row-target" ${attr} aria-label="${esc(r.source.number)} 号针的目标">${option('','未指定',selected)}${targets.map(t=>option(refKey(t.ref),`${pinLabel(t)} · ${t.name||'功能未知'}${t.available?'':'（不可用）'}`,selected)).join('')}</select></td><td><select data-wire="row-mode" ${attr} aria-label="${esc(r.source.number)} 号针的处理方式">${Object.entries(modes).map(([k,text])=>option(k,text,e?.mode||'auto')).join('')}</select></td><td>${esc(states[r.status])} · ${esc(r.reason)}<small>${esc(ruleNames[rule.kind])} · v1${e?' · '+esc(modes[e.mode]):''}</small>${this.disclosure('basis:'+key,'查看规则字段',`<small>${esc(r.provenance)}</small>`)}${other?`<small>对比 · ${esc(ruleNames[otherRule.kind])}：${esc(other.target?pinLabel(other.target):other.reason)}${other.target&&r.target&&endpointKey(other.target.ref)!==endpointKey(r.target.ref)?'（方案不同）':''}</small>`:''}</td><td>${esc((occupancy.get(key)||[]).join('；')||'未占用')}</td></tr>`;}).join('');
    const check=(k:string,label:string,on:boolean)=>`<label><input type="checkbox" data-wire="${k}" ${on?'checked':''}> ${esc(label)}</label>`;
    const extra=rule.kind==='geometry'?`${check('basis','使用 PCB 局部坐标基准（不随视图翻转）',this.basis)}${select('axis','排列方向',option('x','按行',this.axis)+option('y','按列',this.axis))}${select('transform','空间变换',Object.entries({none:'不变换',mx:'水平镜像',my:'垂直镜像','90':'旋转 90°','180':'旋转 180°','270':'旋转 270°'}).map(([k,v])=>option(k,v,this.transform)).join(''))}`:rule.kind==='template'?`${field('templateName','模板名称',this.templateName)}${field('template','针号映射（源=目标，逗号分隔）',this.template)}${field('model','适用型号',this.model)}${field('footprint','适用封装',this.footprint)}${field('face','观察端面',this.face)}${check('verified','已核对型号、封装、端面与针脚集合',this.verified)}${this.disclosure('template-json','导出或重新载入模板',`<label>版本化模板文本 <textarea data-wire="template-json" rows="5" maxlength="65536">${esc(this.templateJSON)}</textarea></label><div class="bw-wire-actions">${button('template-export','生成模板文本')}${button('template-load','从文本载入模板')}</div><p>仅交换文本，不读取文件，不上传；每次载入均需重新核验。</p>`)}`:['net','function'].includes(rule.kind)?this.disclosure('alias','有依据的名称别名',`${field('aliasFrom','源名称',this.aliasFrom)}${field('aliasTo','目标别名',this.aliasTo)}${field('aliasSource','别名依据',this.aliasSource)}`):'';
    const endpointTable=(pp:PlanPin[],side:string)=>this.disclosure(`endpoint:${side}:${side==='源'?this.source:this.target}`,`${side}端针脚 · ${pp.length}`,`<ul>${pp.map(x=>`<li>${button('endpoint',pinLabel(x),!x.available,`data-ref="${esc(refKey(x.ref))}" ${attrs(x.ref)}`)} · ${esc(x.name||'功能未知')} · ${x.available?'可选':'不可用：缺少可核实的焊盘位置或绑定'} · ${esc((occupancy.get(endpointKey(x.ref))||[]).join('；')||'未占用')}</li>`).join('')}</ul>`);
    return `<h3>连接器配对</h3><div class="bw-wire-fields">${select('source-component','源连接器',choices(this.source))}${select('target-component','目标连接器',choices(this.target,this.source))}</div>${button('local-views',this.localOpen?'关闭双端局部图':'打开双端局部 PCB',!sources.length||!targets.length,`aria-expanded="${this.localOpen}"`)}<!--pair-local-->${this.localRowChoices.length?`<div class="bw-wire-actions">选择对应行：${this.rows.flatMap((r,i)=>this.localRowChoices.includes(refKey(r.source.ref))?[button('highlight',pinLabel(r.source),false,`data-index="${i}" data-key="${esc(endpointKey(r.source.ref))}"`)]:[]).join('')}</div>`:''}${endpointTable(sources,'源')}${endpointTable(targets,'目标')}<div class="bw-wire-fields">${select('rule','基础规则',Object.entries(ruleNames).map(([k,v])=>option(k,v,this.rule)).join(''))}${button('compare',this.compare?'收起方案对比':'方案对比',false,`aria-pressed="${this.compare}"`)}${extra}</div>${this.disclosure('range','顺序、范围与跳针',`<div class="bw-wire-fields">${check('reverse','反序',this.reverse)}${field('begin','起始位置（从 1 起）',this.begin,'type="number" min="1"')}${field('end','结束位置',this.end,'type="number" min="1"')}${field('offset','目标序列偏移',this.offset,'type="number"')}${field('skip','跳过针号（逗号分隔）',this.skip)}</div>`)}${this.disclosure('organization','线束、分支与显式分线',`<div class="bw-wire-fields">${field('bundle','线束名称',d.bundle)}${field('branch','分支层级（以 / 分隔）',d.branch)}${field('splice-basis','同针分线依据',d.basis)}</div><p>分组不导通。复用同一针时，逐行选「显式分线」并填写依据。</p>`,true)}${table?`<div class="bw-wire-scroll"><table class="bw-wire-table"><caption>逐针核对 · ${this.rows.length} 行</caption><thead><tr>${['采用','源端','目标端','处理','依据与问题','既有去向'].map(x=>`<th scope="col">${x}</th>`).join('')}</tr></thead><tbody>${table}</tbody></table></div>`:'<p>选择两端连接器后，核对规则建议并逐行勾选。</p>'}<div class="bw-wire-actions">${button('select-ready','勾选全部可用行',!this.rows.some(r=>r.status==='ready'))}${button('clear-checks','清除勾选',!d.checked.size)}${button('batch-preview',`预览所选（${d.checked.size}）`,!d.checked.size||!!this.pending)}</div>`;
  }
  private deviceForm(p:ProjectState){
    const f=this.proof,v=this.proofPreview;const c=p.connections.find(w=>w.connectionId===f.link);
    const links=p.connections.filter(w=>(w.state==='candidate'||w.state==='confirmed')&&w.endpoints.every(Boolean));
    const lookup=new Map(this.pins.map(pin=>[endpointKey(pin.ref),pin]));
    const title=(w:Connection)=>w.endpoints.map(r=>{const pin=r&&lookup.get(endpointKey(r));return pin?pinLabel(pin):r?refLabel(r):'待绑定';}).join(' → ');
    const choose=select('proof-link','接线或端点对',option('','请选择，不会沿用当前规划',f.link)+(this.from&&this.to?option(currentPair,'使用单条工作区当前两端',f.link):'')+links.map(w=>option(w.connectionId,title(w),f.link)).join(''));
    const applicable=p.deviceContext?.deviceId;
    const device=applicable?select('proof-device','适用设备',option('','请选择适用设备',f.device)+option(applicable,applicable,f.device)):field('proof-device','适用设备标识（本会话首次独立登记时指定）',f.device);
    const list=c?.evidence.filter(e=>e.kind!=='planning'&&e.attestation)??[];
    const receipts=list.map(e=>{const a=e.attestation!;return `<li>${esc(proofKinds[e.kind as keyof typeof proofKinds])} · ${esc(a.citation)} / ${esc(a.locator)} · ${esc(a.observer)} · ${esc(a.observedAt)} · 适用设备：${esc(e.applicableDeviceId)} · 登记时间：${esc(e.recordedAt)} · ${c?.confirmation?.evidenceIds.includes(e.evidenceId)?'已纳入确认':'待独立复核'}</li>`;}).join('');
    const register=`<div class="bw-wire-fields">${device}${select('proof-kind','来源类别',option('','请选择来源',f.kind)+option('documented','设备资料',f.kind)+option('physical','实物核查',f.kind))}${field('proof-citation','来源名称或核查说明',f.citation)}${field('proof-record','页码、记录编号或可定位位置',f.record)}${field('proof-observer','观察人 / 记录人',f.observer)}${field('proof-time','观察时间（ISO 8601 UTC，以 Z 结尾）',f.time)}</div>${button('proof-preview','预览设备依据登记',!this.port?.previewDevice||!f.link)}`;
    const review=list.length?`<h4>复核已登记依据</h4><ul>${receipts}</ul><div class="bw-wire-fields">${select('proof-receipt','要采用的独立记录',option('','请选择待复核的记录',f.receipt)+list.filter(e=>!c?.confirmation?.evidenceIds.includes(e.evidenceId)).map(e=>option(e.evidenceId,e.attestation!.citation+' / '+e.attestation!.locator,f.receipt)).join(''))}${field('proof-reviewer','复核人',f.reviewer)}${field('proof-reviewed-at','复核时间（ISO 8601 UTC，以 Z 结尾）',f.reviewedAt)}</div>${button('proof-review-preview','预览确认设备依据',!this.port?.previewDevice||!f.receipt)}`:'';
    let body=`<p>仅登记用户掌握的独立设备资料或实物核查。计划、网名和画布连线均不能证明设备导通。</p>${choose}${register}${review}`;
    if(v){const s=v.form,isReview=v.action==='review',stale=v.rev!==p.revision||v.refs.some(r=>!this.port?.resolve(r)?.available);
      const selected=c?.evidence.find(e=>e.evidenceId===v.id),a=selected?.attestation;
      const proposed=isReview?`将采用独立记录 ${esc(a?.citation)} / ${esc(a?.locator)}。复核人：${esc(s.reviewer)}；时间：${esc(s.reviewedAt)}。确认后可按设备依据参与追踪。`:`新增${esc(proofKinds[s.kind as keyof typeof proofKinds])}：${esc(s.citation)} / ${esc(s.record)}。适用设备：${esc(s.device)}；观察人：${esc(s.observer)}；观察时间：${esc(s.time)}。仅登记，不改变设备路径。`;
      body=`<section class="bw-wire-preview" data-wire="proof-review" data-action="${v.action}"><h4>${isReview?'复核':'登记'}设备依据 · 变更对照</h4><p>当前：${esc(v.previous)}。</p><p>拟变更：${proposed}</p>${v.refs.map((r,i)=>`<p data-side="${i?'to':'from'}" ${attrs(r)} data-revision="${esc(r.revision)}" data-object-id="${esc(r.objectId)}" data-generation="${esc(r.generation)}">${i?'终点':'起点'}：${this.describe(r)}</p>`).join('')}<p>${stale?'工程或端点已过期，请取消后重新核对。':'不改写原规划依据，也不代表电压、协议或安全检查已通过。'}</p><div class="bw-wire-actions">${button(isReview?'proof-review-apply':'proof-apply',isReview?'确认采用设备依据':'确认登记独立依据',stale)}${button('proof-cancel','取消设备依据预览')}</div></section>`;}
    return this.disclosure('device-proof','设备依据登记（独立于规划）',body);
  }
  private list(p:ProjectState){type Group={wires:Connection[];children:Map<string,Group>};const make=():Group=>({wires:[],children:new Map()});const root=make();const lookup=new Map(this.pins.map(x=>[endpointKey(x.ref),x]));
    const effectiveness=(mode:'device'|'planning')=>new Map((p.connections.length?connectionStatuses(p,mode):[]).map(s=>[s.connectionId,s.status.effective]));const device=effectiveness('device'),planning=effectiveness('planning');
    for(const c of p.connections){let g=root;for(const s of [c.planning?.bundle||'独立导线',...(c.planning?.branch||[])]){if(!g.children.has(s))g.children.set(s,make());g=g.children.get(s)!;}g.wires.push(c);}
    const nodes=(g:Group,path:string[]):string=>g.wires.map(c=>{const names=c.endpoints.map((r,i)=>{const pin=r&&lookup.get(endpointKey(r));return `<span data-side="${i===0?'from':'to'}" ${r?attrs(r):''}>${esc(pin?pinLabel(pin):r?refLabel(r):'未绑定')}</span>`;});return `<div data-connection-id="${esc(c.connectionId)}" data-state="${esc(c.state)}" data-evidence="${esc([...new Set(c.evidence.map(e=>e.kind))].join(','))}" data-device-effective="${!!device.get(c.connectionId)}" data-planning-effective="${!!planning.get(c.connectionId)}"><p>${names.join(' → ')} · ${esc(wireStates[c.state])}${device.get(c.connectionId)?' · 设备依据有效':planning.get(c.connectionId)?' · 仅规划有效':''}${c.planning?.splice?` · 显式分线：${esc(c.planning.splice.source)}`:''}</p>${c.state==='draft'&&c.endpoints[0]&&!c.endpoints[1]?button('edit-wire','补全待绑定草稿',false,`data-id="${esc(c.connectionId)}"`):''}${planningCandidate(c)?`<div class="bw-wire-actions">${button('edit-wire','选择候选',false,`data-id="${esc(c.connectionId)}"`)}<label><input type="checkbox" data-wire="confirm-check" data-id="${esc(c.connectionId)}" ${this.confirmIds.has(c.connectionId)?'checked':''}> 纳入规划确认</label></div>`:''}</div>`;}).join('')+Array.from(g.children).map(([name,n])=>this.disclosure(JSON.stringify([...path,name]),name,nodes(n,[...path,name]),true)).join('');
    return `<section data-wire="wire-list" data-count="${p.connections.length}" data-revision="${p.revision}"><h3>接线清单 · ${p.connections.length} 条</h3>${p.connections.length?nodes(root,[]):'<p>尚无会话接线。</p>'}${p.connections.some(planningCandidate)?button('confirm-selected',`预览确认所选（${this.confirmIds.size}）`,!this.confirmIds.size||!!this.pending):''}</section>`;
  }
}
