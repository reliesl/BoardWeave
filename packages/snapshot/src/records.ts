/**
 * Record-stream parsing for EasyEDA Pro documents (M1-B).
 *
 * An export document is newline-separated records of the form
 * `{"type":…,"id":…}||{"…":…}|`: an outer envelope, `||`, and the inner data.
 * One file may hold many documents, each starting at a `DOCHEAD` line; a board
 * document (`SCH_PAGE` / `PCB`) is followed by the symbol / footprint documents
 * it refers to. Only structure observed in the fixed validation sample is
 * interpreted; everything else stays raw for the caller to ignore or report.
 */

export type Presence<T> =
  | { readonly kind: 'absent' }
  | { readonly kind: 'null' }
  | { readonly kind: 'value'; readonly value: T };

const absent = <T>(): Presence<T> => ({ kind: 'absent' });
const value = <T>(inner: T): Presence<T> => ({ kind: 'value', value: inner });

export interface ParsedRecord {
  readonly type: string;
  readonly id: string;
  /** Positional id parts, `[id]` when the export stated a plain string. */
  readonly idParts: readonly string[];
  readonly lineNo: number;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface DocSegment {
  readonly uuid: string;
  readonly docType: string;
  /** Client version that last wrote this document, e.g. `4.1.78`. */
  readonly editVersion: Presence<string>;
  /** Document version string as exported; not an ordering guarantee. */
  readonly version: Presence<string>;
  readonly records: readonly ParsedRecord[];
}

export interface ParsedStream {
  readonly segments: readonly DocSegment[];
  /** 1-based line numbers that could not be read as a record. */
  readonly badLines: readonly number[];
}

function isRecordObject(candidate: unknown): candidate is Record<string, unknown> {
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate);
}

/**
 * Some records carry their identity as a stringified array, e.g.
 * `"[\"LAYER\",1]"` or `"[\"PAD_NET\",\"e7\",\"2\",\"e33\"]"`. The parts are
 * returned as strings; callers decide what each position means.
 */
export function idParts(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) return raw.map((part) => String(part));
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed.map((part) => String(part)) : undefined;
  } catch {
    return undefined;
  }
}

/** Flattened form of an id for display and for use as a map key. */
export function normalizeId(raw: unknown): string {
  const parts = idParts(raw);
  if (parts !== undefined) return parts.join(',');
  return typeof raw === 'string' ? raw.trim() : raw === undefined || raw === null ? '' : String(raw);
}

interface DraftSegment {
  uuid: string;
  docType: string;
  editVersion: Presence<string>;
  version: Presence<string>;
  records: ParsedRecord[];
}

function presenceOfString(candidate: unknown): Presence<string> {
  return typeof candidate === 'string' ? value(candidate) : absent<string>();
}

export function parseStream(text: string): ParsedStream {
  const segments: DraftSegment[] = [];
  const badLines: number[] = [];
  let current: DraftSegment | undefined;

  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const lineNo = index + 1;
    const line = (lines[index] ?? '').trim();
    if (line === '') continue;

    const cut = line.indexOf('||');
    if (cut < 0) {
      badLines.push(lineNo);
      continue;
    }

    let envelope: unknown;
    let data: unknown;
    try {
      envelope = JSON.parse(line.slice(0, cut));
      let tail = line.slice(cut + 2);
      if (tail.endsWith('|')) tail = tail.slice(0, -1);
      data = tail.trim() === '' ? {} : JSON.parse(tail);
    } catch {
      badLines.push(lineNo);
      continue;
    }
    if (!isRecordObject(envelope) || !isRecordObject(data)) {
      badLines.push(lineNo);
      continue;
    }

    const type = typeof envelope['type'] === 'string' ? envelope['type'] : '';
    if (type === '') {
      badLines.push(lineNo);
      continue;
    }

    if (type === 'DOCHEAD') {
      current = {
        uuid: typeof data['uuid'] === 'string' ? data['uuid'] : '',
        docType: typeof data['docType'] === 'string' ? data['docType'] : '',
        editVersion: presenceOfString(data['editVersion']),
        version: presenceOfString(data['version']),
        records: [],
      };
      segments.push(current);
      continue;
    }

    if (!current) {
      // Records before any document head are kept in an explicitly unnamed
      // segment rather than dropped.
      current = { uuid: '', docType: '', editVersion: absent<string>(), version: absent<string>(), records: [] };
      segments.push(current);
    }
    current.records.push({
      type,
      id: normalizeId(envelope['id']),
      idParts: idParts(envelope['id']) ?? [normalizeId(envelope['id'])],
      lineNo,
      data,
    });
  }

  return { segments, badLines };
}
