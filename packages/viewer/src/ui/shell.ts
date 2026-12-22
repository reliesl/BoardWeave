/**
 * Modified by BoardWeave (Apache-2.0): scoped load, selection and explicit locate.
 * Viewer shell: DOM layout + Leafer canvas + camera + panels wiring.
 *
 * Left column: document tree over object tree (draggable divider).
 * Right column: properties over layer list (PCB/PANEL only, draggable divider);
 * hidden until a primitive is selected or layers exist. Both columns resize.
 * The single stateful component used by main.ts (standalone) and embed.ts.
 */
import { Leafer, Group, Rect, Line, Text } from 'leafer-ui';
import '../styles.css';
import type { ProjectModel, TreeNode, OpenedDoc, Rec } from '../core/types';
import { loadFromFiles, loadFromMap } from '../core/parse/container';
import { LIBRARY_ARCHIVE_RE } from '../core/parse/single';
import { openDoc, collectAttrs, resolveAttrRef, resolveLibGraphics } from '../core/model';
import { renderDoc, pcbStackKey, type RenderObject, type RenderLayer } from '../core/render/layers';
import { sceneToSvg } from '../core/render/svg';
import type { Text as LeaferText, Line as LeaferLine } from 'leafer-ui';
import { Camera } from './camera';
import { calculateSelectionFit, type FitSelectionOptions, type FitSelectionResult } from './fit-selection';
import { installAnnotations, type AnnotationController } from './annotations';
import { setupDnd, pickFiles, pickFolder, type DndController } from './dnd';
import { DocTreeView, ObjectListView, LayerListView, escapeHtml, type ObjectRow } from './tree';
import { PropsView } from './props';
import { MeasureController } from './measure';
import { icon, edaIcon, easyedaMark } from './icons';
import { t, setLang as setI18nLang, getLang, layerLabel, type Lang } from './i18n';
import { fmtCoord, getUnit, toggleUnit, unitSuffix, setDocScale, docScaleFor, onUnitChange } from './units';
import { VIEWER_VERSION } from '../version';

export interface ShellEvents {
  onReady?(): void;
  onLoaded?(model: ProjectModel): void;
  onSelect?(obj: RenderObject | null): void;
  onError?(err: Error): void;
}

export type Theme = 'light' | 'dark';

/** Caller-held generation token for the scoped-load / highlight / locate calls.
 *  Supply a fresh token for every load; numbers and strings are distinct. */
export type ScopedGeneration = string | number;

/** Bounded input for `loadScopedAndWait`: already materialised path→bytes. */
export interface ScopedLoadInput {
  files: ReadonlyMap<string, Uint8Array>;
  /** optional tree-node id/uuid of the one document to show first; otherwise
   *  the first openable node in the model is shown, as with ordinary loading */
  openDocumentId?: string;
}

/** Exact current-page target reference resolved by the host. A designator is
 *  matched as stated (no case folding, no cross-page search). When `objectId`
 *  is supplied too, it must denote the same record. */
export interface ScopedSelectionRef {
  documentId: string;
  designator: string;
  objectId?: string;
}

export type ScopedLoadResult =
  | { status: 'loaded'; generation: ScopedGeneration; documentId: string; nodeId: string }
  | {
      status: 'rejected';
      reason: 'invalid-generation' | 'invalid-input' | 'document-not-found' | 'superseded' | 'load-failed';
      stale: boolean;
    };

export type ScopedHighlightResult =
  | {
      status: 'highlighted'; generation: ScopedGeneration; documentId: string;
      nodeId: string; objectId: string; designator: string; kind: string;
      /** true when the object's body box lies completely outside the current
       *  viewport, or the object carries no usable box (cannot be shown in view) */
      offscreen: boolean;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-generation' | 'stale-generation' | 'invalid-ref'
        | 'no-document' | 'wrong-document'
        | 'unknown-designator' | 'ambiguous-designator'
        | 'wrong-object' | 'not-rendered' | 'hidden-selection' | 'not-selected';
      stale?: boolean;
    };

export type ScopedLocateResult =
  | {
      status: 'located'; generation: ScopedGeneration; documentId: string;
      nodeId: string; objectId: string; designator: string; kind: string;
      fit: FitSelectionResult;
    }
  | {
      status: 'rejected';
      reason:
        | 'invalid-generation' | 'stale-generation' | 'invalid-ref'
        | 'no-document' | 'wrong-document' | 'not-selected' | 'not-rendered' | 'unknown-designator'
        | 'ambiguous-designator' | 'wrong-object' | 'hidden-selection' | 'fit-refused';
      stale?: boolean;
      fit?: FitSelectionResult;
    };

/** Which chrome elements to render. All-off = pure canvas. */
export interface ChromeFlags {
  toolbar: boolean;
  left: boolean;
  right: boolean;
  status: boolean;
  /** annotation UI master switch (toolbar buttons, right panel, overlay).
   *  **Off by default** (#annotations-default-off): hosts that want the review
   *  UI opt in with `annotations: true` / `?annotations=1`. The data API
   *  (`viewer.annotations`) works either way. */
  annotations: boolean;
  /** brand logo + app title in the top toolbar; hidden = the following buttons shift left */
  logo: boolean;
  /** open-project buttons in the toolbar (open files / open folder) */
  open: boolean;
  /** review buttons in the top toolbar (needs `annotations` + `annotationPanel`) */
  annotationToolbar: boolean;
  /** review tab + panel in the right sidebar (needs `annotations`) */
  annotationPanel: boolean;
  /** component list under the document tree in the floating left panel */
  components: boolean;
}

/** Document export (#image-export): render a doc offscreen as PNG or SVG. */
export interface ExportImageOptions {
  /** target document; default = the document currently open */
  nodeId?: string;
  /** output format, default `png` */
  format?: 'png' | 'svg';
  /** world units → image pixels; ignored when `width`/`height` is set (default 1) */
  scale?: number;
  /** fit the content into this pixel size (keeps aspect ratio) */
  width?: number;
  height?: number;
  /** margin around the content, in output pixels (default 16) */
  padding?: number;
  /** page background colour; `null` = transparent (default: the doc's canvas colour) */
  background?: string | null;
  /** PNG only: additional raster multiplier for high-DPI output (default 1) */
  pixelRatio?: number;
}

export interface ExportImageResult {
  format: 'png' | 'svg';
  /** output size in pixels (PNG: includes pixelRatio) */
  width: number;
  height: number;
  blob: Blob;
  /** ready-to-use data URL (PNG: base64; SVG: UTF-8 text) */
  dataURL: string;
}

export interface ShellOptions extends ShellEvents {
  /** UI theme for the chrome; default 'light'. The canvas always keeps document colors. */
  theme?: Theme;
  /** pin toolbar & side panels; left/right default to auto (hidden until useful) */
  chrome?: Partial<ChromeFlags>;
  /** UI language; default zh */
  lang?: Lang;
}

// 批注界面默认关闭(#annotations-default-off):查看器以"看图"为主,评审入口由
// 宿主显式开启(`annotations: true` / `?annotations=1`);批注数据 API 始终可用。
// annotationToolbar / annotationPanel 默认 true,但都受 annotations 总开关门控,
// 所以只要打开总开关就能拿回完整评审界面。
const FULL_CHROME: ChromeFlags = {
  toolbar: true, left: true, right: true, status: true, annotations: false,
  logo: true, open: true, annotationToolbar: true, annotationPanel: true,
  components: true,
};

export class Shell {
  readonly el: HTMLElement;
  readonly annotations: AnnotationController;
  private canvasHost: HTMLElement;
  /** user manually zoomed/panned — suspend the resize auto-refit */
  private userView = false;
  private leafer: Leafer;
  private camera: Camera;
  private overlay: Group;
  /** document background painted inside the scene, below the world (#bg-flash) */
  private bgRect: Rect;

  private docTree: DocTreeView;
  private objList: ObjectListView;
  private layerList: LayerListView;
  private props: PropsView;
  private statusEl: HTMLElement;
  private statusPosEl: HTMLElement;
  private statusMsgEl: HTMLElement;
  private zoomEl!: HTMLInputElement;
  private titleEl: HTMLElement;
  private welcomeEl: HTMLElement;
  private loadingEl: HTMLElement;
  private loadingMsgEl: HTMLElement;
  private deviceNoteEl!: HTMLElement;
  private dnd: DndController;
  private leftEl: HTMLElement;
  private rightEl: HTMLElement;
  private layerPane: HTMLElement;
  private layerSplit: HTMLElement;

  private theme: Theme;
  private lang: Lang;
  private flags: ChromeFlags;
  private toolbarEl: HTMLElement;
  private themeBtn!: HTMLButtonElement;
  private langBtn!: HTMLButtonElement;
  private measureBtn!: HTMLButtonElement;
  private measure!: MeasureController;
  /** units 广播退订(#unit-toggle) */
  private offUnit: (() => void) | null = null;
  /** 最近一次指针的视口坐标(单位切换时据此重算状态栏坐标) */
  private lastCursor: { x: number; y: number } | null = null;
  /** null = auto behavior (hidden on welcome / until selection) */
  private leftForced: boolean | null = null;
  private rightForced: boolean | null = null;

  private model: ProjectModel | null = null;
  private currentRoot: Group | null = null;
  private objects: RenderObject[] = [];
  private layers: RenderLayer[] = [];
  private constantTexts: { node: LeaferText; basePx: number }[] = [];
  private constantStrokes: { node: LeaferLine; baseW: number }[] = [];
  private layerVisible = new Map<string, boolean>();
  private selected: RenderObject | null = null;
  /** Full current selection, including batch designator hits (primary stays unchanged). */
  private selectedObjects: RenderObject[] = [];
  /** 选中高亮图形(bbox 控制框或沿路径的高亮线,#select-box-path) */
  private selShapes: (Rect | Line | Group)[] = [];
  /** Only the single scoped PCB marker uses screen-sized corners and a label. */
  private layoutPcbMarker: (() => void) | null = null;
  /** 当前激活图层 id(图层面板点击行时的拾取优先层,#pick-active-layer) */
  private activeLayerId: string | null = null;
  /** 图层显隐按文档缓存(node id → 层 id → 是否可见,#layer-state):
   *  切到原理图再切回来时恢复用户之前的开关,而不是回到默认全显(用户反馈) */
  private layerStateCache = new Map<string, Map<string, boolean>>();
  /** 每个文档上次的缩放比例与视图中心(#doc-view-memory):切回该文档时恢复,
   *  只有首次打开才自动适配内容 */
  private viewCache = new Map<string, { scale: number; cx: number; cy: number }>();
  private destroyed = false;

  /** monotonic async ticket: incremented by every model replacement, document
   *  open/switch attempt and load failure. Older async work compares its own
   *  ticket before committing a model, graphics or events. */
  private stateSeq = 0;
  /** the scoped generation that owns the currently shown model, when the
   *  current model was loaded through `loadScopedAndWait` */
  private scopedGeneration: ScopedGeneration | null = null;
  /** the one scoped highlight currently authorised for explicit locate */
  private scopedSelection: { generation: ScopedGeneration; object: RenderObject; ref: ScopedSelectionRef } | null = null;
  // Annotation wrappers forward only the model/node, not extra arguments or
  // return values. Match handoffs by object identity, and record completion
  // only after the whole open attempt (not merely the assignment of curNode).
  private pendingSetModel: { model: ProjectModel; ticket: number; initialNode?: TreeNode } | null = null;
  private pendingOpen: { ticket: number; node: TreeNode } | null = null;
  private lastOpen: { ticket: number; nodeId: string; ok: boolean } | null = null;
  private cancelOpenPaint: (() => void) | null = null;
  private ownFailure: Error | null = null;

  private docLoaded = false;
  private docKind: 'sch' | 'pcb' | 'panel' | 'footprint' | 'other' = 'other';
  private curNode: TreeNode | null = null;
  /** opened document backing `objects` — needed for designator lookups */
  private currentOpened: OpenedDoc | null = null;
  private lastTree: TreeNode[] | null = null;
  private lastOpenables: Set<string> | null = null;
  private lastObjRows: ObjectRow[] = [];
  /** id signature of the rows currently in the object-list DOM (#page-switch-jank) */
  private lastRowSig = '';
  /** schematic-wide component rows cached per page node id (invalidate on model change) */
  private compRowsCache = new Map<string, ObjectRow[]>();
  /** true while the object list spans the whole owning schematic, not just the open page */
  private schematicWide = false;
  private lastLayerItems: { id: string; name: string; color: string; show: boolean; count: number; group?: string }[] = [];

  constructor(host: HTMLElement, private events: ShellOptions = {}) {
    this.theme = events.theme === 'dark' ? 'dark' : 'light';
    this.flags = { ...FULL_CHROME, ...events.chrome };
    this.lang = events.lang === 'en' ? 'en' : 'zh';
    setI18nLang(this.lang);
    // explicit ?left=/?right= pin the panels; otherwise they appear on demand
    if (events.chrome && 'left' in events.chrome) this.leftForced = !!events.chrome.left;
    if (events.chrome && 'right' in events.chrome) this.rightForced = !!events.chrome.right;

    this.el = document.createElement('div');
    this.el.className = 'ev-shell';
    host.appendChild(this.el);

    this.el.innerHTML = `
      <div class="ev-toolbar">
        <span class="ev-brand"><span class="ev-brand-logo">${easyedaMark(22)}</span><span data-i18n="appTitle"></span></span>
        <button class="ev-btn ev-btn-icon" data-act="files" data-tip="tipFiles">${icon('folderOpen')}</button>
        <button class="ev-btn ev-btn-icon" data-act="folder" data-tip="tipFolder">${icon('folderTree')}</button>
        <span class="ev-sep"></span>
        <button class="ev-btn ev-btn-icon" data-act="zoomout" data-tip="tipZoomOut">${icon('zoomOut')}</button>
        <button class="ev-btn ev-btn-icon" data-act="zoomin" data-tip="tipZoomIn">${icon('zoomIn')}</button>
        <button class="ev-btn ev-btn-icon" data-act="fit" data-tip="tipFit">${icon('fit')}</button>
        <input class="ev-zoom" type="text" inputmode="decimal" spellcheck="false" data-tip="zoomPh"/>
        <button class="ev-btn ev-btn-icon" data-act="measure" data-tip="tipMeasure" disabled>${icon('ruler')}</button>
        <span class="ev-title"></span>
        <button class="ev-btn ev-btn-unit" data-act="unit" data-tip="tipUnit"><span class="ev-unit-code"></span></button>
        <button class="ev-btn ev-btn-icon ev-btn-lang" data-act="lang" data-tip="tipLang">${icon('globe')}<span class="ev-lang-code"></span></button>
        <button class="ev-btn ev-btn-icon" data-act="theme" data-tip="tipTheme">${icon('moon')}</button>
      </div>
      <div class="ev-body">
        <aside class="ev-left">
          <div class="ev-pane ev-pane-tree"><div class="ev-pane-cap" data-i18n="paneTree"></div><div class="ev-pane-inner"></div></div>
          <div class="ev-split ev-split-h" data-sp="left" title=""></div>
          <div class="ev-pane ev-pane-objects"><div class="ev-pane-cap" data-i18n="paneObjects"></div><div class="ev-pane-inner"></div></div>
        </aside>
        <div class="ev-resize" data-side="left"></div>
        <div class="ev-canvas">
          <!-- 面板开关悬浮在画布上(#float-panel-toggles):顶部工具栏隐藏后仍有入口 -->
          <div class="ev-float-toggles ev-float-left">
            <button class="ev-btn ev-btn-icon ev-float-btn" data-act="panelL" data-tip="tipPanelL">${icon('panelLeft')}</button>
            <button class="ev-btn ev-btn-icon ev-float-btn" data-act="components" data-tip="tipComponents">${edaIcon('symbol', 16)}</button>
          </div>
          <div class="ev-float-toggles ev-float-right">
            <button class="ev-btn ev-btn-icon ev-float-btn" data-act="panelT" data-tip="tipPanelT">${icon('panelTop')}</button>
            <button class="ev-btn ev-btn-icon ev-float-btn" data-act="panelR" data-tip="tipPanelR">${icon('panelRight')}</button>
          </div>
          <div class="ev-welcome">
            <div class="ev-wz">
              <div class="ev-wz-ico">${easyedaMark(108, 80)}</div>
              <h2 data-i18n="welcomeTitle"></h2>
              <p class="ev-wz-ext" data-i18n="welcomeExt"></p>
              <div class="ev-wz-btns">
                <button class="ev-btn ev-btn-primary" data-wz="files">${icon('folderOpen', 15)}<span data-i18n="btnOpenFiles"></span></button>
                <button class="ev-btn ev-btn-secondary" data-wz="folder">${icon('folderTree', 15)}<span data-i18n="btnOpenFolder"></span></button>
              </div>
              <div class="ev-wz-foot">
                <p class="ev-wz-or" data-i18n="welcomeLocal"></p>
              </div>
            </div>
          </div>
          <div class="ev-device-note ev-hidden" data-i18n="deviceNoGraphics"></div>
        </div>
        <div class="ev-resize" data-side="right"></div>
        <aside class="ev-right">
          <div class="ev-props-host"></div>
          <div class="ev-split ev-split-h ev-hidden" data-sp="right"></div>
          <div class="ev-pane ev-pane-layers ev-hidden"><div class="ev-pane-cap" data-i18n="paneLayers"></div><div class="ev-pane-inner"></div></div>
        </aside>
      </div>
      <div class="ev-status"><span class="ev-status-pos"></span><span class="ev-status-msg"></span><span class="ev-status-ver" title="easyeda-viewer">v${VIEWER_VERSION}</span></div>
      <div class="ev-loading ev-hidden"><div class="ev-loading-box"><div class="ev-loading-spin"></div><span class="ev-loading-msg"></span></div></div>`;

    this.canvasHost = this.el.querySelector('.ev-canvas') as HTMLElement;
    this.statusEl = this.el.querySelector('.ev-status') as HTMLElement;
    this.statusPosEl = this.el.querySelector('.ev-status-pos') as HTMLElement;
    this.statusMsgEl = this.el.querySelector('.ev-status-msg') as HTMLElement;
    this.titleEl = this.el.querySelector('.ev-title') as HTMLElement;
    this.welcomeEl = this.el.querySelector('.ev-welcome') as HTMLElement;
    this.loadingEl = this.el.querySelector('.ev-loading') as HTMLElement;
    this.loadingMsgEl = this.el.querySelector('.ev-loading-msg') as HTMLElement;
    this.deviceNoteEl = this.el.querySelector('.ev-device-note') as HTMLElement;
    this.toolbarEl = this.el.querySelector('.ev-toolbar') as HTMLElement;
    this.leftEl = this.el.querySelector('.ev-left') as HTMLElement;
    this.rightEl = this.el.querySelector('.ev-right') as HTMLElement;
    this.layerPane = this.el.querySelector('.ev-pane-layers') as HTMLElement;
    this.layerSplit = this.el.querySelector('[data-sp="right"]') as HTMLElement;
    this.themeBtn = this.el.querySelector('[data-act="theme"]') as HTMLButtonElement;
    this.langBtn = this.el.querySelector('[data-act="lang"]') as HTMLButtonElement;
    this.measureBtn = this.el.querySelector('[data-act="measure"]') as HTMLButtonElement;
    this.zoomEl = this.el.querySelector('.ev-zoom') as HTMLInputElement;

    this.leafer = new Leafer({ view: this.canvasHost, type: 'draw' });
    (window as any).__ev = { root: this.leafer, shell: this }; // QA dump hook
    this.camera = new Camera(this.canvasHost, this.leafer);
    // document background lives INSIDE the leafer scene (a viewport-sized rect
    // under the world), not CSS: a CSS class swap turns the host dark
    // immediately while leafer still shows the previous frame — switching
    // SCH → PCB flashed a dark schematic for one frame. Changing this rect's
    // fill in the same task as the root swap repaints background + content
    // atomically in leafer's next frame (#bg-flash). leafer.fill does NOT
    // paint with type:'draw' (verified) — hence the rect.
    this.bgRect = new Rect({ name: 'doc-bg', fill: '#f5f6f7', width: 1, height: 1, hittable: false });
    this.leafer.add(this.bgRect);
    this.leafer.add(this.camera.world); // keep the world above the bg rect
    this.camera.onView = () => {
      if (document.activeElement !== this.zoomEl) this.zoomEl.value = Math.round(this.camera.scale * 100) + '%';
      this.updateSelStroke();
      // constant-pixel texts (registered via addConstantText) keep their screen
      // size at any zoom; PCB labels are doc-scaled now and don't register
      for (const ct of this.constantTexts) (ct.node as unknown as { fontSize: number }).fontSize = ct.basePx / this.camera.scale;
      // keep origin axes at a constant pixel width at any zoom (#11)
      for (const cs of this.constantStrokes) cs.node.strokeWidth = cs.baseW / this.camera.scale;
      // measure rulers re-project on every view change (#measure)
      this.measure?.redraw();
    };
    this.overlay = new Group({ hittable: false });
    this.camera.world.add(this.overlay);

    // measure tool (#measure): PCB-family docs only; the overlay canvas lives
    // in .ev-canvas and paints in screen space (see ui/measure.ts)
    this.measure = new MeasureController({
      host: this.canvasHost,
      camera: this.camera,
      onActive: (active) => {
        this.measureBtn.classList.toggle('ev-on', active);
        if (active) this.setStatus(t('measureHint'), false);
        else if (this.model && this.curNode) {
          if (this.openResult) this.announceOpened();
          else this.announceLoaded();
        }
      },
    });

    this.docTree = new DocTreeView(this.el.querySelector('.ev-pane-tree .ev-pane-inner') as HTMLElement, { onNode: (n) => this.onTreeNode(n) });
    this.objList = new ObjectListView(this.el.querySelector('.ev-pane-objects .ev-pane-inner') as HTMLElement, { onPick: (id) => void this.pickObject(id, true) });
    this.layerList = new LayerListView(this.layerPane.querySelector('.ev-pane-inner') as HTMLElement, {
      onToggle: (id, show) => {
        this.layerVisible.set(id, show);
        const l = this.layers.find((x) => x.id === id);
        if (l) l.group.visible = show;
        this.rememberLayerState();
      },
      // 分组批量显隐(#layer-group,用户建议):顶层/底层/内层/其他/元件各成一段,
      // 组头带"全部显示""全部隐藏"两个动作
      onToggleGroup: (group, show) => {
        for (const it of this.lastLayerItems) {
          if ((it.group ?? 'other') !== group || it.count <= 0) continue;
          it.show = show;
          this.layerVisible.set(it.id, show);
          const l = this.layers.find((x) => x.id === it.id);
          if (l) l.group.visible = show;
        }
        this.layerList.setLayers(this.lastLayerItems, this.layers.length === 0);
        this.rememberLayerState();
      },
      onToggleAll: (show) => {
        for (const it of this.lastLayerItems) {
          if (it.count <= 0) continue;
          it.show = show;
          this.layerVisible.set(it.id, show);
          const l = this.layers.find((x) => x.id === it.id);
          if (l) l.group.visible = show;
        }
        this.layerList.setLayers(this.lastLayerItems, this.layers.length === 0);
        this.rememberLayerState();
      },
      // 点击行 = 激活层 (#active-layer):有实体图元的层把它的层组临时提到
      // 最前(重新 add 即移动到末尾 = 绘制顺序最上,与 renderDoc 的重排同一
      // 机制);没有实体图元的层优先级不变。选择框 overlay 挂在 doc root 之外,
      // 不会被动。
      // 活跃层只盖住同层面的图元:钻孔层(孔永远可见)与多层铜皮(永远在
      // 最上)连同其上的板框/工具层一起按栈序重新压回;再把活跃面的焊盘
      // 编号 / 网络名标注置顶 —— 切顶层 → 顶层标注,切底层 → 底层标注。
      onActivate: (id) => {
        this.activateLayer(id, true);
      },
      // 重置 (#layer-reset):全部层重新可见,并按渲染器的默认栈序(pcbStackKey
      // 升序 = 从底到顶)重新 add 所有层组,撤销激活置顶造成的层叠改动
      onReset: () => {
        if (!this.currentRoot) return;
        // 重置恢复默认栈序,同时撤销激活层的拾取优先(与面板行高亮的清除一致)
        this.activeLayerId = null;
        const root = this.currentRoot;
        for (const l of [...this.layers].sort((a, b) => pcbStackKey(a) - pcbStackKey(b))) {
          l.group.visible = true;
          this.layerVisible.set(l.id, true);
          root.add(l.group);
        }
        for (const it of this.lastLayerItems) it.show = true;
        this.layerList.setLayers(this.lastLayerItems, this.layers.length === 0);
        this.rememberLayerState();
      },
    });
    this.props = new PropsView(this.el.querySelector('.ev-props-host') as HTMLElement);

    this.bindToolbar();
    this.bindSplitters();
    this.applyI18n();

    // 显示单位切换(#unit-toggle):按钮文字显示目标单位,状态栏坐标立即按
    // 新单位重算;props / measure 各自订阅 units 广播
    this.offUnit = onUnitChange(() => this.applyUnit());
    this.applyUnit();

    this.canvasHost.addEventListener('pointerup', (e) => this.onCanvasClick(e));

    // status bar bottom-left live cursor position in document coords (#cursor-pos)
    this.canvasHost.addEventListener('pointermove', (e) => this.showCursorPos(e));
    this.canvasHost.addEventListener('pointerleave', () => { /* keep the last position */ });

    // any manual navigation (wheel zoom / drag pan) stops the auto re-fit below
    this.canvasHost.addEventListener('wheel', () => { this.userView = true; }, { passive: true });
    this.canvasHost.addEventListener('pointerdown', () => { this.userView = true; });
    // when the canvas resizes (panels opening, window resize) keep the initial
    // fit valid — otherwise the document gets cropped (#fit-after-layout)
    new ResizeObserver(() => {
      // the scene bg rect always tracks the viewport (its fill is doc-kind);
      // refitting the view stays gated on user interaction
      this.syncDocBg(this.docKind);
      if (!this.userView && this.model && this.currentRoot) this.fitCurrent();
    }).observe(this.canvasHost);

    this.dnd = setupDnd(this.el, {
      onFiles: (fs) => void this.loadFiles(fs),
      onDragState: (active) => this.el.querySelector('.ev-wz')?.classList.toggle('ev-dragover', active),
    });

    this.applyTheme();
    this.applyChrome();
    this.annotations = installAnnotations(this);
    this.events.onReady?.();
  }

  private bindToolbar(): void {
    const openFiles = async (files: File[]) => { if (files.length) await this.loadFiles(files); };
    this.el.querySelectorAll('[data-act="files"],[data-wz="files"]').forEach((b) =>
      b.addEventListener('click', () => void pickFiles().then(openFiles)));
    this.el.querySelectorAll('[data-act="folder"],[data-wz="folder"]').forEach((b) =>
      b.addEventListener('click', () => void pickFolder().then(openFiles)));
    this.el.querySelector('[data-act="zoomin"]')!.addEventListener('click', () => this.zoomStep(1.25));
    this.el.querySelector('[data-act="zoomout"]')!.addEventListener('click', () => this.zoomStep(0.8));
    this.el.querySelector('[data-act="fit"]')!.addEventListener('click', () => this.fitCurrent());
    // measure mode toggle (#measure): exiting via the button clears the rulers
    // (user feedback); Esc keeps them, right-click also clears
    this.measureBtn.addEventListener('click', () => this.measure.toggle());
    this.el.querySelector('[data-act="lang"]')!.addEventListener('click', () => this.setLang(this.lang === 'zh' ? 'en' : 'zh'));
    // 单位切换(#unit-toggle):mm/mil 跟随 units 广播刷新各显示面
    this.el.querySelector('[data-act="unit"]')!.addEventListener('click', () => toggleUnit());
    this.themeBtn.addEventListener('click', () => this.setTheme(this.theme === 'dark' ? 'light' : 'dark'));
    // 面板开关在工具栏与画布悬浮按钮上各有一份,统一绑定(#float-panel-toggles)
    this.el.querySelectorAll('[data-act="panelL"], [data-act="panelR"], [data-act="panelT"], [data-act="components"]').forEach((btn) => {
      // 悬浮按钮位于画布内,阻止指针事件触发相机拖拽
      btn.addEventListener('pointerdown', (e) => e.stopPropagation());
      btn.addEventListener('click', () => {
        const act = (btn as HTMLElement).dataset.act;
        if (act === 'panelL') this.leftForced = !this.leftVisible();
        else if (act === 'panelR') this.rightForced = !this.rightVisible();
        else if (act === 'components') {
          // 面板收起时,点元件按钮 = 展开左侧面板并显示元件树;展开时则切换列表
          if (!this.leftVisible()) {
            this.leftForced = true;
            this.flags.components = true;
          } else this.flags.components = !this.flags.components;
        } else this.flags.toolbar = !this.flags.toolbar;
        this.applyChrome();
      });
    });

    // typed zoom percentage (#33)
    const commit = (): void => {
      const v = parseFloat(this.zoomEl.value.replace(',', '.'));
      if (Number.isFinite(v) && v > 0) {
        const w = this.canvasHost.clientWidth || 800, h = this.canvasHost.clientHeight || 600;
        this.camera.zoomAt(w / 2, h / 2, (v / 100) / this.camera.scale);
      }
      this.zoomEl.value = Math.round(this.camera.scale * 100) + '%';
    };
    this.zoomEl.addEventListener('change', commit);
    this.zoomEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { commit(); (e.target as HTMLInputElement).blur(); }
      e.stopPropagation(); // don't trigger canvas shortcuts while typing
    });
  }

  /** drag-resize: column widths + the in-column dividers (#5/#6/#30) */
  private bindSplitters(): void {
    const drag = (el: HTMLElement, onMove: (e: PointerEvent) => void): void => {
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        el.classList.add('ev-split-active');
        const mv = (ev: PointerEvent) => onMove(ev);
        const up = (): void => {
          el.classList.remove('ev-split-active');
          el.removeEventListener('pointermove', mv);
          el.removeEventListener('pointerup', up);
        };
        el.addEventListener('pointermove', mv);
        el.addEventListener('pointerup', up);
      });
    };
    for (const h of this.el.querySelectorAll('.ev-resize')) {
      const side = (h as HTMLElement).dataset.side;
      drag(h as HTMLElement, (e) => {
        const r = this.el.getBoundingClientRect();
        if (side === 'left') {
          // 左面板悬浮,距 shell 左缘 8px(#float-left-panel)
          const w = Math.min(Math.max(e.clientX - r.left - 8, 170), Math.min(560, r.width * 0.5));
          this.el.style.setProperty('--ev-left-w', w + 'px');
        } else {
          const w = Math.min(Math.max(r.right - e.clientX, 200), Math.min(640, r.width * 0.55));
          this.el.style.setProperty('--ev-right-w', w + 'px');
        }
      });
    }
    for (const sp of this.el.querySelectorAll('.ev-split-h')) {
      const col = (sp as HTMLElement).parentElement as HTMLElement;
      // first child = tree pane (left) / props host (right; its class is rewritten by PropsView)
      const top = col.children[0] as HTMLElement;
      drag(sp as HTMLElement, (e) => {
        const r = col.getBoundingClientRect();
        const hgt = Math.min(Math.max(e.clientY - r.top, 60), r.height - 60);
        top.style.flex = 'none';
        top.style.height = hgt + 'px';
      });
    }
  }

  // ---------- i18n ----------

  setLang(lang: Lang): void {
    this.lang = lang === 'en' ? 'en' : 'zh';
    setI18nLang(this.lang);
    this.el.dataset.lang = this.lang;
    this.applyI18n();
    // data-driven panels need a rebuild to pick up new labels
    if (this.lastTree && this.lastOpenables) this.docTree.setTree(this.lastTree, this.lastOpenables);
    if (this.curNode) this.docTree.highlight(this.curNode.id);
    this.objList.setObjects(this.lastObjRows);
    if (this.layers.length) {
      this.layerList.setLayers(this.lastLayerItems, false);
    }
    this.props.refresh();
    this.measure?.redraw(); // ruler labels re-render in the new language
    if (this.measure?.active) this.setStatus(t('measureHint'), false);
    else this.setStatus(this.docLoaded ? t('statusInit') : t('statusInit'), false);
    if (this.model) this.announceLoaded();
    else if (this.curNode) this.announceOpened();
  }

  getLang(): Lang {
    return this.lang;
  }

  private applyI18n(): void {
    this.el.querySelectorAll('[data-i18n]').forEach((n) => {
      n.textContent = t((n as HTMLElement).dataset.i18n as string);
    });
    this.el.querySelectorAll('[data-tip]').forEach((n) => {
      n.setAttribute('title', t((n as HTMLElement).dataset.tip as string));
    });
    this.el.querySelector('.ev-lang-code')!.textContent = this.lang === 'zh' ? 'EN' : '中';
    if (!this.model && !this.curNode) this.statusMsgEl.textContent = t('statusInit');
  }

  /** 单位切换后的按钮与状态栏刷新(#unit-toggle):按钮文字显示**当前**单位
   *  (与画布显示单位一致,v0.4.0 由"目标单位"改为当前单位,用户反馈) */
  private applyUnit(): void {
    const code = this.el.querySelector('.ev-unit-code') as HTMLElement | null;
    if (code) code.textContent = getUnit();
    this.renderCursorPos();
    // 属性面板重建兜底:props 自己订阅了 units 广播,这里直接再刷一次,
    // 防止 dev 热更拆分模块实例等极端情况下订阅丢失导致面板不跟随
    this.props.refresh();
  }

  // ---------- theme & chrome ----------

  setTheme(theme: Theme): void {
    this.theme = theme === 'dark' ? 'dark' : 'light';
    this.applyTheme();
  }

  getTheme(): Theme {
    return this.theme;
  }

  setChrome(partial: Partial<ChromeFlags>): void {
    this.flags = { ...this.flags, ...partial };
    if ('left' in partial) this.leftForced = !!partial.left;
    if ('right' in partial) this.rightForced = !!partial.right;
    this.applyChrome();
  }

  getChrome(): ChromeFlags {
    return { ...this.flags, left: this.leftVisible(), right: this.rightVisible() };
  }

  private leftVisible(): boolean {
    return this.leftForced !== null ? this.leftForced && this.docLoaded : this.docLoaded;
  }

  /** library-only preview: the project-level component tree has nothing to list,
   *  so the left column shows just the library document tree (#elibz2-tree) */
  private libraryPreview(): boolean {
    if (!this.model) return false;
    if (this.model.format === 'elibz2') return true;
    return this.model.format === 'single-doc'
      && [...this.model.files.keys()].some((p) => /\.(elib2|elibu)$/i.test(p));
  }

  private rightVisible(): boolean {
    const useful = !!this.selected || this.layers.length > 0;
    return this.rightForced !== null ? this.rightForced && this.docLoaded : this.docLoaded && useful;
  }

  private applyTheme(): void {
    this.el.dataset.theme = this.theme;
    this.themeBtn.innerHTML = icon(this.theme === 'dark' ? 'sun' : 'moon');
  }

  private applyChrome(): void {
    this.toolbarEl.classList.toggle('ev-hidden', !this.flags.toolbar);
    // brand logo + title / open-project buttons are optional chrome; hiding the
    // brand removes its box so the following buttons shift left with no gap
    (this.el.querySelector('.ev-brand') as HTMLElement).classList.toggle('ev-hidden', !this.flags.logo);
    this.el.querySelectorAll('[data-act="files"], [data-act="folder"]')
      .forEach((b) => b.classList.toggle('ev-hidden', !this.flags.open));
    this.leftEl.classList.toggle('ev-hidden', !this.leftVisible());
    (this.el.querySelector('.ev-resize[data-side="left"]') as HTMLElement).classList.toggle('ev-hidden', !this.leftVisible());
    // library previews hide the empty component tree and its divider (#elibz2-tree)
    // 元件树可由 chrome.components 控制;库包预览本来就没有工程级元件列表
    const libOnly = this.libraryPreview();
    const showComponents = !libOnly && this.flags.components;
    (this.el.querySelector('.ev-pane-objects') as HTMLElement).classList.toggle('ev-hidden', !showComponents);
    (this.el.querySelector('.ev-split[data-sp="left"]') as HTMLElement).classList.toggle('ev-hidden', !showComponents);
    // 左面板悬浮后,悬浮开关随卡片右缘移动(#float-left-panel)
    this.el.classList.toggle('ev-left-open', this.leftVisible());
    this.rightEl.classList.toggle('ev-hidden', !this.rightVisible());
    (this.el.querySelector('.ev-resize[data-side="right"]') as HTMLElement).classList.toggle('ev-hidden', !this.rightVisible());
    this.statusEl.classList.toggle('ev-hidden', !this.flags.status);
    const hasLayers = this.layers.length > 0 && (this.docKind === 'pcb' || this.docKind === 'panel' || this.docKind === 'footprint');
    // `.ev-pane` sets display:flex, which beats the UA [hidden] rule — use the
    // !important .ev-hidden class so stale layer rows really disappear (#lib-layers)
    this.layerPane.classList.toggle('ev-hidden', !hasLayers);
    this.layerSplit.classList.toggle('ev-hidden', !hasLayers);
    this.el.querySelectorAll('[data-act="panelL"]').forEach((b) => b.classList.toggle('ev-on', this.leftVisible()));
    this.el.querySelectorAll('[data-act="panelR"]').forEach((b) => b.classList.toggle('ev-on', this.rightVisible()));
    this.el.querySelectorAll('[data-act="panelT"]').forEach((b) => b.classList.toggle('ev-on', this.flags.toolbar));
    this.el.querySelectorAll('[data-act="components"]').forEach((b) => {
      // 库包预览没有元件树,开关一并隐藏;激活态表示"面板展开且列表可见"
      b.classList.toggle('ev-hidden', libOnly);
      b.classList.toggle('ev-on', this.leftVisible() && showComponents);
    });
    // 悬浮开关始终留在画布上(#float-panel-toggles):左右面板只在有文档时才有意义,
    // 顶部工具栏开关则任何状态都保留,保证工具栏隐藏后仍能恢复
    (this.el.querySelector('.ev-float-left') as HTMLElement).classList.toggle('ev-hidden', !this.docLoaded);
    (this.el.querySelector('.ev-float-right [data-act="panelR"]') as HTMLElement).classList.toggle('ev-hidden', !this.docLoaded);
  }

  /** resize the scene bg rect to the viewport and paint the doc background
   *  (called on doc open and on canvas resize; see the #bg-flash note) */
  private syncDocBg(kind: 'sch' | 'pcb' | 'panel' | 'footprint' | 'other'): void {
    this.bgRect.width = Math.max(this.canvasHost.clientWidth, 1);
    this.bgRect.height = Math.max(this.canvasHost.clientHeight, 1);
    this.bgRect.fill = canvasBg(kind);
    // 透明悬浮左栏与画布按钮的配色跟随画布明暗(#canvas-adaptive-chrome)
    const dark = kind === 'pcb' || kind === 'footprint';
    this.el.classList.toggle('ev-canvas-dark', dark);
    this.el.classList.toggle('ev-canvas-light', !dark);
  }

  // ---------- loading ----------

  async loadFiles(files: File[]): Promise<void> {
    // Ordinary loading supersedes any scoped state synchronously, before any
    // await: a pending scoped load or an old locate permission cannot survive.
    const ticket = this.invalidateAsyncState();
    if (ticket !== this.stateSeq || this.destroyed) return;
    if (!files.length) {
      // drag delivered nothing readable (OS interception / empty drop) — say so
      // instead of the misleading "unrecognized format" parse error
      this.setStatus(t('statusEmptyDrop'), true);
      this.events.onError?.(new Error(t('statusEmptyDrop')));
      return;
    }
    // `.elibz2` libraries are a single small archive — parsing is instant, so
    // the spinner would only flash (#elibz2-no-spinner); projects keep it
    const instant = files.every((f) => LIBRARY_ARCHIVE_RE.test(f.name));
    // parsing a large project blocks the main thread for seconds — put the
    // busy overlay on screen (and let it paint) BEFORE that work starts (#loading)
    if (!instant) {
      this.showLoading(t('loadingProject'));
      await this.nextPaint();
    }
    try {
      if (ticket !== this.stateSeq) return; // superseded while waiting to paint
      const model = await loadFromFiles(files);
      if (ticket !== this.stateSeq) return;
      await this.commitModel(model, ticket);
    } catch (err) {
      if (ticket === this.stateSeq) this.reportCurrentFailure(err);
    } finally {
      if (ticket === this.stateSeq) this.hideLoading();
    }
  }

  async loadMap(map: Map<string, Uint8Array>): Promise<void> {
    const ticket = this.invalidateAsyncState();
    if (ticket !== this.stateSeq || this.destroyed) return;
    const instant = [...map.keys()].every((p) => LIBRARY_ARCHIVE_RE.test(p));
    if (!instant) {
      this.showLoading(t('loadingProject'));
      await this.nextPaint();
    }
    try {
      if (ticket !== this.stateSeq) return;
      await this.commitModel(loadFromMap(map), ticket);
    } catch (err) {
      if (ticket === this.stateSeq) this.reportCurrentFailure(err);
    } finally {
      if (ticket === this.stateSeq) this.hideLoading();
    }
  }

  private async commitModel(model: ProjectModel, ticket: number, initialNode?: TreeNode): Promise<void> {
    if (this.destroyed || ticket !== this.stateSeq) return;
    const request = { model, ticket, initialNode };
    this.pendingSetModel = request;
    try { await this.setModel(model); }
    finally { if (this.pendingSetModel === request) this.pendingSetModel = null; }
  }

  async loadScopedAndWait(input: ScopedLoadInput, generation: ScopedGeneration): Promise<ScopedLoadResult> {
    const stale = { status: 'rejected', reason: 'superseded', stale: true } as const;
    if (this.destroyed) return stale;
    const ticket = this.invalidateAsyncState();
    const current = () => ticket === this.stateSeq && !this.destroyed;
    if (!current()) return stale;
    if (!validGeneration(generation)) return { status: 'rejected', reason: 'invalid-generation', stale: false };
    if (!input || !input.files || typeof input.files.entries !== 'function' || !input.files.size
      || (input.openDocumentId !== undefined && (typeof input.openDocumentId !== 'string' || !input.openDocumentId))) {
      return { status: 'rejected', reason: 'invalid-input', stale: false };
    }
    this.showLoading(t('loadingProject'));
    try {
      const { files, openDocumentId } = input;
      await this.nextPaint();
      if (!current()) return stale;
      const model = loadFromMap(new Map(files));
      const nodes = [...model.openables.values()];
      const matches = openDocumentId === undefined ? nodes.slice(0, 1)
        : nodes.filter(n => n.id === openDocumentId || n.uuid === openDocumentId);
      const target = matches[0];
      if (matches.length !== 1 || !target?.uuid || !target.fileKey) {
        return { status: 'rejected', reason: 'document-not-found', stale: false };
      }
      await this.commitModel(model, ticket, target);
      if (!current()) return stale;
      const done = this.lastOpen;
      if (done?.ticket !== ticket || done.nodeId !== target.id || !done.ok
        || this.model !== model || this.curNode !== target || this.currentOpened?.self.uuid !== target.uuid) {
        return { status: 'rejected', reason: 'load-failed', stale: false };
      }
      this.scopedGeneration = generation;
      // Unlike ordinary loads, the scoped success notification is not emitted
      // until the wrapped render has completed successfully. Host callbacks may reenter.
      this.events.onLoaded?.(model);
      if (!current()) return stale;
      return { status: 'loaded', generation, documentId: target.uuid, nodeId: target.id };
    } catch (err) {
      if (!current()) return stale;
      this.reportCurrentFailure(err);
      return current() ? {status: 'rejected', reason: 'load-failed', stale: false} : stale;
    } finally {
      if (current()) this.hideLoading();
    }
  }

  private revokeScopedSelection(): void {
    const clear = this.scopedGeneration != null && this.selected != null;
    this.scopedGeneration = null;
    this.scopedSelection = null;
    if (clear) this.clearSelection();
  }

  private invalidateAsyncState(): number {
    const ticket = ++this.stateSeq;
    this.cancelOpenPaint?.();
    this.lastOpen = null;
    this.hideLoading();
    this.revokeScopedSelection();
    return ticket;
  }

  // ---------- busy overlay (#loading) ----------

  private showLoading(msg: string): void {
    this.loadingMsgEl.textContent = msg;
    this.loadingEl.classList.remove('ev-hidden');
  }

  private hideLoading(): void {
    this.loadingEl.classList.add('ev-hidden');
  }

  /** two animation frames — one isn't enough: the rAF callback still runs
   *  before that frame's paint, so the overlay would never reach the screen */
  private nextPaint(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }

  private reportCurrentFailure(err: unknown): void {
    const e = err instanceof Error ? err : new Error(String(err));
    this.ownFailure = e;
    try { this.fail(e); } // preserve the annotation controller's error notification
    finally { this.ownFailure = null; }
  }

  private fail(err: unknown): void {
    // Upstream may reject an ordinary load before our load method runs. Such
    // a rejection supersedes even a pending scoped load. A failure from the
    // active attempt itself keeps its ticket so it can report load-failed.
    const own = this.ownFailure === err;
    this.ownFailure = null;
    const ticket = own ? this.stateSeq : this.invalidateAsyncState();
    if (own) this.revokeScopedSelection();
    if (ticket !== this.stateSeq) return;
    const e = err instanceof Error ? err : new Error(String(err));
    this.setStatus(t('statusFail') + e.message, true);
    this.events.onError?.(e);
  }

  private announceLoaded(): void {
    const m = this.model!;
    this.setStatus(t('statusLoaded', { fmt: m.format.toUpperCase(), docs: m.openables.size, files: m.files.size }));
  }

  private async setModel(model: ProjectModel): Promise<void> {
    const pending = this.pendingSetModel;
    this.pendingSetModel = null;
    const ticket = pending?.model === model ? pending.ticket : this.invalidateAsyncState();
    const initialNode = pending?.model === model ? pending.initialNode : undefined;
    if (ticket !== this.stateSeq || this.destroyed) return;
    this.model = model;
    this.selectedObjects = []; // a newly loaded project cannot reuse the previous fit target
    this.docLoaded = true;
    this.compRowsCache.clear();
    this.viewCache.clear();
    this.layerStateCache.clear();
    this.curNode = null; // same node IDs in another model must not restore the previous camera
    this.lastRowSig = '';
    this.welcomeEl.classList.add('ev-hidden');
    this.titleEl.innerHTML = `<b>${escapeHtml(model.name)}</b> · ${model.format}`;
    const openables = new Set(model.openables.keys());
    this.lastTree = model.tree;
    this.lastOpenables = openables;
    this.docTree.setTree(model.tree, openables);
    this.announceLoaded();
    if (!initialNode) this.events.onLoaded?.(model); // preserve ordinary load timing
    if (ticket !== this.stateSeq) throw new Error('superseded');
    this.applyChrome();
    const first = initialNode ?? model.openables.values().next().value;
    if (first) {
      await this.openWithTicket(first, ticket);
      // Do not allow a late wrapped setModel to announce annotation context.
      if (ticket !== this.stateSeq) throw new Error('superseded');
    }
  }

  // ---------- doc rendering ----------

  /** store the open document's current zoom + viewport-center point */
  private rememberCurrentView(): void {
    if (this.curNode && this.currentOpened) this.viewCache.set(this.curNode.id, this.camera.getView());
  }

  private async openWithTicket(node: TreeNode, ticket: number): Promise<void> {
    const request = { ticket, node };
    this.pendingOpen = request;
    try { await this.openNode(node); }
    finally { if (this.pendingOpen === request) this.pendingOpen = null; }
  }

  private async openNode(node: TreeNode): Promise<boolean> {
    const pending = this.pendingOpen;
    this.pendingOpen = null;
    const ticket = pending?.node === node ? pending.ticket : this.invalidateAsyncState();
    if (ticket !== this.stateSeq || this.destroyed) return false;
    const ok = await this.openNodeAttempt(node, ticket);
    if (ticket === this.stateSeq) this.lastOpen = { ticket, nodeId: node.id, ok };
    return ok;
  }

  private async openNodeAttempt(node: TreeNode, ticket: number): Promise<boolean> {
    if (!this.model || !node.fileKey || !node.uuid) return false;
    const alive = () => !this.destroyed && ticket === this.stateSeq;
    // remember the current document's zoom / view center before switching away,
    // so coming back restores it instead of re-fitting (#doc-view-memory)
    this.rememberCurrentView();
    // rulers belong to the document they were drawn on — a doc switch leaves
    // the measure mode and drops them (#measure)
    this.measure.reset();
    // 换文档 = 活跃层复位(#pick-active-layer):面板行高亮与拾取优先层
    // 一并清空,避免跨文档残留同 id 的层(不同 PCB 共用 1/2/11… 层号)
    this.activeLayerId = null;
    this.layerList.clearActive();
    // Switching documents or failing ends the previous highlight's authority.
    this.scopedSelection = null;
    // doc open: only a PCB can take seconds; schematics, panels, library
    // symbols and footprints open in ~100ms, there the overlay's double-rAF
    // wait is pure latency on every open (#page-switch-jank, #elibz2-no-spinner)
    const kindNow = docKind(node.docType ?? '');
    if (kindNow === 'pcb') {
      this.showLoading(t('loadingDoc'));
      // If a newer load arrives while upstream holds its single-open guard,
      // release that guard without waiting for an obsolete paint callback.
      let cancel!: () => void;
      const cancelled = new Promise<void>(resolve => { cancel = resolve; });
      this.cancelOpenPaint = cancel;
      try { await Promise.race([this.nextPaint(), cancelled]); }
      finally { if (this.cancelOpenPaint === cancel) this.cancelOpenPaint = null; }
    }
    try {
      if (!alive()) return false;
      this.deviceNoteEl.classList.add('ev-hidden');
      const opened = openDoc(this.model, node);
      if (!alive()) return false;
      const kind = docKind(node.docType ?? '');
      // 显示换算基准(#unit-toggle):pcb/footprint 1 单位 = 1mil,sch/panel
      // 1 单位 = 0.254mm = 10mil —— 状态栏/属性面板/量测的换算都以此为基准
      setDocScale(docScaleFor(kind));
      // measure entry is a PCB-family feature (#measure)
      const measurable = kind === 'pcb' || kind === 'footprint' || kind === 'panel';
      this.measureBtn.disabled = !measurable;
      this.measure.setAvailable(measurable);
      const result = renderDoc(opened, canvasBg(kind));
      if (!alive()) return false; // superseded while rendering: do not commit graphics
      this.currentRoot?.remove();
      this.camera.world.add(result.root);
      // re-add the overlay AFTER the doc root so the selection box always paints
      // above the document content (on PCBs the opaque board used to cover it)
      this.camera.world.add(this.overlay);
      this.currentRoot = result.root;
      this.currentOpened = opened;
      this.objects = result.objects;
      this.layers = result.layers;
      this.constantTexts = result.constantTexts as { node: LeaferText; basePx: number }[];
      this.constantStrokes = result.constantStrokes;
      // 图层显隐按文档记忆(#layer-state):优先用该文档上次的开关状态
      const cachedLayers = this.layerStateCache.get(node.id);
      this.layerVisible = new Map(this.layers.map((l) => [l.id, cachedLayers?.get(l.id) ?? l.show]));
      for (const l of this.layers) l.group.visible = this.layerVisible.get(l.id) !== false;
      this.curNode = node;
      this.docKind = kind;
      this.syncDocBg(kind);
      // prefer what actually rendered (panel outline etc. are not data records);
      // a document viewed before restores its own zoom/center (#doc-view-memory)
      const savedView = this.viewCache.get(node.id);
      if (savedView) {
        this.camera.setView(savedView);
        this.userView = true; // a restored view is intentional — keep it across resizes
      } else {
        this.userView = false; // a new document has no explicit selection view yet
        this.camera.fit(this.objBBoxUnion() ?? opened.bbox);
      }
      this.select(null);
      if (!alive()) return false; // onSelect can start another load
      this.docTree.highlight(node.id);

      // component tree: only real components, naturally sorted by designator (#6/#12);
      // when a sheet page is open the list spans the WHOLE owning schematic —
      // clicking a component from another page jumps to that page first.
      // "Is a component" is the client's device symbolType:"component" flag; the
      // stored form of that flag is the referenced SYMBOL doc's META.docType
      // (2=component, 17=multi-part block vs 18 netflag / 19 netport / 20 drawing
      // frame / 22 short / 31 diff-pair flag — verified across all epro2+esch2
      // samples). Designator presence is NOT the criterion: components with a
      // blank Designator are still listed (#component-tree)
      const isComponentType = (od: OpenedDoc, map: Map<string, string>): boolean => {
        const sym = map.get('Symbol');
        let seg = typeof sym === 'string' && sym ? od.libs.get(sym) : undefined;
        if (!seg || seg.docType !== 'SYMBOL') {
          const dev = map.get('Device');
          seg = resolveLibGraphics(od.libs, typeof dev === 'string' && dev ? od.libs.get(dev) : undefined, 'Symbol');
        }
        const dt = Number(seg?.meta?.docType);
        if (!Number.isFinite(dt)) return true; // unresolvable lib ref — keep listing
        return dt === 2 || dt === 17;
      };
      const rowLabel = (map: Map<string, string>, fallback: string): string => {
        const desVal = map.get('Designator');
        const des = desVal !== undefined && desVal !== '' ? desVal : fallback;
        const extraKey = map.has('Name') ? 'Name' : map.has('Value') ? 'Value' : '';
        const extra = extraKey ? resolveAttrRef(Object.fromEntries(map), map.get(extraKey)) : '';
        return extra ? `${des} (${extra})` : String(des);
      };
      const buildRows = (objs: RenderObject[], od: OpenedDoc, pageNodeId: string): ObjectRow[] => {
        const rows: ObjectRow[] = [];
        for (const o of objs) {
          if (o.rec.type !== 'COMPONENT') continue;
          const map = new Map<string, string>(collectAttrs(o.rec, od).map((e) => [e.key, e.value]));
          if (!isComponentType(od, map)) continue;
          rows.push({
            id: pageNodeId ? `${pageNodeId}::${o.id}` : o.id,
            type: o.rec.type,
            label: rowLabel(map, o.title ?? o.id),
            pageNodeId: pageNodeId || undefined,
          });
        }
        return rows;
      };
      // scan a sibling sheet's COMPONENT records WITHOUT building a render
      // scene — the list only needs attrs, and rendering every page of a big
      // project on first open froze the UI (#page-switch-jank)
      const scanPageRows = (od: OpenedDoc, pageNodeId: string): ObjectRow[] => {
        const rows: ObjectRow[] = [];
        for (const r of od.self.recs) {
          if (r.type !== 'COMPONENT') continue;
          const map = new Map<string, string>(collectAttrs(r, od).map((e) => [e.key, e.value]));
          if (!isComponentType(od, map)) continue;
          rows.push({
            id: `${pageNodeId}::${r.id}`,
            type: r.type,
            label: rowLabel(map, r.id),
            pageNodeId,
          });
        }
        return rows;
      };
      const siblings = this.docKind === 'sch' ? this.siblingSheets(node) : null;
      let rows: ObjectRow[];
      if (siblings && siblings.length > 1) {
        this.schematicWide = true;
        rows = [];
        for (const p of siblings) {
          let pr = this.compRowsCache.get(p.id);
          if (!pr) {
            if (p.id === node.id) {
              pr = buildRows(this.objects, opened, p.id);
            } else {
              try { pr = scanPageRows(openDoc(this.model, p), p.id); } catch { pr = []; }
            }
            this.compRowsCache.set(p.id, pr);
          }
          rows.push(...pr);
        }
      } else {
        this.schematicWide = false;
        rows = buildRows(this.objects, opened, '');
      }
      rows.sort((a, b) => naturalDesignator(a.label, b.label));
      // the schematic-wide list is identical for every page of the schematic —
      // rebuilding the (thousands of rows) DOM on each page switch only added
      // jank; skip it while the row set is unchanged (#page-switch-jank)
      const sig = rows.map((r) => r.id).join('\n');
      this.lastObjRows = rows;
      if (sig !== this.lastRowSig) {
        this.lastRowSig = sig;
        this.objList.setObjects(rows);
      }
      if (this.docKind === 'pcb' || this.docKind === 'panel' || this.docKind === 'footprint') {
        // layer panel order follows human convention (top face first, drill/board
        // outline/multi-layer after, mechanical & panel utility layers last) —
        // NOT the renderer's paint order, which puts pour/annotation groups first
        this.lastLayerItems = [...this.layers]
          .sort((a, b) => uiLayerRank(a.id, a.name, a.type) - uiLayerRank(b.id, b.name, b.type))
          .map((l) => ({ id: l.id, name: layerLabel(l.name), color: l.color, show: this.layerVisible.get(l.id) !== false, count: l.count, group: layerGroupOf(l) }));
        this.layerList.setLayers(this.lastLayerItems, this.layers.length === 0);
        this.props.setLayerNames(this.layers);
        // PCB 族文档打开默认激活顶层铜皮(#default-top-layer):与客户端习惯
        // 一致,画布点选默认作用于顶层 —— 组合 #pick-active-layer 的独占拾取,
        // 点底层图元不会选中,须点击图层行切换激活层(两需求叠加的既定行为)。
        // 打开前的 631 行已清空 activeLayerId,这里重新落默认;重置按钮 /
        // 切文档 / DEVICE 清除后再次打开仍会默认顶层。没有顶层铜皮实体
        // (纯丝印封装等)或面板文档无铜层时保持未激活。只落拾取态与行
        // 高亮,不改默认渲染叠序(见 activateLayer 注释)
        const topCopper = this.layers.find((l) => l.count > 0 && isTopCopperLayer(l));
        if (topCopper) this.activateLayer(topCopper.id, false);
      } else {
        this.lastLayerItems = [];
        // destroy the previous doc's layer rows — the pane is hidden for
        // sch/symbol/device docs, but stale DOM must not survive (#lib-layers)
        this.layerList.setLayers([], this.docKind === 'sch');
        this.props.setLayerNames([]);
      }
      if (!alive()) return false;
      this.props.setOpened(opened);
      this.announceOpened(result, node);
      this.applyChrome();
      return true;
    } catch (err) {
      if (alive()) this.reportCurrentFailure(err);
      return false;
    } finally {
      if (alive()) this.hideLoading();
    }
  }

  private openResult: { diagnostics: string[]; bad: number; placeholders: number; unknown: string[] } | null = null;
  private announceOpened(result?: { diagnostics: string[]; report: { badLines: unknown[]; placeholders: number; unknownTypes: string[] } }, node?: TreeNode): void {
    if (result) {
      this.openResult = {
        diagnostics: result.diagnostics,
        bad: result.report.badLines.length,
        placeholders: result.report.placeholders,
        unknown: result.report.unknownTypes,
      };
    }
    const r = this.openResult;
    const title = node ? node.title : this.curNode?.title ?? '';
    if (!r) return;
    const notes: string[] = [];
    if (r.diagnostics.length) notes.push(r.diagnostics.slice(0, 3).join(';') + (r.diagnostics.length > 3 ? '…' : ''));
    if (r.bad) notes.push(t('statusBadLines', { n: r.bad }));
    if (r.placeholders) notes.push(t('statusPlaceholders', { n: r.placeholders }));
    if (r.unknown.length) notes.push(t('statusUnknownTypes', { types: r.unknown.slice(0, 6).join(', ') }));
    const nonEmpty = this.layers.filter((l) => l.count > 0).length;
    this.setStatus(`${t('statusOpened', { title, n: this.objects.length, m: nonEmpty })}${notes.length ? ' — ' + notes.join(' | ') : ''}`);
  }

  /**
   * 激活一个图层(#pick-active-layer):记录拾取优先层、同步面板行高亮,
   * 并按需把该层组置顶。
   * - `raise = true`:用户点击图层行 —— 完整置顶语义(栈序归位 → 提层 →
   *   常驻层压回 → 对面标注置顶);
   * - `raise = false`:打开 PCB 族文档的默认顶层激活(#default-top-layer)——
   *   只落拾取态与行高亮,不改动渲染器的默认叠序:打开即重排层叠会让每块
   *   板子的初始外观都被激活行为改写(铜皮盖过丝印/阻焊),而拾取语义只需要
   *   activeLayerId;用户显式点击行时才发生置顶。
   */
  private activateLayer(id: string, raise: boolean): void {
    // 记住激活层,画布点选命中重叠图元时优先拾取它(#pick-active-layer)
    this.activeLayerId = id;
    this.layerList.setActive(id);
    if (!raise) return;
    const l = this.layers.find((x) => x.id === id);
    if (!l || l.count <= 0 || !this.currentRoot) return;
    const root = this.currentRoot;
    // 先整体按栈序归位:撤销上一次激活遗留的置顶 —— 只提不沉会让切换
    // 面层后,对面标注层(如切过底层再切顶层时的底层网络名)一直压在
    // 最上,不再被顶层/内层铜皮遮挡
    for (const x of [...this.layers].sort((a, b) => pcbStackKey(a) - pcbStackKey(b))) root.add(x.group);
    root.add(l.group);
    // 只有必须常驻顶部的层(多层铜皮 470 / 板框 8000 / 原点轴 9000 / 飞线
    // 9100 / 钻孔 9900)按栈序压回活跃层之上;其余层(同面的铜皮/阻焊/丝印
    // 与对面各层)都留在活跃层之下 —— 之前把所有栈序更高的层全部重新 add,
    // 丝印/阻焊/文档层这些低栈层点击后仍被铜皮盖住,提层形同未提
    const key = pcbStackKey(l);
    for (const x of this.layers.filter((x) => x.count > 0 && pcbStackKey(x) > key && pcbStackKey(x) >= 470).sort((a, b) => pcbStackKey(a) - pcbStackKey(b))) root.add(x.group);
    const face = activeLayerFace(l);
    if (face) for (const gid of [`nn:${face}`, `pn:${face}`]) {
      const g = this.layers.find((x) => x.id === gid);
      if (g) root.add(g.group);
    }
  }

  /** 记下当前文档的图层显隐,供再次打开该文档时恢复(#layer-state) */
  private rememberLayerState(): void {
    if (!this.curNode) return;
    this.layerStateCache.set(this.curNode.id, new Map(this.layerVisible));
  }

  private onTreeNode(node: TreeNode): void {
    if (!this.model) return;
    if (this.model.openables.has(node.id)) {
      void this.openNode(node);
      return;
    }
    if (node.docType === 'DEVICE' && node.fileKey && node.uuid) {
      // Switching documents supersedes pending loads and ends any scoped
      // highlight authority, exactly like a PCB/schematic page switch — even
      // if this document fails to open.
      const ticket = this.invalidateAsyncState();
      if (ticket !== this.stateSeq) return;
      try {
        const opened = openDoc(this.model, node);
        // DEVICE 元数据无几何;显示换算基准回 sch 族尺度(#unit-toggle)
        setDocScale(docScaleFor('other'));
        // a DEVICE carries only attributes, no graphics — clear the canvas and
        // show the hint instead of leaving stale content around (#10)
        this.currentRoot?.remove();
        this.currentRoot = null;
        this.currentOpened = null;
        this.objects = [];
        this.layers = [];
        this.constantTexts = [];
        this.constantStrokes = [];
        this.layerVisible.clear();
        this.selected = null;
        this.selectedObjects = [];
        this.clearSelShapes();
        this.activeLayerId = null;
        this.curNode = node;
        this.docKind = 'other';
        this.syncDocBg('other');
        this.measureBtn.disabled = true;
        this.measure.setAvailable(false);
        this.lastObjRows = [];
        this.lastRowSig = '';
        this.lastLayerItems = [];
        this.objList.setObjects([]);
        this.layerList.setLayers([], true);
        this.props.setLayerNames([]);
        this.docTree.highlight(node.id);
        this.deviceNoteEl.classList.remove('ev-hidden');
        this.props.showDevice(node, opened);
        this.rightForced = true;
        this.applyChrome();
      } catch (err) {
        this.reportCurrentFailure(err);
      }
    }
  }

  /** open a doc node by id (also used by the postMessage bridge) */
  openNodeId(nodeId: string): boolean {
    const node = this.model?.openables.get(nodeId);
    if (!node) { this.invalidateAsyncState(); return false; }
    void this.openNodeAndWait(nodeId);
    return true;
  }

  /**
   * BoardWeave addition: open a document by id and resolve once the attempt
   * has finished. Resolves true only when that document is the one now shown
   * (a failed open keeps the previous document). `openNodeId` remains the
   * fire-and-forget entry point and is not re-entrant with the annotation
   * guards; a host that needs ordering awaits this instead.
   */
  async openNodeAndWait(nodeId: string): Promise<boolean> {
    const ticket = this.invalidateAsyncState(); // before annotation guards can refuse/reenter
    const node = this.model?.openables.get(nodeId);
    if (!node || ticket !== this.stateSeq || this.destroyed) return false;
    try { await this.openWithTicket(node, ticket); } catch (err) {
      if (ticket === this.stateSeq) this.reportCurrentFailure(err);
      return false;
    }
    if (this.stateSeq !== ticket) return false;
    const done = this.lastOpen;
    return done?.ticket === this.stateSeq && done.nodeId === nodeId && done.ok
      && this.curNode === node && this.currentOpened?.self.uuid === node.uuid;
  }

  /**
   * B2b exact current-page highlight. Resolves `ref` against the open page's
   * own component records only — never searches another page, never renames
   * or folds case, and never moves the camera or changes zoom. A successful
   * highlight is the sole authority for a later `locateCurrent` with the same
   * generation. The returned identity names the object that was actually
   * highlighted; `offscreen` reports whether its box is outside the viewport.
   */
  highlightCurrent(ref: ScopedSelectionRef, generation: ScopedGeneration): ScopedHighlightResult {
    if (!validGeneration(generation)) return { status: 'rejected', reason: 'invalid-generation' };
    if (this.scopedGeneration !== generation) return { status: 'rejected', reason: 'stale-generation', stale: true };
    if (!validRef(ref)) return { status: 'rejected', reason: 'invalid-ref' };
    if (!this.currentOpened || !this.curNode) return { status: 'rejected', reason: 'no-document' };
    const opened = this.currentOpened;
    // A record on this page carrying that designator, and the rendered object
    // for it, must both exist and must be unique.
    const resolved = this.resolveUniqueVisible(ref);
    if ('reason' in resolved) return { status: 'rejected', reason: resolved.reason };
    const object = resolved.object;
    // Highlight only: an explicit view is kept so later automatic re-fits do
    // not silently move the camera after a selection.
    this.userView = true;
    const ticket = this.stateSeq;
    this.selectMany([object], ref.designator);
    if (ticket !== this.stateSeq || this.scopedGeneration !== generation) {
      return { status: 'rejected', reason: 'stale-generation', stale: true };
    }
    if (this.selected !== object || this.selectedObjects.length !== 1) return { status: 'rejected', reason: 'not-selected' };
    this.scopedSelection = { generation, object, ref: { ...ref } };
    return {
      status: 'highlighted', generation, documentId: opened.self.uuid, nodeId: this.curNode.id,
      objectId: object.id, designator: ref.designator, kind: object.kind,
      offscreen: this.isObjectOffscreen(object),
    };
  }

  /**
   * B2b explicit locate. Re-validates the current selection against the live
   * page and the still-authorised scoped highlight before moving the camera;
   * never re-selects, never searches another page and never reveals layers.
   */
  locateCurrent(ref: ScopedSelectionRef, generation: ScopedGeneration, options?: FitSelectionOptions): ScopedLocateResult {
    if (!validGeneration(generation)) return { status: 'rejected', reason: 'invalid-generation' };
    if (this.scopedGeneration !== generation) {
      return { status: 'rejected', reason: 'stale-generation', stale: true };
    }
    if (!validRef(ref)) return { status: 'rejected', reason: 'invalid-ref' };
    if (!this.model || !this.currentOpened || !this.curNode) return { status: 'rejected', reason: 'no-document' };
    if (ref.documentId !== this.currentOpened.self.uuid || ref.documentId !== this.curNode.uuid) {
      return { status: 'rejected', reason: 'wrong-document' };
    }
    const auth = this.scopedSelection;
    if (!auth || auth.generation !== generation) return { status: 'rejected', reason: 'not-selected' };
    // Re-resolve the reference against current data: the visible selection must
    // still be the same unique object, with unchanged identity fields.
    const resolved = this.resolveUniqueVisible(ref);
    if ('reason' in resolved) return { status: 'rejected', reason: resolved.reason };
    const object = resolved.object;
    if (object !== auth.object || auth.ref.designator !== ref.designator
      || (auth.ref.objectId !== undefined && auth.ref.objectId !== object.id)) {
      return { status: 'rejected', reason: 'not-selected' };
    }
    if (this.selected !== object || this.selectedObjects.length !== 1 || this.selectedObjects[0] !== object) {
      return { status: 'rejected', reason: 'not-selected' };
    }
    const fit = this.fitSelection(options);
    if (!fit.applied) return { status: 'rejected', reason: 'fit-refused', fit };
    return {
      status: 'located', generation, documentId: this.currentOpened.self.uuid, nodeId: this.curNode.id,
      objectId: object.id, designator: ref.designator, kind: object.kind, fit,
    };
  }

  /** shared current-page re-resolution: exact designator on this page's own
   *  records, unique rendered object for it, requested objectId agreement, and
   *  visibility of both the object and its layer/ancestors */
  private resolveUniqueVisible(ref: ScopedSelectionRef):
    | { object: RenderObject }
    | { reason: 'no-document' | 'wrong-document' | 'unknown-designator' | 'ambiguous-designator' | 'wrong-object' | 'not-rendered' | 'hidden-selection' } {
    if (!this.model || !this.currentOpened || !this.curNode) return { reason: 'no-document' };
    if (ref.documentId !== this.currentOpened.self.uuid || ref.documentId !== this.curNode.uuid) {
      return { reason: 'wrong-document' };
    }
    const opened = this.currentOpened;
    // Current-page designator index built from the page's own ATTR records with
    // the snapshot rule: only ATTR records parenting this record, string keys,
    // the first stated value per key wins, no library defaults, no case folding.
    const designators = new Map<string, string>();
    for (const r of opened.self.recs) {
      const { parentId, key, value } = r.data;
      if (r.type === 'ATTR' && key === 'Designator' && typeof parentId === 'string' && !designators.has(parentId)) {
        designators.set(parentId, typeof value === 'string' ? value : '');
      }
    }
    const matches = opened.self.recs.filter(r => r.type === 'COMPONENT' && designators.get(r.id) === ref.designator);
    if (!matches.length) return { reason: 'unknown-designator' };
    if (matches.length !== 1) return { reason: 'ambiguous-designator' };
    const id = matches[0].id;
    if (ref.objectId !== undefined && ref.objectId !== id) return { reason: 'wrong-object' };
    const rendered = this.objects.filter(o => o.rec.type === 'COMPONENT' && o.rec.id === id && o.id === id);
    if (rendered.length > 1) return { reason: 'ambiguous-designator' };
    if (!rendered.length) return { reason: 'not-rendered' };
    const object = rendered[0];
    const layerKey = object.layerKey ?? (object.rec.data.layerId != null ? String(object.rec.data.layerId) : null);
    if (layerKey != null && this.layerVisible.get(layerKey) === false) return { reason: 'hidden-selection' };
    for (let node: typeof object.node | null | undefined = object.node; node; node = node.parent as typeof node | null) {
      if (node.visible === false) return { reason: 'hidden-selection' };
      if (node === this.currentRoot) break;
    }
    return { object };
  }

  /** true when the object's body box is entirely outside the current canvas
   *  viewport (or has no usable box, so it cannot be shown there) */
  private isObjectOffscreen(object: RenderObject): boolean {
    const b = object.bbox;
    const w = this.canvasHost.clientWidth, h = this.canvasHost.clientHeight;
    if (!b || w <= 0 || h <= 0 || ![b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite)
      || b.minX > b.maxX || b.minY > b.maxY) return true;
    const { scale, cx, cy } = this.camera.getView();
    return b.maxX < cx - w / (2 * scale) || b.minX > cx + w / (2 * scale)
      || b.maxY < cy - h / (2 * scale) || b.minY > cy + h / (2 * scale);
  }

  /**
   * Select and highlight one or more components by designator (位号), e.g. a
   * BOM row or netlist selection. Batch hits on the open document are all
   * highlighted; the first hit is the primary (property panel / tree row).
   * When nothing matches on the current sheet, the sibling sheet with the
   * most hits is opened first. Returns the number of distinct designators
   * matched on the highlighted drawing (0 = nothing).
   */
  async selectByDesignators(designators: string[]): Promise<number> {
    if (!Array.isArray(designators)) throw new TypeError(t('annDesignatorsArray'));
    const queries = new Set(designators
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean));
    if (!queries.size || !this.currentOpened || !this.curNode || !this.model) return 0;
    const matches = (rec: Rec, od: OpenedDoc): string | null => {
      if (rec.type !== 'COMPONENT') return null;
      const value = collectAttrs(rec, od).find((e) => e.key === 'Designator')?.value;
      const key = typeof value === 'string' ? value.trim().toUpperCase() : '';
      return key && queries.has(key) ? key : null;
    };
    const collect = (): { objects: RenderObject[]; keys: Set<string> } => {
      const objects: RenderObject[] = [];
      const keys = new Set<string>();
      for (const o of this.objects) {
        const key = matches(o.rec, this.currentOpened!);
        if (key) { objects.push(o); keys.add(key); }
      }
      return { objects, keys };
    };
    let result = collect();
    // schematic pages: the component list spans the owning schematic. Only
    // search siblings when THIS page has no hit — switching pages would drop
    // the selection the caller just asked for on the open sheet.
    if (!result.objects.length && this.docKind === 'sch') {
      let best: { page: TreeNode; keys: Set<string> } | null = null;
      for (const page of this.siblingSheets(this.curNode) ?? []) {
        if (page.id === this.curNode.id) continue;
        const keys = new Set<string>();
        try {
          const od = openDoc(this.model, page);
          for (const rec of od.self.recs) {
            const key = matches(rec, od);
            if (key) keys.add(key);
          }
        } catch { continue; }
        if (keys.size && (!best || keys.size > best.keys.size)) best = { page, keys };
      }
      if (best) {
        if (!await this.openNodeAndWait(best.page.id) || this.curNode !== best.page) return 0;
        result = collect();
      }
    }
    if (!result.objects.length) return 0;
    const ticket = this.stateSeq;
    this.selectMany(result.objects);
    if (this.stateSeq !== ticket) return 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const o of result.objects) {
      if (!o.bbox) continue;
      minX = Math.min(minX, o.bbox.minX); minY = Math.min(minY, o.bbox.minY);
      maxX = Math.max(maxX, o.bbox.maxX); maxY = Math.max(maxY, o.bbox.maxY);
    }
    if (isFinite(minX)) this.camera.centerOn((minX + maxX) / 2, (minY + maxY) / 2);
    return result.keys.size;
  }

  /** clear the current canvas selection (highlight + property panel) */
  clearSelection(): void {
    this.selectMany([]);
  }

  // ---------- selection ----------

  /** sheet pages sharing the current page's owning schematic (null = standalone) */
  private siblingSheets(node: TreeNode): TreeNode[] | null {
    const findParent = (ns: TreeNode[]): TreeNode | null => {
      for (const n of ns) {
        if ((n.children ?? []).some((c) => c.id === node.id)) return n;
        const deep = findParent(n.children ?? []);
        if (deep) return deep;
      }
      return null;
    };
    const parent = this.model ? findParent(this.model.tree) : null;
    const kids = (parent?.children ?? []).filter((c) => c.kind === 'sheet');
    return kids.length ? kids : null;
  }

  /** row id of an object in the (possibly schematic-wide) component list */
  private rowIdOf(objId: string): string {
    return this.schematicWide && this.curNode ? `${this.curNode.id}::${objId}` : objId;
  }

  private async pickObject(id: string, center: boolean): Promise<void> {
    // schematic-wide list: rows carry their owning page's node id —
    // clicking a component that lives on another page opens that page first
    // (await the open: the object lookup below must see the NEW doc's objects)
    let compId = id;
    const sep = id.indexOf('::');
    if (sep > 0) {
      const pageId = id.slice(0, sep);
      compId = id.slice(sep + 2);
      if (this.curNode?.id !== pageId) {
        if (!await this.openNodeAndWait(pageId) || this.curNode?.id !== pageId) return;
      }
    }
    const obj = this.objects.find((o) => o.id === compId) ?? null;
    const ticket = this.stateSeq;
    this.select(obj);
    if (ticket === this.stateSeq && obj && center && obj.bbox) {
      const b = obj.bbox;
      this.camera.centerOn((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2);
    }
  }

  private onCanvasClick(e: PointerEvent): void {
    if (e.button !== 0) return; // right/middle drag only pans (#8)
    if (this.camera.didPan) return;
    if (this.measure?.active) return; // left-clicks take points while measuring (#measure)
    const r = this.canvasHost.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const wx = (px - this.camera.tx) / this.camera.scale;
    const wy = (py - this.camera.ty) / this.camera.scale;
    const tol = 6 / this.camera.scale;
    // 隐藏层判定优先用渲染时落定的层组 key(合成组 pour:/pn:/nn: 与元件等
    // 由此精确归层,兼容开旧记录 data.layerId 兜底)—— #pick-active-layer
    const hidden = (o: RenderObject): boolean => {
      const lk = o.layerKey ?? (o.rec.data.layerId != null ? String(o.rec.data.layerId) : null);
      return lk != null && this.layerVisible.get(lk) === false;
    };
    // 粗筛用 pickBox(缺省=bbox):元件的可点范围含落在封装框外的可见属性
    // 文本(位号/值),点那些文字同样选中元件(#attr-pick,用户反馈)
    const pass = (o: RenderObject): boolean => {
      const b = o.pickBox ?? o.bbox!;
      if (wx < b.minX || wx > b.maxX || wy < b.minY || wy > b.maxY) return false;
      if (o.hit && !o.hit(wx, wy, tol)) return false; // stroke-only pick (#23)
      return true;
    };
    const areaOf = (o: RenderObject): number => {
      const b = o.bbox!;
      return (b.maxX - b.minX) * (b.maxY - b.minY);
    };
    // 线类图元(pathPts ≥ 2)的精确命中(#pick-precise):点到折线各段的最小
    // 距离 ≤ 容差(文档单位,与恒定像素选中线宽同量级)才算命中;bbox 仅作
    // 扩容差粗筛预过滤,精确测试不过不回退 bbox——L 形/斜线 bbox 的空白区
    // 点了就是没命中。弧在渲染层已采样成折线顶点,同一测试覆盖
    const segDist = (pts: [number, number][], x: number, y: number): number => {
      let dmin = Infinity;
      for (let i = 0; i + 1 < pts.length; i++) {
        const [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
        const dx = x2 - x1, dy = y2 - y1;
        const l2 = dx * dx + dy * dy;
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / l2)) : 0;
        const d = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
        if (d < dmin) dmin = d;
      }
      return dmin;
    };
    // 活跃层优先仅在 PCB 族文档生效;原理图无层激活概念,行为不变
    const act = this.activeLayerId != null
      && (this.docKind === 'pcb' || this.docKind === 'panel' || this.docKind === 'footprint')
      ? this.activeLayerId : null;
    // 命中规则(#pick-active-layer 收紧 + #pick-precise):
    // 1) 依次过隐藏层/激活层过滤——设了激活层就只看激活层上的图元,激活层
    //    无命中等于点了空白(取消选中),绝不回退穿透到其他层;未设激活层
    //    时保持整体命中规则不变;通孔类对象(过孔/通孔焊盘)物理上贯穿全部
    //    铜层,激活任一铜层都可命中(#via-pick-any-layer);
    // 2) 线类图元走精确命中,非线类保持 bbox 包含 + 既有描边命中;
    // 3) 线类之间取段距离最小者(近距平行导线取更近者),非线类之间沿用
    //    bbox 面积最小;两类并存时按 bbox 面积比较——焊盘/文本等小目标不被
    //    穿过它的走线抢走(走线端点常落在焊盘中心),走线仍胜过大面积铺铜
    //    的空腔 bbox
    let wireHit: RenderObject | null = null;
    let wireDist = Infinity;
    let wireArea = Infinity;
    let boxHit: RenderObject | null = null;
    let boxArea = Infinity;
    for (const o of this.objects) {
      if (!o.bbox) continue;
      if (hidden(o)) continue;
      // 激活层独占过滤(#pick-active-layer):激活层 ∈ 对象拾取层集合(通孔类
      // 过孔/通孔焊盘贯穿全部铜层 #via-pick-any-layer)或等于对象层组即放行
      if (act && o.layerKey !== act && !o.pickLayers?.includes(act)) continue;
      const pts = o.pathPts;
      if (pts && pts.length >= 2) {
        const b = o.pickBox ?? o.bbox;
        if (wx < b.minX - tol || wx > b.maxX + tol || wy < b.minY - tol || wy > b.maxY + tol) continue;
        const d = segDist(pts, wx, wy);
        if (d > tol) continue;
        const area = areaOf(o);
        if (d < wireDist - 1e-9 || (d <= wireDist + 1e-9 && area < wireArea)) {
          wireDist = d; wireArea = area; wireHit = o;
        }
      } else {
        if (!pass(o)) continue;
        const area = areaOf(o);
        if (area < boxArea) { boxArea = area; boxHit = o; }
      }
    }
    this.select(wireHit && boxHit ? (wireArea < boxArea ? wireHit : boxHit) : (wireHit ?? boxHit));
  }

  private select(obj: RenderObject | null): void {
    this.selectMany(obj ? [obj] : []);
  }

  /** highlight one or more objects; the first is the primary selection */
  private selectMany(objects: RenderObject[], scopedDesignator?: string): void {
    const primary = objects[0] ?? null;
    this.selected = primary;
    this.selectedObjects = objects.slice();
    // Any selection change outside the scoped highlight flow revokes the
    // explicit-locate authority; highlightCurrent re-arms it after selecting.
    this.scopedSelection = null;
    this.clearSelShapes();
    this.props.show(primary);
    this.objList.select(primary ? this.rowIdOf(primary.id) : null);
    for (const obj of objects) this.addSelShape(obj, scopedDesignator);
    this.applyChrome(); // properties panel appears on first pick (#1)
    this.events.onSelect?.(primary);
  }

  /** one selection outline: rotated corners / path / bbox depending on the object */
  private addSelShape(obj: RenderObject, scopedDesignator?: string): void {
    if (scopedDesignator && this.docKind === 'pcb' && obj.kind === 'component' && obj.bbox) {
      const b = obj.bbox;
      if ([b.minX, b.maxX, b.minY, b.maxY].every(Number.isFinite) && b.maxX >= b.minX && b.maxY >= b.minY) {
        this.addPcbMarker(obj, b, scopedDesignator);
        return;
      }
    }
    const selStroke = (this.docKind === 'pcb' || this.docKind === 'footprint' || this.docKind === 'panel') ? '#c9ccd1' : '#2563eb';
    const s = this.camera.scale;
    // 恒定像素虚线(4 开 3 关),任意缩放下线宽与疏密不变
    const common = {
      stroke: selStroke, strokeWidth: 2 / s,
      dashPattern: [4 / s, 3 / s], fill: null, hittable: false,
    } as any;
    // 线类图元(导线/走线/弧/折线)沿实际路径描亮(#select-box-path):
    // 整体 bbox 最大矩形对斜线/折线会出现大角度失配的粗框,与 EDA 客户端
    // 的沿线高亮习惯不符;其余图元(元件/焊盘/文本…)保持 bbox 控制框
    const pts = obj.pathPts;
    // 旋转非零的框类图元(元件/焊盘/文本)按渲染层标注的旋转外框四角
    // 闭合绘制(首尾相接),贴合图元实际旋转姿态;0° 图元无 selPoly,四角
    // 退化为轴对齐矩形,继续走下方 bbox 框,零回归(#select-box-rot)
    const poly = obj.selPoly;
    if (poly && poly.length >= 3) {
      const flat: number[] = [];
      for (const [x, y] of poly) flat.push(x, y);
      const ln = new Line({ points: flat, closed: true, ...common });
      this.selShapes.push(ln);
      this.overlay.add(ln);
    } else if (pts && pts.length >= 2) {
      const flat: number[] = [];
      for (const [x, y] of pts) flat.push(x, y);
      const ln = new Line({ points: flat, ...common });
      this.selShapes.push(ln);
      this.overlay.add(ln);
    } else if (obj.bbox) {
      const b = obj.bbox;
      const rect = new Rect({
        x: b.minX, y: b.minY,
        width: Math.max(2, b.maxX - b.minX), height: Math.max(2, b.maxY - b.minY),
        ...common,
      } as any);
      this.selShapes.push(rect);
      this.overlay.add(rect);
    }
  }

  /** Open corners leave the copper and pads readable. The group lives in world
   *  space; its children use CSS pixels, including the gap, strokes and tag. */
  private addPcbMarker(obj: RenderObject, b: NonNullable<RenderObject['bbox']>, designator: string): void {
    const ink = '#102329', cyan = '#44f5ed';
    const group = new Group({ name: 'scoped-pcb-selection', x: b.minX, y: b.minY, hittable: false });
    const corners = Array.from({ length: 4 }, () => {
      const edge = new Line({ name: 'corner-underlay', stroke: ink, strokeWidth: 7, hittable: false });
      const face = new Line({ name: 'corner-accent', stroke: cyan, strokeWidth: 3, hittable: false });
      group.add(edge); group.add(face);
      return { edge, face };
    });
    const width = Math.max(44, Math.min(212, designator.length * 10 + 16)), height = 23;
    const tag = new Rect({ width, height, fill: cyan, stroke: ink, strokeWidth: 2, cornerRadius: 3, hittable: false });
    const label = new Text({ text: designator, width: width - 8, height, fill: ink, fontSize: 15,
      fontFamily: 'Consolas, monospace', fontWeight: 'bold', textAlign: 'center', verticalAlign: 'middle',
      textWrap: 'none', textOverflow: 'ellipsis', hittable: false });
    group.add(tag); group.add(label);
    this.layoutPcbMarker = () => {
      group.visible = !this.isObjectOffscreen(obj);
      if (!group.visible) return;
      const s = this.camera.scale;
      group.scaleX = group.scaleY = 1 / s;
      const left = -6, top = -6, right = (b.maxX - b.minX) * s + 6, bottom = (b.maxY - b.minY) * s + 6;
      const arm = Math.min(16, (right - left) / 3, (bottom - top) / 3);
      corners.forEach(({ edge, face }, i) => {
        const x = i % 2 ? right : left, y = i >= 2 ? bottom : top;
        const points = [x + (i % 2 ? -arm : arm), y, x, y, x, y + (i >= 2 ? -arm : arm)];
        edge.points = points; face.points = points;
      });
      // Prefer above the top-left corner, then below. If neither fits, keep
      // the bracket but omit the badge rather than obscuring the component.
      const originX = b.minX * s + this.camera.tx, originY = b.minY * s + this.camera.ty;
      const above = top - height - 4, below = bottom + 4;
      const y = originY + above >= 2 ? above : below;
      tag.visible = label.visible = this.canvasHost.clientWidth >= width + 4 && originY + y >= 2
        && originY + y + height <= this.canvasHost.clientHeight - 2;
      tag.x = Math.max(2 - originX, Math.min(left, this.canvasHost.clientWidth - originX - width - 2));
      tag.y = label.y = y; label.x = tag.x + 4;
    };
    this.layoutPcbMarker();
    this.selShapes.push(group);
    this.overlay.add(group);
  }

  private clearSelShapes(): void {
    this.layoutPcbMarker = null;
    for (const n of this.selShapes) n.remove();
    this.selShapes = [];
  }

  private updateSelStroke(): void {
    if (this.layoutPcbMarker) { this.layoutPcbMarker(); return; }
    const s = this.camera.scale;
    for (const n of this.selShapes) {
      (n as any).strokeWidth = 2 / s;
      (n as any).dashPattern = [4 / s, 3 / s];
    }
  }

  // ---------- misc ----------

  /** Explicit current-document fit; does not select, reveal layers, or emit onSelect. */
  fitSelection(options?: FitSelectionOptions): FitSelectionResult {
    // Identity membership prevents stale selections from a replaced document fitting.
    const current = new Set(this.objects);
    const objects = this.selectedObjects.filter((o) => current.has(o));
    if (!this.currentRoot || !this.currentOpened || !objects.length) {
      return { applied: false, reason: 'no-selection' };
    }
    for (const o of objects) {
      const key = o.layerKey ?? (o.rec.data.layerId != null ? String(o.rec.data.layerId) : null);
      if (key != null && this.layerVisible.get(key) === false) return { applied: false, reason: 'hidden-selection' };
      // Also respect node/ancestor visibility, including hidden composite groups.
      for (let node: typeof o.node | null | undefined = o.node; node; node = node.parent as typeof o.node | null) {
        if (node.visible === false) return { applied: false, reason: 'hidden-selection' };
        if (node === this.currentRoot) break;
      }
    }
    const result = calculateSelectionFit(objects.map((o) => o.bbox),
      this.canvasHost.clientWidth, this.canvasHost.clientHeight, options);
    if (result.applied) {
      this.userView = true;
      this.camera.setView({ scale: result.scale, cx: result.center.x, cy: result.center.y });
    }
    return result;
  }

  fitCurrent(): void {
    if (this.model && this.currentRoot) {
      const b = this.objBBoxUnion();
      if (b) this.camera.fit(b);
      this.userView = false; // an explicit fit re-arms the auto re-fit
    }
  }

  private objBBoxUnion() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const o of this.objects) {
      if (!o.bbox) continue;
      minX = Math.min(minX, o.bbox.minX); minY = Math.min(minY, o.bbox.minY);
      maxX = Math.max(maxX, o.bbox.maxX); maxY = Math.max(maxY, o.bbox.maxY);
    }
    return isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  }

  private zoomStep(factor: number): void {
    const w = this.canvasHost.clientWidth || 800, h = this.canvasHost.clientHeight || 600;
    this.camera.zoomAt(w / 2, h / 2, factor);
  }

  private setStatus(text: string, error = false): void {
    this.statusMsgEl.textContent = text;
    this.statusEl.classList.toggle('ev-err', error);
  }

  /** live cursor position at the status-bar bottom-left (#cursor-pos) */
  private showCursorPos(e: PointerEvent): void {
    this.lastCursor = { x: e.clientX, y: e.clientY };
    this.renderCursorPos();
  }

  /** 由最近指针位置刷新状态栏坐标:文档坐标按当前显示单位换算(#unit-toggle) */
  private renderCursorPos(): void {
    if (!this.lastCursor || !this.model || !this.docLoaded) { this.statusPosEl.textContent = ''; return; }
    const r = this.canvasHost.getBoundingClientRect();
    const wx = (this.lastCursor.x - r.left - this.camera.tx) / this.camera.scale;
    const wy = (this.lastCursor.y - r.top - this.camera.ty) / this.camera.scale;
    // PCB-family docs render with a Y-flip (file space is Y-up) — report file coordinates
    const flipped = this.docKind === 'pcb' || this.docKind === 'panel' || this.docKind === 'footprint';
    const dx = wx, dy = flipped ? -wy : wy;
    const u = unitSuffix();
    this.statusPosEl.textContent = `X: ${fmtCoord(dx)} ${u}  Y: ${fmtCoord(dy)} ${u}`;
  }

  getModel(): ProjectModel | null {
    return this.model;
  }

  /** every openable document (sheets, PCB, footprint, library symbol…), in tree order */
  listDocuments(): { nodeId: string; title: string; docType: string }[] {
    if (!this.model) return [];
    return [...this.model.openables.entries()].map(([nodeId, n]) => ({
      nodeId,
      title: String(n.title ?? nodeId),
      docType: String(n.docType ?? ''),
    }));
  }

  /**
   * Render a document **offscreen** and return it as PNG or SVG (#image-export).
   * The visible canvas, the open document and the camera are left untouched, so
   * hosts can generate thumbnails or attach images without showing the viewer.
   */
  async exportImage(options: ExportImageOptions = {}): Promise<ExportImageResult> {
    if (!this.model) throw new Error('no project loaded');
    const node = options.nodeId ? this.model.openables.get(options.nodeId) : this.curNode;
    if (!node || !node.uuid || !node.fileKey) throw new Error('document not found');
    const format: 'png' | 'svg' = options.format === 'svg' ? 'svg' : 'png';
    const opened = openDoc(this.model, node);
    const kind = docKind(node.docType ?? '');
    const bg = options.background === null ? null : options.background ?? canvasBg(kind);
    const result = renderDoc(opened, bg ?? canvasBg(kind));
    const box = exportBox(result.objects, opened.bbox);
    const padding = Math.max(0, Number(options.padding ?? 16));
    const scale = exportScale(box, padding, options);
    const width = Math.max(1, Math.ceil((box.maxX - box.minX) * scale + padding * 2));
    const height = Math.max(1, Math.ceil((box.maxY - box.minY) * scale + padding * 2));

    // hidden host: Leafer needs a DOM view to lay out text / rasterise, but the
    // element sits far off-screen and is removed as soon as the image is read
    const host = document.createElement('div');
    host.style.cssText = `position:fixed;left:-1e6px;top:0;width:${width}px;height:${height}px;pointer-events:none;`;
    document.body.append(host);
    const leafer = new Leafer({ view: host, type: 'draw', width, height, pixelRatio: options.pixelRatio || 1 });
    try {
      if (bg) leafer.add(new Rect({ x: 0, y: 0, width, height, fill: bg }));
      const world = new Group({
        x: padding - box.minX * scale,
        y: padding - box.minY * scale,
        scaleX: scale,
        scaleY: scale,
      });
      world.add(result.root);
      leafer.add(world);
      // fixed-pixel overlays follow the live canvas: their screen size is constant
      for (const ct of result.constantTexts) (ct.node as any).fontSize = ct.basePx / scale;
      for (const cs of result.constantStrokes) cs.node.strokeWidth = cs.baseW / scale;
      await this.waitExportPaint(leafer, result.root);
      if (format === 'svg') {
        const svg = sceneToSvg(result.root, {
          width,
          height,
          viewBox: {
            x: box.minX - padding / scale,
            y: box.minY - padding / scale,
            width: width / scale,
            height: height / scale,
          },
          background: bg,
        });
        return {
          format,
          width,
          height,
          blob: new Blob([svg], { type: 'image/svg+xml' }),
          dataURL: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
        };
      }
      const view = leafer.canvas.view as HTMLCanvasElement;
      const blob = await new Promise<Blob | null>((resolve) => view.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('canvas export failed');
      return { format, width: view.width, height: view.height, blob, dataURL: view.toDataURL('image/png') };
    } finally {
      try { leafer.destroy(); } catch { /* already destroyed */ }
      host.remove();
    }
  }

  /** wait until the offscreen scene painted and all images decoded */
  private async waitExportPaint(leafer: Leafer, root: Group): Promise<void> {
    const images: { ready?: boolean }[] = [];
    const collect = (n: any) => {
      if (n?.tag === 'Image') images.push(n);
      for (const c of n?.children ?? []) collect(c);
    };
    collect(root);
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      leafer.once('render.end', finish);
      setTimeout(finish, 1200);
    });
    for (let i = 0; i < 100 && images.some((im) => !im.ready); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await this.nextPaint();
    await this.nextPaint();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.invalidateAsyncState();
    this.annotations.destroy();
    this.offUnit?.();
    this.dnd.destroy();
    this.measure.destroy();
    this.leafer.destroy();
    this.el.remove();
  }
}

/** A generation token is a non-empty bounded identifier (string or finite number). */
function validGeneration(g: unknown): g is ScopedGeneration {
  if (typeof g === 'number') return Number.isFinite(g);
  return typeof g === 'string' && g.length > 0 && g.length <= 256;
}

function validRef(ref: unknown): ref is ScopedSelectionRef {
  if (!ref || typeof ref !== 'object') return false;
  const r = ref as { documentId?: unknown; designator?: unknown; objectId?: unknown };
  return typeof r.documentId === 'string' && r.documentId.length > 0
    && typeof r.designator === 'string' && r.designator.length > 0
    && (r.objectId === undefined || (typeof r.objectId === 'string' && r.objectId.length > 0));
}

/** canvas background family for a document type */
function docKind(docType: string): 'sch' | 'pcb' | 'panel' | 'footprint' | 'other' {
  if (docType === 'PCB') return 'pcb';
  if (docType === 'PANEL') return 'panel';
  if (docType === 'FOOTPRINT') return 'footprint';
  if (docType.startsWith('SCH') || docType.startsWith('SIM')) return 'sch';
  return 'other';
}

/** canvas bg color passed to the renderer so drill holes match it (#27) */
function canvasBg(kind: 'sch' | 'pcb' | 'panel' | 'footprint' | 'other'): string {
  if (kind === 'pcb' || kind === 'footprint') return '#14161a';
  if (kind === 'sch' || kind === 'panel') return '#ffffff';
  return '#f5f6f7';
}

/** export bounds: what actually rendered (matches the viewer's own fit), else
 *  the document box — `opened.bbox` alone can include far-away library extents */
function exportBox(objects: RenderObject[], fallback: { minX: number; minY: number; maxX: number; maxY: number }) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const o of objects) {
    if (!o.bbox) continue;
    minX = Math.min(minX, o.bbox.minX);
    minY = Math.min(minY, o.bbox.minY);
    maxX = Math.max(maxX, o.bbox.maxX);
    maxY = Math.max(maxY, o.bbox.maxY);
  }
  return maxX > minX && maxY > minY ? { minX, minY, maxX, maxY } : fallback;
}

/** world→pixel scale for an export: width/height fit first, then `scale`, then 1 */
function exportScale(box: { minX: number; minY: number; maxX: number; maxY: number }, padding: number, options: ExportImageOptions): number {
  const bw = Math.max(1e-6, box.maxX - box.minX), bh = Math.max(1e-6, box.maxY - box.minY);
  const fits: number[] = [];
  const tw = Number(options.width), th = Number(options.height);
  if (Number.isFinite(tw) && tw > 0) fits.push((tw - padding * 2) / bw);
  if (Number.isFinite(th) && th > 0) fits.push((th - padding * 2) / bh);
  if (fits.length) return Math.max(1e-4, Math.min(...fits));
  const s = Number(options.scale);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

/** 图层面板的分组桶(#layer-group):与客户端一致 —— 顶层(TOP 系)/底层(BOTTOM
 *  系)/内层(SIGNAL·PLANE·INNER)/元件(外形与标识层)/其他(板框·多层·文档·机械
 *  钻孔·飞线·自定义等) */
function layerGroupOf(l: RenderLayer): string {
  const ty = String(l.type ?? '').toUpperCase();
  const n = Number(l.id);
  if (ty.startsWith('TOP') || (!ty && [1, 3, 5, 7, 9].includes(n))) return 'top';
  if (ty.startsWith('BOTTOM') || ty.startsWith('BOT_') || (!ty && [2, 4, 6, 8, 10].includes(n))) return 'bottom';
  if (ty === 'SIGNAL' || ty === 'PLANE' || ty.startsWith('INNER') || (!ty && n >= 15 && n <= 46)) return 'inner';
  if (ty === 'COMPONENT_SHAPE' || ty === 'COMPONENT_MARKING' || (!ty && (n === 48 || n === 49))) return 'component';
  return 'other';
}

/** layer-panel display rank — the order a person expects, mirroring the
 *  嘉立创EDA专业版 layer list (NOT the renderer's paint order):
 *  top face silk → pad numbers → paste → mask → copper, inner1..N, bottom face
 *  copper → mask → paste → pad numbers → silk, drill, board outline, multi-layer,
 *  document, misc overlays, mechanical/panel utility layers last, tools at the end.
 *  Lower rank = higher in the list; ties keep the render stack order (stable sort). */
const UI_LAYER_RANK: Record<string, number> = {
  TOP_SILK: 0, TOP_PASTE_MASK: 2, TOP_SOLDER_MASK: 3, TOP: 4,
  BOTTOM: 20, BOT_SOLDER_MASK: 21, BOT_PASTE_MASK: 22, BOT_SILK: 23,
  HOLE: 30, DRILL: 30, OUTLINE: 31, MULTI: 32, DOCUMENT: 40,
  TOP_ASSEMBLY: 41, BOT_ASSEMBLY: 42,
  COMPONENT_SHAPE: 50, COMPONENT_MARKING: 51, COMPONENT_MODEL: 52,
  PIN_FLOATING: 53, PIN_SOLDERING: 54, DRILL_DRAWING: 55, OTHER: 56, NET: 57,
  TOP_STIFFENER: 58, BOTTOM_STIFFENER: 59, SUBSTRATE: 60,
  MECHANICAL: 70,
};
/** fallback when a layer has no file layerType — same ids the renderer maps */
const UI_LAYER_RANK_BY_ID: Record<number, number> = {
  1: 4, 2: 20, 3: 0, 4: 23, 5: 3, 6: 21, 7: 2, 8: 22, 9: 41, 10: 42,
  11: 31, 12: 32, 13: 40, 14: 70, 47: 30,
};

/** 顶层铜皮层判定(#default-top-layer):file layerType 以 TOP 开头且不是
 *  丝印/助焊(钢网)/阻焊/装配/加强块等非铜面;无 layerType 的文档按数字
 *  层号 1 兜底(该格式顶层铜皮固定 id=1,见 UI_LAYER_RANK_BY_ID) */
function isTopCopperLayer(l: RenderLayer): boolean {
  const t = String(l.type ?? '').toUpperCase();
  if (t) return t.startsWith('TOP') && !/(SILK|PASTE|SOLDER_MASK|ASSEMBLY|STIFFENER)/.test(t);
  return Number(l.id) === 1;
}

/** which copper face (1=top, 2=bottom) a layer belongs to — drives the
 *  active-layer raise: the face's pad-number / net-name overlays go topmost.
 *  Inner faces / multi / hole / outline / tools belong to neither face. */
function activeLayerFace(l: RenderLayer): 1 | 2 | null {
  if (l.id === 'pn:1' || l.id === 'nn:1') return 1;
  if (l.id === 'pn:2' || l.id === 'nn:2') return 2;
  const t = String(l.type ?? '').toUpperCase();
  const n = Number(l.id);
  if (t.startsWith('TOP') || (!t && [1, 3, 5, 7, 9].includes(n))) return 1;
  if (t.startsWith('BOTTOM') || t.startsWith('BOT_') || (!t && [2, 4, 6, 8, 10].includes(n))) return 2;
  return null;
}

function uiLayerRank(id: string, name: string, type?: string): number {
  // synthetic renderer layers
  if (id === 'pn:1') return 1; // top pad-number overlay, just under top silk
  if (id === 'pn:2') return 24; // bottom pad-number overlay, just under bottom silk
  if (id === 'nn:1') return 1.5; // top net-name overlay: under the top pad numbers
  if (id === 'nn:2') return 24.5; // bottom net-name overlay: under the bottom pad numbers
  if (id === 'panel') return 800;
  if (id === 'axes' || id === 'rats') return 900;
  const n = Number(id);
  const ty = String(type ?? '').toUpperCase();
  // inner signal faces: 15..46 = Inner1..Inner32 in this format (name wins when parseable)
  const inner = /^Inner(\d+)$/i.exec(name);
  if (ty === 'SIGNAL' || ty === 'PLANE' || ty.startsWith('INNER') || inner || (!ty && n >= 15 && n <= 46)) {
    return 10 + (inner ? Number(inner[1]) : n >= 15 && n <= 46 ? n - 14 : 99);
  }
  if (ty) return UI_LAYER_RANK[ty] ?? (ty.startsWith('3D_') ? 52 : ty.includes('PANEL') ? 70 : 50);
  return UI_LAYER_RANK_BY_ID[n] ?? 50;
}

/** sort designators alphabetically by prefix then numerically by suffix (#6) */
function naturalDesignator(a: string, b: string): number {
  const parse = (s: string) => {
    const m = s.match(/^([A-Za-z]+)(\d+(\.\d+)?)?/);
    return {
      prefix: (m?.[1] ?? s).toUpperCase(),
      num: m?.[2] ? Number(m[2]) : 0,
      raw: s,
    };
  };
  const aa = parse(a), bb = parse(b);
  if (aa.prefix !== bb.prefix) return aa.prefix.localeCompare(bb.prefix);
  if (aa.num !== bb.num) return aa.num - bb.num;
  return aa.raw.localeCompare(bb.raw);
}
