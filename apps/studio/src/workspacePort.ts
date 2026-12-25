// Session-only boundary shared by the wiring table, graph and relation canvas.
// PinRef is a live drawing receipt; InstanceEndpointRef alone cannot authorize a write.
import type { Command, DomainCoordinator, ProjectState, RelationSurface, BoardProjection, BoardTraceDisplayRequest, BoardTraceDisplayInfo } from './docIndex.ts';
import type { PinRef } from './relationCanvas.ts';
export type { PinRef, BoardTraceDisplayRequest };
export interface PlanPin {
  readonly ref:PinRef;
  readonly label:string;
  readonly designator:string;
  readonly number:string;
  readonly name:string;
  readonly net:string;
  readonly available:boolean;
  readonly local:{x:number;y:number}|null;
}
export type WorkspaceTraceRequest={projectRevision:number;connectionIds?:readonly string[];boards:readonly BoardTraceDisplayRequest[]};
export type TraceDisplayInfo=BoardTraceDisplayInfo & {instanceId:string;documentId:string};
export type WirePreviewLine={from:PinRef;to:PinRef};
export interface WorkspacePort {
  project():ProjectState|null;
  current():PlanPin|null;
  pins():readonly PlanPin[];
  resolve(ref:PinRef):PlanPin|null;
  preview(command:Command,refs:readonly PinRef[]):string;
  /** Separate channel: explicit, independently supplied source evidence only. */
  previewDevice?(command:Command,refs:readonly PinRef[]):string;
  schematic?(ref:PinRef):{ok:boolean;documentId?:string;reason:string};
  openLinked?(ref:PinRef,locate?:boolean):void;
  apply(token:string):void;
  cancel(token?:string):void;
  undo():void;
  previewLines(lines:readonly WirePreviewLine[]):void;
  showEndpoint(ref:PinRef,locate?:boolean):void;
  traceDisplay(request:WorkspaceTraceRequest|null):TraceDisplayInfo[];
  documents(instanceId:string):readonly {id:string;title:string;kind:string;available:boolean}[];
  openDocument(instanceId:string,documentId:string):void;
  closeDocument():void;
  mountLocal?(host:HTMLElement,ref:PinRef):{surface:RelationSurface;projection:BoardProjection;release():void};
}

// A coordinator's own token counter restarts when its membership changes. Never hand that
// token directly to a view; match the coordinator identity, revision and generation as well.
export class PinPreviewGate {
  private pending:{id:string;coordinator:DomainCoordinator;token:string;revision:number;refs:PinRef[]}|null=null;
  constructor(private readonly current:()=>DomainCoordinator|null,private readonly live:(ref:PinRef)=>boolean){}
  preview(command:Command,refs:readonly PinRef[]):string {
    this.cancel();const c=this.current();if(!c||command.expectedRevision!==c.revision)throw Error('工程已变更，请重新预览。');
    if(!refs.length||!refs.every(this.live))throw Error('端点缺失或已失效，请重新选择。');
    const p=c.preview(command);const id=crypto.randomUUID();this.pending={id,coordinator:c,token:p.token,revision:p.baseRevision,refs:refs.map(r=>({...r}))};return id;
  }
  apply(id:string){const p=this.pending;if(!p||p.id!==id)throw Error('此预览已失效，请重新预览。');
    if(this.current()!==p.coordinator||p.revision!==p.coordinator.revision||!p.refs.every(this.live)){this.cancel();throw Error('工程或端点已变更；本次没有写入。');}
    this.pending=null;return p.coordinator.applyPreview(p.revision,p.token);
  }
  cancel(id?:string){const p=this.pending;if(!p||(id!==undefined&&id!==p.id))return;this.pending=null;p.coordinator.cancelPreview();}
}
