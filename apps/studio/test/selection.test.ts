import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { Studio } from '../src/studio.ts';
import type { EextViewer } from '../src/docIndex.ts';

// One synthetic board and record. No camera/locate or loose selection API in this double.
test('archive waits for a board and page; row requests only its exact record on that page', async () => {
  const record = (type: string, data: object, id?: string) => `${JSON.stringify({ type, id })}||${JSON.stringify(data)}|\n`;
  const head = (docType: string, uuid: string, meta: object) => record('DOCHEAD', { docType, uuid, editVersion: '4.1.3' }) + record('META', meta);
  const text = head('BOARD', 'design', { title: 'Test board' }) + head('PCB', 'sheet', { board: 'design' }) +
    record('COMPONENT', {}, 'part-7') + record('ATTR', { parentId: 'part-7', key: 'Designator', value: 'X5' }, 'attr');
  const bytes = (s: string) => new TextEncoder().encode(s);
  const file = new File([Uint8Array.from(zipSync({ 'project2.json': bytes('{"editorVersion":"4.1.3"}'), 'stream.epru': bytes(text) }))], 'test.epro2');
  let loads = 0, highlights = 0;
  const viewer: Pick<EextViewer, 'destroy' | 'clearSelection' | 'loadScopedAndWait' | 'highlightCurrent'> = {
    destroy() {}, clearSelection() {},
    async loadScopedAndWait(input, generation) {
      loads++; assert.equal(input.files.size, 1); assert.equal(input.openDocumentId, 'sheet');
      return { status: 'loaded', documentId: 'sheet', nodeId: 'sheet', generation };
    },
    highlightCurrent(ref, generation) {
      highlights++; assert.deepEqual(ref, { documentId: 'sheet', designator: 'X5', objectId: 'part-7' });
      return { ...ref, objectId: 'part-7', status: 'highlighted', generation, nodeId: 'sheet', kind: 'component', offscreen: false };
    },
  };
  const studio = new Studio({} as HTMLElement, () => viewer as EextViewer);
  await studio.openArchive(file);
  assert.equal(studio.view().activeBoardRef, null);
  assert.equal(studio.view().boards.length, 1);
  studio.chooseBoard('design');
  assert.equal(loads, 0);
  assert.equal(studio.view().deviceGroups.length, 0);
  studio.openDocument('sheet');
  await Promise.resolve();
  const row = studio.view().deviceGroups[0]!.devices[0]!;
  assert.ok(row.selectionKey);
  studio.selectDevice(row.deviceId, row.selectionKey + '!');
  assert.equal(highlights, 0);
  studio.selectDevice(row.deviceId, row.selectionKey);
  assert.equal(highlights, 1);
  assert.equal(studio.view().canLocate, false);
  assert.match(studio.view().selectionText, /part-7/);
});
