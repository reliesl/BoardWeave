/**
 * Board-document identity of one exported EasyEDA Pro document file.
 *
 * A single `.esch2` / `.epcb2` file is not one document: it starts with the
 * sub-documents it carries (symbols, footprints, devices) and states its own
 * board document (`SCH_PAGE` / `PCB`) later in the stream. Observed in the
 * fixed validation sample, the first `DOCHEAD` of both files was a `SYMBOL`
 * sub-document shared by them, so "first head" and "document identity" are not
 * the same thing.
 *
 * This module holds that rule without touching the DOM or the viewer, so it can
 * be exercised by plain Node tests. Everything stays a pure function of the
 * decoded text.
 */

import type { DocumentType } from '../../../packages/snapshot/src/model.ts';
import { parseStream } from '../../../packages/snapshot/src/records.ts';

/** The record `docType` values that make a file's board document. */
export const BOARD_DOC_HEAD_TYPES = { SCH_PAGE: 'schematic', PCB: 'pcb' } as const;

/** Whether a `DOCHEAD` docType is a board document rather than a sub-document. */
export function boardDocumentTypeOf(docType: string): DocumentType | undefined {
  if (docType === 'SCH_PAGE') return 'schematic';
  if (docType === 'PCB') return 'pcb';
  return undefined;
}

export type BoardHeadOutcome =
  | {
      readonly ok: true;
      /** `DOCHEAD` uuid of the board document, never of a sub-document. */
      readonly documentId: string;
      readonly docType: DocumentType;
      /** How many `DOCHEAD` segments the file carries. */
      readonly segmentCount: number;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Locate the board document inside one exported document file.
 *
 * Refuses rather than guesses: a file with no board document, or with several,
 * yields a reason. A wrong identity would silently merge two documents or drop
 * one, and the snapshot would then claim coverage it does not have.
 */
export function readBoardHead(text: string): BoardHeadOutcome {
  if (text.trim() === '') return { ok: false, reason: '文件为空，无法读取文档头' };

  const { segments } = parseStream(text);
  const board = segments.filter((segment) => boardDocumentTypeOf(segment.docType) !== undefined);

  if (board.length === 0) {
    return { ok: false, reason: '文件中没有原理图页（SCH_PAGE）或 PCB 文档段' };
  }
  if (board.length > 1) {
    return { ok: false, reason: `文件包含 ${board.length} 个板文档段，无法确定文档身份` };
  }

  const segment = board[0];
  if (segment === undefined) return { ok: false, reason: '板文档段无法读取' };

  const documentId = segment.uuid.trim();
  if (documentId === '') return { ok: false, reason: '板文档的 DOCHEAD 未提供 uuid，无法作为稳定标识' };

  const docType = boardDocumentTypeOf(segment.docType);
  if (docType === undefined) return { ok: false, reason: `无法识别的板文档类型：${segment.docType}` };

  return { ok: true, documentId, docType, segmentCount: segments.length };
}
