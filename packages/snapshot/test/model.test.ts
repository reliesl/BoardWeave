import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBoardSnapshot, cloneBoardSnapshot, SnapshotError } from '../src/validation.ts';
import { absent, nullValue, value, items, absentItems } from '../src/model.ts';
import { minimalSnapshot, twoBoardSnapshot, presenceCases } from './fixtures.ts';

const rejects = (mutate: (s: Record<string, unknown>) => void, pattern: RegExp) => {
  const raw = structuredClone(minimalSnapshot()) as unknown as Record<string, unknown>;
  mutate(raw);
  assert.throws(() => validateBoardSnapshot(raw), (error: unknown) => {
    assert.ok(error instanceof SnapshotError, 'expected SnapshotError');
    assert.match(error.message, pattern);
    return true;
  });
};

test('M1-A01 a minimal snapshot validates and round-trips through JSON', () => {
  const snapshot = minimalSnapshot();
  validateBoardSnapshot(snapshot);
  const json = JSON.parse(JSON.stringify(snapshot)) as unknown;
  validateBoardSnapshot(json);
  assert.deepEqual(json, JSON.parse(JSON.stringify(snapshot)));
});

test('M1-A02 absent, null and value stay distinguishable after JSON', () => {
  for (const [label, entry] of presenceCases) {
    const json = JSON.parse(JSON.stringify(entry)) as { kind: string };
    assert.equal(json.kind, label);
  }
  const snapshot = minimalSnapshot({
    origin: { exporterVersion: nullValue<string>(), exportedAt: '2026-12-14T00:00:00Z', files: absentItems() },
    devices: items([
      {
        deviceId: 'dev-a',
        designator: absent<string>(),
        layer: nullValue<string>(),
        side: value('top'),
        documentId: 'doc-a',
        pins: absentItems(),
      },
    ]),
  });
  validateBoardSnapshot(snapshot);
  const restored = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
  const device = restored.devices.kind === 'present' ? restored.devices.items[0] : undefined;
  assert.ok(device);
  assert.equal(device.designator.kind, 'absent');
  assert.equal(device.layer.kind, 'null');
  assert.equal(device.pins.kind, 'absent');
  assert.equal(restored.origin.exporterVersion.kind, 'null');
  assert.equal(restored.origin.files.kind, 'absent');
});

test('M1-A03 empty strings, zero and empty lists are values, not absences', () => {
  const snapshot = minimalSnapshot({
    origin: { exporterVersion: value(''), exportedAt: '2026-12-14T00:00:00Z', files: items([{ fileName: 'a.esch2', byteLength: 0, sha256: 'b'.repeat(64) }]) },
    nets: items([{ netId: 'net-empty', name: value(''), members: items([]), multiDocument: false }]),
  });
  validateBoardSnapshot(snapshot);
  const file = snapshot.origin.files.kind === 'present' ? snapshot.origin.files.items[0] : undefined;
  assert.equal(file?.byteLength, 0);
  assert.equal(snapshot.origin.exporterVersion.kind, 'value');
  const net = snapshot.nets.kind === 'present' ? snapshot.nets.items[0] : undefined;
  assert.equal(net?.members.kind, 'present');
});

test('M1-A04 accessors, sparse arrays and extra keys are rejected', () => {
  const withGetter = minimalSnapshot() as unknown as Record<string, unknown>;
  Object.defineProperty(withGetter, 'projectId', { get: () => 'proj-a', enumerable: true, configurable: true });
  assert.throws(() => validateBoardSnapshot(withGetter), /snapshot\.projectId/);

  const sparse = minimalSnapshot() as unknown as { documents: { items: unknown[] } };
  delete (sparse.documents.items as unknown[])[0];
  assert.throws(() => validateBoardSnapshot(sparse), /dense array|INVALID_SNAPSHOT|documents/);

  rejects(s => { (s as Record<string, unknown>).extra = 1; }, /snapshot: fields/);
});

test('M1-A05 non-finite numbers, bad digests and bad instants are rejected', () => {
  rejects(s => { (s.origin as { files: { items: { byteLength: number }[] } }).files.items[0]!.byteLength = Number.NaN; }, /byteLength/);
  rejects(s => { (s.origin as { files: { items: { sha256: string }[] } }).files.items[0]!.sha256 = 'xyz'; }, /sha256/);
  rejects(s => { (s as Record<string, unknown>).capturedAt = '2026-12-14 00:00:00'; }, /capturedAt/);
  rejects(s => { (s as Record<string, unknown>).capturedAt = '2026-13-45T99:99:99Z'; }, /capturedAt/);
});

test('M1-A06 unknown format version and unknown enum members are rejected', () => {
  rejects(s => { (s as Record<string, unknown>).formatVersion = 2; }, /formatVersion/);
  rejects(s => { (s as Record<string, unknown>).freshness = 'synced'; }, /freshness/);
  rejects(s => { (s.coverage as Record<string, unknown>).state = 'mostly'; }, /coverage\.state/);
  rejects(s => { (s.coverage as { notes: { items: unknown[] } }).notes.items.push({ documentId: 'doc-a', code: 'whatever', detail: absent<string>() }); }, /notes/);
});

test('M1-A07 duplicate device, pin, net and document identities are rejected', () => {
  assertsDuplicate(s => { (s.devices as { items: unknown[] }).items.push(structuredClone((s.devices as { items: unknown[] }).items[0])); }, /duplicate dev-a/);
  assertsDuplicate(s => { (s.nets as { items: unknown[] }).items.push(structuredClone((s.nets as { items: unknown[] }).items[0])); }, /duplicate net-vcc/);
  assertsDuplicate(s => { (s.documents as { items: unknown[] }).items.push(structuredClone((s.documents as { items: unknown[] }).items[0])); }, /duplicate document doc-a/);
  assertsDuplicate(s => {
    (s.documents as { items: unknown[] }).items.push({ documentId: 'doc-b', docType: 'schematic', state: 'parsed', title: value('B') });
    (s.coverage as { covered: { items: string[] } }).covered.items = ['doc-a', 'doc-a'];
  }, /duplicate covered document doc-a/);
  assertsDuplicate(s => {
    const device = (s.devices as { items: { pins: { items: unknown[] } }[] }).items[0]!;
    device.pins.items.push(structuredClone(device.pins.items[0]));
  }, /duplicate p1/);
});

function assertsDuplicate(mutate: (s: Record<string, unknown>) => void, pattern: RegExp) {
  const raw = structuredClone(minimalSnapshot()) as unknown as Record<string, unknown>;
  mutate(raw);
  assert.throws(() => validateBoardSnapshot(raw), (error: unknown) => {
    assert.ok(error instanceof SnapshotError);
    assert.match(error.message, pattern);
    return true;
  });
}

test('M1-A08 coverage and documents must agree', () => {
  rejects(s => { (s.coverage as { covered: { items: string[] } }).covered.items = ['doc-a', 'doc-z']; }, /covered document doc-z has no document entry/);
  rejects(s => {
    (s.coverage as { covered: { items: string[] } }).covered.items = ['doc-a'];
    (s.coverage as { uncovered: { items: string[] } }).uncovered.items = ['doc-a'];
  }, /both covered and uncovered/);
  rejects(s => { (s.coverage as { notes: { items: unknown[] } }).notes.items.push({ documentId: 'doc-z', code: 'truncated', detail: absent<string>() }); }, /note for unknown document doc-z/);
  rejects(s => { (s.devices as { items: { documentId: string }[] }).items[0]!.documentId = 'doc-z'; }, /cites uncovered document doc-z/);
});

test('M1-A09 same net names on different boards stay separate', () => {
  const snapshot = twoBoardSnapshot();
  validateBoardSnapshot(snapshot);
  const nets = snapshot.nets.kind === 'present' ? snapshot.nets.items : [];
  assert.equal(nets.length, 2);
  assert.deepEqual(nets.map(n => n.netId), ['net-a', 'net-b']);
  for (const net of nets) {
    assert.equal(net.members.kind === 'present' ? net.members.items.length : -1, 1);
  }
});

test('M1-A10 partially covered snapshots keep uncovered documents explicit', () => {
  const snapshot = minimalSnapshot({
    coverage: { state: 'partial', covered: items(['doc-a']), uncovered: items(['doc-b']), notes: items([{ documentId: 'doc-b', code: 'truncated', detail: value('stopped at record 41') }]) },
    documents: items([
      { documentId: 'doc-a', docType: 'schematic', state: 'parsed', title: value('Sheet A') },
      { documentId: 'doc-b', docType: 'pcb', state: 'failed', title: absent<string>() },
    ]),
  });
  validateBoardSnapshot(snapshot);
  const uncovered = snapshot.coverage.uncovered.kind === 'present' ? snapshot.coverage.uncovered.items : [];
  assert.deepEqual([...uncovered], ['doc-b']);
  const failed = snapshot.documents.kind === 'present' ? snapshot.documents.items[1] : undefined;
  assert.equal(failed?.state, 'failed');
});

test('M1-A11 cloneBoardSnapshot detaches nested data from its input', () => {
  const snapshot = minimalSnapshot();
  validateBoardSnapshot(snapshot);
  const clone = cloneBoardSnapshot(snapshot);
  assert.deepEqual(clone, snapshot);
  assert.notEqual(clone, snapshot);
  // Cast away readonly: the point is that the clone is detached, not mutation-safe.
  const mutable = clone as unknown as { devices: { items: { pins: { items: { pinId: string }[] } }[] } };
  mutable.devices.items[0]!.pins.items[0]!.pinId = 'mutated';
  const original = snapshot.devices.kind === 'present' ? snapshot.devices.items[0] : undefined;
  assert.equal(original?.pins.kind === 'present' ? original.pins.items[0]?.pinId : undefined, 'p1');
});

test('M1-A12 cloneBoardSnapshot rejects invalid input before cloning', () => {
  const bad = minimalSnapshot() as unknown as Record<string, unknown>;
  bad.snapshotRevision = '';
  assert.throws(() => cloneBoardSnapshot(bad as never), SnapshotError);
});
