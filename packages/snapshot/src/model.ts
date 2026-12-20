/**
 * BoardWeave snapshot contract (M1-A).
 *
 * A snapshot is a read-only record of what one EDA export actually contained:
 * which documents parsed, which objects they carried, and what stayed unknown.
 * It never represents EDA truth that was not present in the export, and it
 * never collapses "absent", "null", "zero", "empty string" or "empty list"
 * into a single falsy value.
 */

export const SNAPSHOT_FORMAT_VERSION = 1;

export type SnapshotRevision = string;

/** Ordering of a snapshot relative to the currently accepted design revision. */
export const FRESHNESS_STATES = ['current', 'candidate', 'stale', 'undetermined'] as const;
export type FreshnessState = (typeof FRESHNESS_STATES)[number];

/** How much of the exported project the snapshot actually accounts for. */
export const COVERAGE_STATES = ['complete', 'partial', 'failed'] as const;
export type CoverageState = (typeof COVERAGE_STATES)[number];

export const DOCUMENT_STATES = ['parsed', 'failed', 'unsupported'] as const;
export type DocumentState = (typeof DOCUMENT_STATES)[number];

export const DOCUMENT_TYPES = ['schematic', 'pcb', 'unknown'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const COVERAGE_REASONS = [
  'truncated',
  'bad-version',
  'empty',
  'unsupported',
  'hash-mismatch',
  'parse-error',
] as const;
export type CoverageReasonCode = (typeof COVERAGE_REASONS)[number];

export const BOARD_SIDES = ['top', 'bottom', 'unknown'] as const;
export type BoardSide = (typeof BOARD_SIDES)[number];

/**
 * Distinguishes a value that was absent from the source, a value the source
 * stated as null, and a value the source actually held. Never use `undefined`
 * inside snapshot data: absence has its own tag.
 */
export type Presence<T> =
  | { readonly kind: 'absent' }
  | { readonly kind: 'null' }
  | { readonly kind: 'value'; readonly value: T };

export const absent = <T>(): Presence<T> => ({ kind: 'absent' });
export const nullValue = <T>(): Presence<T> => ({ kind: 'null' });
export const value = <T>(inner: T): Presence<T> => ({ kind: 'value', value: inner });

/** A collection the export either did not carry at all, or carried (possibly empty). */
export type Collection<T> =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly items: readonly T[] };

export const absentItems = <T>(): Collection<T> => ({ kind: 'absent' });
export const items = <T>(list: readonly T[]): Collection<T> => ({ kind: 'present', items: list });

/**
 * Provenance of one source file. Only an irreversible digest and the base file
 * name are retained; directories and absolute paths are never stored.
 */
export interface SourceDigest {
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface SourceOrigin {
  /** Client version reported by the export, e.g. "2.2.x"; empty when unreported. */
  readonly exporterVersion: Presence<string>;
  /** ISO 8601 UTC export instant, or null when unknown. Capture time remains required. */
  readonly exportedAt: string | null;
  readonly files: Collection<SourceDigest>;
}

export interface DocumentCoverage {
  readonly documentId: string;
  readonly docType: DocumentType;
  readonly state: DocumentState;
  /** Title as exported; never used as identity. */
  readonly title: Presence<string>;
}

export interface CoverageNote {
  readonly documentId: string;
  readonly code: CoverageReasonCode;
  /** Free-form detail; absent when the parser produced none. */
  readonly detail: Presence<string>;
}

export interface Coverage {
  readonly state: CoverageState;
  /** Documents whose objects are present in this snapshot. */
  readonly covered: Collection<string>;
  /** Documents known to exist in the export but not represented here. */
  readonly uncovered: Collection<string>;
  readonly notes: Collection<CoverageNote>;
}

/**
 * One pin of one device. `pinId` is unique within its device and is the only
 * identity that participates; numbers and names are display data only.
 */
export interface SnapshotPin {
  readonly pinId: string;
  readonly number: Presence<string>;
  readonly name: Presence<string>;
  readonly netName: Presence<string>;
}

export interface SnapshotDevice {
  readonly deviceId: string;
  readonly designator: Presence<string>;
  readonly layer: Presence<string>;
  readonly side: Presence<BoardSide>;
  /** Document the device was read from; must be covered by this snapshot. */
  readonly documentId: string;
  readonly pins: Collection<SnapshotPin>;
}

export interface NetMember {
  readonly deviceId: string;
  readonly pinId: string;
}

export interface SnapshotNet {
  readonly netId: string;
  /** Net name is display data; same names on different boards never merge. */
  readonly name: Presence<string>;
  readonly members: Collection<NetMember>;
  /** True when the export stated this net spans more than one document. */
  readonly multiDocument: boolean;
}

export interface BoardSnapshot {
  readonly formatVersion: typeof SNAPSHOT_FORMAT_VERSION;
  readonly snapshotRevision: SnapshotRevision;
  readonly capturedAt: string;
  readonly capturedVia: 'eda-export';
  readonly projectId: string;
  readonly boardDesignId: string;
  readonly boardInstanceId: string;
  readonly freshness: FreshnessState;
  readonly origin: SourceOrigin;
  readonly coverage: Coverage;
  readonly documents: Collection<DocumentCoverage>;
  readonly devices: Collection<SnapshotDevice>;
  readonly nets: Collection<SnapshotNet>;
}
