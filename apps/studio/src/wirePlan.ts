import type { Command, InstanceEndpointRef, Operation, ProjectState } from './docIndex.ts';
import type { PlanPin } from './workspacePort.ts';
import type { PinRef } from './relationCanvas.ts';

type Conditions = {model:string;footprint:string;face:string};
export interface PairRule {
  // When source attributes are available, an attestation cannot override a mismatch.
  observedConditions?: Partial<Conditions>;
  kind:'number'|'sequence'|'geometry'|'net'|'function'|'template';
  start?:number; end?:number; offset?:number; reverse?:boolean; skip?:readonly string[];
  basis?:'pcb-local'; axis?:'x'|'y'; mirrorX?:boolean; mirrorY?:boolean; rotation?:0|90|180|270;
  aliases?:readonly {from:string;to:string;source:string}[];
  template?:{version:1;name:string;pairs:readonly (readonly [string,string])[];conditions?:Conditions;verified?:boolean;sourceNumbers?:readonly string[];targetNumbers?:readonly string[];skip?:readonly string[]};
}
export interface RowEdit {source:PinRef;target?:PinRef;mode:'manual'|'locked'|'skip'|'reserved'|'defer'|'replace'|'branch';evidence?:string;replaces?:readonly string[]}
export interface WireRow {baseRevision:number;source:PlanPin;target:PlanPin|null;status:'ready'|'conflict'|'skipped'|'reserved'|'deferred';reason:string;provenance:string;edit?:RowEdit}
const key=(r:InstanceEndpointRef)=>JSON.stringify([r.instanceId,r.projectId,r.documentId,r.componentId,r.pinId]);
const identity=(r:PinRef)=>JSON.stringify([key(r),r.objectId,r.revision,r.generation]);
const endpoint=({projectId,documentId,componentId,pinId,instanceId}:PinRef):InstanceEndpointRef=>({projectId,documentId,componentId,pinId,instanceId});
const known=(s:string)=>!!s?.trim()&&!['未知','—','?'].includes(s.trim());
function bindingRevision(state:ProjectState,p:PlanPin){
  const r=p.ref; const inst=state.instances.find(i=>i.instanceId===r.instanceId);
  const snap=state.designs.find(d=>d.designId===inst?.designId)?.currentSnapshot;
  return p.available&&!!r.generation&&!!r.objectId&&!!r.revision&&snap?.documents.some(d=>d.projectId===r.projectId&&d.documentId===r.documentId&&d.coverage!=='failed'&&d.components.some(c=>c.componentId===r.componentId&&c.pins.some(pin=>pin.pinId===r.pinId))) ? snap.revision : null;
}
function unique<T>(list:readonly T[]){return list.length===1?list[0]!:null;}
function occupied(s:ProjectState,r:PinRef){return s.connections.filter(c=>c.endpoints.some(e=>e&&key(e)===key(r)));}
function templateOK(t:PairRule['template'],ss:readonly PlanPin[],ts:readonly PlanPin[],observed?:Partial<Conditions>){
  if(!t||t.version!==1||!t.name?.trim()||!t.verified||!t.conditions||!['model','footprint','face'].every(k=>known(t.conditions![k as keyof typeof t.conditions]))||!Array.isArray(t.pairs)||!t.pairs.length)return false;
  if(observed&&Object.entries(observed).some(([k,v])=>known(v)&&v!==t.conditions![k as keyof Conditions]))return false;
  const matchesInventory=(expected:readonly string[]|undefined,pins:readonly PlanPin[])=>!expected||JSON.stringify([...expected].sort())===JSON.stringify(pins.map(p=>p.number).sort());
  if(!matchesInventory(t.sourceNumbers,ss)||!matchesInventory(t.targetNumbers,ts))return false;
  const from=new Set<string>(),to=new Set<string>();
  for(const p of t.pairs){if(!Array.isArray(p)||p.length!==2||!known(p[0])||!known(p[1])||from.has(p[0])||to.has(p[1])||!unique(ss.filter(x=>x.number===p[0]))||!unique(ts.filter(x=>x.number===p[1])))return false;from.add(p[0]);to.add(p[1]);}
  return (t.skip??[]).every(n=>!from.has(n)&&unique(ss.filter(x=>x.number===n)));
}
// Compare actual pad grids in their local observation plane. Translation and pitch do not
// affect rank; a missing or duplicate grid slot is never filled by shifting subsequent pins.
function grid(pins:readonly PlanPin[],rule:PairRule,transform:boolean){
  if(!pins.length||pins.some(p=>!p.local||!Number.isFinite(p.local.x)||!Number.isFinite(p.local.y)))return null;
  const pts=pins.map(p=>{let {x,y}=p.local!;if(transform){if(rule.mirrorX)x=-x;if(rule.mirrorY)y=-y;switch(rule.rotation){case 90:[x,y]=[-y,x];break;case 180:[x,y]=[-x,-y];break;case 270:[x,y]=[y,-x];break;}}return {x,y};});
  // Registered pad centres may differ by floating-point dust after a quarter turn.
  // A coordinate cluster spans at most ten nanometres; ambiguous slot collisions stop pairing.
  const tolerance=0.00001;
  const axis=(a:'x'|'y')=>{const levels:number[]=[];for(const n of pts.map(p=>p[a]).sort((a,b)=>a-b))if(!levels.length||n-levels[levels.length-1]!>tolerance)levels.push(n);return levels;};
  const xs=axis('x'),ys=axis('y');
  const index=(levels:number[],n:number)=>levels.reduce((i,v,j)=>v<=n?j:i,-1);
  const slots=pts.map(p=>`${index(xs,p.x)},${index(ys,p.y)}`);
  return new Set(slots).size!==slots.length?null:{slots,xs:xs.length,ys:ys.length};
}
function occupancyProblem(state:ProjectState,row:WireRow){
  if(!row.target)return '缺少目标';const a=row.source.ref,b=row.target.ref;
  if(key(a)===key(b))return '不能连接同一端点';
  const left=occupied(state,a),right=occupied(state,b),all=[...new Set([...left,...right])];
  if(row.edit?.mode==='replace'){
    const ids=row.edit.replaces??[],prior=all[0];
    if(ids.length!==1||all.length!==1||ids[0]!==prior?.connectionId||!prior||prior.planning?.splice||prior.evidence.some(e=>e.kind!=='planning'))return '更换必须明确指定唯一已占用的规划记录';
    if(prior.state==='draft'){
      const o=prior.planning?.draftOrigin;
      if(!o||!prior.endpoints[0]||key(prior.endpoints[0])!==key(a)||prior.endpoints[1]!==null||prior.evidence.length||o.generation!==a.generation||o.objectId!==a.objectId||o.pinRevision!==a.revision||o.revision!==bindingRevision(state,row.source))return '草稿起点已失效或不一致，请重新核对';
    }else if(prior.state!=='candidate')return '只能编辑尚未确认的规划记录';
    if(state.connections.some(c=>c.planning?.splice&&all[0]!.endpoints.some(e=>e&&key(e)===c.planning!.splice!.id)))return '已有依赖此主线的分线，请先处理依赖';
    return '';
  }
  if(left.some(c=>right.includes(c)))return `已有相同端点对：${left.find(c=>right.includes(c))!.connectionId}`;
  if(row.edit?.mode==='branch'){
    if(!row.edit.evidence?.trim())return '分线需要明确依据';
    if(left.some(c=>c.state==='draft'||c.state==='pending'))return '未完成或待复核的记录不能作为分线主线';
    if(right.length)return `分线目标已占用：${right.map(c=>c.connectionId).join(', ')}`;
    return '';
  }
  return all.length?`已占用：${all.map(c=>c.connectionId).join(', ')}`:'';
}
function conflicts(state:ProjectState,rows:WireRow[]){
  const proposed=rows.filter(r=>r.status==='ready'&&r.target);
  const reasons=proposed.map(r=>{
    const a=key(r.source.ref),b=key(r.target!.ref);const others=proposed.filter(q=>q!==r);
    const sameSource=others.filter(q=>key(q.source.ref)===a);
    if(others.some(q=>key(q.target!.ref)===b||key(q.source.ref)===b||key(q.target!.ref)===a))return '本批目标重复占用或端点交叉';
    if([r,...sameSource].filter(q=>q.edit?.mode!=='branch').length>1)return '本批起点重复占用；需要显式分线依据';
    if(r.edit?.mode==='branch'&&!occupied(state,r.source.ref).length&&!sameSource.some(q=>q.edit?.mode!=='branch'))return '缺少分线依赖：请先选择主线';
    return occupancyProblem(state,r);
  });
  reasons.forEach((v,i)=>{if(v){proposed[i]!.status='conflict';proposed[i]!.reason=v;}});
}
export function pairRows(state:ProjectState,sources:readonly PlanPin[],targets:readonly PlanPin[],rule:PairRule,edits:readonly RowEdit[]=[]):WireRow[]{
  const start=rule.start??1,end=rule.end??sources.length,offset=rule.offset??0;
  const sg=rule.kind==='geometry'?grid(sources,rule,true):null,tg=rule.kind==='geometry'?grid(targets,rule,false):null;
  // Build one ordinal axis for both connector ranges. Independently subtracting the
  // minimum on each side would turn a missing leading destination pin into a shift.
  const seq=(pins:readonly PlanPin[],base:number)=>{
    const labels=pins.map(p=>/^(.*?)(\d+)$/.exec(p.number));
    if(labels.every(m=>m&&m[1]===labels[0]?.[1]))return labels.map(m=>Number(m![2])-base+1);
    // A mixed alphanumeric grid has no proven ordinal axis. Use original-number or
    // local geometry matching rather than guessing the position of an absent row.
    if(labels.some(Boolean))return pins.map(()=>NaN);
    return pins.map((p,i)=>known(p.number)&&unique(pins.filter(q=>q.number===p.number))?i+1:NaN);
  };
  const ordinals=[...sources,...targets].map(p=>/^(?:.*?)(\d+)$/.exec(p.number)).filter(Boolean).map(m=>Number(m![1]));
  const base=ordinals.length?Math.min(...ordinals):1;
  const srcSeq=seq(sources,base),dstSeq=seq(targets,base),tOk=rule.kind==='template'&&templateOK(rule.template,sources,targets,rule.observedConditions);
  // The scan axis controls review order and the range within that order, not PCB viewing state.
  const ordered=sources.map((source,i)=>({source,i}));
  if(sg)ordered.sort((a,b)=>{const [ax,ay]=sg.slots[a.i]!.split(',').map(Number),[bx,by]=sg.slots[b.i]!.split(',').map(Number);return rule.axis==='y'?ax!-bx!||ay!-by!:ay!-by!||ax!-bx!;});
  const rows=ordered.map(({source,i},rank):WireRow=>{
    const edit=edits.find(e=>key(e.source)===key(source.ref));
    const r:WireRow={baseRevision:state.revision,source,target:null,status:'conflict',reason:'没有唯一目标',provenance:`${rule.kind}/v1 ${JSON.stringify(rule)}`,...(edit?{edit}:{})};
    if(edit&&identity(edit.source)!==identity(source.ref)){r.reason='起点修订已变';return r;}
    if(edit?.mode==='reserved'||edit?.mode==='skip'||edit?.mode==='defer'){r.status=edit.mode==='skip'?'skipped':edit.mode==='defer'?'deferred':'reserved';r.reason='保留人工选择';return r;}
    if(edit?.target){r.target=unique(targets.filter(t=>identity(t.ref)===identity(edit.target!)));r.provenance+=` · ${edit.mode} ${edit.evidence??''}`;}
    else if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||!Number.isSafeInteger(offset)||start<1||end<start){r.reason='范围无效';return r;}
    else if((rule.skip??[]).includes(source.number)||(tOk&&rule.template?.skip?.includes(source.number))||(rule.kind==='sequence'?(srcSeq[i]!<start||srcSeq[i]!>(rule.end??Infinity)):(rank+1<start||rank+1>end))){r.status='skipped';r.reason='范围外或指定跳针';return r;}
    else switch(rule.kind){
      case 'number':if(known(source.number)&&unique(sources.filter(p=>p.number===source.number)))r.target=unique(targets.filter(p=>p.number===source.number));break;
      case 'sequence':{const slot=srcSeq[i]!;if(srcSeq.filter(n=>n===slot).length===1)r.target=unique(targets.filter((_,j)=>dstSeq[j]===(rule.reverse?Math.max(...srcSeq,...dstSeq)+1-slot:slot)+offset));break;}
      case 'geometry':if(rule.basis==='pcb-local'&&sg&&tg&&sg.xs===tg.xs&&sg.ys===tg.ys&&[0,90,180,270].includes(rule.rotation??0))r.target=unique(targets.filter((_,j)=>tg.slots[j]===sg.slots[i]));else r.reason='缺少观察基准、完整坐标或唯一格位';break;
      case 'function':case 'net':{const field=rule.kind==='net'?'net':'name';const value=source[field];if(!known(value))break;const names=[value,...(rule.aliases??[]).filter(a=>a.from===value&&known(a.source)&&known(a.to)).map(a=>a.to)];r.target=unique(targets.filter(t=>known(t[field])&&names.includes(t[field])));break;}
      case 'template':if(tOk){const mapping=rule.template!.pairs.find(p=>p[0]===source.number);if(mapping)r.target=unique(targets.filter(p=>p.number===mapping[1]));}else r.reason='模板版本、适用条件或针脚集合未核验';break;
    }
    if(edit&&!edit.target&&!['branch','replace'].includes(edit.mode)){r.target=null;r.reason='人工选择缺少原目标身份';return r;}
    if(r.target){
      const field=rule.kind==='function'?'name':rule.kind==='net'?'net':'number';
      r.provenance+=` · ${source[field]} → ${r.target[field]}`;
      if(rule.kind==='template')r.provenance+=' · 适用条件由用户核验，不是设备证据';
      if(!edit&&(rule.kind==='number'||rule.kind==='net')){
        const numberMatch=known(source.number)&&unique(sources.filter(p=>p.number===source.number))?unique(targets.filter(t=>t.number===source.number)):null;
        const netMatch=known(source.net)?unique(targets.filter(t=>t.net===source.net)):null;
        if(numberMatch&&netMatch&&key(numberMatch.ref)!==key(netMatch.ref)){r.reason=`编号建议 ${numberMatch.number}；网名 ${source.net} 建议 ${netMatch.number}；请人工选择`;return r;}
      }
      if(bindingRevision(state,source)&&bindingRevision(state,r.target)){r.status='ready';r.reason='候选；方向、电压、协议和隔离仍需核对';}else r.reason='端点不可用或快照已变化';}
    return r;
  });conflicts(state,rows);return rows;
}
export function prepareDraft(state:ProjectState,pin:PlanPin,livePins:readonly PlanPin[],options:{batchId:string;at:string;bundle?:string;branch?:readonly string[]}):Command{
  const now=unique(livePins.filter(p=>identity(p.ref)===identity(pin.ref))),revision=now&&bindingRevision(state,now);
  if(!revision)throw new Error('草稿起点已失效，请重新选针');
  const id=`${options.batchId}/1`;
  if(!options.batchId?.trim()||state.connections.some(c=>c.connectionId===id))throw new Error('重复或无效的草稿标识');
  if(occupied(state,pin.ref).length)throw new Error('起点已占用，不能重复保存草稿');
  const {objectId,revision:pinRevision,generation}=pin.ref;
  return {expectedRevision:state.revision,label:'保留单端规划草稿',operations:[{type:'addConnection',connection:{connectionId:id,state:'draft',endpoints:[endpoint(pin.ref),null],confirmation:null,evidence:[],planning:{rule:'manual-draft/v1',draftOrigin:{at:options.at,revision,objectId,pinRevision,generation},...(options.bundle?{bundle:options.bundle}:{}),...(options.branch?.length?{branch:options.branch}:{})}}}]};
}
export function prepareWires(state:ProjectState,rows:readonly WireRow[],livePins:readonly PlanPin[],options:{batchId:string;at:string;bundle?:string;branch?:readonly string[]}){
  if(!options.batchId?.trim())throw new Error('缺少批次标识');
  const adopted=rows.filter(r=>r.status==='ready').map(r=>({...r}));if(!adopted.length)throw new Error('没有可采用的候选');
  for(const r of adopted){if(!r.target||![r.source,r.target].every(p=>{const now=unique(livePins.filter(t=>identity(t.ref)===identity(p.ref)));return now&&bindingRevision(state,now);}))throw new Error('引用已过期；请重新预览');}
  if(adopted.some(r=>r.baseRevision!==state.revision))throw new Error('工程修订已改变，请重新生成候选');
  conflicts(state,adopted);const bad=adopted.find(r=>r.status!=='ready');if(bad)throw new Error(bad.reason);
  const operations:Operation[]=[];
  const idSet=new Set<string>();
  adopted.forEach((r,i)=>{const a=r.source.ref,b=r.target!.ref;const replacing=r.edit?.mode==='replace'?r.edit.replaces![0]:undefined;
    const id=replacing??`${options.batchId}/${i+1}`;if(idSet.has(id)||(!replacing&&state.connections.some(c=>c.connectionId===id)))throw new Error('重复连接标识');idSet.add(id);
    const prior=replacing?state.connections.find(c=>c.connectionId===id):undefined;
    if(replacing)operations.push({type:'removeConnection',connectionId:id});
    const endpoints=[endpoint(a),endpoint(b)] as const;
    operations.push({type:'addConnection',connection:{connectionId:id,state:'candidate',endpoints,confirmation:null,planning:{...prior?.planning,...(options.bundle?{bundle:options.bundle}:{}),...(options.branch?.length?{branch:options.branch}:{}),rule:prior?.state==='draft'?`${prior.planning!.rule} → ${r.provenance}`:r.provenance,...(r.edit?.mode==='branch'?{splice:{id:key(a),source:r.edit.evidence!}}:{})},evidence:[{evidenceId:`${id}/plan`,kind:'planning',source:r.provenance,recordedAt:options.at,applicableDeviceId:state.deviceId,endpoints:[{endpoint:endpoints[0],revision:bindingRevision(state,r.source)!},{endpoint:endpoints[1],revision:bindingRevision(state,r.target!)!}]}]}});
  });
  return {command:{expectedRevision:state.revision,label:'保存规划候选',operations} satisfies Command,adopted};
}
export function planningConfirmation(state:ProjectState,ids:readonly string[],by:string,at:string):Command{
  if(!ids.length||new Set(ids).size!==ids.length)throw new Error('请选择不同的规划候选');
  return {expectedRevision:state.revision,label:'明确确认规划意图',operations:[...ids].sort((a,b)=>Number(!!state.connections.find(c=>c.connectionId===a)?.planning?.splice)-Number(!!state.connections.find(c=>c.connectionId===b)?.planning?.splice)).map(connectionId=>{const c=state.connections.find(c=>c.connectionId===connectionId);if(!c||c.state!=='candidate'||!c.evidence.length||c.evidence.some(e=>e.kind!=='planning'))throw new Error('不是待确认的纯规划候选');return {type:'confirmConnection',connectionId,by,at,evidenceIds:c.evidence.map(e=>e.evidenceId)};})};
}
