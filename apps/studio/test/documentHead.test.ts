/**
 * M1 tests for the board-document identity rule.
 *
 * Every stream here is synthetic, but it reproduces the shape found in the
 * fixed validation sample: the file opens with the symbol / footprint documents
 * it carries, and the board document (`SCH_PAGE` / `PCB`) appears further down.
 * No private project, designator, net name or file name is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { readBoardHead } from '../src/documentHead.ts';

function head(docType: string, uuid: string, editVersion = '4.1.78'): string {
  return `{"type":"DOCHEAD","ticket":1}||${JSON.stringify({ docType, uuid, editVersion, version: '1.0' })}|`;
}

function record(type: string, id: unknown, data: Record<string, unknown>): string {
  return `${JSON.stringify({ type, id })}||${JSON.stringify(data)}|`;
}

/** The shared sub-document that opened both real files. */
const sharedSymbol = head('SYMBOL', 'shared-symbol');
const footprint = head('FOOTPRINT', 'footprint-1');

test('the board document is the SCH_PAGE, not the first head in the file', () => {
  const text = [
    sharedSymbol,
    record('ATTR', 's1', { parentId: 'root', key: 'Designator', value: 'U1' }),
    footprint,
    head('SCH_PAGE', 'sch-doc'),
    record('COMPONENT', 'c1', { partId: 'P1' }),
  ].join('\n');

  const outcome = readBoardHead(text);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok && outcome.documentId, 'sch-doc');
  assert.equal(outcome.ok && outcome.docType, 'schematic');
  assert.equal(outcome.ok && outcome.segmentCount, 3);
});

test('two files that share the leading sub-document keep distinct identities', () => {
  // This is the defect the rule has to prevent: the fixed sample's schematic and
  // PCB files opened with the same SYMBOL head, so a first-head identity made
  // both files claim one document and the second was dropped as a "duplicate".
  const schematic = [sharedSymbol, head('SCH_PAGE', 'sch-doc')].join('\n');
  const pcb = [sharedSymbol, head('PCB', 'pcb-doc')].join('\n');

  const first = readBoardHead(schematic);
  const second = readBoardHead(pcb);
  assert.equal(first.ok && first.documentId, 'sch-doc');
  assert.equal(second.ok && second.documentId, 'pcb-doc');
  assert.notEqual(first.ok && first.documentId, second.ok && second.documentId);
  assert.notEqual(first.ok && first.documentId, 'shared-symbol');
  assert.equal(second.ok && second.docType, 'pcb');
});

test('a PCB-only file resolves to its PCB document', () => {
  const outcome = readBoardHead([footprint, head('PCB', 'pcb-only')].join('\n'));
  assert.equal(outcome.ok && outcome.documentId, 'pcb-only');
  assert.equal(outcome.ok && outcome.docType, 'pcb');
});

test('a file without a board document is refused, not guessed', () => {
  const outcome = readBoardHead([sharedSymbol, footprint].join('\n'));
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : '', /没有原理图页/);
});

test('a file with two board documents is refused rather than picking one', () => {
  const outcome = readBoardHead([head('SCH_PAGE', 'a'), head('SCH_PAGE', 'b')].join('\n'));
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : '', /2 个板文档段/);
});

test('an empty file is refused with its own reason', () => {
  const outcome = readBoardHead('  \n\n');
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : '', /文件为空/);
});

test('a board head without a uuid cannot become a document identity', () => {
  const outcome = readBoardHead(head('PCB', '   ').trim());
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : '', /未提供 uuid/);
});

test('unreadable lines do not silently promote a sub-document to the board document', () => {
  const text = ['{"type":"DOCHEAD"||{', sharedSymbol, head('PCB', 'pcb-doc')].join('\n');
  const outcome = readBoardHead(text);
  assert.equal(outcome.ok && outcome.documentId, 'pcb-doc');
});
