/** Explicit board scopes over a verified, bounded project stream. No ZIP or UI dependencies. */
import { convertExport, type ConversionDiagnostics, type UnavailableDocument } from './convert.ts';
import { guardSelection, indexBoardSnapshot, toDomainSnapshot, type SnapshotIndex } from './domain.ts';
import { items, value, type BoardSnapshot, type CoverageNote } from './model.ts';
import { idParts, normalizeId } from './records.ts';
import { sha256Hex, utf8ByteLength } from './sha256.ts';

type Primary = 'PCB' | 'SCH_PAGE';
type Fields = Record<string, unknown>;
export interface ExpectedDocument {
  readonly id: string;
  readonly kind: Primary;
  /** Board for PCB, schematic for SCH_PAGE. Must be independently known. */
  readonly parent: string;
}
export interface ScopeSource {
  readonly archiveSha256: string;
  readonly manifestText: string;
  readonly manifestSha256: string;
  readonly streamText: string;
  readonly streamSha256: string;
  readonly expectedDocuments?: readonly ExpectedDocument[];
}
export interface SegmentRef {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly parent: string | null;
  /** Half-open UTF-8 byte range in the original project stream. */
  readonly start: number;
  readonly end: number;
  readonly sha256: string;
}
export interface ScopeDocument extends ExpectedDocument {
  readonly title: string;
  readonly available: boolean;
  readonly dependencies: readonly string[];
  readonly unresolved: readonly string[];
}
export interface BoardCandidate {
  readonly boardRef: string;
  readonly title: string;
  readonly documents: readonly ScopeDocument[];
}
export interface BoardScopeIndex {
  readonly projectId: string;
  readonly boards: readonly BoardCandidate[];
  readonly segments: readonly SegmentRef[];
  readonly excluded: readonly { id: string; reason: string }[];
  readonly diagnostics: readonly string[];
  readonly digests: Pick<ScopeSource, 'archiveSha256' | 'manifestSha256' | 'streamSha256'>;
}
export interface BoardChoice { readonly boardRef: string; readonly instanceId: string }
export interface IntakeSession { readonly generation: string; readonly capturedAt: string }
export interface RenderDocument {
  readonly documentId: string;
  readonly text: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly segments: readonly SegmentRef[];
}
// This intake does not have independent evidence of the export instant.
export type ScopedSnapshot = BoardSnapshot & { readonly origin: { readonly exportedAt: null } };
export interface ScopedBoard extends BoardChoice {
  readonly snapshot: ScopedSnapshot;
  readonly index: SnapshotIndex;
  readonly domain: ReturnType<typeof toDomainSnapshot>;
  readonly documents: readonly RenderDocument[];
  readonly diagnostics: ConversionDiagnostics;
  readonly provenance: BoardScopeIndex['digests'] & { readonly snapshotSha256: string };
}
export class ScopeError extends Error {
  readonly reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; }
}
function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new ScopeError(reason);
}
const caps = { maxSegments: 2048, maxRecords: 120000, maxProjectionBytes: 64 * 1024 * 1024 };
export type ScopeLimits = Partial<typeof caps>;
const isObject = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const isRef = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const supported = (s: unknown) => typeof s === 'string' && /^4\.1(?:\.\d+)?$/.test(s);
const primary = (s: string): s is Primary => s === 'PCB' || s === 'SCH_PAGE';
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** JSON.parse silently replaces duplicate keys. Check object scopes before using any identity. */
function fields(text: string): Fields {
  let result: unknown;
  try { result = JSON.parse(text); } catch { throw new ScopeError('bad-record'); }
  check(isObject(result), 'bad-record');
  const keys: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    const part = token[0];
    if (part === '{') keys.push(new Set());
    else if (part === '}') keys.pop();
    else if (part.endsWith(':')) {
      const key = JSON.parse(part.slice(0, -1)) as string;
      const current = keys.at(-1)!;
      check(!current.has(key), 'duplicate-field');
      current.add(key);
    }
  }
  return result;
}

interface Segment {
  id: string;
  kind: string;
  head: Fields;
  meta?: Fields;
  start: number;
  end: number;
  deleted: boolean;
  refs: Map<string, string>;
  pins: number;
  symbols: string[];
}
interface Internal {
  bytes: Uint8Array;
  refs: Map<string, SegmentRef>;
  limits: typeof caps;
  pinCounts: Map<string, number>;
}
// Only a genuine returned index selects from these bytes. No file-name keyed cache.
const sources = new WeakMap<BoardScopeIndex, Internal>();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const dependencyKinds = new Map([['Symbol', 'SYMBOL'], ['Footprint', 'FOOTPRINT'], ['Device', 'DEVICE']]);
function reference(segment: Segment, key: string, target: unknown) {
  const kind = dependencyKinds.get(key);
  if (!kind || target === '' || target == null) return;
  check(isRef(target), 'invalid-dependency');
  check(!segment.refs.has(target) || segment.refs.get(target) === kind, 'dependency-conflict');
  segment.refs.set(target, kind);
  if (kind === 'SYMBOL') segment.symbols.push(target);
}
function removed(record: Fields) {
  for (const key of ['deleted', 'isDeleted', 'delete', 'isDelete']) {
    const flag = record[key];
    if (flag === true || flag === 1) return true;
    check(flag === undefined || flag === false || flag === 0, 'ambiguous-deletion');
  }
  return false;
}

function scan(bytes: Uint8Array, limits: typeof caps): Map<string, Segment> {
  const segments = new Map<string, Segment>();
  let current: Segment | undefined, count = 0;
  const ids = new Set<string>(), attrs = new Set<string>(), pads = new Map<string, Set<string>>();
  for (let start = 0, end = 0; start < bytes.length; start = end) {
    const newline = bytes.indexOf(10, start);
    end = newline === -1 ? bytes.length : newline + 1;
    check(end - start <= 1024 * 1024 && ++count <= limits.maxRecords, 'record-limit');
    const line = decoder.decode(bytes.subarray(start, end)).trim();
    if (!line) continue;
    const cut = line.indexOf('||');
    // Like the single-document reader, accept the final complete JSON record at EOF.
    const terminated = line.endsWith('|');
    check(cut > 0 && (terminated || end === bytes.length), 'bad-record');
    const envelope = fields(line.slice(0, cut));
    const data = fields(line.slice(cut + 2, terminated ? -1 : undefined));
    const type = envelope.type;
    check(typeof type === 'string' && type.trim(), 'bad-record');
    check(!['DELETE', 'REMOVE', 'TOMBSTONE', 'HISTORY'].includes(type) && !envelope.action &&
      !envelope.history && !data.isHistory && !data.historical, 'unsupported-history');
    const deleted = removed(envelope) || removed(data);
    if (type === 'DOCHEAD') {
      if (current) current.end = start;
      const id = data.uuid, kind = data.docType;
      check(isRef(id) && isRef(kind), 'invalid-document');
      check(!segments.has(id), 'duplicate-document');
      check(segments.size < limits.maxSegments, 'segment-limit');
      current = { id, kind, head: data, start, end: bytes.length, deleted, refs: new Map(), pins: 0, symbols: [] };
      segments.set(id, current);
      ids.clear(); attrs.clear(); pads.clear();
      continue;
    }
    check(current, 'missing-header');
    if (type === 'META') {
      check(!current.meta, 'duplicate-metadata');
      current.meta = data;
      current.deleted ||= deleted;
      if (current.kind === 'DEVICE' && isObject(data.attributes)) {
        for (const key of ['Symbol', 'Footprint']) reference(current, key, data.attributes[key]);
      }
    } else check(!deleted, 'unsupported-history');
    if (envelope.id !== undefined) {
      const id = normalizeId(envelope.id);
      check(id.length > 0 && !ids.has(id), 'duplicate-record');
      ids.add(id);
    }
    if (type === 'COMPONENT' || type === 'PIN') check(isRef(envelope.id), 'invalid-object-id');
    // PART keys can be authored part names (including punctuation), not document UUIDs.
    if (type === 'PART') check(typeof envelope.id === 'string' && envelope.id.length <= 512 &&
      envelope.id === normalizeId(envelope.id) && !idParts(envelope.id), 'invalid-part-id');
    if (type === 'PIN') current.pins++;
    if (type === 'PAD_NET' && current.kind === 'PCB') {
      const parts = idParts(envelope.id);
      check(parts?.length === 4 && parts[0] === 'PAD_NET' && parts[1] && parts[3], 'invalid-pad');
      const set = pads.get(parts[1]) ?? new Set<string>();
      check(!set.has(parts[3]), 'duplicate-pad');
      check(set.size < 4096, 'pin-limit');
      set.add(parts[3]); pads.set(parts[1], set);
      check(typeof data.padNet !== 'string' || !data.padNet || data.padNet.trim(), 'invalid-net');
    }
    if (type === 'ATTR' && typeof data.key === 'string' &&
      (dependencyKinds.has(data.key) || ['Designator', 'Pin Name', 'Pin Number'].includes(data.key))) {
      const pair = JSON.stringify([data.parentId, data.key]);
      check(!attrs.has(pair), 'duplicate-attribute');
      attrs.add(pair);
      if (primary(current.kind)) reference(current, data.key, data.value);
    }
  }
  return segments;
}

function parentOf(s: Segment): string | null {
  if (s.deleted || !['SCH', 'SCH_PAGE', 'PCB', 'BOARD'].includes(s.kind)) return null;
  const key = s.kind === 'SCH_PAGE' ? 'schematic' : 'board';
  const parent = s.kind === 'BOARD' ? null : s.meta?.[key];
  check(s.meta && (s.kind === 'BOARD' || isRef(parent)), 'missing-parent');
  for (const part of [s.head, s.meta]) {
    for (const k of ['parent', 'board', 'schematic']) {
      if (part[k] == null || part[k] === '') continue;
      check((k === key || k === 'parent') && part[k] === parent, 'parent-conflict');
    }
  }
  return parent as string | null;
}

function dependencies(root: Segment, live: Map<string, Segment>) {
  const pending = new Map(root.refs), found: string[] = [], unresolved: string[] = [];
  for (const [id, kind] of pending) {
    const target = live.get(id);
    if (!target) { unresolved.push(id); continue; }
    check(target.kind === kind, 'dependency-conflict');
    found.push(id);
    for (const [ref, type] of target.refs) {
      check(!pending.has(ref) || pending.get(ref) === type, 'dependency-conflict');
      pending.set(ref, type);
    }
  }
  return { dependencies: Object.freeze(found.sort()), unresolved: Object.freeze(unresolved.sort()) };
}

export function indexBoardScopes(source: ScopeSource, limits: ScopeLimits = {}): BoardScopeIndex {
  const budget = { ...caps, ...limits };
  for (const k of Object.keys(caps) as (keyof ScopeLimits)[]) {
    check(Number.isSafeInteger(budget[k]) && budget[k] > 0 && budget[k] <= caps[k], 'invalid-limit');
  }
  const { manifestText, streamText, archiveSha256, manifestSha256, streamSha256 } = source;
  // Direct callers supply strings. TextEncoder would silently replace isolated surrogates.
  for (const text of [manifestText, streamText]) {
    check(typeof text === 'string' && !/[\ud800-\udfff]/u.test(text), 'invalid-text');
  }
  check(utf8ByteLength(manifestText) <= 256 * 1024 && utf8ByteLength(streamText) <= 32 * 1024 * 1024, 'source-limit');
  check(/^[a-f0-9]{64}$/.test(archiveSha256) && sha256Hex(manifestText) === manifestSha256 &&
    sha256Hex(streamText) === streamSha256, 'source-digest');
  const manifest = fields(manifestText);
  check(supported(manifest.editorVersion), 'unsupported-version');
  const bytes = new TextEncoder().encode(streamText);
  const all = scan(bytes, budget), live = new Map<string, Segment>(), refs = new Map<string, SegmentRef>();
  const excluded: { id: string; reason: string }[] = [], pinCounts = new Map<string, number>();
  const documents = new Map<string, ScopeDocument[]>();
  const diagnostics = ['inventory-not-proven'];
  for (const s of [...all.values()].sort(byId)) {
    const title = typeof s.meta?.title === 'string' ? s.meta.title : '';
    const { id, kind, start, end } = s;
    refs.set(id, Object.freeze({ id, kind, title, parent: parentOf(s), start, end,
      sha256: sha256Hex(decoder.decode(bytes.subarray(start, end))) }));
    if (s.deleted) { excluded.push({ id, reason: 'deleted' }); continue; }
    if (primary(kind)) check(supported(s.head.editVersion), 'unsupported-version');
    if (kind === 'BOARD') documents.set(id, []);
    if (!['SCH', 'BOARD', 'SYMBOL', 'DEVICE', 'FOOTPRINT'].includes(kind) && !primary(kind)) {
      excluded.push({ id, reason: 'outside-scope' });
    }
    live.set(id, s);
  }
  check(documents.size, 'no-boards');
  const owner = (kind: Primary, parent: string): ScopeDocument[] => {
    if (kind === 'SCH_PAGE') check(live.get(parent)?.kind === 'SCH', 'missing-schematic');
    const board = kind === 'PCB' ? parent : refs.get(parent)?.parent;
    const list = board && documents.get(board);
    check(list, 'missing-board');
    return list;
  };
  for (const s of live.values()) {
    const ref = refs.get(s.id)!;
    if (s.kind === 'SCH') check(documents.has(ref.parent!), 'missing-board');
    if (!primary(s.kind)) continue;
    const closure = dependencies(s, live);
    if (closure.unresolved.length) diagnostics.push(`missing-dependency:${s.id}`);
    pinCounts.set(s.id, s.symbols.reduce((total, id) => total + (live.get(id)?.pins ?? 0), 0));
    owner(s.kind, ref.parent!).push(Object.freeze({ id: s.id, kind: s.kind, title: ref.title,
      parent: ref.parent!, available: true, ...closure }));
  }
  const expected = new Set<string>();
  const { expectedDocuments = [] } = source;
  check(Array.isArray(expectedDocuments), 'invalid-expectation');
  for (const e of expectedDocuments) {
    check(e && isRef(e.id) && primary(e.kind) && isRef(e.parent) && !expected.has(e.id), 'invalid-expectation');
    expected.add(e.id);
    check(expected.size <= budget.maxSegments, 'segment-limit');
    const seen = refs.get(e.id);
    if (seen) {
      check(live.has(e.id) && seen.kind === e.kind && seen.parent === e.parent, 'expected-conflict');
    } else {
      diagnostics.push(`missing-document:${e.id}`);
      owner(e.kind, e.parent).push(Object.freeze({ id: e.id, kind: e.kind, parent: e.parent,
        title: '', available: false, dependencies: Object.freeze([]), unresolved: Object.freeze([]) }));
    }
  }
  const boards = [...documents].map(([boardRef, docs]) => Object.freeze({
    boardRef, title: refs.get(boardRef)!.title, documents: Object.freeze(docs.sort(byId)),
  }));
  const index = Object.freeze({ projectId: `archive:${archiveSha256}`, boards: Object.freeze(boards),
    segments: Object.freeze([...refs.values()]), excluded: Object.freeze(excluded), diagnostics: Object.freeze(diagnostics),
    digests: Object.freeze({ archiveSha256, manifestSha256, streamSha256 }) });
  sources.set(index, { bytes, refs, limits: budget, pinCounts });
  return index;
}

/** A choice is explicit even for a one-board archive. Invalid requests return no partial batch. */
export function buildScopedSnapshots(index: BoardScopeIndex, choices: readonly BoardChoice[], session: IntakeSession): ScopedBoard[] {
  const store = sources.get(index);
  check(store, 'invalid-index');
  check(isRef(session.generation) && Number.isFinite(Date.parse(session.capturedAt)) &&
    new Date(session.capturedAt).toISOString() === session.capturedAt, 'invalid-session');
  check(choices.length > 0 && choices.length <= 16, 'selection-count');
  const instances = new Set<string>();
  let remaining = store.limits.maxProjectionBytes, pins = 100000;
  return choices.map(({ boardRef, instanceId }) => {
    check(isRef(instanceId) && !instances.has(instanceId), 'invalid-instance');
    instances.add(instanceId);
    const board = index.boards.find(b => b.boardRef === boardRef);
    check(board, 'unknown-board');
    const documents: RenderDocument[] = [], unavailable: UnavailableDocument[] = [];
    const notes: CoverageNote[] = [];
    for (const doc of board.documents) {
      const documentId = doc.id;
      if (!doc.available) {
        unavailable.push({ documentId, docType: doc.kind === 'PCB' ? 'pcb' : 'schematic' });
        continue;
      }
      const segments = [doc.id, ...doc.dependencies].map(id => store.refs.get(id)!);
      remaining -= segments.reduce((sum, s) => sum + s.end - s.start + 1, 0);
      pins -= store.pinCounts.get(documentId) ?? 0;
      check(remaining >= 0 && pins >= 0, 'projection-limit');
      const text = segments.map(s => decoder.decode(store.bytes.subarray(s.start, s.end))).join('\n');
      const sha256 = sha256Hex(text);
      const fileName = `${session.generation}-${instanceId}-${sha256}.${doc.kind === 'PCB' ? 'epcb2' : 'esch2'}`;
      documents.push({ documentId, text, fileName, byteLength: utf8ByteLength(text), sha256, segments });
      notes.push({ documentId, code: 'unsupported', detail: value(doc.unresolved.length ?
        'unresolved shared definition; project inventory unverified' : 'project inventory unverified') });
    }
    check(documents.length, 'no-available-documents');
    const converted = convertExport({ projectId: index.projectId, boardDesignId: boardRef, boardInstanceId: instanceId,
      snapshotRevision: `${session.generation}:${boardRef}:${instanceId}`, capturedAt: session.capturedAt, documents, unavailable });
    const { coverage } = converted.snapshot;
    check(coverage.covered.kind === 'present' && coverage.covered.items.length === documents.length, 'conversion-failed');
    const snapshot: ScopedSnapshot = {
      ...converted.snapshot,
      origin: { ...converted.snapshot.origin, exportedAt: null },
      coverage: { ...coverage, state: 'partial',
        notes: items([...(coverage.notes.kind === 'present' ? coverage.notes.items : []), ...notes]) },
    };
    const snapshotSha256 = sha256Hex(JSON.stringify(snapshot));
    return { boardRef, instanceId, snapshot, index: indexBoardSnapshot(snapshot), domain: toDomainSnapshot(snapshot),
      documents, diagnostics: converted.diagnostics, provenance: { ...index.digests, snapshotSha256 } };
  });
}

/** Intake identity check, not a claim that a viewer actually highlighted anything. */
export function resolveScopedDevice(board: ScopedBoard, request: {
  readonly snapshotRevision: string; readonly documentId: string; readonly designator: string;
}) {
  const wanted = request.designator.trim().toUpperCase();
  if (request.snapshotRevision === board.snapshot.snapshotRevision && wanted &&
    board.index.designatorsIn(request.documentId).filter(name => name.trim().toUpperCase() === wanted).length > 1) {
    return { status: 'refused', reason: 'ambiguous-designator' } as const;
  }
  return guardSelection(board.index, request, board.snapshot.snapshotRevision);
}
