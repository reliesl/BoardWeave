/**
 * DOM rendering for the minimal studio.
 *
 * The page is built once (skeleton, controls, layout), then `render()` rewrites
 * only the parts that depend on state. No framework, no virtual DOM: every list
 * is rebuilt from the `StudioView` the state machine produces, so what is shown
 * is exactly what the state machine decided.
 *
 * All text is Simplified Chinese; every value that is unknown is written as
 * 未知 / 缺失 / 空 rather than shown as a blank cell or a dash.
 */

import { WorkspaceBench } from './workbench.ts';
import { RelationCanvas } from './relationCanvas.ts';
import { errorMessage, HIGHLIGHT_RULE_TEXT } from './studio.ts';
import type { Studio, StudioView, StudioStatus } from './studio.ts';

/** The C4 limitation, stated permanently: it is not fixed in this version. */
const C4_BANNER_TEXT =
  '已知限制（C4）：按器件本体范围定位会裁掉框外位号与周边电路，本版本不修复。';

/** Purpose the page states about itself; it is a read-only local viewer. */
const PURPOSE_TEXT =
  '在本地查看板图、规划接线与核查路径。规划仅在本次会话保存，不写回源文件。';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function section(title: string, hint?: string): { root: HTMLElement; body: HTMLElement } {
  const root = el('section', 'panel');
  const head = el('div', 'panel-head');
  head.append(el('h2', 'panel-title', title));
  if (hint !== undefined) head.append(el('span', 'panel-hint', hint));
  const body = el('div', 'panel-body');
  root.append(head, body);
  return { root, body };
}

function chip(text: string, kind: string): HTMLElement {
  return el('span', `chip chip-${kind}`, text);
}

/** A labelled value row; the value is always stated, never left blank. */
function field(label: string, value: unknown): HTMLElement {
  const row = el('div', 'field');
  row.append(el('span', 'field-label', label));
  const text = value === null || value === undefined || value === '' ? '未知' : String(value);
  row.append(el('span', 'field-value', text));
  return row;
}

/**
 * Builds the state machine on the canvas host this class owns.
 *
 * The page has to exist before `createViewer` can attach to it, and the state
 * machine owns the viewer, so the UI hands its own host to the factory instead
 * of receiving an already-built `Studio`.
 */
export type StudioFactory = (viewerHost: HTMLElement) => Studio;

export class StudioUi {
  private readonly studio: Studio;
  private readonly relation: RelationPanel;
  private readonly root: HTMLElement;

  private readonly input: HTMLInputElement;
  private readonly archiveInput: HTMLInputElement;
  private readonly boardLabel: HTMLLabelElement;
  private readonly boardPicker: HTMLSelectElement;
  private readonly canvasHint: HTMLElement;
  private readonly canvasPrompt: HTMLElement;
  private readonly dropZone: HTMLElement;
  private readonly reloadButton: HTMLButtonElement;
  private readonly filterInput: HTMLInputElement;
  private readonly locateButton: HTMLButtonElement;
  private readonly clearButton: HTMLButtonElement;

  private readonly statusLine: HTMLElement;
  private readonly coverageChip: HTMLElement;
  private readonly revisionText: HTMLElement;
  private readonly totalsText: HTMLElement;
  private readonly originText: HTMLElement;
  private readonly selectionLine: HTMLElement;
  private readonly noticeLine: HTMLElement;

  private readonly documentList: HTMLElement;
  private readonly deviceList: HTMLElement;
  private readonly deviceSummary: HTMLElement;
  private readonly detailBody: HTMLElement;
  private readonly diagnosticsBody: HTMLElement;
  private readonly notesBody: HTMLElement;
  private readonly problemsBody: HTMLElement;
  private readonly skippedBody: HTMLElement;
  private readonly viewerHost: HTMLElement;

  constructor(factory: StudioFactory, mount: HTMLElement) {
    this.root = mount;

    // ---- top bar: title, purpose, banner ----
    const header = el('header', 'topbar');
    const titles = el('div', 'topbar-titles');
    titles.append(el('h1', 'app-title', 'BoardWeave 只读工作室'));
    titles.append(el('p', 'app-purpose', PURPOSE_TEXT));
    header.append(titles);

    const controls = el('div', 'topbar-controls');
    const archiveLabel = el('label', 'file-label');
    archiveLabel.append(el('span', 'file-label-text', '打开工程包'));
    this.archiveInput = el('input', 'file-input');
    this.archiveInput.type = 'file';
    this.archiveInput.accept = '.epro2';
    this.archiveInput.setAttribute('aria-label', '打开 .epro2 工程包');
    archiveLabel.append(this.archiveInput);
    controls.append(archiveLabel);
    const label = el('label', 'file-label');
    label.append(el('span', 'file-label-text', '选择文件夹'));
    this.input = el('input');
    this.input.type = 'file';
    this.input.multiple = true;
    this.input.setAttribute('webkitdirectory', '');
    this.input.setAttribute('directory', '');
    this.input.className = 'file-input';
    this.input.setAttribute('aria-label', '选择包含工程文档的文件夹');
    label.append(this.input);
    controls.append(label);

    this.reloadButton = el('button', 'button', '重新载入');
    this.reloadButton.type = 'button';
    this.reloadButton.title = '重新读取文件夹并重建快照（先前的选择会失效）';
    this.reloadButton.disabled = true;
    controls.append(this.reloadButton);

    this.clearButton = el('button', 'button button-quiet', '清空高亮');
    this.clearButton.type = 'button';
    this.clearButton.disabled = true;
    controls.append(this.clearButton);

    this.locateButton = el('button', 'button button-primary', '定位');
    this.locateButton.type = 'button';
    this.locateButton.title = '打开该文档、按位号高亮并缩放到该器件（会裁掉框外内容）';
    this.locateButton.disabled = true;
    controls.append(this.locateButton);
    header.append(controls);
    this.root.append(header);

    // ---- the permanent C4 banner ----
    const banner = el('div', 'banner banner-limit');
    banner.setAttribute('role', 'note');
    banner.append(el('span', 'banner-tag', '已知限制'));
    banner.append(el('span', 'banner-text', C4_BANNER_TEXT));
    this.root.append(banner);

    // ---- drop zone ----
    this.dropZone = el('div', 'dropzone');
    this.dropZone.setAttribute('tabindex', '0');
    this.dropZone.setAttribute('role', 'button');
    this.dropZone.append(el('p', 'dropzone-title', '把工程文件夹拖到这里，或使用上方的「选择文件夹」'));
    this.dropZone.append(
      el(
        'p',
        'dropzone-hint',
        '支持包含 .epro2 / .eprj3 工程的文件夹；只有 .esch2 与 .epcb2 文档会进入快照。文件只在本页内存中读取。',
      ),
    );
    this.root.append(this.dropZone);

    // ---- summary strip ----
    const summary = el('div', 'summary');
    const summaryTop = el('div', 'summary-row');
    this.coverageChip = chip('未知（尚未载入快照）', 'unknown');
    summaryTop.append(el('span', 'summary-label', '覆盖状态'), this.coverageChip);
    summary.append(summaryTop);
    this.revisionText = el('p', 'summary-line', '修订：缺失（尚未载入快照）');
    this.totalsText = el('p', 'summary-line', '合计：缺失（尚未载入快照）');
    this.originText = el('p', 'summary-line', '来源：未知（尚未载入快照）');
    summary.append(this.revisionText, this.totalsText, this.originText);
    this.statusLine = el('p', 'status status-info', '');
    this.statusLine.setAttribute('role', 'status');
    this.statusLine.setAttribute('aria-live', 'polite');
    this.selectionLine = el('p', 'selection-line', '尚无选择。');
    this.noticeLine = el('p', 'notice-line', '');
    summary.append(this.statusLine, this.selectionLine, this.noticeLine);
    this.root.append(summary);

    // ---- main three-column layout ----
    const main = el('div', 'layout');

    // left: documents
    const docs = section('文档', '快照中的文档与覆盖状态');
    this.boardLabel = el('label', 'board-label', '当前板');
    this.boardPicker = el('select', 'board-picker');
    this.boardPicker.setAttribute('aria-label', '选择板');
    this.boardLabel.append(this.boardPicker);
    docs.body.append(this.boardLabel);
    this.documentList = el('ul', 'doc-list');
    docs.body.append(this.documentList);
    main.append(docs.root);

    // middle: viewer
    const viewerPanel = el('section', 'panel panel-viewer');
    const viewerHead = el('div', 'panel-head');
    viewerHead.append(el('h2', 'panel-title', '画布'));
    this.canvasHint = el('span', 'panel-hint', HIGHLIGHT_RULE_TEXT);
    viewerHead.append(this.canvasHint);
    viewerPanel.append(viewerHead);
    this.viewerHost = el('div', 'viewer-host');
    this.viewerHost.id = 'viewer-host';
    const canvasArea = el('div', 'canvas-area');
    this.canvasPrompt = el('p', 'canvas-prompt');
    this.canvasPrompt.hidden = true;
    canvasArea.append(this.viewerHost, this.canvasPrompt);
    viewerPanel.append(canvasArea);
    main.append(viewerPanel);

    // right: device tree + details + diagnostics
    const right = el('div', 'right-column');

    const devices = section('器件', '按文档分组；点击一行执行选择校验');
    const filterRow = el('div', 'filter-row');
    this.filterInput = el('input', 'filter-input');
    this.filterInput.type = 'search';
    this.filterInput.placeholder = '按位号或器件标识筛选';
    this.filterInput.setAttribute('aria-label', '按位号或器件标识筛选');
    filterRow.append(this.filterInput);
    this.deviceSummary = el('p', 'device-summary', '尚无器件。');
    devices.body.append(filterRow, this.deviceSummary);
    this.deviceList = el('div', 'device-groups');
    devices.body.append(this.deviceList);
    right.append(devices.root);

    const detail = section('选中器件的引脚', '缺失、空与未知分开显示');
    this.detailBody = el('div', 'detail-body');
    detail.body.append(this.detailBody);
    right.append(detail.root);

    const diagnostics = section('诊断', '每篇文档的解析计数与跳过原因');
    this.diagnosticsBody = el('div', 'diagnostics-body');
    diagnostics.body.append(this.diagnosticsBody);
    right.append(diagnostics.root);

    const notes = section('覆盖说明', '快照自己报告的覆盖问题');
    this.notesBody = el('div', 'notes-body');
    notes.body.append(this.notesBody);
    right.append(notes.root);

    const problems = section('转换问题', '转换器报告的问题原文');
    this.problemsBody = el('ul', 'problems-body');
    problems.body.append(this.problemsBody);
    right.append(problems.root);

    const skipped = section('未纳入快照的文件', '存在但无法成为快照文档');
    this.skippedBody = el('ul', 'skipped-body');
    skipped.body.append(this.skippedBody);
    right.append(skipped.root);

    main.append(right);
    this.root.append(main);

    // The canvas host now exists, so the state machine (and the viewer it owns)
    // can be created on it exactly once.
    this.studio = factory(this.viewerHost);
    this.relation = new RelationPanel(this.studio, this.root, controls, main, () => this.render());

    // ---- wiring ----
    this.input.addEventListener('change', () => {
      const files = this.input.files;
      if (files === null) return;
      void this.studio.openFromPicker(files);
      // Allow re-picking the same folder after a reload.
      this.input.value = '';
    });

    this.archiveInput.addEventListener('change', () => {
      const file = this.archiveInput.files?.item(0);
      this.archiveInput.value = '';
      if (file) void this.studio.openArchive(file);
    });
    this.boardPicker.addEventListener('change', () => {
      if (this.boardPicker.value) this.studio.chooseBoard(this.boardPicker.value);
    });
    this.reloadButton.addEventListener('click', () => {
      (this.studio.view().archiveMode ? this.archiveInput : this.input).click();
    });

    this.dropZone.addEventListener('click', () => {
      this.input.click();
    });
    this.dropZone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.input.click();
      }
    });

    const prevent = (event: DragEvent): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    this.dropZone.addEventListener('dragover', (event) => {
      prevent(event);
      this.dropZone.classList.add('dropzone-active');
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy';
    });
    this.dropZone.addEventListener('dragleave', (event) => {
      prevent(event);
      this.dropZone.classList.remove('dropzone-active');
    });
    this.dropZone.addEventListener('drop', (event) => {
      prevent(event);
      this.dropZone.classList.remove('dropzone-active');
      const transfer = event.dataTransfer;
      if (transfer === null) {
        this.studio.setDeviceFilter(this.studio.view().deviceFilter);
        return;
      }
      void this.studio.openFromDrop(transfer.items);
    });

    // Dropping anywhere on the page is the same action, so a missed drop zone
    // does not open the file in a new tab.
    for (const type of ['dragover', 'drop'] as const) {
      window.addEventListener(type, (event) => {
        if (event.dataTransfer === null) return;
        event.preventDefault();
      });
    }

    this.filterInput.addEventListener('input', () => {
      this.studio.setDeviceFilter(this.filterInput.value);
    });

    this.locateButton.addEventListener('click', () => {
      // `locate` handles its own failures and reports them in the status line;
      // a rejected promise here would only duplicate that message.
      void this.studio.locate();
    });

    this.clearButton.addEventListener('click', () => {
      this.studio.clearSelection();
    });

    this.studio.onChange = () => this.render();
    this.render();
  }

  /** The element the viewer is created on; must exist before `createViewer`. */
  get mountPoint(): HTMLElement {
    return this.viewerHost;
  }

  render(): void {
    const view = this.studio.view();
    const shared = this.relation.sync(view);
    this.clearButton.hidden = this.locateButton.hidden = shared;
    if (shared) { this.archiveInput.disabled=this.input.disabled=this.reloadButton.disabled=view.busy; return; }
    this.renderStatus(view);
    this.renderDocuments(view);
    this.renderDevices(view);
    this.renderDetail(view);
    this.renderDiagnostics(view);
    this.renderNotes(view);
    this.renderProblems(view);
    this.renderSkipped(view);

    const activePage = view.documents.find((doc) => doc.active);
    this.canvasHint.textContent = view.archiveMode ? '点击当前页器件仅高亮，不居中、不缩放。' : HIGHLIGHT_RULE_TEXT;
    const waiting = view.archiveMode && !activePage;
    this.canvasPrompt.hidden = !waiting;
    this.viewerHost.style.visibility = waiting ? 'hidden' : '';
    this.canvasPrompt.textContent = view.activeBoardRef ? '选择左侧文档以打开画布。' : '先选择板，再选择文档。';
    this.archiveInput.disabled = this.input.disabled = view.busy;
    this.reloadButton.title = view.archiveMode ? '重新选择工程包' : '重新选择文件夹';
    this.reloadButton.disabled = view.busy;
    this.locateButton.disabled = view.busy || !view.canLocate;
    this.clearButton.disabled = view.busy || !view.canClear;
    this.filterInput.disabled = view.busy || !view.hasSnapshot || (view.archiveMode && !activePage);
    this.locateButton.title = view.archiveMode ? '只定位当前页已高亮的器件，不切页、不重新选择（可能裁掉框外内容）' : '打开文档并缩放到器件（可能裁掉框外内容）';
    if (this.filterInput.value !== view.deviceFilter && document.activeElement !== this.filterInput) {
      this.filterInput.value = view.deviceFilter;
    }
  }

  private renderStatus(view: StudioView): void {
    this.statusLine.className = `status status-${statusKind(view.status)}`;
    this.statusLine.textContent = view.status.text;
    this.selectionLine.textContent = view.selectionText;

    this.coverageChip.textContent = view.coverageText;
    this.coverageChip.className = `chip chip-${view.coverageKind}`;

    this.revisionText.textContent = `修订：${view.revisionText}`;
    this.totalsText.textContent = `合计：${view.totalsText}`;
    this.originText.textContent = `来源：${view.originText}`;

    const notices: string[] = [];
    if (view.emptyDocumentsText !== '') notices.push(view.emptyDocumentsText);
    this.noticeLine.textContent = notices.join(' ');
    this.noticeLine.hidden = notices.length === 0;
  }

  private renderDocuments(view: StudioView): void {
    this.boardLabel.hidden = !view.archiveMode;
    this.boardPicker.replaceChildren(new Option('请选择板', ''));
    this.boardPicker.options[0].disabled = true;
    for (const board of view.boards) this.boardPicker.add(new Option(board.title, board.boardRef));
    this.boardPicker.value = view.activeBoardRef ?? '';
    this.boardPicker.disabled = view.busy || !view.boards.length;
    this.documentList.replaceChildren();
    if (view.documents.length === 0) {
      const empty = el('li', 'empty', view.archiveMode ? (view.activeBoardRef ? '当前板没有可列出的文档。' : '选择板后显示其文档。') : '文档列表为空（尚未载入快照）。');
      this.documentList.append(empty);
      return;
    }
    for (const document of view.documents) {
      const item = el('li', 'doc-item');
      if (document.active) item.classList.add('doc-item-active');

      const button = el('button', 'doc-button');
      button.type = 'button';
      button.disabled = view.busy || !document.openable;
      button.setAttribute('aria-pressed', String(document.active));
      button.title = document.label;
      if (!document.openable) {
        button.title = '查看器中没有该文档的可渲染节点；数据仍列在此处。';
      }

      const head = el('div', 'doc-head');
      head.append(el('span', 'doc-title', document.label));
      head.append(chip(document.badge, document.badgeKind));
      button.append(head);

      const meta = el('div', 'doc-meta');
      meta.append(el('span', 'doc-type', document.docTypeText));
      meta.append(el('span', 'doc-sep', '·'));
      meta.append(el('span', 'doc-devices', document.deviceCountText));
      button.append(meta);

      button.append(el('div', 'doc-state', `状态：${document.stateText}`));
      button.append(el('div', 'doc-notes', `覆盖：${document.noteText}`));
      if (!document.openable) button.append(el('div', 'doc-warn', '不可在画布中渲染'));

      button.addEventListener('click', () => {
        this.studio.openDocument(document.documentId);
      });

      item.append(button);
      this.documentList.append(item);
    }
  }

  private renderDevices(view: StudioView): void {
    const scrollTop = this.deviceList.scrollTop;
    const focusedId = this.deviceList.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.deviceId : undefined;
    let restoreFocus: HTMLButtonElement | undefined;
    this.deviceList.replaceChildren();
    if (view.archiveMode && !view.documents.some((doc) => doc.active)) {
      this.deviceSummary.textContent = '打开文档后可按位号筛选器件。';
      return;
    }
    if (!view.hasSnapshot) {
      this.deviceSummary.textContent = '尚无器件（尚未载入快照）。';
      return;
    }
    if (view.deviceGroups.length === 0) {
      this.deviceSummary.textContent =
        '没有已解析的文档，因此没有器件列表。器件数量为未知，不代表 0 个器件。';
      return;
    }

    let rendered = 0;
    for (const group of view.deviceGroups) {
      rendered += group.devices.length;
    }
    this.deviceSummary.textContent =
      view.deviceFilter.trim() === ''
        ? `共显示 ${rendered} 个器件，分布在 ${view.deviceGroups.length} 篇已解析文档中。`
        : `筛选「${view.deviceFilter}」命中 ${rendered} 个器件。`;

    for (const group of view.deviceGroups) {
      const details = el('details', 'device-group');
      details.open = view.deviceGroups.length <= 2 || group.devices.some((row) => row.selected || row.deviceId === focusedId);
      const summaryRow = el('summary', 'device-group-head');
      summaryRow.append(el('span', 'device-group-title', group.label));
      summaryRow.append(chip(group.badge, group.badge === '完整' ? 'ok' : group.badge === '部分' ? 'partial' : group.badge === '失败' ? 'failed' : 'uncovered'));
      summaryRow.append(el('span', 'device-group-count', group.totalText));
      details.append(summaryRow);

      if (group.devices.length === 0) {
        details.append(el('p', 'empty', '该文档没有匹配的器件。'));
      }
      const list = el('ul', 'device-list');
      for (const device of group.devices) {
        const item = el('li', 'device-item');
        if (device.selected) item.classList.add('device-item-selected');
        const button = el('button', 'device-button');
        button.type = 'button';
        button.dataset.deviceId = device.deviceId;
        button.setAttribute('aria-pressed', String(device.selected));
        button.title = `${device.designatorText} · ${device.deviceId}`;
        if (device.deviceId === focusedId) restoreFocus = button;
        button.append(el('span', 'device-designator', device.designatorText));
        if (device.selected) button.append(el('span', 'selected-label', '已选'));
        button.append(el('span', 'device-pins', device.pinsText));
        if (!device.designatorKnown) button.classList.add('device-button-unknown');
        button.addEventListener('click', () => {
          // The row passes identity only: the state machine looks the device up
          // in its own snapshot, so a stale row can never select a stale device.
          this.studio.selectDevice(device.deviceId, device.selectionKey);
        });
        item.append(button);
        list.append(item);
      }
      details.append(list);
      if (group.hiddenCount > 0) {
        details.append(
          el('p', 'empty', `另有 ${group.hiddenCount} 个器件未在此列出（列表上限），可用筛选缩小范围。`),
        );
      }
      this.deviceList.append(details);
    }
    this.deviceList.scrollTop = scrollTop;
    restoreFocus?.focus({ preventScroll: true });
    // Only move the list, never the page or the viewer, to keep its focused row visible.
    if (restoreFocus) {
      const row = restoreFocus.getBoundingClientRect();
      const list = this.deviceList.getBoundingClientRect();
      if (row.top < list.top) this.deviceList.scrollTop += row.top - list.top;
      else if (row.bottom > list.bottom) this.deviceList.scrollTop += row.bottom - list.bottom;
    }
  }

  private renderDetail(view: StudioView): void {
    this.detailBody.replaceChildren();
    this.detailBody.append(field('器件', view.selectedDeviceText));
    this.detailBody.append(field('确认', view.confirmationText));

    if (view.pins.length === 0) {
      const note = view.canLocate || view.deviceGroups.some((group) => group.devices.some((row) => row.selected))
        ? '该器件没有可显示的引脚（快照未提供引脚集合）。'
        : '尚未选择器件，或选择未被允许。';
      this.detailBody.append(el('p', 'empty', note));
      return;
    }

    const table = el('table', 'pin-table');
    const head = el('thead');
    const headRow = el('tr');
    for (const title of ['引脚标识', '编号', '名称', '网络']) {
      headRow.append(el('th', undefined, title));
    }
    head.append(headRow);
    table.append(head);

    const body = el('tbody');
    for (const pin of view.pins) {
      const row = el('tr');
      row.append(el('td', 'mono', pin.pinId));
      row.append(el('td', undefined, pin.numberText));
      row.append(el('td', undefined, pin.nameText));
      row.append(el('td', undefined, pin.netText));
      body.append(row);
    }
    table.append(body);
    this.detailBody.append(table);
  }

  private renderDiagnostics(view: StudioView): void {
    this.diagnosticsBody.replaceChildren();
    if (view.diagnostics.length === 0) {
      this.diagnosticsBody.append(el('p', 'empty', '没有诊断记录（尚未载入快照）。'));
      return;
    }
    for (const row of view.diagnostics) {
      const block = el('div', 'diag-block');
      block.append(el('h3', 'diag-title', row.label));
      block.append(el('p', 'diag-state', `状态：${row.stateText}`));

      const counts = el('dl', 'diag-counts');
      const pairs: [string, string][] = [
        ['段', row.segmentsText],
        ['记录', row.recordsText],
        ['坏行', row.badLinesText],
        ['器件', row.devicesText],
        ['引脚', row.pinsText],
        ['网络', row.netsText],
      ];
      for (const [key, value] of pairs) {
        counts.append(el('dt', undefined, key));
        counts.append(el('dd', undefined, value));
      }
      block.append(counts);

      if (row.skipped.length === 0) {
        block.append(el('p', 'diag-skipped', '跳过项：无'));
      } else {
        const skipped = el('ul', 'diag-skip-list');
        for (const entry of row.skipped) {
          skipped.append(el('li', undefined, `${entry.key}：${entry.count}`));
        }
        block.append(el('p', 'diag-skipped', '跳过项：'), skipped);
      }
      this.diagnosticsBody.append(block);
    }
  }

  private renderNotes(view: StudioView): void {
    this.notesBody.replaceChildren();
    if (view.notes.length === 0) {
      this.notesBody.append(el('p', 'empty', '没有覆盖说明（或尚未载入快照）。'));
      return;
    }
    const list = el('ul', 'note-list');
    for (const note of view.notes) {
      const item = el('li', 'note-item');
      item.append(el('span', 'note-doc', note.documentText));
      item.append(el('span', 'note-code mono', note.codeText));
      item.append(el('span', 'note-detail', note.detailText));
      list.append(item);
    }
    this.notesBody.append(list);
  }

  private renderProblems(view: StudioView): void {
    this.problemsBody.replaceChildren();
    if (view.problems.length === 0) {
      this.problemsBody.append(el('li', 'empty', '转换器没有报告问题。'));
      return;
    }
    for (const problem of view.problems) {
      this.problemsBody.append(el('li', 'problem-item', problem));
    }
  }

  private renderSkipped(view: StudioView): void {
    this.skippedBody.replaceChildren();
    if (view.skippedFiles.length === 0) {
      this.skippedBody.append(el('li', 'empty', '没有被跳过的文件。'));
      return;
    }
    for (const skipped of view.skippedFiles) {
      const item = el('li', 'skipped-item');
      item.append(el('span', 'skipped-path mono', skipped.path));
      item.append(el('span', 'skipped-reason', skipped.reason));
      this.skippedBody.append(item);
    }
  }
}

function statusKind(status: StudioStatus): string {
  if (status.kind === 'error') return 'error';
  if (status.kind === 'warn') return 'warn';
  return 'info';
}

/**
 * The row carries display data only; identity is the device id, which the state
 * machine resolves against its own snapshot. Nothing here re-derives a device.
 */
export { C4_BANNER_TEXT, PURPOSE_TEXT, errorMessage };

/** Controls stay mounted while either the camera or a board moves. */
class RelationPanel {
  private readonly bench:WorkspaceBench;
  private readonly panel=el('section','relation-panel panel');
  private readonly host=el('div','relation-canvas-host');
  private readonly board=el('select','board-picker');
  private readonly pcb=el('select','board-picker');
  private readonly active=el('select','board-picker');
  private readonly state=el('p','relation-state');
  private readonly selection=el('p','relation-selection');
  private readonly message=el('p','relation-message');
  private readonly source=el('div','relation-source');
  private readonly pins=el('section','relation-pin-section');
  private readonly pinTable=el('table','relation-pins');
  private readonly pinList=el('tbody');
  private readonly owner=el('select','board-picker');
  private readonly choices=el('div','relation-choices');
  private readonly pinCount=el('p','relation-pin-count');
  private readonly locatePad:HTMLButtonElement; private readonly pinMode:HTMLButtonElement; private readonly compMode:HTMLButtonElement;
  private rowStamp=''; private ownerStamp='';
  private readonly single:HTMLButtonElement; private readonly shared:HTMLButtonElement; private readonly addButton:HTMLButtonElement;
  private readonly controls:{b:HTMLButtonElement;when:'scene'|'instance'|'undo'}[]=[];
  private readonly receipts=new Map<string,{boardRef:string;doc:string;revision:string;digest:string;archive:string;coverage:string}>();
  private canvas:RelationCanvas|null=null; private key:string|null=null; private enabled=false; private serial=0; private error=''; private inventory:StudioView['boards']=[];
  constructor(private studio:Studio,private mount:HTMLElement,bar:HTMLElement,main:HTMLElement,refresh:()=>void){
    const button=(parent:HTMLElement,text:string,fn:()=>void)=>{const b=el('button','button',text);b.type='button';b.onclick=fn;parent.append(b);return b;};
    const modes=el('div','relation-modes');modes.setAttribute('role','group');modes.setAttribute('aria-label','工作区模式');bar.append(modes);
    this.single=button(modes,'单板查看',()=>{this.enabled=false;refresh();});this.shared=button(modes,'关系画布',()=>{this.enabled=true;refresh();});
    this.panel.hidden=true;main.after(this.panel);const entry=el('div','relation-entry');entry.append(el('h2','panel-title','关系画布'));
    const picker=(parent:HTMLElement,text:string,s:HTMLSelectElement)=>{const l=el('label','board-label',text);s.setAttribute('aria-label',text);l.append(s);parent.append(l);};
    picker(entry,'关系画布板设计',this.board);picker(entry,'关系画布 PCB 文档',this.pcb);this.addButton=button(entry,'添加板实例',()=>this.run(()=>this.add(this.board.value,this.pcb.value)));
    const body=el('div','relation-work'),rail=el('aside','relation-inspector');body.append(this.host,rail);this.host.setAttribute('aria-label','多板关系画布');
    const group=(t:string)=>{const g=el('section','relation-group'),buttons=el('div','relation-actions');g.append(el('h3','panel-title',t),buttons);rail.append(g);return buttons;};
    const act=(p:HTMLElement,t:string,when:'scene'|'instance'|'undo',op:(c:RelationCanvas)=>void)=>this.controls.push({when,b:button(p,t,()=>this.run(()=>{if(this.canvas)op(this.canvas);}))});
    const tools=el('div','relation-pick-mode');tools.setAttribute('role','group');tools.setAttribute('aria-label','画布选择模式');entry.append(tools);
    this.compMode=button(tools,'器件模式',()=>this.run(()=>this.canvas?.setPickMode('component')));this.pinMode=button(tools,'引脚模式',()=>this.run(()=>this.canvas?.setPickMode('pin')));
    this.pins.append(el('h3','panel-title','引脚表'));picker(this.pins,'查阅器件',this.owner);this.owner.onchange=()=>this.run(()=>this.canvas?.showPins(this.owner.value));
    const cap=el('caption',undefined,'当前实例 · 来源引脚');this.pinTable.append(cap);const hr=el('tr');for(const title of ['源针号','引脚名称','网络']){const th=el('th',undefined,title);th.scope='col';hr.append(th);}const thead=el('thead');thead.append(hr);this.pinTable.append(thead,this.pinList);
    this.pins.append(this.pinCount,this.pinTable,this.choices);this.locatePad=button(this.pins,'定位到焊盘',()=>this.run(()=>this.canvas?.locatePin()));rail.append(this.pins);
    const g=group('共享镜头');act(g,'适应全部','scene',c=>c.fitAll());act(g,'放大全局','scene',c=>c.zoomCamera(1.25));act(g,'缩小全局','scene',c=>c.zoomCamera(.8));
    for(const [t,x,y] of [['画布左移',-40,0],['画布右移',40,0],['画布上移',0,-40],['画布下移',0,40]] as const)act(g,t,'scene',c=>c.panCamera(x,y));
    const a=group('活动实例');picker(a,'活动板实例',this.active);act(a,'复制活动实例','instance',c=>{const id=c.view().activeId,r=id&&this.receipts.get(id);if(r)this.add(r.boardRef,r.doc);});act(a,'移除活动实例','instance',c=>{const id=c.view().activeId;c.removeActive();if(id)this.receipts.delete(id);});
    act(a,'放大实例','instance',c=>c.zoomActive(2));act(a,'缩小实例','instance',c=>c.zoomActive(.5));act(a,'恢复 ×1','instance',c=>c.resetActiveScale());act(a,'翻面','instance',c=>c.flipActive());
    const m=group('摆放位置');for(const [t,x,y] of [['左移 1 mm',-1,0],['右移 1 mm',1,0],['上移 1 mm',0,-1],['下移 1 mm',0,1]] as const)act(m,t,'instance',c=>c.moveActive(x,y));act(m,'撤销布局','undo',c=>c.undo());
    this.message.setAttribute('role','status');const details=el('details','relation-details');details.append(el('summary',undefined,'核对实例与来源'),this.source);rail.append(this.state,this.selection,details);this.panel.append(entry,this.message,body);this.bench=new WorkspaceBench(this.panel,entry);
    this.board.onchange=()=>{this.docs();this.paint();};this.pcb.onchange=()=>this.paint();this.active.onchange=()=>this.run(()=>this.canvas?.activate(this.active.value));
  }
  private run(fn:()=>void){this.error='';try{fn();}catch(e){this.error=errorMessage(e);}this.paint();}
  sync(v:StudioView){if(v.sourceKey!==this.key){this.bench.sync(null);this.canvas?.destroy();this.canvas=null;this.key=v.sourceKey;this.enabled=false;this.host.replaceChildren();this.receipts.clear();this.serial=0;this.error='';this.inventory=v.boards;this.board.replaceChildren(new Option('选择板设计',''),...this.inventory.map(b=>new Option(b.title||'未命名板',b.boardRef)));this.docs();}
    this.shared.disabled=!this.key||v.busy;this.shared.setAttribute('aria-pressed',String(this.enabled));this.single.setAttribute('aria-pressed',String(!this.enabled));this.mount.classList.toggle('relation-mode',this.enabled);this.panel.hidden=!this.enabled;
    if(this.enabled){if(!this.canvas){try{this.canvas=new RelationCanvas(this.host,()=>this.paint());}catch(e){this.error=errorMessage(e);}}this.paint();}else this.bench.sync(null);return this.enabled;}
  private docs(){const b=this.inventory.find(x=>x.boardRef===this.board.value),docs=b?.documents.filter(d=>d.kind==='PCB'&&d.available)??[];this.pcb.replaceChildren(new Option('选择 PCB 文档',''),...docs.map(d=>new Option(d.title||'未命名 PCB',d.id)));this.pcb.disabled=!docs.length;}
  private add(boardRef:string,doc:string){if(!this.canvas||!this.key)throw Error('请选择工程包。');const candidate=this.inventory.find(b=>b.boardRef===boardRef);if(!candidate||!doc)throw Error('请明确选择板与 PCB 文档。');const b=this.studio.relationBoard(this.key,boardRef,doc,crypto.randomUUID());const d=b.documents.find(x=>x.documentId===doc)!;const label=`${candidate.title||'未命名板'} · ${this.serial+1}`;this.canvas.add(b,doc,label);this.serial++;this.receipts.set(b.instanceId,{boardRef,doc,revision:b.snapshot.snapshotRevision,digest:d.sha256,archive:b.provenance.archiveSha256,coverage:b.snapshot.coverage.state==='partial'?'部分覆盖':b.snapshot.coverage.state});}
  private paintPins(v:ReturnType<RelationCanvas['view']>|undefined){
    const on=!!v?.pinMode;this.pins.hidden=!on;this.pinMode.setAttribute('aria-pressed',String(on));this.compMode.setAttribute('aria-pressed',String(!on));this.locatePad.disabled=!v?.canLocatePin;
    if(!on||!v){this.choices.replaceChildren();this.pinList.replaceChildren();this.owner.replaceChildren();this.rowStamp=this.ownerStamp='';return;}
    const ownerKey=JSON.stringify([v.activeId,v.devices]);if(this.ownerStamp!==ownerKey){this.ownerStamp=ownerKey;this.owner.replaceChildren(new Option('选择器件或点画布焊盘',''),...v.devices.map(d=>new Option(d.designator+' · '+d.objectId,d.componentId)));}this.owner.value=v.tableObject??'';this.owner.disabled=!v.devices.length;
    const stamp=JSON.stringify(v.pinRows);if(this.rowStamp!==stamp){this.rowStamp=stamp;this.pinList.replaceChildren(...v.pinRows.map(row=>{
      const tr=el('tr'),td=el('td'),b=el('button','button',row.number);b.type='button';b.disabled=!row.available;b.dataset.pinId=row.ref.pinId;b.setAttribute('aria-label','选择引脚 '+row.number+' · '+row.ref.pinId);b.onclick=()=>this.run(()=>this.canvas?.selectPin(row.ref));
      Object.assign(tr.dataset,{pinId:row.ref.pinId,number:row.number,net:row.net,available:String(row.available)});td.append(b);const info=el('small','pin-id',row.ref.pinId);td.append(info);tr.append(td,el('td',undefined,row.name),el('td',undefined,row.net));if(!row.available)tr.lastElementChild?.append(el('small','pin-id','无可靠可见锚点'));return tr;}));}
    const mapped=v.pinRows.filter(x=>x.available).length;this.pinCount.textContent=v.tableObject?'可定位 '+mapped+' / '+v.pinRows.length+' 条来源记录':'请选择器件，或点击有来源的铜焊盘。';this.pinTable.hidden=!v.pinRows.length;
    for(const b of this.pinList.querySelectorAll('button')){const selected=!!v.pin&&v.pin.pinId===b.dataset.pinId;b.setAttribute('aria-pressed',String(selected));b.closest('tr')?.classList.toggle('pin-current',selected);}
    this.choices.replaceChildren(...v.pendingPins.map(p=>{const b=el('button','button',p.label+' / '+p.designator+' · '+p.face+' · 针 '+p.number+' · '+p.ref.pinId);b.type='button';b.dataset.instanceId=p.ref.instanceId;b.dataset.pinId=p.ref.pinId;b.onclick=()=>this.run(()=>this.canvas?.selectPin(p.ref));return b;}));
  }
  private paint(){const v=this.canvas?.view(),rows=v?.instances??[],a=rows.find(i=>i.id===v?.activeId);this.addButton.disabled=!this.canvas||!this.pcb.value||rows.length>=8;for(const {b,when} of this.controls)b.disabled=when==='undo'?!v?.canUndo:when==='instance'?!a:!rows.length;
    if(this.active.options.length!==rows.length||rows.some((r,k)=>this.active.options[k]?.value!==r.id))this.active.replaceChildren(...rows.map(r=>new Option(r.label,r.id)));this.active.value=a?.id??'';this.active.disabled=!rows.length;
    this.state.textContent=a?`${a.label} · ${a.flipped?'背面':'正面'} · ×${a.scale} · (${a.x.toFixed(2)}, ${a.y.toFixed(2)}) mm · ${this.receipts.get(a.id)?.coverage??'待核对'}`:'尚无板实例';
    if(v){this.state.dataset.camera=JSON.stringify(v.camera);this.state.dataset.layoutRevision=String(v.layoutRevision);}
    this.selection.textContent=v?.selection?`已选 ${a?.label??''} / ${v.selection.designator} · ${v.selection.objectId}`:'未选择器件';this.selection.dataset.instanceId=v?.selection?.instanceId??'';this.selection.dataset.objectId=v?.selection?.objectId??'';
    const pin=v?.pin;for(const k of ['projectId','componentId','pinId','documentId','revision','generation'] as const)this.selection.dataset[k]=pin?.[k]??'';
    if(pin){const row=v!.pinRows.find(row=>row.ref.pinId===pin.pinId);this.selection.textContent+=' · 针 '+(row?.number??'未知')+' · '+pin.pinId+' · '+(row?.net??'未知');}
    this.bench.sync(this.canvas);this.paintPins(v);this.message.textContent=this.error||v?.message||'选择板设计和 PCB 文档。';this.message.classList.toggle('relation-error',!!this.error);
    this.source.replaceChildren(...rows.map(i=>{const r=this.receipts.get(i.id),n=el('p');Object.assign(n.dataset,{instanceId:i.id,boardRef:r?.boardRef??'',documentId:i.documentId,x:String(i.x),y:String(i.y),scale:String(i.scale),flipped:String(i.flipped),revision:r?.revision??'',digest:r?.digest??'',archive:r?.archive??'',bounds:JSON.stringify(i.bounds),generation:i.generation});n.textContent=`${i.label} · ${r?.coverage??'待核对'} · 图面范围 ${(i.bounds.maxX-i.bounds.minX).toFixed(2)} × ${(i.bounds.maxY-i.bounds.minY).toFixed(2)} mm（非制造尺寸） · 实例 ${i.id} · PCB ${i.documentId} · 修订 ${r?.revision??'未知'} · 内容摘要 ${r?.digest??'未知'}`;return n;}));}
}
