/**
 * Syntactically valid fixtures for the snapshot contract (M1-A tests).
 * All values are synthetic: no private project, device or net name appears.
 */
import type { BoardSnapshot, Presence } from '../src/model.ts';
import { value, items, absentItems, absent, nullValue } from '../src/model.ts';

const sha = (fill: string) => fill.repeat(64);

export function minimalSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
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
      exporterVersion: value('2.2.0'),
      exportedAt: '2026-12-14T00:00:00Z',
      files: items([{ fileName: 'board.esch2', byteLength: 1024, sha256: sha('a') }]),
    },
    coverage: {
      state: 'complete',
      covered: items(['doc-a']),
      uncovered: items([]),
      notes: items([]),
    },
    documents: items([{ documentId: 'doc-a', docType: 'schematic', state: 'parsed', title: value('Sheet A') }]),
    devices: items([
      {
        deviceId: 'dev-a',
        designator: value('U1'),
        layer: value('top'),
        side: value('top'),
        documentId: 'doc-a',
        pins: items([
          { pinId: 'p1', number: value('1'), name: value('VCC'), netName: value('VCC') },
          { pinId: 'p2', number: value('2'), name: value('GND'), netName: absent<string>() },
        ]),
      },
    ]),
    nets: items([
      { netId: 'net-vcc', name: value('VCC'), members: items([{ deviceId: 'dev-a', pinId: 'p1' }]), multiDocument: false },
    ]),
  };
  return { ...base, ...overrides };
}

/** Snapshot that spans two boards so cross-board merging can be exercised. */
export function twoBoardSnapshot(): BoardSnapshot {
  return minimalSnapshot({
    coverage: { state: 'partial', covered: items(['doc-a', 'doc-b']), uncovered: absentItems<string>(), notes: items([]) },
    documents: items([
      { documentId: 'doc-a', docType: 'schematic', state: 'parsed', title: value('Sheet A') },
      { documentId: 'doc-b', docType: 'schematic', state: 'parsed', title: value('Sheet B') },
    ]),
    devices: items([
      { deviceId: 'dev-a', designator: value('U1'), layer: value('top'), side: value('top'), documentId: 'doc-a', pins: items([{ pinId: 'p1', number: value('1'), name: value('SDA'), netName: value('SDA') }]) },
      { deviceId: 'dev-b', designator: value('U1'), layer: value('top'), side: value('top'), documentId: 'doc-b', pins: items([{ pinId: 'p1', number: value('1'), name: value('SDA'), netName: value('SDA') }]) },
    ]),
    nets: items([
      { netId: 'net-a', name: value('SDA'), members: items([{ deviceId: 'dev-a', pinId: 'p1' }]), multiDocument: false },
      { netId: 'net-b', name: value('SDA'), members: items([{ deviceId: 'dev-b', pinId: 'p1' }]), multiDocument: false },
    ]),
  });
}

export const presenceCases: ReadonlyArray<readonly [string, Presence<unknown>]> = [
  ['absent', absent<unknown>()],
  ['null', nullValue<unknown>()],
  ['value', value('')],
];
