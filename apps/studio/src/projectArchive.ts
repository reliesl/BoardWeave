/** Read the small, single-stream subset of project archives. No filesystem extraction. */
export const ARCHIVE_LIMITS = Object.freeze({
  maxArchiveBytes: 8 * 1024 * 1024,
  maxManifestBytes: 256 * 1024,
  maxStreamBytes: 32 * 1024 * 1024,
});
export type ArchiveLimits = Partial<typeof ARCHIVE_LIMITS>;
export interface ProjectSource {
  readonly archiveSha256: string;
  readonly manifestText: string;
  readonly manifestSha256: string;
  readonly streamText: string;
  readonly streamSha256: string;
}
type Stage = 'file' | 'directory' | 'expand' | 'decode' | 'digest';
export type ArchiveResult =
  | { readonly ok: true; readonly source: ProjectSource }
  | { readonly ok: false; readonly stage: Stage; readonly reason: string };

class Invalid extends Error {}
function requireEntry(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Invalid(reason);
}

interface Entry {
  kind: 'manifest' | 'stream' | 'directory';
  method: number;
  size: number;
  crc: number;
  start: number;
  end: number;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decode(bytes: Uint8Array): string {
  try { return utf8.decode(bytes); } catch { throw new Invalid('invalid-utf8'); }
}

/** No ZIP64, spanning, padding, arbitrary extras, comments or ambiguous local records. */
function directory(data: Uint8Array, limits: Required<ArchiveLimits>): Entry[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (p: number) => view.getUint16(p, true);
  const u32 = (p: number) => view.getUint32(p, true);
  const tail = data.length - 22;
  requireEntry(tail >= 0 && u32(tail) === 0x06054b50 && u16(tail + 20) === 0, 'end-record');
  const count = u16(tail + 10), central = u32(tail + 16);
  requireEntry(u32(tail + 4) === 0 && count === u16(tail + 8) && (count === 2 || count === 3), 'member-count');
  requireEntry(central + u32(tail + 12) === tail, 'directory-range');
  const entries: Entry[] = [];
  const regions: [number, number][] = [];
  let p = central;
  for (let i = 0; i < count; i++) {
    requireEntry(p + 46 <= tail && u32(p) === 0x02014b50, 'directory-header');
    const flags = u16(p + 8), method = u16(p + 10), crc = u32(p + 16);
    const packed = u32(p + 20), size = u32(p + 24), nameSize = u16(p + 28);
    const local = u32(p + 42), attr = u32(p + 38);
    requireEntry(u16(p + 6) <= 20 && (method === 0 || method === 8), 'method');
    requireEntry((flags & ~(method === 8 ? 0x80e : 0x808)) === 0, 'flags');
    requireEntry(u32(p + 30) === 0 && u16(p + 34) === 0 && p + 46 + nameSize <= tail, 'extra-fields');
    const nameBytes = data.subarray(p + 46, p + 46 + nameSize);
    requireEntry((flags & 0x800) !== 0 || nameBytes.every(b => b < 128), 'filename-encoding');
    const name = decode(nameBytes);
    const kind = name === 'IMAGE/' ? 'directory' : name === 'project2.json' ? 'manifest' : 'stream';
    if (kind === 'stream') requireEntry(/^[^./\\:\x00-\x1f\x7f\ufeff][^/\\:\x00-\x1f\x7f]*\.epru$/u.test(name), 'member-name');
    requireEntry(!entries.some(e => e.kind === kind), 'duplicate-member');
    const type = attr >>> 28;
    requireEntry((type === 0 || type === (kind === 'directory' ? 4 : 8)) && (attr & 8) === 0 &&
      (kind === 'directory' || (attr & 16) === 0), 'member-type');
    const max = kind === 'manifest' ? limits.maxManifestBytes : limits.maxStreamBytes;
    requireEntry(kind === 'directory' ? size === 0 : size > 0 && size <= max, 'declared-size');
    requireEntry(method !== 0 || packed === size, 'stored-size');

    const start = local + 30 + nameSize, end = start + packed;
    requireEntry(end <= central && u32(local) === 0x04034b50, 'local-range');
    requireEntry(u16(local + 4) === u16(p + 6) && u16(local + 6) === flags && u16(local + 8) === method &&
      u16(local + 26) === nameSize && u16(local + 28) === 0 &&
      nameBytes.every((b, j) => b === data[local + 30 + j]), 'local-header');
    const sizesMatch = (at: number) => u32(at) === crc && u32(at + 4) === packed && u32(at + 8) === size;
    let next = end;
    if (flags & 8) {
      requireEntry((u32(local + 14) === 0 && u32(local + 18) === 0 && u32(local + 22) === 0) ||
        sizesMatch(local + 14), 'descriptor-header');
      requireEntry(end + 16 <= central && u32(end) === 0x08074b50 && sizesMatch(end + 4), 'descriptor');
      next += 16;
    } else requireEntry(sizesMatch(local + 14), 'local-size');
    entries.push({ kind, method, size, crc, start, end });
    regions.push([local, next]);
    p += 46 + nameSize;
  }
  requireEntry(p === tail && entries.some(e => e.kind === 'manifest') && entries.some(e => e.kind === 'stream'), 'missing-member');
  let cursor = 0;
  for (const [begin, finish] of regions.sort((a, b) => a[0] - b[0])) {
    requireEntry(begin === cursor, 'overlap-or-gap');
    cursor = finish;
  }
  requireEntry(cursor === central, 'trailing-data');
  return entries;
}

const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

/** Feed bounded slices under backpressure; never inflate an entire untrusted member first. */
async function expand(data: Uint8Array<ArrayBuffer>, entry: Entry): Promise<Uint8Array<ArrayBuffer>> {
  const packed = data.subarray(entry.start, entry.end);
  let plain = packed;
  if (entry.method === 8) {
    requireEntry(typeof DecompressionStream !== 'undefined', 'deflate-unavailable');
    const stream = new DecompressionStream('deflate-raw');
    let offset = 0;
    const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        if (offset >= packed.length) return controller.close();
        controller.enqueue(packed.subarray(offset, offset + 1024));
        offset += 1024;
      },
    });
    const reader = source.pipeThrough(stream).getReader();
    plain = new Uint8Array(entry.size);
    let written = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (written + chunk.value.length > plain.length) {
        await reader.cancel();
        throw new Invalid('output-limit');
      }
      plain.set(chunk.value, written);
      written += chunk.value.length;
    }
    requireEntry(written === entry.size, 'output-size');
  }
  let crc = 0xffffffff;
  for (const b of plain) crc = (crc >>> 8) ^ table[(crc ^ b) & 255]!;
  requireEntry(((~crc) >>> 0) === entry.crc, 'crc');
  requireEntry(!(plain[0] === 0x50 && plain[1] === 0x4b), 'nested-archive');
  return plain;
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export async function readProjectArchive(file: Blob, limits: ArchiveLimits = {}): Promise<ArchiveResult> {
  let stage: Stage = 'file';
  try {
    const caps = { ...ARCHIVE_LIMITS, ...limits };
    for (const key of Object.keys(ARCHIVE_LIMITS) as (keyof ArchiveLimits)[]) {
      requireEntry(Number.isSafeInteger(caps[key]) && caps[key] > 0 && caps[key] <= ARCHIVE_LIMITS[key], 'invalid-limit');
    }
    requireEntry(file.size > 0 && file.size <= caps.maxArchiveBytes, 'file-size');
    const data = new Uint8Array(await file.arrayBuffer());
    requireEntry(data.length === file.size && data.length <= caps.maxArchiveBytes, 'read-size');
    stage = 'directory';
    const members = directory(data, caps);
    let manifestText = '', streamText = '';
    for (const entry of members) {
      stage = 'expand';
      const plain = await expand(data, entry);
      stage = 'decode';
      const text = decode(plain);
      if (entry.kind === 'manifest') manifestText = text;
      if (entry.kind === 'stream') streamText = text;
    }
    let manifest: unknown;
    try { manifest = JSON.parse(manifestText); } catch { throw new Invalid('manifest'); }
    requireEntry(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'manifest');
    requireEntry(streamText.trim(), 'empty-stream');
    stage = 'digest';
    const encoder = new TextEncoder();
    return { ok: true, source: Object.freeze({
      manifestText, streamText, archiveSha256: await digest(data),
      manifestSha256: await digest(encoder.encode(manifestText)), streamSha256: await digest(encoder.encode(streamText)),
    }) };
  } catch (error) {
    return { ok: false, stage, reason: error instanceof Invalid ? error.message : `${stage}-failed` };
  }
}
