/**
 * Local, read-only index building for the minimal studio (M1-C host).
 *
 * This module is the ONLY place where the studio touches another package:
 * the viewer (`@boardweave/viewer`, resolved by the build alias) and the
 * snapshot package (imported by relative `.ts` specifier because it ships no
 * index barrel). Everything else in the app is plain DOM over the types
 * re-exported here.
 *
 * Nothing in this module performs a network request: a picked or dropped folder
 * is read with the File API into memory and stays in this tab.
 */

import { createViewer } from '@boardweave/viewer';
import { createReadQueryHost } from './readQueries.ts';
import type { DomainCoordinator } from '../../../packages/domain-core/src/transactions.ts';
import type {
  ChromeFlags,
  EextViewer,
  FitSelectionResult,
  ProjectModel,
  TreeNode,
} from '@boardweave/viewer';

import { convertExport } from '../../../packages/snapshot/src/convert.ts';
import type {
  ConversionDiagnostics,
  DocumentDiagnostics,
  DocumentInput,
} from '../../../packages/snapshot/src/convert.ts';
import { guardSelection, indexBoardSnapshot } from '../../../packages/snapshot/src/domain.ts';
import type { SelectionDecision, SelectionRefusal, SnapshotIndex } from '../../../packages/snapshot/src/domain.ts';
import type {
  BoardSnapshot,
  DocumentCoverage,
  Presence,
  SnapshotDevice,
  SnapshotPin,
} from '../../../packages/snapshot/src/model.ts';
import { sha256Hex, utf8ByteLength } from '../../../packages/snapshot/src/sha256.ts';
import { readBoardHead } from './documentHead.ts';
import { readProjectArchive, type ArchiveLimits } from './projectArchive.ts';
import {
  buildScopedSnapshots, indexBoardScopes, ScopeError,
  type BoardChoice, type BoardScopeIndex, type ExpectedDocument, type IntakeSession, type ScopedBoard,
} from '../../../packages/snapshot/src/boardScope.ts';

export { resolveScopedDevice } from '../../../packages/snapshot/src/boardScope.ts';
export type { BoardChoice, BoardScopeIndex, ExpectedDocument, IntakeSession, ScopedBoard, ArchiveLimits };

/** Bind the row to its source, board instance, page load and exact record. */
export function scopedRowKey(board: ScopedBoard, generation: string, device: SnapshotDevice): string {
  const s = board.snapshot;
  return JSON.stringify([board.provenance.archiveSha256, s.projectId, s.boardDesignId, s.boardInstanceId,
    s.snapshotRevision, generation, device.documentId, device.deviceId]);
}

/** Snapshot component IDs namespace the source record ID by document; preserve its entire suffix. */
export function scopedObjectId(documentId: string, deviceId: string): string | undefined {
  const prefix = `cmp:${documentId}:`;
  return deviceId.startsWith(prefix) ? deviceId.slice(prefix.length) || undefined : undefined;
}

export interface BoardIntakeOptions extends ArchiveLimits {
  /** Independent declarations can identify missing pages, not prove the whole inventory. */
  readonly expectedDocuments?: readonly ExpectedDocument[];
}

export { createViewer, guardSelection, indexBoardSnapshot };
export { createRelationSurface } from '@boardweave/viewer';
export type { BoardProjection, RelationSurface, TraceDisplayRequest as BoardTraceDisplayRequest, TraceDisplayInfo as BoardTraceDisplayInfo } from '@boardweave/viewer';
export type { Operation, Command } from '../../../packages/domain-core/src/transactions.ts';
export type { Connection } from '../../../packages/domain-core/src/model.ts';
export { sha256Hex };
export { parseStream } from '../../../packages/snapshot/src/records.ts';
export { tracePaths, scopeTraceProject, type PathTraceQuery, type PathTraceResult } from '../../../packages/domain-core/src/pathTrace.ts';
export { DomainCoordinator } from '../../../packages/domain-core/src/transactions.ts';
// The host injects its current immutable domain project; archive imports already
// expose their domain snapshots on ScopedBoard. No second connection store.
export type { ProjectState, InstanceEndpointRef } from '../../../packages/domain-core/src/model.ts';
export { validateProject, sourceKey, DomainError } from '../../../packages/domain-core/src/validation.ts';
export { trace } from '../../../packages/domain-core/src/tracing.ts';
export { endpointKey } from '../../../packages/domain-core/src/identity.ts';
export { connectionStatus, connectionStatuses } from '../../../packages/domain-core/src/connections.ts';
export { createReadQueryHost };

/** DomainCoordinator.read() returns a detached copy. Hold that private copy
 * only until the active coordinator or its revision changes. Replacing a
 * coordinator at the same revision (e.g. after reload) invalidates old grants. */
export function createCoordinatorQueryHost(current: () => Pick<DomainCoordinator, 'read' | 'revision'>, clock = Date.now) {
  let owner: ReturnType<typeof current> | undefined;
  let cached: ReturnType<DomainCoordinator['read']> | undefined;
  return createReadQueryHost(() => {
    const coordinator = current();
    if (!cached || coordinator !== owner || coordinator.revision !== cached.revision) {
      cached = coordinator.read(); owner = coordinator;
    }
    return cached;
  }, clock);
}
export type { ConversionDiagnostics, DocumentDiagnostics, DocumentInput };
export type { SelectionDecision, SelectionRefusal, SnapshotIndex };
export type {
  BoardSnapshot,
  ChromeFlags,
  DocumentCoverage,
  EextViewer,
  FitSelectionResult,
  Presence,
  ProjectModel,
  SnapshotDevice,
  SnapshotPin,
  TreeNode,
};

export interface IntakeFailure {
  readonly ok: false;
  readonly stage: 'file' | 'directory' | 'expand' | 'decode' | 'digest' | 'index' | 'project';
  readonly reason: string;
}
export interface BoardIntake {
  readonly ok: true;
  readonly session: IntakeSession;
  readonly index: BoardScopeIndex;
  build(choices: readonly BoardChoice[]): { readonly ok: true; readonly boards: readonly ScopedBoard[] } | IntakeFailure;
}

function intakeError(stage: 'index' | 'project', error: unknown): IntakeFailure {
  return { ok: false, stage, reason: error instanceof ScopeError ? error.reason : `${stage}-failed` };
}

/**
 * Read one local archive, then wait for explicit board/instance choices. The closure owns
 * exactly one load; no shared active board, viewer call or folder fallback is involved.
 */
export async function prepareBoardIntake(file: Blob, options: BoardIntakeOptions = {}): Promise<BoardIntake | IntakeFailure> {
  const { expectedDocuments, ...limits } = options;
  const archive = await readProjectArchive(file, limits);
  if (!archive.ok) return archive;
  try {
    const session = Object.freeze({ generation: crypto.randomUUID(), capturedAt: new Date().toISOString() });
    const index = indexBoardScopes(expectedDocuments === undefined ? archive.source : { ...archive.source, expectedDocuments });
    return {
      ok: true, session, index,
      build(choices) {
        try {
          return { ok: true, boards: buildScopedSnapshots(index, choices, session) };
        } catch (error) {
          return intakeError('project', error);
        }
      },
    };
  } catch (error) {
    return intakeError('index', error);
  }
}

/** Documents a snapshot can be built from. */
export const SNAPSHOT_DOCUMENT_RE = /\.(esch2|epcb2)$/i;

/**
 * The annotation chrome stays off: this host reads snapshots and never writes
 * to the drawing. `chrome` is a `Partial<ChromeFlags>`, so only what differs
 * from the viewer default is stated.
 */
export const STUDIO_CHROME: Partial<ChromeFlags> = { annotations: false };

/** Identities this host reports about itself; it never invents a project. */
const PROJECT_ID = 'studio-local';
const BOARD_DESIGN_ID = 'studio-local-board';
const BOARD_INSTANCE_ID = 'studio-local-instance';

/** One file of the picked or dropped folder, keyed by its relative path. */
export interface PathFile {
  readonly path: string;
  readonly file: File;
}

/** A file that was present in the folder but did not become a snapshot document. */
export interface SkippedFile {
  readonly path: string;
  readonly reason: string;
}

/** Result of decoding one document file as UTF-8. */
export type DecodeOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

export type { BoardHeadOutcome } from './documentHead.ts';

/** Which viewer node, if any, renders a snapshot document. */
export interface DocumentNodeLookup {
  /** Openable viewer node per document uuid; only these can be opened. */
  readonly openableByUuid: ReadonlyMap<string, string>;
  /** Every uuid the viewer model knows, openable or not. */
  readonly knownUuids: ReadonlySet<string>;
  /** Display title per document uuid, when the viewer model states one. */
  readonly titleByUuid: ReadonlyMap<string, string>;
}

/** A snapshot built from the local folder plus everything needed to show it. */
export interface BuiltSnapshot {
  readonly revision: string;
  readonly snapshot: BoardSnapshot;
  readonly index: SnapshotIndex;
  readonly diagnostics: ConversionDiagnostics;
  readonly skippedFiles: readonly SkippedFile[];
  /** Source files by relative path, ready for `viewer.loadMap`. */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

/** The folder held nothing that could become a snapshot document. */
export interface EmptySnapshot {
  readonly skippedFiles: readonly SkippedFile[];
  readonly reason: string;
}

export type BuildOutcome =
  | { readonly ok: true; readonly built: BuiltSnapshot }
  | { readonly ok: false; readonly empty: EmptySnapshot };

/**
 * Normalise a path reported by the File API into the forward-slash,
 * folder-relative form the viewer keys its file map by.
 */
export function normalizePath(raw: string): string {
  let path = raw.replace(/\\/g, '/');
  while (path.startsWith('./')) path = path.slice(2);
  while (path.startsWith('/')) path = path.slice(1);
  return path;
}

/**
 * Read picked input files into path→bytes, keyed by relative path.
 *
 * A file the browser could not read aborts the whole read with its message: a
 * silently missing document would later be reported as "not in the export",
 * which is a different and wrong statement.
 */
export async function readFilesIntoMap(entries: readonly PathFile[]): Promise<Map<string, Uint8Array>> {
  const map = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const path = normalizePath(entry.path);
    if (path === '') throw new Error(`无法确定文件路径：${entry.file.name}`);
    if (map.has(path)) throw new Error(`所选文件夹中存在重复路径：${path}`);
    map.set(path, new Uint8Array(await entry.file.arrayBuffer()));
  }
  return map;
}

/** Relative paths of a folder-picker selection. */
export function pathFilesFromInput(files: FileList): PathFile[] {
  const out: PathFile[] = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    if (file === undefined) continue;
    const relative = file.webkitRelativePath;
    out.push({ path: relative === '' ? file.name : relative, file });
  }
  return sortPaths(out);
}

/**
 * Read a dropped folder recursively through the File and Directory Entries API.
 * An item that exposes no entry falls back to its flat file list.
 */
export async function pathFilesFromDrop(items: DataTransferItemList): Promise<PathFile[]> {
  const out: PathFile[] = [];
  const pending: Promise<void>[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item === undefined || item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry();
    if (entry === null) {
      const file = item.getAsFile();
      if (file !== null) out.push({ path: file.name, file });
      continue;
    }
    pending.push(readEntry(entry, '', out));
  }
  await Promise.all(pending);
  return sortPaths(out);
}

function sortPaths(files: PathFile[]): PathFile[] {
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/**
 * The DOM lib declares `FileSystemEntry` without `file()` / `createReader()`,
 * so the concrete kinds have to be narrowed by hand.
 */
async function readEntry(entry: FileSystemEntry, parent: string, out: PathFile[]): Promise<void> {
  const path = parent === '' ? entry.name : `${parent}/${entry.name}`;
  if (entry.isFile) {
    const file = await fileOf(entry as FileSystemFileEntry);
    out.push({ path, file });
    return;
  }
  if (!entry.isDirectory) return;
  const children = await readDirectory((entry as FileSystemDirectoryEntry).createReader());
  await Promise.all(children.map((child) => readEntry(child, path, out)));
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise<File>((resolve, reject) => {
    entry.file(
      (file) => resolve(file),
      (error) => reject(new Error(`无法读取文件：${error.message}`)),
    );
  });
}

/** `readEntries` yields at most one batch per call, so it must be repeated. */
async function readDirectory(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  const all: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
      reader.readEntries(
        (entries) => resolve(entries),
        (error) => reject(new Error(`无法读取文件夹：${error.message}`)),
      );
    });
    if (batch.length === 0) return all;
    all.push(...batch);
  }
}

/**
 * Decode one document file as UTF-8.
 *
 * Invalid UTF-8 is refused instead of being replaced with U+FFFD: a replaced
 * stream would silently rewrite the export before it is measured, and the
 * digest stated for it would then describe bytes nobody shipped.
 */
export function decodeUtf8(bytes: Uint8Array): DecodeOutcome {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ok: true, text };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `不是有效的 UTF-8 文本：${message}` };
  }
}

let revisionCounter = 0;

/** Monotonic snapshot revision: a same-millisecond reload must not reuse one. */
function newRevision(): string {
  revisionCounter += 1;
  const stamp = `r${Date.now().toString(36)}`;
  return revisionCounter === 1 ? stamp : `${stamp}-${revisionCounter.toString(36)}`;
}

function baseName(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut === -1 ? path : path.slice(cut + 1);
}

/**
 * Build a snapshot from the folder's document files.
 *
 * The snapshot's document identity is the board document's `DOCHEAD` uuid, never
 * the file name and never the first head in the file: one export file starts
 * with the symbol / footprint documents it carries, and two files may share
 * those. A renamed copy of one document keeps its identity, and two different
 * documents may share a name.
 */
export async function buildStudioSnapshot(files: ReadonlyMap<string, Uint8Array>): Promise<BuildOutcome> {
  const skippedFiles: SkippedFile[] = [];
  const documents: DocumentInput[] = [];
  const seen = new Set<string>();

  const paths = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const path of paths) {
    if (!SNAPSHOT_DOCUMENT_RE.test(path)) continue;
    const bytes = files.get(path);
    if (bytes === undefined) continue;

    const decoded = decodeUtf8(bytes);
    if (!decoded.ok) {
      skippedFiles.push({ path, reason: decoded.reason });
      continue;
    }
    const head = readBoardHead(decoded.text);
    if (!head.ok) {
      skippedFiles.push({ path, reason: head.reason });
      continue;
    }
    if (seen.has(head.documentId)) {
      skippedFiles.push({ path, reason: `文档标识 ${head.documentId} 已由另一份文件提供，重复副本被忽略` });
      continue;
    }
    seen.add(head.documentId);

    // The converter digests the UTF-8 encoding of the decoded text, so the
    // stated digest and size must describe exactly that; anything else makes the
    // converter reject the document as `hash-mismatch`.
    documents.push({
      documentId: head.documentId,
      fileName: baseName(path),
      text: decoded.text,
      byteLength: utf8ByteLength(decoded.text),
      sha256: sha256Hex(decoded.text),
    });
  }

  if (documents.length === 0) {
    return {
      ok: false,
      empty: {
        skippedFiles,
        reason:
          paths.length === 0
            ? '所选文件夹为空。'
            : '所选文件夹中没有可作为快照文档的 .esch2 或 .epcb2 文件。',
      },
    };
  }

  const revision = newRevision();
  const conversion = convertExport({
    projectId: PROJECT_ID,
    boardDesignId: BOARD_DESIGN_ID,
    boardInstanceId: BOARD_INSTANCE_ID,
    capturedAt: new Date().toISOString(),
    documents,
    snapshotRevision: revision,
  });
  const index = indexBoardSnapshot(conversion.snapshot);

  return {
    ok: true,
    built: {
      revision,
      snapshot: conversion.snapshot,
      index,
      diagnostics: conversion.diagnostics,
      skippedFiles,
      files,
    },
  };
}

/**
 * Map document uuid → viewer node id after a model load.
 *
 * Only `openables` can be opened; tree nodes are collected separately so the
 * studio can tell "present but not renderable" from "absent from the export".
 */
export function mapDocumentNodes(model: ProjectModel): DocumentNodeLookup {
  const openableByUuid = new Map<string, string>();
  const knownUuids = new Set<string>();
  const titleByUuid = new Map<string, string>();

  const remember = (node: TreeNode): void => {
    if (typeof node.uuid !== 'string' || node.uuid === '') return;
    knownUuids.add(node.uuid);
    if (typeof node.title === 'string' && node.title.trim() !== '' && !titleByUuid.has(node.uuid)) {
      titleByUuid.set(node.uuid, node.title);
    }
  };

  for (const node of model.openables.values()) {
    remember(node);
    if (typeof node.uuid === 'string' && node.uuid !== '' && !openableByUuid.has(node.uuid)) {
      openableByUuid.set(node.uuid, node.id);
    }
  }

  const visit = (nodes: readonly TreeNode[]): void => {
    for (const node of nodes) {
      remember(node);
      if (node.children !== undefined) visit(node.children);
    }
  };
  visit(model.tree);

  return { openableByUuid, knownUuids, titleByUuid };
}
