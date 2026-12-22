import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { zipSync } from 'fflate';
import { Studio } from '../src/studio.ts';
import type { EextViewer } from '../src/docIndex.ts';

const record = (type: string, data: object, id?: string) => `${JSON.stringify({ type, id })}||${JSON.stringify(data)}|\n`;
const head = (docType: string, uuid: string, meta: object) => record('DOCHEAD', { docType, uuid, editVersion: '4.1.3' }) + record('META', meta);
const design = (board: string) => head('BOARD', board, { title: board }) + head('PCB', `page-${board}`, { board }) +
  record('COMPONENT', {}, 'part-7') + record('ATTR', { parentId: 'part-7', key: 'Designator', value: 'X5' }, 'attr');
const bytes = (s: string) => new TextEncoder().encode(s);
type Target = Parameters<EextViewer['highlightCurrent']>;

async function setup(t: TestContext) {
  const highlights: Target[] = [], locates: Target[] = [], loads: string[] = [], unexpected: string[] = [];
  const fault = { highlight: false, locate: '' };
  let canvas = { clear() {} };
  const viewer: Pick<EextViewer, 'destroy' | 'clearSelection' | 'loadScopedAndWait' | 'highlightCurrent' | 'locateCurrent'> = {
    destroy() {}, clearSelection() { canvas.clear(); },
    async loadScopedAndWait(input, generation) {
      assert.equal(input.files.size, 1);
      const documentId = input.openDocumentId!;
      loads.push(documentId);
      return { status: 'loaded', documentId, nodeId: documentId, generation };
    },
    highlightCurrent(ref, generation) {
      highlights.push([{ ...ref }, generation]);
      if (fault.highlight) return { status: 'rejected', reason: 'ambiguous-designator' };
      return { ...ref, objectId: ref.objectId!, status: 'highlighted', generation, nodeId: ref.documentId, kind: 'component', offscreen: true };
    },
    locateCurrent(ref, generation) {
      locates.push([{ ...ref }, generation]);
      if (fault.locate === 'hidden') return { status: 'rejected', reason: 'hidden-selection' };
      return { ...ref, objectId: fault.locate === 'wrong' ? 'another-part' : ref.objectId!, status: 'located', generation,
        nodeId: ref.documentId, kind: 'component', fit: { applied: true, bounds: { minX: 0, minY: 0, maxX: 2, maxY: 2 },
          center: { x: 1, y: 1 }, scale: 2, selectedCount: 1, fittedCount: 1, skippedCount: 0 } };
    },
  };
  const studio = new Studio({} as HTMLElement, (_host, options) => {
    canvas = { clear: () => options?.onSelect?.(null) };
    return new Proxy(viewer, { get(target, key) {
      if (!(key in target)) unexpected.push(String(key)); // includes loose selection, fit and open APIs
      return Reflect.get(target, key);
    } }) as EextViewer;
  });
  t.after(() => assert.deepEqual(unexpected, []));
  await studio.openArchive(new File([Uint8Array.from(zipSync({ 'project2.json': bytes('{"editorVersion":"4.1.3"}'),
    'stream.epru': bytes(design('left') + design('right')) }))], 'test.epro2'));
  assert.equal(studio.view().activeBoardRef, null);
  assert.equal(studio.view().boards.length, 2);
  studio.chooseBoard('left');
  assert.deepEqual(loads, []);
  assert.equal(studio.view().deviceGroups.length, 0);
  const open = async (page: string) => { studio.openDocument(page); await Promise.resolve(); };
  const select = () => {
    const row = studio.view().deviceGroups[0]!.devices[0]!;
    assert.ok(row.selectionKey);
    studio.selectDevice(row.deviceId, row.selectionKey);
    return row;
  };
  const disarmed = async () => {
    assert.equal(studio.view().canLocate, false);
    const before = [loads.length, highlights.length, locates.length];
    await studio.locate();
    assert.deepEqual([loads.length, highlights.length, locates.length], before);
  };
  await open('page-left');
  return { studio, highlights, locates, loads, select, open, disarmed, fault, canvas: () => canvas };
}

test('locate uses only the highlighted ref and generation; switching boards drops the old row', async t => {
  const { studio, highlights, locates, loads, select, open, disarmed, canvas } = await setup(t);
  const old = select(), oldCanvas = canvas();
  assert.equal(studio.view().canLocate, true);
  assert.match(studio.view().selectionText, /part-7/);
  assert.deepEqual(locates, []);
  await studio.locate();
  assert.equal(studio.view().status.kind, 'info');
  assert.deepEqual(highlights[0]![0], { documentId: 'page-left', designator: 'X5', objectId: 'part-7' });
  assert.deepEqual(locates, [highlights[0]]);
  studio.chooseBoard('right');
  await disarmed();
  await open('page-right');
  await disarmed();
  studio.selectDevice(old.deviceId, old.selectionKey);
  await disarmed();
  select();
  oldCanvas.clear(); // late callback from the destroyed viewer
  assert.equal(studio.view().canLocate, true);
  await studio.locate();
  assert.deepEqual(highlights[1]![0], { documentId: 'page-right', designator: 'X5', objectId: 'part-7' });
  assert.notEqual(highlights[0]![1], highlights[1]![1]);
  assert.equal(highlights.length, 2);
  assert.deepEqual(locates, highlights);
  assert.deepEqual(loads, ['page-left', 'page-right']);
});

test('clear, canvas deselection, page reload and failed highlight each revoke an armed locate', async t => {
  const { studio, select, highlights, disarmed, fault, canvas } = await setup(t);
  const arm = () => { const row = select(); assert.equal(studio.view().canLocate, true); return row; };
  arm(); studio.clearSelection(); await disarmed();
  arm(); canvas().clear(); await disarmed();
  const old = arm(); studio.openDocument('page-left'); await disarmed();
  const before = highlights.length;
  studio.selectDevice(old.deviceId, old.selectionKey);
  assert.equal(highlights.length, before);
  await disarmed();
  arm(); fault.highlight = true; select();
  assert.match(studio.view().status.text, /ambiguous-designator/);
  await disarmed();
});

test('viewer refusal or a mismatched locate receipt disarms without retry or fallback', async t => {
  const { studio, highlights, locates, loads, select, disarmed, fault } = await setup(t);
  for (const mode of ['hidden', 'wrong']) {
    select(); assert.equal(studio.view().canLocate, true);
    fault.locate = mode;
    await studio.locate();
    if (mode === 'hidden') assert.match(studio.view().status.text, /hidden-selection/);
    assert.notEqual(studio.view().status.kind, 'info');
    await disarmed();
  }
  assert.equal(highlights.length, 2);
  assert.deepEqual(locates, highlights);
  assert.deepEqual(loads, ['page-left']);
});
