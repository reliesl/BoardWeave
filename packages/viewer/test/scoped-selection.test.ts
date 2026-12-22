// SPDX-License-Identifier: Apache-2.0
// Original synthetic regression cases for BoardWeave's viewer adapter.
// Reproduce from packages/viewer with its dependencies and esbuild on PATH (Bash):
// d=$(mktemp -d); printf 'export class Group { constructor(a){Object.assign(this,a);this.children=[]} add(c){this.children.push(c);c.parent=this} remove(){if(this.parent)this.parent.children=this.parent.children.filter(c=>c!==this);this.parent=null} }; export {Group as Line, Group as Text, Group as Rect, Group as Path, Group as Ellipse, Group as Image, Group as Leafer};' > "$d/scene.mjs"
// esbuild test/scoped-selection.test.ts --bundle --platform=node --format=esm --loader:.css=empty --alias:leafer-ui="$d/scene.mjs" --outfile="$d/tests.mjs" && node --test "$d/tests.mjs"
import assert from 'node:assert/strict';
import test from 'node:test';
import { Shell } from '../src/ui/shell';
import { Group } from 'leafer-ui';

const noop = () => {};
function input(id = 'A') {
  const bytes = new TextEncoder().encode(`{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"${id}"}|\n{"type":"META"}||{"title":"demo"}|\n`);
  return { files: new Map([['demo.epcb2', bytes]]), openDocumentId: id };
}
function harness() {
  const s = Object.assign(Object.create(Shell.prototype), {
    stateSeq: 0, scopedGeneration: null, events: {}, compRowsCache: new Map(), viewCache: new Map(), layerStateCache: new Map(),
    welcomeEl: { classList: { add: noop } }, titleEl: {}, docTree: { setTree: noop },
    nextPaint: async () => {}, showLoading: noop, hideLoading: noop, setStatus: noop, applyChrome: noop,
    clearSelShapes: noop, props: { show: noop }, objList: { select: noop }, addSelShape: noop,
    canvasHost: { clientWidth: 100, clientHeight: 100 }, layerVisible: new Map(),
    camera: { view: { scale: 1, cx: 0, cy: 0 }, getView() { return { ...this.view }; },
      setView(view: { scale: number; cx: number; cy: number }) { this.view = view; } },
  });
  // Like the annotation bridge: forward one argument, await, return nothing.
  for (const key of ['setModel', 'openNode']) {
    const original = s[key].bind(s);
    s[key] = async (arg: unknown) => { await original(arg); };
  }
  s.openNodeAttempt = async (node: { id: string; uuid: string }) => {
    s.curNode = node;
    const rec = { type: 'COMPONENT', id: 'c1', data: {} };
    const attr = { type: 'ATTR', data: { parentId: rec.id, key: 'Designator', value: 'R1' } };
    s.currentOpened = { self: { uuid: node.uuid, recs: [rec, attr] } };
    s.currentRoot = { visible: true };
    s.objects = [{ id: rec.id, rec, kind: 'component', layerKey: 'top', node: { parent: s.currentRoot },
      bbox: { minX: 100, maxX: 110, minY: 0, maxY: 10 } }];
    return !s.fault;
  };
  return s;
}
test('wrapped render failure after page identity is assigned never publishes ownership', async () => {
  const s = harness(); s.fault = true;
  const result = await s.loadScopedAndWait(input(), 'failed');
  assert.equal(s.currentOpened?.self.uuid, 'A', 'fault seam reached after page assignment');
  assert.deepEqual(result, { status: 'rejected', reason: 'load-failed', stale: false });
  assert.equal(s.highlightCurrent(ref, 'failed').reason, 'stale-generation');
  assert.equal(s.locateCurrent(ref, 'failed').reason, 'stale-generation');
  s.fault = false;
  assert.equal((await s.loadScopedAndWait(input(), 'retry')).status, 'loaded');
  assert.equal(s.highlightCurrent(ref, 'retry').status, 'highlighted');
});

const ref = { documentId: 'A', designator: 'R1', objectId: 'c1' };
async function ready() {
  const s = harness();
  assert.equal((await s.loadScopedAndWait(input(), 'g')).status, 'loaded');
  return s;
}
test('highlight reports visibility but only explicit locate moves the camera', async () => {
  const s = await ready(), before = s.camera.getView();
  assert.equal(s.locateCurrent(ref, 'g').reason, 'not-selected');
  const hit = s.highlightCurrent(ref, 'g');
  assert.deepEqual([hit.status, hit.documentId, hit.objectId, hit.designator, hit.offscreen],
    ['highlighted', 'A', 'c1', 'R1', true]);
  assert.deepEqual(s.camera.getView(), before);
  assert.equal(s.locateCurrent(ref, 'g').status, 'located');
  assert.equal(s.camera.getView().cx, 105);
  s.clearSelection();
  assert.equal(s.locateCurrent(ref, 'g').reason, 'not-selected');
});
async function sceneReady() {
  const s = await ready();
  delete s.clearSelShapes; delete s.addSelShape;
  s.overlay = new Group(); s.selShapes = []; s.docKind = 'pcb';
  Object.assign(s.camera, { scale: 1, tx: 50, ty: 50 });
  s.objects[0].bbox = { minX: -15, maxX: 15, minY: -5, maxY: 5 };
  return s;
}
test('scoped PCB marker frames the body, labels the actual row, and clears as one object', async () => {
  const s = await sceneReady(), before = s.camera.getView();
  s.currentOpened.self.recs[1].data.value = 'CN27';
  assert.equal(s.highlightCurrent({ ...ref, designator: 'CN27' }, 'g').status, 'highlighted');
  const [marker] = s.overlay.children;
  assert.equal(s.overlay.children.length, 1); assert.equal(marker.name, 'scoped-pcb-selection');
  assert.deepEqual([marker.x, marker.y], [-15, -5]);
  assert.equal(marker.children.filter((n: {name: string}) => n.name === 'corner-accent').length, 4);
  const [dark, bright] = marker.children;
  assert.deepEqual(dark.points, bright.points); assert.equal(dark.strokeWidth, 7); assert.equal(bright.strokeWidth, 3);
  assert.equal(bright.stroke, '#44f5ed'); assert.deepEqual(bright.points.slice(2, 4), [-6, -6]);
  const label = marker.children.find((n: {text?: string}) => n.text === 'CN27');
  assert.ok(label.visible && label.y + label.height < -6); assert.deepEqual(s.camera.getView(), before);
  s.camera.scale = s.camera.view.scale = 2; s.updateSelStroke();
  assert.equal(marker.scaleX * s.camera.scale, 1); assert.equal(marker.scaleY * s.camera.scale, 1);
  assert.equal(bright.strokeWidth, 3); assert.deepEqual(marker.children[3].points.slice(2, 4), [66, -6]);
  s.clearSelection(); assert.equal(s.overlay.children.length, 0); s.updateSelStroke(); assert.equal(s.selShapes.length, 0);
});
test('ordinary PCB selection and scoped schematic selection retain their original outline', async () => {
  const s = await sceneReady(); s.selectMany([s.objects[0]]);
  assert.equal(s.selShapes.length, 1); assert.ok(s.selShapes[0].dashPattern.length);
  s.docKind = 'sch'; assert.equal(s.highlightCurrent(ref, 'g').status, 'highlighted');
  assert.equal(s.selShapes.length, 1); assert.ok(s.selShapes[0].dashPattern.length);
});
test('partially visible body is not offscreen', async () => {
  const s = await ready(); s.objects[0].bbox.minX = 49;
  assert.equal(s.highlightCurrent(ref, 'g').offscreen, false);
});
test('synchronous onSelect clearing cannot publish a highlight', async () => {
  const s = await ready(); s.events.onSelect = (o: unknown) => { if (o) s.clearSelection(); };
  assert.equal(s.highlightCurrent(ref, 'g').status, 'rejected');
  assert.equal(s.locateCurrent(ref, 'g').reason, 'not-selected');
});
test('current page, case, record uniqueness, rendering, and visibility are exact gates', async () => {
  const s = await ready(), before = s.camera.getView();
  const check = (fields: Partial<typeof ref>, why: string) => assert.equal(s.highlightCurrent({ ...ref, ...fields }, 'g').reason, why);
  check({ documentId: 'B' }, 'wrong-document'); check({ designator: 'r1' }, 'unknown-designator');
  check({ objectId: 'c2' }, 'wrong-object'); check({ designator: '' }, 'invalid-ref');
  const [obj] = s.objects; s.objects = []; check({}, 'not-rendered');
  s.objects = [obj, { ...obj }]; check({}, 'ambiguous-designator'); s.objects.pop();
  const recs = s.currentOpened.self.recs;
  recs.push({ ...recs[0], id: 'c2' }, { ...recs[1], data: { ...recs[1].data, parentId: 'c2' } });
  check({}, 'ambiguous-designator'); recs.splice(2);
  assert.equal(s.highlightCurrent(ref, 'g').status, 'highlighted');
  s.layerVisible.set('top', false); check({}, 'hidden-selection');
  assert.equal(s.locateCurrent(ref, 'g').reason, 'hidden-selection');
  s.layerVisible.set('top', true); s.currentRoot.visible = false; check({}, 'hidden-selection');
  assert.deepEqual(s.camera.getView(), before);
});
test('a newer loaded page survives an older open completing last', { timeout: 2000 }, async () => {
  const s = harness(); const original = s.openNode;
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  s.openNode = async (node: { uuid: string }) => {
    await original(node); if (node.uuid === 'A') { start(); await gate; }
  };
  const old = s.loadScopedAndWait(input(), 'old'); await started;
  assert.equal((await s.loadScopedAndWait(input('B'), 'new')).documentId, 'B');
  const b = { ...ref, documentId: 'B' }; assert.equal(s.highlightCurrent(b, 'new').status, 'highlighted');
  finish(); assert.deepEqual(await old, { status: 'rejected', reason: 'superseded', stale: true });
  assert.equal(s.highlightCurrent(ref, 'old').reason, 'stale-generation');
  assert.equal(s.locateCurrent(b, 'new').status, 'located');
});
test('late paint from superseded load cannot announce, hide overlay or replace the page', { timeout: 2000 }, async () => {
  const s = harness(), effects: string[] = [];
  s.events.onLoaded = () => effects.push('loaded'); s.events.onError = () => effects.push('error');
  s.hideLoading = () => effects.push('hide');
  let resume!: () => void;
  s.nextPaint = () => new Promise<void>(resolve => { resume = resolve; });
  const old = s.loadScopedAndWait(input(), 'old'); s.nextPaint = async () => {};
  assert.equal((await s.loadScopedAndWait(input('B'), 'new')).documentId, 'B');
  const afterNew = effects.slice(); resume(); assert.equal((await old).reason, 'superseded');
  assert.deepEqual(effects, afterNew); assert.equal(s.curNode.uuid, 'B');
});
test('ordinary load denied by the wrapper while scoped paint is pending cannot publish old scope', { timeout: 2000 }, async () => {
  const s = harness(); let resume!: () => void;
  s.nextPaint = () => new Promise<void>(resolve => { resume = resolve; });
  const pending = s.loadScopedAndWait(input(), 'old');
  // Ordinary load wrapper reports the denial before invoking loadFiles/loadMap.
  s.fail(new Error('ordinary load denied')); resume();
  assert.equal((await pending).reason, 'superseded');
  assert.equal(s.highlightCurrent(ref, 'old').reason, 'stale-generation');
  assert.equal(s.locateCurrent(ref, 'old').reason, 'stale-generation');
});
test('public open invalidates locate even when wrapper refuses to call original', async () => {
  const s = await ready(); assert.equal(s.highlightCurrent(ref, 'g').status, 'highlighted');
  s.openNode = async () => { throw new Error('page change denied'); };
  const refused = s.openNodeAndWait(s.curNode.id).catch(() => false);
  assert.equal(s.locateCurrent(ref, 'g').reason, 'stale-generation');
  assert.equal(await refused, false);
});
test('ordinary load and page switch revoke authority before completion', async () => {
  for (const operation of ['map', 'page']) {
    const s = await ready(); assert.equal(s.highlightCurrent(ref, 'g').status, 'highlighted');
    const pending = operation === 'map' ? s.loadMap(input('B').files) : s.openNodeAndWait(s.curNode.id);
    assert.equal(s.locateCurrent(ref, 'g').reason, 'stale-generation'); await pending;
    assert.equal(s.highlightCurrent(ref, 'g').reason, 'stale-generation');
  }
});
test('awaitable reopen uses this attempt outcome, not the unchanged page identity', async () => {
  const s = await ready(), id = s.curNode.id;
  s.fault = true; assert.equal(await s.openNodeAndWait(id), false);
  s.fault = false; assert.equal(await s.openNodeAndWait(id), true);
});
test('invalid input revokes previous locate; malformed requests report distinct reasons', async () => {
  const s = await ready(); assert.equal(s.highlightCurrent(ref, 'g').status, 'highlighted');
  assert.equal((await s.loadScopedAndWait({ files: new Map() }, 'g')).reason, 'invalid-input');
  assert.equal(s.locateCurrent(ref, 'g').reason, 'stale-generation');
  assert.equal((await s.loadScopedAndWait(input(), '')).reason, 'invalid-generation');
  assert.equal((await s.loadScopedAndWait({ ...input(), openDocumentId: 'missing' }, 'g')).reason, 'document-not-found');
});
