// SPDX-License-Identifier: Apache-2.0
// Original synthetic regression cases for BoardWeave's viewer adapter.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { openDoc } from '../src/core/model';
import { loadFromMap } from '../src/core/parse/container';
import { clearSegCache, getSegments } from '../src/core/parse/records';

const path = 'example.epru';
const encode = (s: string) => new TextEncoder().encode(s);
function board(uuid: string, label = uuid) {
  return encode(`{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"${uuid}"}|\n` +
    `{"type":"META"}||{"title":"${label}"}|\n` +
    `{"type":"COMPONENT","id":"part"}||{"attrs":{"label":"${label}"}}|`);
}
function load(bytes: Uint8Array, name = path) {
  const model = loadFromMap(new Map([[name, bytes]]));
  assert.equal(model.openables.size, 1);
  const [node] = model.openables.values();
  return { node, open: () => openDoc(model, node).self };
}
const read = (bytes: Uint8Array) => getSegments(path, bytes);

beforeEach(() => clearSegCache());

test('same path, equal length: both project trees and lazy opens keep their own document', () => {
  const a = load(board('alpha'));
  const b = load(board('bravo'));
  assert.deepEqual([a.node.uuid, b.node.uuid], ['alpha', 'bravo']);
  for (const [project, id] of [[b, 'bravo'], [a, 'alpha'], [b, 'bravo']] as const) {
    assert.equal(project.open().uuid, id);
    assert.equal(project.open().meta?.title, id);
  }
});

test('same single-document path and UUID do not mask changed component data', () => {
  const a = load(board('layout', 'left'), 'layout.epcb2');
  const b = load(board('layout', 'east'), 'layout.epcb2');
  assert.equal(b.open().recs[1].data.attrs.label, 'east');
  assert.equal(a.open().recs[1].data.attrs.label, 'left');
});

test('unchanged inputs hit, but equal copies are independent owners', () => {
  const a = board('same');
  const b = a.slice();
  const first = read(a);
  assert.equal(read(a), first);
  assert.notEqual(read(b), first);
  assert.equal(read(a), first);
});

test('a one-byte in-place edit invalidates the entire previous parse, even at the tail', () => {
  const bytes = board('same', 'A');
  const first = read(bytes);
  const last = bytes.lastIndexOf('A'.charCodeAt(0));
  bytes[last] = 'B'.charCodeAt(0);
  const edited = read(bytes);
  assert.equal(edited[0].recs[1].data.attrs.label, 'B');
  assert.equal(first[0].recs[1].data.attrs.label, 'A');
  assert.equal(read(bytes), edited);
});

test('different views into one allocation are isolated; alias writes are observed', () => {
  const a = board('aa'), b = board('bb');
  const block = new Uint8Array(a.length + b.length + 1);
  block.set(a, 1); block.set(b, 1 + a.length);
  const left = block.subarray(1, 1 + a.length), right = block.subarray(1 + a.length);
  const first = read(left);
  assert.equal(read(right)[0].uuid, 'bb');
  block[0]++;
  assert.equal(read(left), first);
  block.set(b, 1);
  assert.equal(read(left)[0].uuid, 'bb');
  assert.equal(first[0].uuid, 'aa');
});

test('a Buffer slice is not a private byte snapshot', () => {
  const bytes = Buffer.from(board('old'));
  const first = read(bytes);
  bytes.set(board('new'));
  assert.equal(read(bytes)[0].uuid, 'new');
  assert.equal(first[0].uuid, 'old');
});

test('empty and malformed replacements never revive a previous document', () => {
  const a = board('valid');
  const first = read(a);
  assert.deepEqual(read(encode('')), []);
  assert.deepEqual(read(encode('incomplete')), []);
  assert.equal(read(a), first);
});

test('an exposed result cannot poison a later hit through a nested record', () => {
  const a = board('original');
  const first = read(a);
  assert.equal(Reflect.set(first[0].recs[1].data.attrs, 'label', 'edited'), false);
  assert.equal(Reflect.set(first, 'length', 0), false);
  assert.equal(read(a)[0].recs[1].data.attrs.label, 'original');
});

test('releasing one input twice leaves the other warm and both old results usable', () => {
  const a = board('one'), b = board('two');
  const first = read(a), other = read(b);
  clearSegCache(a);
  clearSegCache(a);
  assert.equal(read(b), other);
  assert.notEqual(read(a), first);
  assert.deepEqual([first[0].uuid, other[0].uuid], ['one', 'two']);
});

test('explicit no-argument reset retains the legacy all-input semantics', () => {
  const a = board('reset');
  const first = read(a);
  clearSegCache();
  assert.notEqual(read(a), first);
  assert.deepEqual(read(a), first);
});

test('a ninth input evicts the least recently used of eight, not a refreshed owner', () => {
  const inputs = Array.from({ length: 9 }, (_, i) => board(`doc-${i}`));
  const old = inputs.slice(0, 8).map(read);
  assert.equal(read(inputs[0]), old[0]);
  read(inputs[8]);
  assert.equal(read(inputs[0]), old[0]);
  assert.notEqual(read(inputs[1]), old[1]);
  assert.equal(read(inputs[1])[0].uuid, 'doc-1');
});
