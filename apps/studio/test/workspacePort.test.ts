import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainCoordinator, type Command, type ProjectState } from '../src/docIndex.ts';
import { PinPreviewGate, type PinRef } from '../src/workspacePort.ts';

const state:ProjectState={projectId:'assembly',deviceId:'unit',revision:5,designs:[],instances:[],connections:[],notes:[],resources:[],layouts:[],schemes:[]};
const ref:PinRef={projectId:'source',instanceId:'board-instance',documentId:'pcb',componentId:'socket',objectId:'footprint',pinId:'pad',revision:'snapshot',generation:'first'};
const cmd:Command={expectedRevision:5,label:'display only test',operations:[{type:'setLayouts',value:[{layoutId:'drawing',positions:[]}]}]};

test('replacing a coordinator at the same revision cannot reuse an old transaction ticket',()=>{
  let c=new DomainCoordinator(state);const gate=new PinPreviewGate(()=>c,()=>true);
  const stale=gate.preview(cmd,[ref]);c=new DomainCoordinator(state);assert.throws(()=>gate.apply(stale));assert.deepEqual(c.read(),state);
  const first=gate.preview(cmd,[ref]),next=gate.preview(cmd,[ref]);gate.cancel(first);assert.throws(()=>gate.apply(first));
  assert.equal(gate.apply(next).revision,6);assert.throws(()=>gate.apply(next));assert.equal(c.undo(6).layouts.length,0);
});
test('every endpoint generation is rechecked at apply; cancelled or changed previews do not advance revision',()=>{
 const c=new DomainCoordinator(state);let current='first';const gate=new PinPreviewGate(()=>c,r=>r.generation===current);const token=gate.preview(cmd,[ref]);
 current='second';assert.throws(()=>gate.apply(token));assert.deepEqual(c.read(),state);assert.throws(()=>gate.preview(cmd,[]));
 const fresh=gate.preview(cmd,[{...ref,generation:current}]);gate.cancel(fresh);assert.throws(()=>gate.apply(fresh));assert.deepEqual(c.read(),state);
});
