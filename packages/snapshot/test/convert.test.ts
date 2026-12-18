/**
 * M1-B tests for the export → snapshot converter.
 *
 * Every record stream here is synthetic and written in the shape observed in
 * the fixed validation sample: `{"type":…}||{…}|` lines, with board documents
 * followed by the symbol / footprint documents they refer to. No private
 * project, designator or net name appears.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { convertExport, SUPPORTED_EXPORTER_LINE } from '../src/convert.ts';
import { validateBoardSnapshot } from '../src/validation.ts';

function record(type: string, id: unknown, data: Record<string, unknown>): string {
  const envelope: Record<string, unknown> = { type };
  if (id !== undefined) envelope['id'] = id;
  return `${JSON.stringify(envelope)}||${JSON.stringify(data)}|`;
}

function docHead(docType: string, uuid: string, editVersion = `${SUPPORTED_EXPORTER_LINE}.78`): string {
  return record('DOCHEAD', undefined, { docType, uuid, editVersion, version: '1.0' });
}

function inputOf(documents: ReadonlyArray<{ documentId: string; fileName: string; text: string }>) {
  return {
    projectId: 'proj-synthetic',
    boardDesignId: 'design-synthetic',
    boardInstanceId: 'inst-synthetic',
    capturedAt: '2026-12-14T00:00:00Z',
    documents,
  };
}

const pcbText = [
  docHead('PCB', 'pcb-doc'),
  record('LAYER', ['LAYER', 1], { layerType: 'TOP', layerName: 'Top Layer' }),
  record('LAYER', ['LAYER', 2], { layerType: 'BOTTOM', layerName: 'Bottom Layer' }),
  // Two devices: one on the top layer, one on the bottom.
  record('COMPONENT', 'c1', { layerId: 1, partId: 'PART-A' }),
  record('COMPONENT', 'c2', { layerId: 2, partId: 'PART-B' }),
  record('ATTR', 'a1', { parentId: 'c1', key: 'Designator', value: 'U1' }),
  record('ATTR', 'a2', { parentId: 'c2', key: 'Designator', value: 'U2' }),
  // A normal pad, a pad whose pin number the export left empty, and a pad
  // whose net field the export did not carry at all.
  record('PAD_NET', ['PAD_NET', 'c1', '1', 'pad-1'], { padNet: 'NET_A' }),
  record('PAD_NET', ['PAD_NET', 'c1', '', 'pad-2'], { padNet: 'NET_A' }),
  record('PAD_NET', ['PAD_NET', 'c2', '3', 'pad-3'], {}),
  // A pour: the second element names a footprint primitive, not a device.
  record('PAD_NET', ['PAD_NET', 'pour-1', '1', 'pad-9'], { padNet: 'NET_A' }),
].join('\n');

test('M1-B01 a PCB export becomes devices, pins and pad nets', () => {
  const result = convertExport(inputOf([{ documentId: 'pcb-doc', fileName: 'board.epcb2', text: pcbText }]));
  const { snapshot, diagnostics } = result;
  validateBoardSnapshot(snapshot);

  const devices = snapshot.devices.kind === 'present' ? snapshot.devices.items : [];
  assert.deepEqual(
    devices.map((device) => device.designator.kind === 'value' ? device.designator.value : null),
    ['U1', 'U2'],
  );
  const [first, second] = devices;
  assert.ok(first && second);
  assert.equal(first.side.kind, 'value');
  assert.equal(first.side.kind === 'value' ? first.side.value : undefined, 'top');
  assert.equal(second.side.kind === 'value' ? second.side.value : undefined, 'bottom');
  assert.equal(first.deviceId, 'cmp:pcb-doc:c1');

  const pins = first.pins.kind === 'present' ? first.pins.items : [];
  assert.equal(pins.length, 2);
  assert.deepEqual(pins.map((pin) => pin.pinId), ['pad-1', 'pad-2']);
  assert.equal(pins[0]?.number.kind, 'value');
  // An empty pin number is an absence, never the string "0" or "".
  assert.equal(pins[1]?.number.kind, 'absent');

  const secondPins = second.pins.kind === 'present' ? second.pins.items : [];
  assert.equal(secondPins.length, 1);
  assert.equal(secondPins[0]?.netName.kind, 'absent');

  const nets = snapshot.nets.kind === 'present' ? snapshot.nets.items : [];
  assert.deepEqual(nets.map((net) => net.netId), ['net:pcb-doc:NET_A']);
  const members = nets[0]?.members.kind === 'present' ? nets[0].members.items : [];
  assert.deepEqual(members.map((member) => `${member.deviceId}/${member.pinId}`), ['cmp:pcb-doc:c1/pad-1', 'cmp:pcb-doc:c1/pad-2']);
  assert.equal(nets[0]?.multiDocument, false);

  const pcbDiagnostics = diagnostics.documents[0];
  assert.ok(pcbDiagnostics);
  assert.equal(pcbDiagnostics.state, 'parsed');
  assert.equal(pcbDiagnostics.devices, 2);
  assert.equal(pcbDiagnostics.pins, 3);
  assert.equal(pcbDiagnostics.nets, 1);
  // The pour is reported, never attached to a nearby device.
  assert.equal(pcbDiagnostics.skipped['pad-net-without-device'], 1);
  assert.equal(pcbDiagnostics.skipped['pcb-pin-names-absent'], 1);
  assert.equal(snapshot.coverage.state, 'complete');
  // A freshly read export is never silently accepted as the current revision.
  assert.equal(snapshot.freshness, 'undetermined');
});

const schText = [
  docHead('SYMBOL', 'sym-1', '3.2.175'),
  record('PART', 'PART-A.1', { title: 'PART-A.1' }),
  record('PIN', 'pin-1', { displayName: 'p1' }),
  record('PIN', 'pin-2', { displayName: 'p2' }),
  record('ATTR', 's1', { parentId: 'pin-1', key: 'Pin Number', value: '1' }),
  record('ATTR', 's2', { parentId: 'pin-1', key: 'Pin Name', value: 'VIN' }),
  record('ATTR', 's3', { parentId: 'pin-2', key: 'Pin Number', value: '2' }),
  docHead('SCH_PAGE', 'sch-doc'),
  record('COMPONENT', 'comp-1', { partId: 'PART-A.1' }),
  record('ATTR', 'c1', { parentId: 'comp-1', key: 'Designator', value: 'U1' }),
  record('ATTR', 'c2', { parentId: 'comp-1', key: 'Symbol', value: 'sym-1' }),
  // A component with no symbol attribute at all.
  record('COMPONENT', 'comp-2', { partId: 'PART-A.1' }),
  record('ATTR', 'c3', { parentId: 'comp-2', key: 'Designator', value: 'U2' }),
  // A component naming a symbol this copy does not carry.
  record('COMPONENT', 'comp-3', { partId: 'PART-A.1' }),
  record('ATTR', 'c4', { parentId: 'comp-3', key: 'Designator', value: 'U3' }),
  record('ATTR', 'c5', { parentId: 'comp-3', key: 'Symbol', value: 'sym-missing' }),
  // A component whose part is not one of its symbol's parts.
  record('COMPONENT', 'comp-4', { partId: 'PART-Z.9' }),
  record('ATTR', 'c6', { parentId: 'comp-4', key: 'Designator', value: 'U4' }),
  record('ATTR', 'c7', { parentId: 'comp-4', key: 'Symbol', value: 'sym-1' }),
].join('\n');

test('M1-B02 a schematic keeps devices readable but never invents pin nets', () => {
  const result = convertExport(inputOf([{ documentId: 'sch-doc', fileName: 'page.esch2', text: schText }]));
  const { snapshot, diagnostics } = result;
  validateBoardSnapshot(snapshot);

  assert.equal(snapshot.coverage.state, 'partial');
  const covered = snapshot.coverage.covered.kind === 'present' ? snapshot.coverage.covered.items : [];
  assert.deepEqual(covered, ['sch-doc']);
  const notes = snapshot.coverage.notes.kind === 'present' ? snapshot.coverage.notes.items : [];
  assert.equal(notes.length, 1);
  assert.ok(notes.some((note) => note.code === 'unsupported' && note.documentId === 'sch-doc'));

  const devices = snapshot.devices.kind === 'present' ? snapshot.devices.items : [];
  assert.equal(devices.length, 4);
  const [ready, withoutSymbol, unresolved, mismatch] = devices;
  assert.ok(ready && withoutSymbol && unresolved && mismatch);
  const readyPins = ready.pins.kind === 'present' ? ready.pins.items : [];
  assert.equal(readyPins.length, 2);
  assert.deepEqual(readyPins.map((pin) => pin.pinId), ['pin-1', 'pin-2']);
  assert.equal(readyPins[0]?.name.kind, 'value');
  // A pin without a stated name keeps an absence rather than an empty name.
  assert.equal(readyPins[1]?.name.kind, 'absent');
  // No schematic net membership is claimed from the export.
  assert.ok(readyPins.every((pin) => pin.netName.kind === 'absent'));
  assert.equal(snapshot.nets.kind === 'present' ? snapshot.nets.items.length : 0, 0);

  // Devices that could not be resolved stay visible without pins.
  for (const device of [withoutSymbol, unresolved, mismatch]) {
    assert.equal(device.pins.kind, 'absent');
  }

  const schDiagnostics = diagnostics.documents[0];
  assert.ok(schDiagnostics);
  assert.equal(schDiagnostics.skipped['component-without-symbol'], 1);
  assert.equal(schDiagnostics.skipped['component-symbol-unresolved'], 1);
  assert.equal(schDiagnostics.skipped['component-part-mismatch'], 1);
  assert.equal(schDiagnostics.skipped['schematic-nets-unclaimed'], 1);
  assert.ok(diagnostics.problems.some((problem) => problem.includes('net membership left unclaimed')));
});

test('M1-B03 a stated digest that does not match makes the document uncovered', () => {
  const result = convertExport({
    ...inputOf([{ documentId: 'pcb-doc', fileName: 'board.epcb2', text: pcbText }]),
    documents: [{ documentId: 'pcb-doc', fileName: 'board.epcb2', text: pcbText, sha256: 'f'.repeat(64) }],
  });
  validateBoardSnapshot(result.snapshot);
  const notes = result.snapshot.coverage.notes.kind === 'present' ? result.snapshot.coverage.notes.items : [];
  assert.ok(notes.some((note) => note.code === 'hash-mismatch'));
  assert.equal(result.snapshot.coverage.state, 'failed');
  const uncovered = result.snapshot.coverage.uncovered.kind === 'present' ? result.snapshot.coverage.uncovered.items : [];
  assert.deepEqual(uncovered, ['pcb-doc']);
  assert.equal(result.diagnostics.documents[0]?.state, 'failed');
});

test('M1-B04 an empty document is reported instead of read', () => {
  const result = convertExport(inputOf([{ documentId: 'sch-doc', fileName: 'page.esch2', text: '   \n\n' }]));
  validateBoardSnapshot(result.snapshot);
  const notes = result.snapshot.coverage.notes.kind === 'present' ? result.snapshot.coverage.notes.items : [];
  assert.ok(notes.some((note) => note.code === 'empty'));
  assert.equal(result.snapshot.coverage.state, 'failed');
  const devices = result.snapshot.devices.kind === 'present' ? result.snapshot.devices.items : [];
  assert.equal(devices.length, 0);
});

test('M1-B05 an unreadable line fails the document rather than dropping it quietly', () => {
  const text = [docHead('PCB', 'pcb-doc'), 'this line is not a record', record('LAYER', ['LAYER', 1], { layerType: 'TOP' })].join('\n');
  const result = convertExport(inputOf([{ documentId: 'pcb-doc', fileName: 'board.epcb2', text }]));
  validateBoardSnapshot(result.snapshot);
  const notes = result.snapshot.coverage.notes.kind === 'present' ? result.snapshot.coverage.notes.items : [];
  assert.ok(notes.some((note) => note.code === 'parse-error'));
  const documents = result.snapshot.documents.kind === 'present' ? result.snapshot.documents.items : [];
  assert.equal(documents[0]?.state, 'failed');
  assert.equal(result.diagnostics.documents[0]?.badLines, 1);
  // The document was read but not counted as covered.
  assert.equal(result.snapshot.coverage.state, 'failed');
});

test('M1-B06 one board document per file is a stated limit', () => {
  const text = [
    docHead('SCH_PAGE', 'sch-doc'),
    docHead('PCB', 'pcb-doc'),
    record('LAYER', ['LAYER', 1], { layerType: 'TOP' }),
  ].join('\n');
  const result = convertExport(inputOf([{ documentId: 'mixed', fileName: 'mixed.eprj', text }]));
  validateBoardSnapshot(result.snapshot);
  const notes = result.snapshot.coverage.notes.kind === 'present' ? result.snapshot.coverage.notes.items : [];
  assert.ok(notes.some((note) => note.code === 'unsupported' && note.detail.kind === 'value' && note.detail.value.includes('expected one board document')));
});

test('M1-B07 a board document outside the supported client line is refused', () => {
  const text = [
    docHead('PCB', 'pcb-doc', '3.2.175'),
    record('LAYER', ['LAYER', 1], { layerType: 'TOP' }),
  ].join('\n');
  const result = convertExport(inputOf([{ documentId: 'pcb-doc', fileName: 'board.epcb2', text }]));
  validateBoardSnapshot(result.snapshot);
  const notes = result.snapshot.coverage.notes.kind === 'present' ? result.snapshot.coverage.notes.items : [];
  assert.ok(notes.some((note) => note.code === 'bad-version'));
  assert.equal(result.diagnostics.documents[0]?.state, 'unsupported');
});

test('M1-B08 sub-documents may carry an older client version than the board document', () => {
  // The symbol segment states 3.2.x while the page states 4.1.x; only the board
  // document's version is a gate for this converter.
  const result = convertExport(inputOf([{ documentId: 'sch-doc', fileName: 'page.esch2', text: schText }]));
  const notes = result.snapshot.coverage.notes.kind === 'present' ? result.snapshot.coverage.notes.items : [];
  assert.ok(!notes.some((note) => note.code === 'bad-version'));
  assert.equal(result.diagnostics.documents[0]?.state, 'parsed');
});

test('M1-B09 documents the export does not carry stay explicitly uncovered', () => {
  const result = convertExport({
    ...inputOf([{ documentId: 'pcb-doc', fileName: 'board.epcb2', text: pcbText }]),
    unavailable: [{ documentId: 'sch-missing', docType: 'schematic' }],
  });
  validateBoardSnapshot(result.snapshot);
  const uncovered = result.snapshot.coverage.uncovered.kind === 'present' ? result.snapshot.coverage.uncovered.items : [];
  assert.deepEqual(uncovered, ['sch-missing']);
  const notes = result.snapshot.coverage.notes.kind === 'present' ? result.snapshot.coverage.notes.items : [];
  assert.ok(notes.some((note) => note.code === 'truncated' && note.documentId === 'sch-missing'));
  assert.equal(result.snapshot.coverage.state, 'partial');
  const documents = result.snapshot.documents.kind === 'present' ? result.snapshot.documents.items : [];
  assert.deepEqual(documents.map((document) => `${document.documentId}:${document.docType}:${document.state}`), [
    'pcb-doc:pcb:parsed',
    'sch-missing:schematic:failed',
  ]);
});

test('M1-B10 the same document supplied twice is read once', () => {
  const result = convertExport(
    inputOf([
      { documentId: 'pcb-doc', fileName: 'board.epcb2', text: pcbText },
      { documentId: 'pcb-doc', fileName: 'copy.epcb2', text: pcbText },
    ]),
  );
  validateBoardSnapshot(result.snapshot);
  assert.equal(result.diagnostics.documents.length, 1);
  assert.ok(result.diagnostics.problems.some((problem) => problem.includes('supplied more than once')));
});
