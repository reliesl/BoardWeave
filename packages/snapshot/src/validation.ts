/**
 * Runtime validation for snapshot data (M1-A). Strict like the domain core:
 * accessors, sparse arrays, extra keys, non-finite numbers and foreign
 * prototypes are rejected instead of being coerced.
 */
import {
  COVERAGE_REASONS,
  COVERAGE_STATES,
  DOCUMENT_STATES,
  DOCUMENT_TYPES,
  BOARD_SIDES,
  FRESHNESS_STATES,
  SNAPSHOT_FORMAT_VERSION,
  type BoardSnapshot,
} from './model.ts';

export class SnapshotError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'SnapshotError'; this.code = code; }
}

function fail(code: string, path: string): never {
  throw new SnapshotError(code, path);
}

function require_(ok: unknown, path: string): asserts ok {
  if (!ok) fail('INVALID_SNAPSHOT', path);
}

type Check = (value: unknown, path: string) => void;

const text: Check = (v, p) => require_(typeof v === 'string', p);
const id: Check = (v, p) => require_(typeof v === 'string' && v.trim().length > 0, p);
const nonNegativeInteger: Check = (v, p) => require_(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0, p);
const isoDate: Check = (v, p) => {
  require_(typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(v), p);
  require_(Number.isFinite(Date.parse(v)), `${p}: unparsable instant`);
};
const sha256: Check = (v, p) => require_(typeof v === 'string' && /^[0-9a-f]{64}$/.test(v), p);
const choice = (...values: readonly string[]): Check => (v, p) => require_(typeof v === 'string' && values.includes(v), p);

function dataValue(value: object, key: string, path: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  require_(descriptor !== undefined && Object.hasOwn(descriptor, 'value') && descriptor.enumerable, path);
  return (descriptor as PropertyDescriptor & { value: unknown }).value;
}

const array = (check: Check): Check => (v, p) => {
  require_(Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype, p);
  require_(Reflect.ownKeys(v).length === v.length + 1, `${p}: dense array without extra fields required`);
  for (let i = 0; i < v.length; i++) check(dataValue(v, String(i), `${p}[${i}]`), `${p}[${i}]`);
};

const object = (fields: Record<string, Check>): Check => (v, p) => {
  require_(v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype, p);
  const record = v as Record<string, unknown>;
  const keys = Object.keys(fields);
  require_(Reflect.ownKeys(record).length === keys.length && keys.every(k => Object.hasOwn(record, k)), `${p}: fields`);
  for (const key of keys) {
    const field = fields[key];
    if (field === undefined) fail('INVALID_SNAPSHOT', `${p}.${key}`);
    field(dataValue(record, key, `${p}.${key}`), `${p}.${key}`);
  }
};

const exactly = (expected: string): Check => (v, p) => require_(v === expected, p);

/** `{ kind: 'absent' } | { kind: 'null' } | { kind: 'value', value: T }` */
const presence = (check: Check): Check => (v, p) => {
  require_(v !== null && typeof v === 'object' && !Array.isArray(v), p);
  const kind = dataValue(v, 'kind', `${p}.kind`);
  if (kind === 'absent' || kind === 'null') { object({ kind: exactly(kind) })(v, p); return; }
  object({ kind: exactly('value'), value: check })(v, p);
};

/** `{ kind: 'absent' } | { kind: 'present', items: T[] }` */
const collection = (check: Check): Check => (v, p) => {
  require_(v !== null && typeof v === 'object' && !Array.isArray(v), p);
  const kind = dataValue(v, 'kind', `${p}.kind`);
  if (kind === 'absent') { object({ kind: exactly('absent') })(v, p); return; }
  object({ kind: exactly('present'), items: array(check) })(v, p);
};

/** Rejects duplicate identities within one collection while preserving order. */
function uniqueBy<T>(items: readonly T[], key: (item: T) => string, path: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const k = key(item);
    require_(!seen.has(k), `${path}: duplicate ${k}`);
    seen.add(k);
  }
}

const digest = object({ fileName: id, byteLength: nonNegativeInteger, sha256 });
const origin = object({
  exporterVersion: presence(text),
  exportedAt: (v, p) => { if (v !== null) isoDate(v, p); },
  files: collection(digest),
});

const coverageNote = object({
  documentId: id,
  code: choice(...COVERAGE_REASONS),
  detail: presence(text),
});

const coverage = object({
  state: choice(...COVERAGE_STATES),
  covered: collection(id),
  uncovered: collection(id),
  notes: collection(coverageNote),
});

const documentCoverage = object({
  documentId: id,
  docType: choice(...DOCUMENT_TYPES),
  state: choice(...DOCUMENT_STATES),
  title: presence(text),
});

const pin = object({
  pinId: id,
  number: presence(text),
  name: presence(text),
  netName: presence(text),
});

const device = object({
  deviceId: id,
  designator: presence(text),
  layer: presence(text),
  side: presence(choice(...BOARD_SIDES)),
  documentId: id,
  pins: collection(pin),
});

const netMember = object({ deviceId: id, pinId: id });

const net = object({
  netId: id,
  name: presence(text),
  members: collection(netMember),
  multiDocument: (v, p) => require_(typeof v === 'boolean', p),
});

const snapshot: Check = (v, p) => {
  const check = object({
    formatVersion: (value, path) => require_(value === SNAPSHOT_FORMAT_VERSION, path),
    snapshotRevision: id,
    capturedAt: isoDate,
    capturedVia: choice('eda-export'),
    projectId: id,
    boardDesignId: id,
    boardInstanceId: id,
    freshness: choice(...FRESHNESS_STATES),
    origin,
    coverage,
    documents: collection(documentCoverage),
    devices: collection(device),
    nets: collection(net),
  });
  check(v, p);

  const board = v as unknown as BoardSnapshot;
  // Covered documents must be listed exactly once, and devices may not claim a
  // document this snapshot does not cover.
  const listed = new Set<string>();
  for (const doc of board.documents.kind === 'present' ? board.documents.items : []) {
    require_(!listed.has(doc.documentId), `${p}: duplicate document ${doc.documentId}`);
    listed.add(doc.documentId);
  }
  const covered = new Set<string>();
  for (const docId of board.coverage.covered.kind === 'present' ? board.coverage.covered.items : []) {
    require_(!covered.has(docId), `${p}: duplicate covered document ${docId}`);
    covered.add(docId);
  }
  for (const docId of board.coverage.uncovered.kind === 'present' ? board.coverage.uncovered.items : []) {
    require_(!covered.has(docId), `${p}: document ${docId} both covered and uncovered`);
  }
  // A covered document is explained by a document entry; an uncovered one must
  // right now be visible somewhere (document entry or explicit uncovered list).
  for (const docId of covered) require_(listed.has(docId), `${p}: covered document ${docId} has no document entry`);
  for (const note of board.coverage.notes.kind === 'present' ? board.coverage.notes.items : []) {
    require_(listed.has(note.documentId), `${p}: note for unknown document ${note.documentId}`);
  }
  const devices = board.devices.kind === 'present' ? board.devices.items : [];
  for (const dev of devices) {
    require_(covered.has(dev.documentId), `${p}: device ${dev.deviceId} cites uncovered document ${dev.documentId}`);
    if (dev.pins.kind === 'present') uniqueBy(dev.pins.items, item => item.pinId, `${p}: device ${dev.deviceId}`);
  }
  uniqueBy(devices, item => item.deviceId, p);
  const nets = board.nets.kind === 'present' ? board.nets.items : [];
  uniqueBy(nets, item => item.netId, p);
};

export function validateBoardSnapshot(value: unknown): asserts value is BoardSnapshot {
  snapshot(value, 'snapshot');
}

/** Deep clone of already-validated snapshot data; callers own their inputs. */
export function cloneBoardSnapshot(snapshotValue: BoardSnapshot): BoardSnapshot {
  validateBoardSnapshot(snapshotValue);
  return structuredClone(snapshotValue) as BoardSnapshot;
}
