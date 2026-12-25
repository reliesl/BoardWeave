// Human-authored equipment proof, independent of batch rules, planning evidence and PCB names.
// Builders create inert commands. The host checks every mount receipt at preview AND apply.
import type { Command, InstanceEndpointRef, ProjectState } from './docIndex.ts';
import type { PlanPin, PinRef } from './workspacePort.ts';

export interface DeviceInput {
  kind:'documented'|'physical'; deviceId:string; observer:string;
  citation:string; locator:string; observedAt:string;
}
const key=(r:InstanceEndpointRef)=>JSON.stringify([r.instanceId,r.projectId,r.documentId,r.componentId,r.pinId]);
const receipt=(r:PinRef)=>JSON.stringify([key(r),r.objectId,r.revision,r.generation]);
function currentEndpoint(s:ProjectState,p:PlanPin,pins:readonly PlanPin[]){
  const r=p.ref,found=pins.filter(q=>receipt(q.ref)===receipt(r));
  if(found.length!==1||!found[0]!.available||!r.revision||!r.objectId||!r.generation)throw Error('证据端点已失效，请重新选择两端');
  const designId=s.instances.find(i=>i.instanceId===r.instanceId)?.designId;
  const snap=s.designs.find(d=>d.designId===designId)?.currentSnapshot;
  if(!snap||!snap.documents.some(d=>d.projectId===r.projectId&&d.documentId===r.documentId&&d.coverage!=='failed'&&d.components.some(c=>c.componentId===r.componentId&&c.pins.some(pin=>pin.pinId===r.pinId))))throw Error('没有当前快照的唯一端点');
  const {projectId,documentId,componentId,pinId,instanceId}=r;
  return {endpoint:{projectId,documentId,componentId,pinId,instanceId},revision:snap.revision};
}
export function prepareDeviceEvidence(state:ProjectState,a:PlanPin,b:PlanPin,livePins:readonly PlanPin[],input:DeviceInput,options:{id:string;at:string}):Command {
  if(!options.id.trim())throw Error('缺少证据标识');
  const first=currentEndpoint(state,a,livePins),second=currentEndpoint(state,b,livePins),ak=key(first.endpoint),bk=key(second.endpoint);
  if(ak===bk)throw Error('不能为同一端点登记成对证据');
  const occupied=state.connections.filter(c=>c.endpoints.some(e=>e&&(key(e)===ak||key(e)===bk)));
  const same=occupied.find(c=>c.endpoints[0]&&c.endpoints[1]&&new Set(c.endpoints.map(e=>key(e!))).size===2&&c.endpoints.every(e=>e&&(key(e)===ak||key(e)===bk)));
  if(!same&&occupied.length)throw Error('端点已被占用；不能以设备依据登记代替显式分线');
  if(same&&same.state!=='candidate'&&same.state!=='confirmed')throw Error('应先复核接线状态');
  const connectionId=same?.connectionId??`device/${options.id}`;
  if(!same&&state.connections.some(c=>c.connectionId===connectionId))throw Error('连接标识已使用');
  const ends=same?.endpoints[0]&&key(same.endpoints[0])===bk?[second,first] as const:[first,second] as const;
  const {observer,citation,locator,observedAt}=input;
  return {expectedRevision:state.revision,label:'登记独立设备依据（尚未复核）',operations:[{type:'recordDeviceEvidence',connectionId,evidence:{evidenceId:options.id,kind:input.kind,applicableDeviceId:input.deviceId.trim(),source:`${citation.trim()} · ${locator.trim()}`,recordedAt:options.at,endpoints:ends,attestation:{observer:observer.trim(),citation:citation.trim(),locator:locator.trim(),observedAt}}}]};
}
export function reviewDeviceEvidence(state:ProjectState,connectionId:string,evidenceId:string,by:string,at:string):Command {
  const c=state.connections.find(w=>w.connectionId===connectionId),e=c?.evidence.find(w=>w.evidenceId===evidenceId);
  if(!e?.attestation||e.kind==='planning')throw Error('请选择单独登记的设备依据');
  return {expectedRevision:state.revision,label:'明确复核设备依据',operations:[{type:'reviewDeviceEvidence',connectionId,evidenceId,by:by.trim(),at}]};
}
