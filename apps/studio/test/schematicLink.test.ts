import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { prepareBoardIntake } from '../src/docIndex.ts';
import { resolveSchematicLink } from '../src/schematicLink.ts';

const row = (type: string, data: object, id?: string) => `${JSON.stringify({type,id})}||${JSON.stringify(data)}|\n`;
const head = (docType: string, uuid: string, meta: object) => row('DOCHEAD',{uuid,docType,editVersion:'4.1.3'}) + row('META',meta);
const attr = (parentId: string, key: string, value: string, id: string) => row('ATTR',{parentId,key,value},id);
const part = (id: string, label: string, uid: string | null) => row('COMPONENT',{},id) +
  attr(id,'Designator',label,`${id}-label`) + (uid === null ? '' : attr(id,'Unique ID',uid,`${id}-uid`));
const uid = 'source-part-1';
const drawing = (id: string, content: string, deleted = false) => head('SCH_PAGE',id,{schematic:'sch',zIndex:2,deleted})+content;
const page = drawing('sheet',part('sym','T4',uid));
async function intake(sch = page, attrs: object = {'Unique ID':uid,'Channel ID':'$2sym'}, extraPcb = '') {
  const stream = head('BOARD','unit',{}) + head('SCH','sch',{board:'unit'}) + sch +
    head('PCB','layout',{board:'unit'}) + row('COMPONENT',{attrs},'land') + attr('land','Designator','T4','label') + extraPcb;
  const enc = (s: string) => new TextEncoder().encode(s);
  return prepareBoardIntake(new Blob([Uint8Array.from(zipSync({'project2.json':enc('{"editorVersion":"4.1.3"}'),'test.epru':enc(stream)}))]));
}
async function fixture(...args: Parameters<typeof intake>) {
  const i = await intake(...args); assert.equal(i.ok,true);
  const result=i.build([{boardRef:'unit',instanceId:'first'},{boardRef:'unit',instanceId:'another'}]); assert.equal(result.ok,true);
  const [b,other]=result.boards; assert.ok(b && other);
  return {b,other,ref:{projectId:b.snapshot.projectId,instanceId:b.instanceId,revision:b.snapshot.snapshotRevision,documentId:'layout',componentId:'cmp:layout:land'}};
}

test('link the unique source identity at component level; do not require equal display names',async()=>{
  const {b,ref}=await fixture(drawing('sheet',part('sym','different',uid)));
  const link=resolveSchematicLink(b,ref); assert.equal(link.ok,true);
  assert.deepEqual([link.documentId,link.componentId,link.objectId,link.designator,link.proof,link.level,link.revision],
    ['sheet','cmp:sheet:sym','sym','different','source-identity','component',ref.revision]);
  assert.equal(link.channelId,'$2sym'); assert.equal(link.uniqueId,uid); assert.ok(!('pinId' in link) && !('netId' in link));
});

test('same vector of identity records may be explicit child attributes, without a channel',async()=>{
  const {b,ref}=await fixture(page,{},attr('land','Unique ID',uid,'pcb-uid'));
  assert.equal(resolveSchematicLink(b,ref).ok,true);
});

test('never reuse source identity across instances, revisions, documents or projects',async()=>{
  const {b,other,ref}=await fixture();
  for (const r of [{...ref,revision:'old'},{...ref,projectId:'elsewhere'},{...ref,documentId:'sheet'},{...ref,instanceId:'another'},{...ref,componentId:'cmp:layout:missing'}])
    assert.equal(resolveSchematicLink(b,r).ok,false);
  assert.equal(resolveSchematicLink(other,{...ref,revision:other.snapshot.snapshotRevision}).ok,false);
});

test('decline duplicate identities in any primary page, layout, or repeated attribute',async()=>{
  for (const f of [await fixture(page+drawing('second',part('another','T5',uid))),
    await fixture(page,undefined,part('other-land','T5',uid)),
    await fixture(drawing('sheet',part('sym','T4',uid)+attr('sym','Unique ID','other','repeat')))])
    assert.equal(resolveSchematicLink(f.b,f.ref).ok,false);
});

test('same label, object name or channel alone is not evidence; mismatching channels stop',async()=>{
  for(const f of [await fixture(page,{'Channel ID':'$2sym'}),await fixture(drawing('sheet',part('sym','T4',null))),
    await fixture(drawing('sheet',part('sym','T4','other'))), await fixture(page,{'Unique ID':uid,'Channel ID':'$1sym'}),
    await fixture(page,{'Unique ID':uid,'Channel ID':'$2other'})]) assert.equal(resolveSchematicLink(f.b,f.ref).ok,false);
});

test('deleted pages are not searchable; historical component rows are refused by intake',async()=>{
  const {b,ref}=await fixture(drawing('deleted-sheet',part('sym','T4',uid),true));
  assert.equal(resolveSchematicLink(b,ref).ok,false);
  assert.equal((await intake(drawing('sheet',row('COMPONENT',{isDeleted:true},'sym')))).ok,false);
});

test('a different render text may not borrow the accepted document digest',async()=>{
  const {b,ref}=await fixture();
  const bad={...b,documents:b.documents.map(d=>d.documentId==='sheet'?{...d,text:d.text+'\n'}:d)};
  assert.equal(resolveSchematicLink(bad,ref).ok,false);
});
