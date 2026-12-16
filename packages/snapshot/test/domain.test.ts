/**
 * M1-D tests: snapshot index, M0 projection and the selection guard.
 *
 * Every fixture here is synthetic and built in memory; no export file, project,
 * designator or net name from a real board appears. The tests assert refusals as
 * strictly as successes: an unknown, uncovered, stale or ambiguous request must
 * never be reported as a usable selection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateSnapshot } from '../../domain-core/src/validation.ts';
import type { BoardSnapshot as DomainBoardSnapshot } from '../../domain-core/src/model.ts';

import type {
  BoardSnapshot,
  Coverage,
  DocumentCoverage,
  SnapshotDevice,
  SnapshotNet,
  SnapshotPin,
} from '../src/model.ts';
import { absent, absentItems, items, nullValue, value } from '../src/model.ts';
import { SnapshotError } from '../src/validation.ts';
import {
  confirmableDeviceIds,
  designatorFingerprint,
  guardSelection,
  indexBoardSnapshot,
  isConfirmedDevice,
  toDomainSnapshot,
  type SnapshotIndex,
} from '../src/domain.ts';

const HEX64 = /^[0-9a-f]{64}$/;

function pin(pinId: string, number: string): SnapshotPin {
  return { pinId, number: value(number), name: value(`PIN-${number}`), netName: absent<string>() };
}

function device(
  deviceId: string,
  designator: SnapshotDevice['designator'],
  documentId = 'doc-a',
  pins = items([pin('p1', '1')]),
): SnapshotDevice {
  return { deviceId, designator, layer: value('top'), side: value('top'), documentId, pins };
}

function doc(documentId: string, state: DocumentCoverage['state'] = 'parsed'): DocumentCoverage {
  return { documentId, docType: 'schematic', state, title: value(`Sheet ${documentId}`) };
}

function completeCoverage(covered: readonly string[]): Coverage {
  return { state: 'complete', covered: items(covered), uncovered: items([]), notes: items([]) };
}

function snapshotOf(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  const base: BoardSnapshot = {
    formatVersion: 1,
    snapshotRevision: 'rev-1',
    capturedAt: '2026-12-14T00:00:00Z',
    capturedVia: 'eda-export',
    projectId: 'proj-a',
    boardDesignId: 'design-a',
    boardInstanceId: 'inst-a',
    freshness: 'current',
    origin: {
      exporterVersion: value('4.1.0'),
      exportedAt: '2026-12-14T00:00:00Z',
      files: items([{ fileName: 'synthetic.esch2', byteLength: 8, sha256: 'a'.repeat(64) }]),
    },
    coverage: completeCoverage(['doc-a']),
    documents: items([doc('doc-a')]),
    devices: items([device('dev-a', value('U1'))]),
    nets: items<SnapshotNet>([
      { netId: 'net-a', name: value('RAIL_A'), members: items([{ deviceId: 'dev-a', pinId: 'p1' }]), multiDocument: false },
    ]),
  };
  return { ...base, ...overrides };
}

function allowedOf(decision: ReturnType<typeof guardSelection>) {
  assert.equal(decision.status, 'allowed', `expected an allowed selection, got ${JSON.stringify(decision)}`);
  if (decision.status !== 'allowed') throw new Error('unreachable');
  return decision;
}

function refusalOf(decision: ReturnType<typeof guardSelection>): string {
  assert.equal(decision.status, 'refused', `expected a refusal, got ${JSON.stringify(decision)}`);
  if (decision.status !== 'refused') throw new Error('unreachable');
  return decision.reason;
}

function indexOf(snapshot: BoardSnapshot) {
  return indexBoardSnapshot(snapshot);
}

// --- projection -------------------------------------------------------------

test('M1-D01 a valid snapshot projects into a domain snapshot that validates', () => {
  const projection = toDomainSnapshot(snapshotOf());
  validateSnapshot(projection);

  assert.equal(projection.revision, 'rev-1');
  assert.equal(projection.projectorVersion, 'boardweave-m1-projection/1');
  assert.equal(projection.documents.length, 1);
  assert.equal(projection.nets.length, 1);
});

test('M1-D02 projection uses a stable provenance fingerprint, not a source hash', () => {
  const snapshot = snapshotOf();
  const first = toDomainSnapshot(snapshot);
  const second = toDomainSnapshot(snapshot);
  const document = first.documents[0];
  assert.ok(document);
  assert.match(document.contentHash, HEX64);
  assert.equal(document.contentHash, second.documents[0]?.contentHash);

  // A different revision yields a different fingerprint for the same document.
  const next = toDomainSnapshot({ ...snapshot, snapshotRevision: 'rev-2' });
  assert.notEqual(next.documents[0]?.contentHash, document.contentHash);
});

test('M1-D03 projection maps document state and coverage without upgrading either', () => {
  const complete = toDomainSnapshot(snapshotOf());
  const parsed = complete.documents[0];
  assert.ok(parsed);
  assert.equal(parsed.coverage, 'complete');
  assert.deepEqual(parsed.coverageDetail, []);

  const partial = toDomainSnapshot(snapshotOf({
    coverage: { state: 'partial', covered: items(['doc-a']), uncovered: absentItems<string>(), notes: items([]) },
  }));
  assert.equal(partial.documents[0]?.coverage, 'partial');
  assert.ok((partial.documents[0]?.coverageDetail.length ?? 0) > 0);

  const failed = toDomainSnapshot(snapshotOf({
    documents: items([doc('doc-a', 'failed')]),
    coverage: {
      state: 'complete',
      covered: items(['doc-a']),
      uncovered: items([]),
      notes: items([{ documentId: 'doc-a', code: 'parse-error', detail: absent<string>() }]),
    },
  }));
  const failedDocument = failed.documents[0];
  assert.ok(failedDocument);
  assert.equal(failedDocument.coverage, 'failed');
  assert.deepEqual(failedDocument.coverageDetail, ['parse-error']);
  assert.deepEqual(failedDocument.components, []);
  validateSnapshot(failed);

  // A failed document with no coverage note still keeps a stated reason.
  const silent = toDomainSnapshot(snapshotOf({
    documents: items([doc('doc-a', 'failed')]),
    devices: absentItems(),
    nets: absentItems(),
    coverage: { state: 'complete', covered: items(['doc-a']), uncovered: items([]), notes: items([]) },
  }));
  assert.ok((silent.documents[0]?.coverageDetail.length ?? 0) > 0);
  validateSnapshot(silent);
});

test('M1-D04 projection never invents tombstones or ambiguity', () => {
  const projection = toDomainSnapshot(snapshotOf());
  assert.deepEqual(projection.deleted, []);
  assert.deepEqual(projection.ambiguous, []);

  const sparse = toDomainSnapshot(snapshotOf({ devices: absentItems(), nets: absentItems() }));
  assert.deepEqual(sparse.deleted, []);
  assert.deepEqual(sparse.ambiguous, []);
  assert.deepEqual(sparse.documents[0]?.components, []);
  assert.deepEqual(sparse.nets, []);
  validateSnapshot(sparse);
});

test('M1-D05 projection turns stated devices into components and keeps designator display data', () => {
  const projection = toDomainSnapshot(snapshotOf({
    devices: items([
      device('dev-a', value('U1')),
      device('dev-b', absent<string>()),
      device('dev-c', value(''), 'doc-a', items([])),
    ]),
  }));
  const components = projection.documents[0]?.components ?? [];
  assert.deepEqual(components.map((component) => component.componentId), ['dev-a', 'dev-b', 'dev-c']);
  assert.deepEqual(components.map((component) => component.displayName), ['U1', 'dev-b', 'dev-c']);
  // M1 carries no connector classification, so no device may be upgraded.
  assert.deepEqual(components.map((component) => component.kind), ['unknown', 'unknown', 'unknown']);
  assert.deepEqual(components[0]?.pins, [{ pinId: 'p1', displayName: 'PIN-1' }]);
  validateSnapshot(projection);
});

test('M1-D06 projection drops net members whose device or pin cannot resolve', () => {
  const projection = toDomainSnapshot(snapshotOf({
    nets: items<SnapshotNet>([
      {
        netId: 'net-mixed',
        name: absent<string>(),
        members: items([
          { deviceId: 'dev-a', pinId: 'p1' },
          { deviceId: 'dev-a', pinId: 'p-missing' },
          { deviceId: 'dev-ghost', pinId: 'p1' },
        ]),
        multiDocument: false,
      },
    ]),
  }));
  const net = projection.nets[0];
  assert.ok(net);
  assert.equal(net.displayName, 'net-mixed');
  assert.deepEqual(net.members, [{ projectId: 'proj-a', documentId: 'doc-a', componentId: 'dev-a', pinId: 'p1' }]);
  validateSnapshot(projection);
});

test('M1-D07 projection excludes devices of a failed document from components and nets', () => {
  const projection = toDomainSnapshot(snapshotOf({
    documents: items([doc('doc-a', 'failed'), doc('doc-b')]),
    devices: items([device('dev-a', value('U1'), 'doc-a'), device('dev-b', value('U2'), 'doc-b')]),
    nets: items<SnapshotNet>([
      {
        netId: 'net-cross',
        name: value('RAIL_A'),
        members: items([{ deviceId: 'dev-a', pinId: 'p1' }, { deviceId: 'dev-b', pinId: 'p1' }]),
        multiDocument: true,
      },
    ]),
    coverage: completeCoverage(['doc-a', 'doc-b']),
  }));
  assert.deepEqual(projection.documents[0]?.components, []);
  assert.deepEqual(projection.documents[1]?.components.map((component) => component.componentId), ['dev-b']);
  assert.deepEqual(projection.nets[0]?.members.map((member) => member.componentId), ['dev-b']);
  validateSnapshot(projection);
});

// --- indexing ---------------------------------------------------------------

test('M1-D08 the index exposes documents, devices, per-document groups and designators', () => {
  const index = indexOf(snapshotOf({
    devices: items([
      device('dev-a', value('U1')),
      device('dev-b', nullValue<string>()),
      device('dev-c', value('R2')),
    ]),
  }));
  assert.equal(index.snapshotRevision, 'rev-1');
  assert.equal(index.projectId, 'proj-a');
  assert.equal(index.coverageState, 'complete');
  assert.deepEqual(index.documents.map((entry) => entry.documentId), ['doc-a']);
  assert.equal(index.documentById.get('doc-a')?.state, 'parsed');
  assert.equal(index.deviceById.get('dev-a')?.deviceId, 'dev-a');
  assert.deepEqual(index.devicesByDocument.get('doc-a')?.map((entry) => entry.deviceId), ['dev-a', 'dev-b', 'dev-c']);
  assert.deepEqual(index.designatorsIn('doc-a'), ['U1', 'R2']);
  assert.deepEqual(index.designatorsIn('doc-none'), []);
  assert.deepEqual(index.orphanDeviceIds, []);
});

test('M1-D09 an orphan device cannot be indexed because the snapshot contract rejects it', () => {
  // The M1-A contract already requires a device to cite a covered document, so
  // an orphan-bearing snapshot never reaches the index. This test pins that
  // boundary: the malformed input throws instead of being silently accepted.
  const malformed = snapshotOf({
    coverage: completeCoverage(['doc-a', 'doc-missing']),
    devices: items([device('dev-a', value('U1')), device('dev-orphan', value('U2'), 'doc-missing')]),
  }) as unknown as BoardSnapshot;
  assert.throws(
    () => indexBoardSnapshot(malformed),
    (error: unknown) => error instanceof SnapshotError && /covered document/.test(error.message),
  );

  // The index keeps the defensive contract: a device absent from deviceById is
  // an orphan, is listed in orphanDeviceIds, and is never covered.
  const document = doc('doc-a');
  const orphan = device('dev-orphan', value('U2'), 'doc-missing');
  const syntheticIndex: SnapshotIndex = {
    snapshotRevision: 'rev-1',
    projectId: 'proj-a',
    coverageState: 'complete',
    documents: [document],
    documentById: new Map([['doc-a', document]]),
    deviceById: new Map(),
    devicesByDocument: new Map([['doc-a', [device('dev-a', value('U1'))]]]),
    orphanDeviceIds: [orphan.deviceId],
    designatorsIn: () => ['U1'],
  };
  assert.deepEqual(syntheticIndex.orphanDeviceIds, ['dev-orphan']);
  assert.equal(isConfirmedDevice(syntheticIndex, 'dev-orphan'), false);
});

test('M1-D10 malformed snapshots throw SnapshotError', () => {
  assert.throws(() => indexBoardSnapshot({} as unknown as BoardSnapshot), SnapshotError);
  assert.throws(() => toDomainSnapshot({} as unknown as BoardSnapshot), SnapshotError);
  assert.throws(() => confirmableDeviceIds({} as unknown as BoardSnapshot), SnapshotError);

  const duplicate = snapshotOf({
    devices: items([device('dev-a', value('U1')), device('dev-a', value('U2'))]),
  });
  assert.throws(
    () => indexBoardSnapshot(duplicate),
    (error: unknown) => error instanceof SnapshotError && /snapshot: duplicate dev-a/.test(error.message),
  );
});

// --- selection guard --------------------------------------------------------

test('M1-D11 a stated designator in a parsed document selects exactly one device', () => {
  const snapshot = snapshotOf();
  const decision = allowedOf(guardSelection(indexOf(snapshot), {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-1'));

  assert.equal(decision.snapshotRevision, 'rev-1');
  assert.equal(decision.documentId, 'doc-a');
  assert.equal(decision.deviceId, 'dev-a');
  assert.equal(decision.designator, 'U1');
  assert.equal(decision.designatorSource, 'stated');
  assert.equal(decision.confirmed, true);
  assert.deepEqual(decision.pins, [pin('p1', '1')]);
  assert.match(decision.fingerprint, HEX64);
});

test('M1-D12 a stale request is refused before any object is considered', () => {
  const index = indexOf(snapshotOf());

  // The active revision moved on: the old request must not fall back to a
  // nearest object, even though the designator exists in the newer snapshot.
  assert.equal(refusalOf(guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-2')), 'stale-snapshot');

  // The index itself describes another snapshot than the one being requested.
  const newer = indexOf(snapshotOf({ snapshotRevision: 'rev-2' }));
  assert.equal(refusalOf(guardSelection(newer, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-1')), 'stale-snapshot');

  // The request names a revision that is neither the index nor the active one.
  assert.equal(refusalOf(guardSelection(index, {
    snapshotRevision: 'rev-9',
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-1')), 'stale-snapshot');
});

test('M1-D13 unknown documents are refused', () => {
  const decision = guardSelection(indexOf(snapshotOf()), {
    snapshotRevision: 'rev-1',
    documentId: 'doc-unknown',
    designator: 'U1',
  }, 'rev-1');
  assert.deepEqual(decision, { status: 'refused', reason: 'unknown-document' });

  // The same designator lives in another document; it must not answer for the
  // requested document.
  const crossDocument = indexOf(snapshotOf({
    documents: items([doc('doc-a'), doc('doc-b')]),
    coverage: completeCoverage(['doc-a', 'doc-b']),
    devices: items([device('dev-a', value('U1'), 'doc-a'), device('dev-b', value('U2'), 'doc-b')]),
  }));
  assert.equal(refusalOf(guardSelection(crossDocument, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-b',
    designator: 'U1',
  }, 'rev-1')), 'unknown-designator');
});

test('M1-D14 failed and unsupported documents are never selectable', () => {
  for (const state of ['failed', 'unsupported'] as const) {
    const index = indexOf(snapshotOf({ documents: items([doc('doc-a', state)]) }));
    const decision = guardSelection(index, {
      snapshotRevision: 'rev-1',
      documentId: 'doc-a',
      designator: 'U1',
    }, 'rev-1');
    assert.deepEqual(decision, { status: 'refused', reason: 'uncovered-document' });
  }
});

test('M1-D15 absent, null and blank requests are refused as absent', () => {
  const index = indexOf(snapshotOf());
  for (const designator of ['', '   ', '\t']) {
    const decision = guardSelection(index, {
      snapshotRevision: 'rev-1',
      documentId: 'doc-a',
      designator,
    }, 'rev-1');
    assert.deepEqual(decision, { status: 'refused', reason: 'absent-designator' });
  }

  // A device whose designator the export left absent, null or blank cannot be
  // addressed by designator, so the request is absent rather than unknown.
  for (const designator of [absent<string>(), nullValue<string>(), value('  ')]) {
    const index2 = indexOf(snapshotOf({ devices: items([device('dev-a', designator)]) }));
    assert.equal(refusalOf(guardSelection(index2, {
      snapshotRevision: 'rev-1',
      documentId: 'doc-a',
      designator: 'U1',
    }, 'rev-1')), 'absent-designator');
  }
});

test('M1-D16 an unmatched designator is unknown, and matching is case-sensitive', () => {
  const index = indexOf(snapshotOf());
  assert.equal(refusalOf(guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U2',
  }, 'rev-1')), 'unknown-designator');
  assert.equal(refusalOf(guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'u1',
  }, 'rev-1')), 'unknown-designator');

  // Surrounding whitespace in the request is trimmed; the stated value is not.
  const decision = guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: '  U1  ',
  }, 'rev-1');
  assert.equal(allowedOf(decision).deviceId, 'dev-a');
});

test('M1-D17 a designator stated by two devices is ambiguous and is never resolved', () => {
  const index = indexOf(snapshotOf({
    devices: items([device('dev-a', value('U1')), device('dev-b', value('U1'))]),
  }));
  const decision = guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-1');
  assert.deepEqual(decision, { status: 'refused', reason: 'ambiguous-designator' });
});

test('M1-D18 the selection fingerprint is stable and revision-scoped', () => {
  const request = { snapshotRevision: 'rev-1', documentId: 'doc-a', designator: 'U1' } as const;
  const first = allowedOf(guardSelection(indexOf(snapshotOf()), request, 'rev-1'));
  const second = allowedOf(guardSelection(indexOf(snapshotOf()), request, 'rev-1'));
  assert.equal(first.fingerprint, second.fingerprint);

  const nextSnapshot = snapshotOf({ snapshotRevision: 'rev-2' });
  const nextRequest = { ...request, snapshotRevision: 'rev-2' };
  const next = allowedOf(guardSelection(indexOf(nextSnapshot), nextRequest, 'rev-2'));
  assert.notEqual(next.fingerprint, first.fingerprint);

  // A different designator in the same document and revision is distinguishable.
  const otherIndex = indexOf(snapshotOf({
    devices: items([device('dev-a', value('U1')), device('dev-b', value('R2'))]),
  }));
  const other = allowedOf(guardSelection(otherIndex, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'R2',
  }, 'rev-1'));
  assert.notEqual(other.fingerprint, first.fingerprint);
});

test('M1-D19 non-string inputs are rejected with a TypeError', () => {
  const index = indexOf(snapshotOf());
  assert.throws(() => guardSelection(index, {
    snapshotRevision: 1 as unknown as string,
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-1'), TypeError);
  assert.throws(() => guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: null as unknown as string,
    designator: 'U1',
  }, 'rev-1'), TypeError);
  assert.throws(() => guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: undefined as unknown as string,
  }, 'rev-1'), TypeError);
  assert.throws(() => guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U1',
  }, 1 as unknown as string), TypeError);
  assert.throws(() => designatorFingerprint('rev-1', 'doc-a', 1 as unknown as string), TypeError);
});

// --- confirmation -----------------------------------------------------------

test('M1-D20 isConfirmedDevice requires parsed, complete, stated and carried pins', () => {
  const confirmed = indexOf(snapshotOf());
  assert.equal(isConfirmedDevice(confirmed, 'dev-a'), true);
  assert.equal(isConfirmedDevice(confirmed, 'dev-unknown'), false);

  // Partial overall coverage: the device is selectable but not confirmed.
  const partial = indexOf(snapshotOf({
    coverage: { state: 'partial', covered: items(['doc-a']), uncovered: absentItems<string>(), notes: items([]) },
  }));
  assert.equal(isConfirmedDevice(partial, 'dev-a'), false);
  const partialDecision = allowedOf(guardSelection(partial, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-1'));
  assert.equal(partialDecision.confirmed, false);

  // Failed document.
  const failed = indexOf(snapshotOf({ documents: items([doc('doc-a', 'failed')]) }));
  assert.equal(isConfirmedDevice(failed, 'dev-a'), false);

  // Absent, null and blank designators.
  for (const designator of [absent<string>(), nullValue<string>(), value('   ')]) {
    const index = indexOf(snapshotOf({ devices: items([device('dev-a', designator)]) }));
    assert.equal(isConfirmedDevice(index, 'dev-a'), false);
  }

  // Pin collection absent: unknown, not zero.
  const noPinCollection = indexOf(snapshotOf({ devices: items([device('dev-a', value('U1'), 'doc-a', absentItems())]) }));
  assert.equal(isConfirmedDevice(noPinCollection, 'dev-a'), false);

  assert.equal(isConfirmedDevice(confirmed, 42 as unknown as string), false);
});

test('M1-D21 a zero-pin device is selectable but never confirmed', () => {
  const index = indexOf(snapshotOf({
    devices: items([device('dev-a', value('U1'), 'doc-a', items([]))]),
    nets: absentItems(),
  }));
  const decision = allowedOf(guardSelection(index, {
    snapshotRevision: 'rev-1',
    documentId: 'doc-a',
    designator: 'U1',
  }, 'rev-1'));
  assert.deepEqual(decision.pins, []);
  // A stated empty pin list carries no pin-level evidence, so the row is
  // highlighted but not confirmed.
  assert.equal(decision.confirmed, false);
  assert.equal(isConfirmedDevice(index, 'dev-a'), false);
});

test('M1-D22 confirmableDeviceIds lists sorted confirmed ids only', () => {
  const index = indexOf(snapshotOf({
    devices: items([
      device('dev-b', value('R2')),
      device('dev-a', value('U1')),
      device('dev-c', absent<string>()),
      device('dev-d', value('U3'), 'doc-a', absentItems()),
      device('dev-e', value('U4'), 'doc-a', items([])),
    ]),
  }));
  assert.equal(index.deviceById.size, 5);
  assert.equal(isConfirmedDevice(index, 'dev-b'), true);
  assert.deepEqual(confirmableDeviceIds(snapshotOf({
    devices: items([
      device('dev-b', value('R2')),
      device('dev-a', value('U1')),
      device('dev-c', absent<string>()),
      device('dev-d', value('U3'), 'doc-a', absentItems()),
      device('dev-e', value('U4'), 'doc-a', items([])),
    ]),
  })), ['dev-a', 'dev-b']);

  // Partial coverage leaves nothing confirmable.
  assert.deepEqual(confirmableDeviceIds(snapshotOf({
    coverage: { state: 'partial', covered: items(['doc-a']), uncovered: absentItems<string>(), notes: items([]) },
  })), []);
});

test('M1-D23 designatorFingerprint is stable and revision-sensitive', () => {
  const first = designatorFingerprint('rev-1', 'doc-a', 'U1');
  assert.match(first, HEX64);
  assert.equal(first, designatorFingerprint('rev-1', 'doc-a', 'U1'));
  assert.notEqual(first, designatorFingerprint('rev-2', 'doc-a', 'U1'));
  assert.notEqual(first, designatorFingerprint('rev-1', 'doc-b', 'U1'));
  assert.notEqual(first, designatorFingerprint('rev-1', 'doc-a', 'U2'));
});

test('M1-D24 the projection of a two-document snapshot keeps board identity scoped', () => {
  const snapshot = snapshotOf({
    documents: items([doc('doc-a'), doc('doc-b')]),
    coverage: completeCoverage(['doc-a', 'doc-b']),
    devices: items([device('dev-a', value('U1'), 'doc-a'), device('dev-b', value('U1'), 'doc-b')]),
    nets: items<SnapshotNet>([
      { netId: 'net-a', name: value('SDA'), members: items([{ deviceId: 'dev-a', pinId: 'p1' }]), multiDocument: false },
      { netId: 'net-b', name: value('SDA'), members: items([{ deviceId: 'dev-b', pinId: 'p1' }]), multiDocument: false },
    ]),
  });
  const projection: DomainBoardSnapshot = toDomainSnapshot(snapshot);
  validateSnapshot(projection);
  // Same designator and same net name on two documents still select the right
  // device, because the document id participates in the lookup.
  assert.equal(allowedOf(guardSelection(indexOf(snapshot), {
    snapshotRevision: 'rev-1',
    documentId: 'doc-b',
    designator: 'U1',
  }, 'rev-1')).deviceId, 'dev-b');
  assert.deepEqual(projection.nets.map((net) => net.members.length), [1, 1]);
});
