import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Zip, ZipDeflate, zipSync } from 'fflate';
import { readProjectArchive } from '../src/projectArchive.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const files = { 'project2.json': bytes('{"title":"Test"}'), 'board.epru': bytes('αΩ\r\n') };
const blob = (data: Uint8Array) => new Blob([Uint8Array.from(data)]);
const sample = () => zipSync(files, { level: 0 });
const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
const directory = (data: Uint8Array) => view(data).getUint32(data.length - 6, true);

async function rejected(data: Uint8Array, reason?: string) {
  const result = await readProjectArchive(blob(data));
  assert.equal(result.ok, false);
  if (reason) assert.equal(result.reason, reason);
}

for (const level of [0, 6] as const) {
  test(`preserve exact UTF-8 bytes and provenance, compression level ${level}`, async () => {
    const data = zipSync({ 'IMAGE/': new Uint8Array(), ...files }, { level });
    const result = await readProjectArchive(blob(data), {
      maxArchiveBytes: data.length, maxManifestBytes: files['project2.json'].length,
      maxStreamBytes: files['board.epru'].length,
    });
    assert.equal(result.ok, true);
    assert.equal(result.source.streamText, 'αΩ\r\n');
    assert.equal(result.source.archiveSha256, digest(data));
    assert.equal(result.source.manifestSha256, digest(files['project2.json']));
    assert.equal(result.source.streamSha256, digest(files['board.epru']));
  });
}

test('preflight refuses oversize before reading; limits cannot be increased', async () => {
  let reads = 0;
  class Probe extends Blob {
    override async arrayBuffer() { reads++; return super.arrayBuffer(); }
  }
  const file = new Probe(['1234']);
  for (const maxArchiveBytes of [1, 0, Infinity, NaN, 8 * 1024 * 1024 + 1]) {
    assert.equal((await readProjectArchive(file, { maxArchiveBytes })).ok, false);
  }
  assert.equal(reads, 0);
  for (const limit of [{ maxManifestBytes: 1 }, { maxStreamBytes: 1 }]) {
    assert.equal((await readProjectArchive(blob(sample()), limit)).ok, false);
  }
});

test('reject ambiguous names, traversal, nested content and unexpected members', async () => {
  for (const name of ['../x.epru', 'd/x.epru', 'C:x.epru', 'd\\x.epru', 'x.zip', '.epru']) {
    await rejected(zipSync({ 'project2.json': files['project2.json'], [name]: bytes('x') }));
  }
  for (const extra of ['second.epru', 'IMAGE/', 'other.bin']) {
    await rejected(zipSync({ ...files, [extra]: bytes('x') }));
  }
  await rejected(zipSync({ ...files, 'board.epru': sample() }));
  await rejected(zipSync({ 'board.epru': bytes('x') }));
  await rejected(zipSync({ ...files, 'IMAGE/': new Uint8Array(), 'more/': new Uint8Array() }));
});

test('reject torn, encrypted, non-regular, overlapping, and inconsistent directory entries', async () => {
  await rejected(sample().slice(0, -1));
  for (const mutate of [
    (v: DataView, c: number) => { v.setUint16(6, 1, true); v.setUint16(c + 8, 1, true); },
    (v: DataView, c: number) => v.setUint32(c + 38, 0xa0000000, true),
    (v: DataView, c: number) => v.setUint32(c + 46 + 13 + 42, 0, true),
    (v: DataView, c: number) => v.setUint32(c + 42, 0xfffffff0, true),
    (v: DataView, c: number) => v.setUint8(c + 46, 65),
    (v: DataView) => v.setUint32(18, 0, true),
    (v: DataView, c: number) => { v.setUint16(8, 99, true); v.setUint16(c + 10, 99, true); },
  ]) {
    const data = sample(); mutate(view(data), directory(data)); await rejected(data);
  }
});

test('actual output length is checked even when both headers understate Deflate size', async () => {
  const data = zipSync({ ...files, 'board.epru': bytes('a'.repeat(4096)) }, { level: 6 });
  const v = view(data), second = directory(data) + 46 + 13;
  const local = v.getUint32(second + 42, true);
  v.setUint32(local + 22, 2, true); v.setUint32(second + 24, 2, true);
  await rejected(data, 'output-limit');
});

test('streaming ZIP: verify data descriptors before reading members', async () => {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, data) => { assert.ifError(error); chunks.push(data); });
  for (const [name, data] of Object.entries(files)) {
    const member = new ZipDeflate(name);
    zip.add(member);
    member.push(data, true);
  }
  zip.end();
  const archive = new Uint8Array(Buffer.concat(chunks));
  assert.equal((await readProjectArchive(blob(archive))).ok, true);
  const last = directory(archive) - 1;
  archive[last] = archive[last]! ^ 1;
  await rejected(archive, 'descriptor');
});

test('invalid member bytes and malformed JSON give stable decoding diagnostics', async () => {
  for (const key of Object.keys(files)) {
    const data = zipSync({ ...files, [key]: new Uint8Array([0xc3, 0x28]) });
    assert.deepEqual(await readProjectArchive(blob(data)), { ok: false, stage: 'decode', reason: 'invalid-utf8' });
  }
  await rejected(zipSync({ ...files, 'project2.json': bytes('{') }), 'manifest');
  const badName = sample(), c = directory(badName);
  view(badName).setUint16(c + 8, 0x800, true);
  badName[c + 46] = 0xff;
  assert.deepEqual(await readProjectArchive(blob(badName)), { ok: false, stage: 'directory', reason: 'invalid-utf8' });
});

test('reject ZIP64 indicators, extra fields, duplicate names and nonempty directories', async () => {
  const zip64 = sample();
  view(zip64).setUint16(directory(zip64) + 6, 45, true);
  await rejected(zip64, 'method');
  const extra = sample();
  view(extra).setUint16(directory(extra) + 30, 4, true);
  await rejected(extra, 'extra-fields');
  const duplicate = zipSync({ ...files, 'other.epru': bytes('test') }, { level: 0 });
  const third = directory(duplicate) + 2 * 46 + 'project2.json'.length + 'board.epru'.length;
  duplicate.set(bytes('board.epru'), view(duplicate).getUint32(third + 42, true) + 30);
  duplicate.set(bytes('board.epru'), third + 46);
  await rejected(duplicate, 'duplicate-member');
  await rejected(zipSync({ ...files, 'IMAGE/': bytes('x') }), 'declared-size');
});

test('short Deflate output and nested archives have distinct rejection reasons', async () => {
  const data = zipSync({ ...files, 'board.epru': bytes('x'.repeat(128)) }, { level: 6 });
  const v = view(data), second = directory(data) + 46 + 'project2.json'.length;
  v.setUint32(v.getUint32(second + 42, true) + 22, 129, true);
  v.setUint32(second + 24, 129, true);
  await rejected(data, 'output-size');
  await rejected(zipSync({ ...files, 'board.epru': sample() }), 'nested-archive');
});

test('CRC, strict UTF-8, manifest structure and empty stream are checked', async () => {
  const bad = sample(); bad[43] = 32; await rejected(bad, 'crc');
  for (const manifest of ['null', '[]', '{']) await rejected(zipSync({ ...files, 'project2.json': bytes(manifest) }));
  for (const stream of [new Uint8Array([0xff]), new Uint8Array()]) {
    await rejected(zipSync({ ...files, 'board.epru': stream }));
  }
});
