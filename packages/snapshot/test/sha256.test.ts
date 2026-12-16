import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { sha256Hex, utf8ByteLength, utf8Bytes } from '../src/sha256.ts';

const reference = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

test('M1-A13 sha256 satisfies the published vectors', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );
});

test('M1-A14 sha256 agrees with the platform digest at block boundaries', () => {
  // 55/56 and 63/64 straddle the padding rule; 1000 exercises several blocks.
  for (const length of [1, 54, 55, 56, 63, 64, 65, 119, 120, 1000]) {
    const text = 'a'.repeat(length);
    assert.equal(sha256Hex(text), reference(text), `length ${length}`);
  }
});

test('M1-A15 sha256 covers non-ASCII text byte-for-byte', () => {
  for (const text of ['中文', 'ü', '😀', '位号:1', JSON.stringify(['rev', 'doc', '位号:1'])]) {
    assert.equal(sha256Hex(text), reference(text), text);
  }
});

test('M1-A16 byte length counts UTF-8 bytes, not code units', () => {
  assert.equal(utf8ByteLength(''), 0);
  assert.equal(utf8ByteLength('abc'), 3);
  assert.equal(utf8ByteLength('中文'), 6);
  assert.equal(utf8ByteLength('😀'), 4);
  assert.equal(utf8ByteLength('a中文😀'), 1 + 6 + 4);
  assert.equal(utf8ByteLength('中文'), utf8Bytes('中文').length);
});

test('M1-A17 sha256 rejects a non-string instead of coercing it', () => {
  for (const bad of [undefined, null, 1, ['a'], {}]) {
    assert.throws(() => sha256Hex(bad as unknown as string), TypeError);
    assert.throws(() => utf8ByteLength(bad as unknown as string), TypeError);
  }
});
