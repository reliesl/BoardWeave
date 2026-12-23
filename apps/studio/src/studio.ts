/**
 * Studio state machine (M1-C host).
 *
 * This module owns every decision the minimal studio makes: which snapshot is
 * displayed, which document is active, and which selection is allowed. It
 * renders nothing itself — `ui.ts` turns `Studio.view()` into DOM — and it never
 * talks to a backend: the folder the operator picks lives in this tab's memory
 * only.
 *
 * Archive mode loads one explicitly chosen board page through the scoped API.
 * Its current-page row highlight never uses the folder mode's locate path.
 * Folder compatibility rules:
 * - a device row click goes through `guardSelection` and nothing else. It does
 *   not open, highlight or move anything on the canvas;
 * - the viewer's `selectByDesignators` also centres the camera, so highlighting
 *   is only ever performed behind the explicit 「定位」 action, which is stated in
 *   the UI instead of being hidden;
 * - the designator the snapshot gated is the only designator ever passed to the
 *   viewer — no fallback, no nearest object;
 * - a missing highlight is reported as missing, never repaired by guessing;
 * - loading a new folder invalidates the previous selection without
 *   re-highlighting anything.
 */

import {
  STUDIO_CHROME, prepareBoardIntake, resolveScopedDevice, scopedObjectId, scopedRowKey,
  type BoardIntake, type ScopedBoard,
  buildStudioSnapshot,
  createViewer,
  guardSelection,
  mapDocumentNodes,
  pathFilesFromDrop,
  pathFilesFromInput,
  readFilesIntoMap,
} from './docIndex.ts';
import type {
  BoardSnapshot,
  BuiltSnapshot,
  DocumentDiagnostics,
  DocumentNodeLookup,
  EextViewer,
  FitSelectionResult,
  PathFile,
  Presence,
  SelectionDecision,
  SelectionRefusal,
  SkippedFile,
  SnapshotDevice,
  SnapshotIndex,
  SnapshotPin,
} from './docIndex.ts';

/** A short line of feedback shown under the toolbar. */
export interface StudioStatus {
  readonly kind: 'info' | 'warn' | 'error';
  readonly text: string;
}

export interface DocumentRow {
  readonly documentId: string;
  readonly label: string;
  readonly docTypeText: string;
  readonly badge: string;
  readonly badgeKind: 'ok' | 'partial' | 'failed' | 'uncovered';
  readonly stateText: string;
  readonly noteText: string;
  readonly deviceCountText: string;
  readonly active: boolean;
  readonly openable: boolean;
}

export interface DeviceRow {
  readonly selectionKey?: string;
  readonly deviceId: string;
  readonly designatorText: string;
  readonly designatorKnown: boolean;
  readonly pinsText: string;
  readonly selected: boolean;
}

export interface DeviceGroup {
  readonly documentId: string;
  readonly label: string;
  readonly badge: string;
  readonly devices: readonly DeviceRow[];
  readonly totalText: string;
  readonly hiddenCount: number;
}

export interface PinRow {
  readonly pinId: string;
  readonly numberText: string;
  readonly nameText: string;
  readonly netText: string;
}

export interface DiagnosticsRow {
  readonly documentId: string;
  readonly label: string;
  readonly stateText: string;
  readonly segmentsText: string;
  readonly recordsText: string;
  readonly badLinesText: string;
  readonly devicesText: string;
  readonly pinsText: string;
  readonly netsText: string;
  readonly skipped: readonly { readonly key: string; readonly count: string }[];
}

export interface NoteRow {
  readonly documentText: string;
  readonly codeText: string;
  readonly detailText: string;
}

export interface StudioView {
  readonly archiveMode: boolean;
  readonly sourceKey: string | null;
  readonly boards: BoardIntake['index']['boards'];
  readonly activeBoardRef: string | null;
  readonly instanceId: string | null;
  readonly hasSnapshot: boolean;
  readonly busy: boolean;
  readonly revisionText: string;
  readonly coverageText: string;
  readonly coverageKind: 'ok' | 'partial' | 'failed' | 'unknown';
  readonly totalsText: string;
  readonly originText: string;
  readonly status: StudioStatus;
  readonly documents: readonly DocumentRow[];
  readonly deviceGroups: readonly DeviceGroup[];
  readonly deviceFilter: string;
  readonly selectionText: string;
  readonly selectedDeviceText: string;
  readonly confirmationText: string;
  readonly canLocate: boolean;
  readonly canClear: boolean;
  readonly pins: readonly PinRow[];
  readonly diagnostics: readonly DiagnosticsRow[];
  readonly notes: readonly NoteRow[];
  readonly problems: readonly string[];
  readonly skippedFiles: readonly SkippedFile[];
  readonly emptyDocumentsText: string;
}

/** How many device rows a single group may render before it stops and says so. */
const DEVICE_RENDER_LIMIT = 300;

/** Refusals are shown with the guard's own code, so the reason stays traceable. */
const REFUSAL_TEXT: Readonly<Record<SelectionRefusal, string>> = {
  'stale-snapshot': '该选择来自已失效的快照修订，请重新选择器件。',
  'unknown-document': '该器件所属文档不在当前快照中。',
  'uncovered-document': '该器件所属文档未被快照覆盖，数据未知。',
  'absent-designator': '该器件在快照中没有位号，无法按位号定位。',
  'unknown-designator': '当前快照中找不到该位号（未知，不代表没有该器件）。',
  'ambiguous-designator': '该位号在文档中出现多次，无法确定唯一器件。',
  'orphan-device': '该器件未纳入快照索引（孤立器件），数据未知。',
};

const UNKNOWN = '未知';

/** The one sentence that explains why highlighting waits for 「定位」. */
export const HIGHLIGHT_RULE_TEXT =
  '画布高亮仅在点击「定位」后发生：本版本使用的上游接口会把高亮与居中绑定，普通点击器件行不会移动视图。';

function statedText(presence: Presence<string>): string | undefined {
  if (presence.kind !== 'value') return undefined;
  const trimmed = presence.value.trim();
  return trimmed === '' ? undefined : presence.value;
}

/**
 * Display text for a presence. Absent, null and blank stay distinct — "未知"
 * (the export said nothing), "空" (the export stated nothing there) — and none
 * of them may be mistaken for a zero or a real value.
 */
export function presenceText(presence: Presence<string | number>): string {
  if (presence.kind === 'absent') return UNKNOWN;
  if (presence.kind === 'null') return '空（来源记为 null）';
  const raw = String(presence.value);
  return raw.trim() === '' ? '空（来源为空白文本）' : raw;
}

function docTypeText(docType: string): string {
  if (docType === 'schematic') return '原理图';
  if (docType === 'pcb') return 'PCB';
  return '未知文档类型';
}

/** The snapshot's own view of a document's coverage state, in words. */
function stateText(state: string): string {
  if (state === 'parsed') return '已解析';
  if (state === 'failed') return '解析失败';
  if (state === 'unsupported') return '不支持（未成为快照数据）';
  return '未知状态';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class Studio {
  private viewer: EextViewer;
  private readonly host: HTMLElement;
  private archiveMode = false;
  private intake: BoardIntake | null = null;
  private board: ScopedBoard | null = null;
  private pageGeneration = '';
  private selectionFeedback = '';
  // A row identity is not a locate permit; only retain a successful viewer receipt.
  private scopedHit: { deviceId: string; key: string; nodeId: string } | null = null;

  private built: BuiltSnapshot | null = null;
  /**
   * Every device of the loaded snapshot, orphan devices included: the UI hands
   * back a device id from a rendered row, and an orphan must still reach the
   * guard so its refusal is visible instead of the row silently doing nothing.
   */
  private allDeviceById: ReadonlyMap<string, SnapshotDevice> = new Map();
  private nodes: DocumentNodeLookup | null = null;
  private activeRevision = '';
  private activeDocumentId: string | null = null;
  private decision: SelectionDecision | null = null;
  /** True only after 「定位」 actually matched the gated designator. */
  private highlightApplied = false;
  private status: StudioStatus = {
    kind: 'info',
    text: '尚未载入快照。请选择或拖入一个包含 .esch2 / .epcb2 文档的文件夹。所有文件仅在本页内存中读取，不会上传。',
  };
  private busy = false;
  private deviceFilter = '';
  private loadToken = 0;
  private selectionToken = 0;
  private readonly skippedFiles: SkippedFile[] = [];
  private emptyDocumentsText = '';

  /** Set by the host so the UI can re-render after every state change. */
  onChange: (() => void) | null = null;

  private readonly viewerFactory: typeof createViewer;

  constructor(host: HTMLElement, viewerFactory = createViewer) {
    this.viewerFactory = viewerFactory;
    this.host = host;
    this.viewer = this.makeViewer();
  }

  private makeViewer(): EextViewer {
    const source = this.loadToken;
    if (this.archiveMode) return this.viewerFactory(this.host, { lang: 'zh', chrome: {
      toolbar: false, left: false, right: false, annotations: false,
    }, onSelect: () => {
      // A direct canvas pick (even of the same component) revokes the viewer's
      // scoped selection. Row highlights arm the host only after the call returns.
      if (source !== this.loadToken || !this.scopedHit) return;
      this.resetSelectionState();
      this.setStatus('info', '画布选择已改变。要定位，请重新点击当前页的器件行。');
    } });
    return this.viewerFactory(this.host, {
      lang: 'zh',
      // A read-only host needs no annotation chrome; the canvas stays pure.
      chrome: STUDIO_CHROME,
      onLoaded: (model) => {
        if (source !== this.loadToken) return;
        this.nodes = mapDocumentNodes(model);
        // The viewer opens the first openable document itself while building
        // the model; calling viewer.open() from this callback would collide
        // with that in-flight open (the viewer refuses re-entrant opens).
        // Mirror what it opens in the highlight state instead.
        this.syncFirstDocument(model.openables.values().next().value?.id ?? null);
        this.rerender();
      },
      onError: (error) => {
        if (source === this.loadToken) this.setStatus('error', `查看器报错：${errorMessage(error)}`);
      },
    });
  }

  // ---------- input ----------

  private startSource(archiveMode: boolean): number {
    ++this.loadToken;
    this.viewer.destroy();
    this.archiveMode = archiveMode;
    this.viewer = this.makeViewer();
    this.intake = this.board = this.built = this.nodes = null;
    this.activeDocumentId = null;
    this.activeRevision = this.pageGeneration = this.deviceFilter = this.emptyDocumentsText = '';
    this.allDeviceById = new Map();
    this.skippedFiles.length = 0;
    this.resetSelectionState();
    return this.loadToken;
  }

  async openArchive(file: File): Promise<void> {
    const token = this.startSource(true);
    this.setBusy(true, '正在解析本地工程包…');
    try {
      const intake = await prepareBoardIntake(file);
      if (token !== this.loadToken) return;
      if (!intake.ok) { this.setStatus('error', `${intake.stage}: ${intake.reason}`); return; }
      this.intake = intake;
      this.setStatus('info', '请选择要查看的板，再打开一份文档。');
    } catch (error) {
      if (token === this.loadToken) this.setStatus('error', errorMessage(error));
    } finally { if (token === this.loadToken) this.setBusy(false); }
  }

  relationBoard(sourceKey: string, boardRef: string, documentId: string, instanceId: string): ScopedBoard {
    const intake = this.intake;
    if (!intake || sourceKey !== intake.session.generation) throw new Error('工程已重载，请重新选择。');
    const doc = intake.index.boards.find(b => b.boardRef === boardRef)?.documents.find(d => d.id === documentId);
    if (!doc || doc.kind !== 'PCB' || !doc.available) throw new Error('所选板没有这份可用的 PCB。');
    const result = intake.build([{ boardRef, instanceId }]);
    if (!result.ok) throw new Error(result.reason);
    const board = result.boards[0];
    if (!board || board.instanceId !== instanceId || board.boardRef !== boardRef || !board.documents.some(d => d.documentId === documentId)) throw new Error('来源不匹配。');
    return board;
  }

  chooseBoard(boardRef: string): void {
    const intake = this.intake;
    if (!intake) return;
    this.startSource(true);
    this.intake = intake;
    this.busy = false;
    const result = intake.build([{ boardRef, instanceId: crypto.randomUUID() }]);
    if (!result.ok) { this.setStatus('warn', result.reason); return; }
    const board = result.boards[0];
    if (!board) { this.setStatus('warn', '没有可查看的板。'); return; }
    this.board = board;
    this.activeRevision = board.snapshot.snapshotRevision;
    this.built = { ...board, revision: this.activeRevision, skippedFiles: [], files: new Map() };
    this.allDeviceById = collectDevices(board.snapshot);
    this.setStatus('info', '已选择板，请打开一份文档。');
  }

  private async openScopedDocument(documentId: string): Promise<void> {
    const board = this.board;
    const generation = crypto.randomUUID();
    this.pageGeneration = generation;
    this.activeDocumentId = null;
    this.resetSelectionState();
    this.viewer.clearSelection();
    const doc = board?.documents.find(d => d.documentId === documentId);
    if (!doc) { this.setBusy(false); this.setStatus('warn', '该文档不属于当前板或不可用。'); return; }
    this.setBusy(true, '正在打开所选文档…');
    try {
      const result = await this.viewer.loadScopedAndWait({ openDocumentId: documentId,
        files: new Map([[doc.fileName, new TextEncoder().encode(doc.text)]]) }, generation);
      if (this.pageGeneration !== generation) return;
      if (result.status !== 'loaded' || result.generation !== generation || result.documentId !== documentId) {
        this.setStatus('error', result.status === 'rejected' ? result.reason : 'wrong-document'); return;
      }
      this.activeDocumentId = documentId;
      this.setStatus('info', `已打开 ${this.documentLabel(documentId)}，点击当前页器件可高亮。`);
    } catch (error) {
      if (this.pageGeneration === generation) this.setStatus('error', errorMessage(error));
    } finally { if (this.pageGeneration === generation) this.setBusy(false); }
  }

  async openFromPicker(files: FileList): Promise<void> {
    const hadSnapshot = this.built !== null, stamp = this.startSource(false);
    this.setBusy(true, '正在读取文件夹…');
    try {
      const entries = pathFilesFromInput(files);
      if (entries.length === 0) {
        this.setStatus('warn', '所选文件夹中没有读到任何文件。');
        return;
      }
      await this.loadEntries(entries, stamp, hadSnapshot);
    } catch (error) {
      if (stamp === this.loadToken) this.setStatus('error', `读取文件夹失败：${errorMessage(error)}`);
    } finally { if (stamp === this.loadToken) this.setBusy(false); }
  }

  async openFromDrop(items: DataTransferItemList): Promise<void> {
    const hadSnapshot = this.built !== null, stamp = this.startSource(false);
    try {
      this.setBusy(true, '正在读取文件夹…');
      const entries = await pathFilesFromDrop(items);
      if (stamp !== this.loadToken) return;
      if (entries.length === 0) {
        this.setStatus('warn', '拖入的内容中没有读到任何文件。');
        return;
      }
      await this.loadEntries(entries, stamp, hadSnapshot);
    } catch (error) {
      if (stamp === this.loadToken) this.setStatus('error', `读取拖入内容失败：${errorMessage(error)}`);
    } finally {
      if (stamp === this.loadToken) this.setBusy(false);
    }
  }

  setDeviceFilter(text: string): void {
    this.deviceFilter = text;
    this.rerender();
  }

  // ---------- document switching ----------

  /** Left list: show a document in the viewer and drop the selection state. */
  openDocument(documentId: string): void {
    if (this.archiveMode) void this.openScopedDocument(documentId);
    else void this.openDocumentAndWait(documentId);
  }

  private async openDocumentAndWait(documentId: string): Promise<void> {
    if (this.built === null) {
      this.setStatus('warn', '尚未载入快照，无法打开文档。');
      return;
    }
    const nodeId = this.nodes?.openableByUuid.get(documentId);
    if (nodeId === undefined) {
      // An unopenable document must not leave an earlier selection armed: a
      // following 「定位」 would otherwise open and highlight another document.
      this.resetSelectionState();
      try {
        this.viewer.clearSelection();
      } catch (error) {
        this.setStatus('error', `清空高亮时出错：${errorMessage(error)}`);
        return;
      }
      this.rerender();
      this.setStatus(
        'warn',
        '该文档在查看器中没有可渲染节点，无法打开（数据仍列在文档列表中）。',
      );
      return;
    }

    // Switching documents clears the shown selection state; the next click
    // re-validates from scratch (see `selectDevice`).
    this.resetSelectionState();
    this.activeDocumentId = documentId;
    this.viewer.clearSelection();
    this.rerender();

    const token = this.selectionToken;
    let opened = false;
    try {
      opened = await this.viewer.openAndWait(nodeId);
    } catch (error) {
      this.setStatus('error', `打开文档时出错：${errorMessage(error)}`);
      return;
    }
    if (token !== this.selectionToken) return;
    if (!opened) {
      this.setStatus('error', '查看器未能打开该文档（节点不可渲染）。');
      return;
    }
    this.setStatus(
      'info',
      `已打开文档：${this.documentLabel(documentId)}。选择状态已清空，请重新点击器件行。`,
    );
  }

  // ---------- selection ----------

  /**
   * Device row click: gate, and nothing else.
   *
   * `guardSelection` receives the revision currently displayed as
   * `activeRevision`; a refusal selects nothing and touches no canvas state.
   * No viewer call happens here on purpose — see `HIGHLIGHT_RULE_TEXT`.
   */
  selectDevice(deviceId: string, selectionKey?: string): void {
    if (this.archiveMode || selectionKey !== undefined) {
      this.selectScoped(deviceId, selectionKey);
      return;
    }
    const built = this.built;
    if (built === null) {
      this.setStatus('warn', '尚未载入快照，无法选择器件。');
      return;
    }

    const device = this.allDeviceById.get(deviceId);
    if (device === undefined) {
      this.setStatus('error', `当前快照中没有器件 ${deviceId} 的记录（数据未知）。`);
      return;
    }

    const stated = statedText(device.designator);
    const gated = guardSelection(
      built.index,
      {
        snapshotRevision: built.index.snapshotRevision,
        documentId: device.documentId,
        designator: stated === undefined ? '' : stated,
      },
      this.activeRevision,
    );

    this.highlightApplied = false;

    if (gated.status === 'refused') {
      this.decision = gated;
      if (gated.reason === 'stale-snapshot') {
        this.setStatus(
          'warn',
          `该选择已过期，必须重新选择器件（原因代码：${gated.reason}）。画布未做任何改动。`,
        );
        return;
      }
      this.setStatus(
        'warn',
        `选择被拒绝：${REFUSAL_TEXT[gated.reason]}（原因代码：${gated.reason}）`,
      );
      return;
    }

    this.decision = gated;
    this.activeDocumentId = gated.documentId;
    this.setStatus(
      'info',
      `已允许：位号 ${gated.designator}（${gated.confirmed ? '已确认' : '未确认'}）。尚未高亮，点击「定位」才会打开文档、高亮并缩放。`,
    );
  }

  /** Both archive actions resolve against the currently active source, instance and page. */
  private resolveCurrentRow(deviceId: string, key?: string) {
    const board = this.board, intake = this.intake, generation = this.pageGeneration;
    const device = board?.index.deviceById.get(deviceId);
    if (!board || !intake || !device || !generation || !key || this.busy || device.documentId !== this.activeDocumentId ||
        board.provenance.archiveSha256 !== intake.index.digests.archiveSha256 ||
        board.snapshot.projectId !== intake.index.projectId || board.boardRef !== board.snapshot.boardDesignId ||
        board.instanceId !== board.snapshot.boardInstanceId || this.activeRevision !== board.snapshot.snapshotRevision ||
        key !== scopedRowKey(board, generation, device)) return 'stale-scope';
    const documentId = device.documentId, designator = statedText(device.designator) ?? '';
    const decision = resolveScopedDevice(board, { snapshotRevision: this.activeRevision, documentId, designator });
    if (decision.status === 'refused') return decision.reason;
    const objectId = scopedObjectId(documentId, deviceId);
    if (!objectId || decision.deviceId !== deviceId || decision.designator !== designator) return 'wrong-object';
    return { decision, ref: { documentId, designator, objectId }, generation, key };
  }

  private refuseScoped(action: string, reason: string): void {
    this.resetSelectionState();
    this.viewer.clearSelection();
    this.selectionFeedback = `${action}：${reason}`;
    this.setStatus('warn', this.selectionFeedback);
  }

  private selectScoped(deviceId: string, key?: string): void {
    const target = this.resolveCurrentRow(deviceId, key);
    if (typeof target === 'string') return this.refuseScoped('未高亮', target);
    this.scopedHit = null;
    const { ref, decision, generation } = target;
    const result = this.viewer.highlightCurrent(ref, generation);
    if (result.status === 'rejected') return this.refuseScoped('未高亮', result.reason);
    if (result.objectId !== ref.objectId || result.documentId !== ref.documentId || result.designator !== ref.designator ||
        result.generation !== generation || result.kind !== 'component') return this.refuseScoped('未高亮', 'wrong-object');
    this.decision = decision;
    this.highlightApplied = true;
    this.scopedHit = { deviceId, key: target.key, nodeId: result.nodeId };
    this.selectionFeedback = `已高亮 ${ref.designator} · 对象 ${ref.objectId} · ${result.offscreen ? '位于视野外' : '镜头未移动'}`;
    this.setStatus('info', this.selectionFeedback);
  }

  private locateScoped(): void {
    const hit = this.scopedHit;
    if (!hit) { this.setStatus('warn', '请先高亮当前页的器件，再定位。'); return; }
    const target = this.resolveCurrentRow(hit.deviceId, hit.key);
    if (typeof target === 'string') return this.refuseScoped('未定位', target);
    const { ref, generation } = target;
    try {
      const result = this.viewer.locateCurrent(ref, generation);
      if (this.scopedHit !== hit) return;
      if (result.status === 'rejected') {
        const detail = result.fit && !result.fit.applied ? ': ' + result.fit.reason : '';
        return this.refuseScoped('未定位', result.reason + detail);
      }
      if (result.generation !== generation || result.nodeId !== hit.nodeId || result.documentId !== ref.documentId ||
          result.objectId !== ref.objectId || result.designator !== ref.designator || result.kind !== 'component' || !result.fit.applied) {
        return this.refuseScoped('定位结果未确认', 'wrong-object');
      }
      this.selectionFeedback = `已定位 ${ref.designator} · 对象 ${ref.objectId}`;
      this.setStatus('info', this.selectionFeedback + '。按器件本体定位，框外位号与周边电路可能被裁切。');
    } catch (error) {
      if (this.scopedHit === hit) this.refuseScoped('定位出错', errorMessage(error));
    }
  }

  async locate(): Promise<void> {
    if (this.archiveMode) return this.locateScoped();
    // Folder compatibility: open, select by designator, then fit.
    const built = this.built;
    const decision = this.decision;
    if (built === null || decision === null || decision.status !== 'allowed') {
      this.setStatus('warn', '当前没有已允许的选择，无法定位。');
      return;
    }

    const token = ++this.selectionToken;
    this.highlightApplied = false;
    this.rerender();

    const nodeId = this.nodes?.openableByUuid.get(decision.documentId);
    if (nodeId === undefined) {
      this.setStatus(
        'error',
        `快照允许该选择，但查看器中没有该文档的可渲染节点，未高亮。文档标识：${decision.documentId}`,
      );
      return;
    }

    try {
      if (!(await this.viewer.openAndWait(nodeId))) {
        this.setStatus('error', '查看器未能打开该文档，未高亮，视图未改变。');
        return;
      }
    } catch (error) {
      this.setStatus('error', `打开文档时出错：${errorMessage(error)}`);
      return;
    }
    if (token !== this.selectionToken) return;

    let matched = 0;
    try {
      matched = await this.viewer.selectByDesignators([decision.designator]);
    } catch (error) {
      this.setStatus('error', `按位号高亮时出错：${errorMessage(error)}`);
      return;
    }
    if (token !== this.selectionToken) return; // a newer action owns the canvas

    if (matched === 0) {
      // Never fall back to another designator or to the nearest object, and do
      // not fit: a missing highlight must stay visible as a missing highlight.
      this.highlightApplied = false;
      this.rerender();
      this.setStatus(
        'warn',
        `界面未找到该位号（未高亮）：${decision.designator}。视图未做定位。`,
      );
      return;
    }

    this.highlightApplied = true;
    this.rerender();

    let result: FitSelectionResult;
    try {
      result = this.viewer.fitSelection();
    } catch (error) {
      this.setStatus(
        'error',
        `已高亮位号 ${decision.designator}，但定位时出错：${errorMessage(error)}`,
      );
      return;
    }

    if (result.applied) {
      this.setStatus(
        'info',
        `已高亮并定位位号 ${decision.designator}（匹配 ${matched} 个，缩放 ${result.scale.toFixed(3)}，` +
          `边界 ${formatBounds(result)}）。注意：按器件本体范围定位会裁掉框外的位号文本与周边电路。`,
      );
      return;
    }
    // The viewer's own diagnosis is shown verbatim, never paraphrased.
    this.setStatus(
      'warn',
      `已高亮位号 ${decision.designator}（匹配 ${matched} 个），但定位未应用，原因：${result.reason}`,
    );
  }

  clearSelection(): void {
    this.resetSelectionState();
    try {
      this.viewer.clearSelection();
    } catch (error) {
      this.setStatus('error', `清空高亮时出错：${errorMessage(error)}`);
      return;
    }
    this.setStatus('info', '已清空高亮与选择状态。');
  }

  // ---------- loading ----------

  private async loadEntries(entries: readonly PathFile[], stamp: number, hadSnapshot: boolean): Promise<void> {
    this.setBusy(true, '正在读取文件…');
    try {
      const files = await readFilesIntoMap(entries);
      if (stamp !== this.loadToken) return;
      this.skippedFiles.length = 0;
      this.emptyDocumentsText = '';

      // A new snapshot invalidates the previous selection before anything else
      // happens, so no stale selection state can survive the reload.
      this.resetSelectionState();
      this.decision = null;

      const outcome = await buildStudioSnapshot(files);
      if (stamp !== this.loadToken) return;
      if (!outcome.ok) {
        this.built = null;
        this.allDeviceById = new Map();
        this.nodes = null;
        this.activeRevision = '';
        this.activeDocumentId = null;
        // A failed build must not leave the previous model or its highlight
        // on the canvas.
        try {
          this.viewer.clearSelection();
        } catch {
          // the status below already reports the build failure
        }
        this.skippedFiles.push(...outcome.empty.skippedFiles);
        this.emptyDocumentsText = outcome.empty.reason;
        this.setStatus('error', `未能生成快照：${outcome.empty.reason}`);
        return;
      }

      const built = outcome.built;
      this.built = built;
      this.allDeviceById = collectDevices(built.snapshot);
      this.skippedFiles.push(...built.skippedFiles);
      this.activeRevision = built.revision;
      this.activeDocumentId = null;
      this.nodes = null;

      if (stamp !== this.loadToken) return;
      this.setBusy(true, '正在加载到查看器…');
      this.viewer.loadMap(new Map(built.files));
      if (stamp !== this.loadToken) return;

      this.setStatus(
        hadSnapshot ? 'warn' : 'info',
        hadSnapshot
          ? `快照已重载，先前的选择已失效。当前修订：${built.revision}。请重新点击器件行，再用「定位」高亮。`
          : `快照已载入，当前修订：${built.revision}。请先在左侧选择文档。`,
      );
    } catch (error) {
      if (stamp === this.loadToken) this.setStatus('error', `载入快照失败：${errorMessage(error)}`);
    } finally {
      if (stamp === this.loadToken) this.setBusy(false);
    }
  }

  /**
   * The viewer opens the first openable document while loading a model.
   * Highlight the snapshot document that corresponds to that node, without
   * asking the viewer to open anything a second time.
   */
  private syncFirstDocument(nodeId: string | null): void {
    const built = this.built;
    if (built === null || nodeId === null) {
      this.activeDocumentId = null;
      return;
    }
    let active: string | null = null;
    for (const document of built.index.documents) {
      if (document.state !== 'parsed') continue;
      if (this.nodes?.openableByUuid.get(document.documentId) === nodeId) {
        active = document.documentId;
        break;
      }
    }
    this.activeDocumentId = active;
  }

  // ---------- state helpers ----------

  private resetSelectionState(): void {
    this.scopedHit = null;
    this.selectionFeedback = '';
    this.selectionToken += 1;
    this.decision = null;
    this.highlightApplied = false;
  }

  private setBusy(busy: boolean, text?: string): void {
    this.busy = busy;
    if (busy && text !== undefined) this.status = { kind: 'info', text };
    this.rerender();
  }

  private setStatus(kind: StudioStatus['kind'], text: string): void {
    this.status = { kind, text };
    this.rerender();
  }

  private rerender(): void {
    const handler = this.onChange;
    if (handler !== null) handler();
  }

  private documentLabel(documentId: string): string {
    const built = this.built;
    if (built === null) return `文档 ${documentId}`;
    const coverage = built.index.documentById.get(documentId);
    const title = coverage === undefined ? undefined : statedText(coverage.title);
    if (title !== undefined) return title;
    const nodeTitle = this.nodes?.titleByUuid.get(documentId);
    if (nodeTitle !== undefined && nodeTitle.trim() !== '') return nodeTitle;
    const diagnostics = this.diagnosticsFor(documentId);
    if (diagnostics !== undefined && diagnostics.fileName.trim() !== '') return diagnostics.fileName;
    return `文档 ${documentId}`;
  }

  private diagnosticsFor(documentId: string): DocumentDiagnostics | undefined {
    const built = this.built;
    if (built === null) return undefined;
    return built.diagnostics.documents.find((entry) => entry.documentId === documentId);
  }

  private notesFor(documentId: string): number {
    const built = this.built;
    if (built === null) return 0;
    const notes = built.snapshot.coverage.notes;
    if (notes.kind === 'absent') return 0;
    let count = 0;
    for (const note of notes.items) if (note.documentId === documentId) count += 1;
    return count;
  }

  // ---------- view ----------

  view(): StudioView {
    const built = this.built;
    const scope = { archiveMode: this.archiveMode, sourceKey: this.intake?.session.generation ?? null, boards: this.intake?.index.boards ?? [],
      activeBoardRef: this.board?.boardRef ?? null, instanceId: this.board?.instanceId ?? null };

    if (built === null) {
      return {
        ...scope, hasSnapshot: false,
        busy: this.busy,
        revisionText: `缺失（${UNKNOWN}：尚未载入快照）`,
        coverageText: '未知（尚未载入快照）',
        coverageKind: 'unknown',
        totalsText: '缺失（尚未载入快照）',
        originText: '未知（尚未载入快照）',
        status: this.status,
        documents: [],
        deviceGroups: [],
        deviceFilter: this.deviceFilter,
        selectionText: this.selectionText(),
        selectedDeviceText: '未选择器件',
        confirmationText: '未知（尚无选择）',
        canLocate: false,
        canClear: false,
        pins: [],
        diagnostics: [],
        notes: [],
        problems: [],
        skippedFiles: this.skippedFiles,
        emptyDocumentsText: this.emptyDocumentsText,
      };
    }

    return {
      ...scope, hasSnapshot: true,
      busy: this.busy,
      revisionText: built.snapshot.snapshotRevision,
      coverageText: coverageText(built.snapshot, built.index),
      coverageKind: coverageKind(built.snapshot),
      totalsText: totalsText(built),
      originText: originText(built.snapshot),
      status: this.status,
      documents: this.documentRows(built),
      deviceGroups: this.deviceGroups(built),
      deviceFilter: this.deviceFilter,
      selectionText: this.selectionText(),
      selectedDeviceText: this.selectedDeviceText(built),
      confirmationText: this.confirmationText(built),
      canLocate: this.archiveMode ? !this.busy && this.scopedHit !== null : this.decision?.status === 'allowed',
      canClear: this.decision !== null,
      pins: this.pinRows(),
      diagnostics: this.diagnosticsRows(built),
      notes: this.noteRows(built),
      problems: built.diagnostics.problems.slice(),
      skippedFiles: this.skippedFiles,
      emptyDocumentsText: this.emptyDocumentsText,
    };
  }

  private documentRows(built: BuiltSnapshot): DocumentRow[] {
    const rows: DocumentRow[] = [];
    const index = built.index;
    const listed = new Set<string>();

    for (const document of index.documents) {
      listed.add(document.documentId);
      const badge = this.badgeFor(built, document.documentId, document.state);
      const noteCount = this.notesFor(document.documentId);
      const devices = index.devicesByDocument.get(document.documentId);
      rows.push({
        documentId: document.documentId,
        label: this.documentLabel(document.documentId),
        docTypeText: docTypeText(document.docType),
        badge: badge.text,
        badgeKind: badge.kind,
        stateText: stateText(document.state),
        noteText: noteCount === 0 ? '无覆盖说明' : `${noteCount} 条覆盖说明`,
        deviceCountText:
          document.state === 'parsed'
            ? `${devices === undefined ? UNKNOWN : devices.length} 个器件`
            : `器件数量${UNKNOWN}（文档未解析，不代表 0 个器件）`,
        active: document.documentId === this.activeDocumentId,
        openable: this.board ? this.board.documents.some(d => d.documentId === document.documentId) : this.nodes?.openableByUuid.has(document.documentId) ?? false,
      });
    }

    // Documents the snapshot knows exist but never covered. Reported as 未覆盖
    // and explained as unknown — never as "no devices".
    const uncovered = built.snapshot.coverage.uncovered;
    if (uncovered.kind === 'present') {
      for (const documentId of uncovered.items) {
        if (listed.has(documentId)) continue;
        listed.add(documentId);
        rows.push({
          documentId,
          label: `文档 ${documentId}`,
          docTypeText: '未知文档类型',
          badge: '未覆盖',
          badgeKind: 'uncovered',
          stateText: '未覆盖（快照未包含其对象）',
          noteText: '覆盖说明缺失',
          deviceCountText: `器件数量${UNKNOWN}（未覆盖，不代表 0 个器件）`,
          active: false,
          openable: this.nodes?.openableByUuid.has(documentId) ?? false,
        });
      }
    }
    return rows;
  }

  private badgeFor(
    built: BuiltSnapshot,
    documentId: string,
    documentState: string,
  ): { text: string; kind: 'ok' | 'partial' | 'failed' | 'uncovered' } {
    if (documentState === 'failed' || documentState === 'unsupported') {
      return { text: '失败', kind: 'failed' };
    }
    if (documentState !== 'parsed') return { text: '未覆盖', kind: 'uncovered' };
    const covered = built.snapshot.coverage.covered;
    const isCovered = covered.kind === 'present' && covered.items.includes(documentId);
    if (!isCovered) return { text: '未覆盖', kind: 'uncovered' };
    const relatedNotes = this.notesFor(documentId);
    const hasSkipped = hasSkippedWork(this.diagnosticsFor(documentId));
    if (built.index.coverageState === 'complete' && relatedNotes === 0 && !hasSkipped) {
      return { text: '完整', kind: 'ok' };
    }
    return { text: '部分', kind: 'partial' };
  }

  private deviceGroups(built: BuiltSnapshot): DeviceGroup[] {
    const needle = this.deviceFilter.trim().toLowerCase();
    const groups: DeviceGroup[] = [];
    const selectedDeviceId =
      this.decision !== null && this.decision.status === 'allowed' ? this.decision.deviceId : null;

    for (const document of built.index.documents) {
      if (document.state !== 'parsed') continue;
      if (this.board && document.documentId !== this.activeDocumentId) continue;
      const devices = built.index.devicesByDocument.get(document.documentId) ?? [];

      const matched = devices.filter((device) => {
        if (needle === '') return true;
        const designator = statedText(device.designator);
        const haystack = `${designator === undefined ? '' : designator} ${device.deviceId}`.toLowerCase();
        return haystack.includes(needle);
      });

      const rows: DeviceRow[] = [];
      for (const device of matched.slice(0, DEVICE_RENDER_LIMIT)) {
        const designator = statedText(device.designator);
        rows.push({
          deviceId: device.deviceId,
          ...(this.board ? { selectionKey: scopedRowKey(this.board, this.pageGeneration, device) } : {}),
          // Devices without a stated designator stay listed: hiding them would
          // silently shrink the population the operator is inspecting.
          designatorText: designator === undefined ? `位号${UNKNOWN}（缺失）` : designator,
          designatorKnown: designator !== undefined,
          pinsText:
            device.pins.kind === 'absent'
              ? '引脚未知（来源未提供）'
              : device.pins.items.length === 0
                ? '空（0 个引脚）'
                : `${device.pins.items.length} 个引脚`,
          selected: selectedDeviceId === device.deviceId,
        });
      }

      const badge = this.badgeFor(built, document.documentId, document.state);
      groups.push({
        documentId: document.documentId,
        label: this.documentLabel(document.documentId),
        badge: badge.text,
        devices: rows,
        totalText: needle === ''
          ? `共 ${devices.length} 个器件`
          : `筛选命中 ${matched.length} 个 / 共 ${devices.length} 个器件`,
        hiddenCount: Math.max(0, matched.length - rows.length),
      });
    }

    // Orphan devices have no covered document. They are listed rather than
    // dropped, so the operator can see that the guard refuses them by name.
    const orphans: SnapshotDevice[] = [];
    for (const deviceId of built.index.orphanDeviceIds) {
      const device = this.allDeviceById.get(deviceId);
      if (device !== undefined) orphans.push(device);
    }
    if (!this.board && orphans.length > 0) {
      const matchedOrphans = orphans.filter((device) => {
        if (needle === '') return true;
        const designator = statedText(device.designator);
        const haystack =
          `${designator === undefined ? '' : designator} ${device.deviceId}`.toLowerCase();
        return haystack.includes(needle);
      });
      groups.push({
        documentId: '',
        label: '孤立器件（所属文档未出现在快照中，数据未知）',
        badge: '未覆盖',
        devices: matchedOrphans.slice(0, DEVICE_RENDER_LIMIT).map((device) => {
          const designator = statedText(device.designator);
          return {
            deviceId: device.deviceId,
            designatorText: designator === undefined ? `位号${UNKNOWN}（缺失）` : designator,
            designatorKnown: designator !== undefined,
            pinsText:
              device.pins.kind === 'absent'
                ? '引脚未知（来源未提供）'
                : device.pins.items.length === 0
                  ? '空（0 个引脚）'
                  : `${device.pins.items.length} 个引脚`,
            selected: selectedDeviceId === device.deviceId,
          };
        }),
        totalText: `共 ${orphans.length} 个孤立器件`,
        hiddenCount: Math.max(0, matchedOrphans.length - DEVICE_RENDER_LIMIT),
      });
    }
    return groups;
  }

  private pinRows(): PinRow[] {
    const decision = this.decision;
    if (decision === null || decision.status !== 'allowed') return [];
    return decision.pins.map((pin: SnapshotPin) => ({
      pinId: pin.pinId,
      numberText: presenceText(pin.number),
      nameText: presenceText(pin.name),
      netText: presenceText(pin.netName),
    }));
  }

  private selectedDeviceText(built: BuiltSnapshot): string {
    const decision = this.decision;
    if (decision === null) return '未选择器件';
    if (decision.status === 'refused') return `无选择（被拒绝：${decision.reason}）`;
    const device = built.index.deviceById.get(decision.deviceId);
    if (device === undefined)
      return `位号 ${decision.designator} · 器件 ${decision.deviceId} · 明细缺失（${UNKNOWN}）`;
    return [
      `位号 ${decision.designator}`,
      `器件 ${decision.deviceId}`,
      `面 ${presenceText(device.side)}`,
      `层 ${presenceText(device.layer)}`,
      `引脚集合 ${
        device.pins.kind === 'absent'
          ? `缺失（${UNKNOWN}）`
          : device.pins.items.length === 0
            ? '空（0 个引脚）'
            : `${device.pins.items.length} 个`
      }`,
      `文档 ${this.documentLabel(decision.documentId)}`,
    ].join(' · ');
  }

  private confirmationText(built: BuiltSnapshot): string {
    const decision = this.decision;
    if (decision === null) return '未知（尚无选择）';
    if (decision.status === 'refused') return `未知（选择被拒绝：${decision.reason}）`;
    if (decision.confirmed) return `已确认（位号指纹 ${decision.fingerprint.slice(0, 12)}…）`;
    const state = built.index.coverageState;
    const label = state === 'complete' ? '完整' : state === 'partial' ? '部分' : '失败';
    return `未确认（快照覆盖为${label}，此状态下任何器件与引脚都不能作为已确认证据）`;
  }

  private selectionText(): string {
    if (this.archiveMode) return this.selectionFeedback || '尚无选择。点击当前页器件只高亮，不移动视图。';
    const decision = this.decision;
    if (decision === null) return '尚无选择。点击器件行只会校验，画出高亮需要再点「定位」。';
    if (decision.status === 'refused') {
      return `拒绝原因：${REFUSAL_TEXT[decision.reason]}（${decision.reason}）`;
    }
    if (!this.highlightApplied) {
      return `已允许（位号 ${decision.designator}），尚未高亮：点击「定位」才会打开文档并高亮。`;
    }
    return `已高亮并定位：位号 ${decision.designator}（文档 ${this.documentLabel(decision.documentId)}）。`;
  }

  private diagnosticsRows(built: BuiltSnapshot): DiagnosticsRow[] {
    const rows: DiagnosticsRow[] = [];
    for (const entry of built.diagnostics.documents) {
      const parsed = entry.state === 'parsed';
      rows.push({
        documentId: entry.documentId,
        label: entry.fileName.trim() === '' ? `文档 ${entry.documentId}` : entry.fileName,
        stateText: stateText(entry.state),
        segmentsText: String(entry.segments),
        recordsText: String(entry.records),
        badLinesText: String(entry.badLines),
        // A document that never parsed has an unknown device/pin/net count; a 0
        // here would read as "this document has none", which would be false.
        devicesText: parsed ? String(entry.devices) : '未知（文档未解析）',
        pinsText: parsed ? String(entry.pins) : '未知（文档未解析）',
        netsText: parsed ? String(entry.nets) : '未知（文档未解析）',
        skipped: Object.keys(entry.skipped)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          .map((key) => ({ key, count: String(entry.skipped[key]) })),
      });
    }

    const uncovered = built.snapshot.coverage.uncovered;
    if (uncovered.kind === 'present') {
      const known = new Set(rows.map((row) => row.documentId));
      for (const documentId of uncovered.items) {
        if (known.has(documentId)) continue;
        rows.push({
          documentId,
          label: `文档 ${documentId}`,
          stateText: '未覆盖（无解析记录）',
          segmentsText: UNKNOWN,
          recordsText: UNKNOWN,
          badLinesText: UNKNOWN,
          devicesText: '未知（未覆盖）',
          pinsText: '未知（未覆盖）',
          netsText: '未知（未覆盖）',
          skipped: [],
        });
      }
    }
    return rows;
  }

  private noteRows(built: BuiltSnapshot): NoteRow[] {
    const notes = built.snapshot.coverage.notes;
    if (notes.kind === 'absent') return [];
    return notes.items.map((note) => ({
      documentText: this.documentLabel(note.documentId),
      codeText: note.code,
      detailText: note.detail.kind === 'absent' ? '未知（未提供细节）' : presenceText(note.detail),
    }));
  }
}

// ---------- pure helpers ----------

/** Every device the snapshot lists, keyed by id, orphans included. */
function collectDevices(snapshot: BoardSnapshot): ReadonlyMap<string, SnapshotDevice> {
  const map = new Map<string, SnapshotDevice>();
  if (snapshot.devices.kind !== 'present') return map;
  for (const device of snapshot.devices.items) {
    if (!map.has(device.deviceId)) map.set(device.deviceId, device);
  }
  return map;
}

function hasSkippedWork(diagnostics: DocumentDiagnostics | undefined): boolean {
  if (diagnostics === undefined) return false;
  if (diagnostics.badLines > 0) return true;
  // `Object.values` keeps this safe under `noUncheckedIndexedAccess`: reading
  // counts by key would yield `number | undefined` and invite a fake zero.
  for (const count of Object.values(diagnostics.skipped)) {
    if (count > 0) return true;
  }
  return false;
}

function coverageKind(snapshot: BoardSnapshot): 'ok' | 'partial' | 'failed' {
  const state = snapshot.coverage.state;
  if (state === 'complete') return 'ok';
  if (state === 'partial') return 'partial';
  return 'failed';
}

function coverageText(snapshot: BoardSnapshot, index: SnapshotIndex): string {
  const state = snapshot.coverage.state;
  const label = state === 'complete' ? '完整' : state === 'partial' ? '部分' : '失败';
  const covered = snapshot.coverage.covered;
  const uncovered = snapshot.coverage.uncovered;
  const notes = snapshot.coverage.notes;
  const coveredCount = covered.kind === 'present' ? String(covered.items.length) : UNKNOWN;
  const uncoveredCount = uncovered.kind === 'present' ? String(uncovered.items.length) : UNKNOWN;
  const noteCount = notes.kind === 'present' ? String(notes.items.length) : UNKNOWN;
  const confirmable =
    index.coverageState === 'complete' ? '器件可确认' : '器件不可确认（覆盖不完整）';
  return `${label} · 已覆盖 ${coveredCount} 篇 · 未覆盖 ${uncoveredCount} 篇 · 说明 ${noteCount} 条 · ${confirmable}`;
}

function totalsText(built: BuiltSnapshot): string {
  const snapshot = built.snapshot;
  const documents =
    snapshot.documents.kind === 'present' ? String(snapshot.documents.items.length) : UNKNOWN;
  let pins = UNKNOWN;
  let devices = UNKNOWN;
  if (snapshot.devices.kind === 'present') {
    devices = String(snapshot.devices.items.length);
    let total = 0;
    for (const device of snapshot.devices.items) {
      if (device.pins.kind === 'present') total += device.pins.items.length;
    }
    pins = String(total);
  }
  const nets = snapshot.nets.kind === 'present' ? String(snapshot.nets.items.length) : UNKNOWN;
  return `文档 ${documents} 篇 · 器件 ${devices} 个 · 引脚 ${pins} 个 · 网络 ${nets} 个 · 孤立器件 ${built.index.orphanDeviceIds.length} 个`;
}

function originText(snapshot: BoardSnapshot): string {
  const exporter = snapshot.origin.exporterVersion;
  const exporterText = exporter.kind === 'absent' ? `未告知（${UNKNOWN}）` : presenceText(exporter);
  const files = snapshot.origin.files;
  const fileCount = files.kind === 'present' ? String(files.items.length) : UNKNOWN;
  const freshness =
    snapshot.freshness === 'undetermined' ? `未判定（${UNKNOWN}）` : snapshot.freshness;
  return `采集于 ${snapshot.capturedAt} · 导出器 ${exporterText} · 来源文件 ${fileCount} 份 · 新鲜度 ${freshness}`;
}

function formatBounds(result: Extract<FitSelectionResult, { applied: true }>): string {
  const { minX, minY, maxX, maxY } = result.bounds;
  return `${minX.toFixed(1)},${minY.toFixed(1)} → ${maxX.toFixed(1)},${maxY.toFixed(1)}`;
}

export { errorMessage };
