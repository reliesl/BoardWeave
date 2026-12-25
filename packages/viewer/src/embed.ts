/**
 * Modified by BoardWeave (Apache-2.0): awaited loading and scoped selection.
 * Embeddable API (PRD §4.6):
 *
 *   import { createViewer } from 'easyeda-viewer';
 *   const v = createViewer(document.getElementById('box'));
 *   v.loadFiles(files);            // File[] from your own picker
 *   v.loadMap(new Map([['a.esch2', bytes]]));
 *   v.open('nodeId');
 *   v.destroy();
 */
import {
  Shell, type Theme, type ChromeFlags, type ExportImageOptions, type ExportImageResult,
  type ScopedGeneration, type ScopedLoadInput, type ScopedSelectionRef,
  type ScopedLoadResult, type ScopedHighlightResult, type ScopedLocateResult,
} from './ui/shell';
import type { Lang } from './ui/i18n';
import type { ProjectModel, TreeNode } from './core/types';
import type { RenderObject } from './core/render/layers';
import type { AnnotationApi } from './ui/annotations';
import type { FitSelectionOptions, FitSelectionResult } from './ui/fit-selection';
export type { FitSelectionOptions, FitSelectionResult } from './ui/fit-selection';
export type {
  ScopedGeneration, ScopedLoadInput, ScopedSelectionRef,
  ScopedLoadResult, ScopedHighlightResult, ScopedLocateResult,
} from './ui/shell';

export interface CreateViewerOptions {
  /** start with these files immediately (drag-drop UI stays active as well) */
  files?: File[];
  /** UI chrome theme, default 'light'. Canvas always keeps document colors. */
  theme?: Theme;
  /** show/hide toolbar & side panels, e.g. {toolbar:false,left:false,right:false} for a pure canvas;
   *  `annotations:true` enables the annotation toolbar group and right-panel tab
   *  (off by default; the data API is always available) */
  chrome?: Partial<ChromeFlags>;
  /** UI language, default 'zh' */
  lang?: Lang;
  onSelect?(obj: RenderObject | null): void;
  onLoaded?(model: ProjectModel): void;
  onError?(err: Error): void;
}

export interface EextViewer {
  /** Annotation data API. DM owns persistence. */
  readonly annotations: AnnotationApi;
  /** load File[] (eprj3 folder contents, .epro2 file, or single doc files) */
  loadFiles(files: File[]): Promise<void>;
  /** load an already-read path→bytes map */
  loadMap(map: Map<string, Uint8Array>): void;
  /** open a document by tree-node id (see onLoaded model.openables) */
  open(nodeId: string): boolean;
  /** BoardWeave addition: open by node id and resolve after the attempt.
   *  Resolves true only when that document is shown now; false when the id
   *  is not openable or the attempt failed (the previous document stays). */
  openAndWait(nodeId: string): Promise<boolean>;
  /** select + highlight components by designator (batch; opens a sheet page if needed).
   *  Resolves with the number of distinct matched designators. */
  selectByDesignators(designators: string[]): Promise<number>;
  /** clear the current canvas selection */
  clearSelection(): void;
  fit(): void;
  /** Fit the current document's selection, without changing selection or firing onSelect.
   * Rejects any hidden selected object; never opens/searches another document.
   * Defaults: margin=40 CSS px, maxScale=8 CSS px/world unit. Failure leaves the view unchanged.
   * Success preserves this explicit view across ordinary resize (no automatic re-fit). */
  fitSelection(options?: FitSelectionOptions): FitSelectionResult;
  /** BoardWeave B2b: bounded, awaitable load of one scoped project input.
   *  Resolves 'loaded' only when that model and its chosen first document are
   *  the ones shown now; a newer generation or any ordinary load/open/failure
   *  supersedes it. Use a fresh token per load. Await the result before
   *  highlighting; failure does not authorize selecting or locating. */
  loadScopedAndWait(input: ScopedLoadInput, generation: ScopedGeneration): Promise<ScopedLoadResult>;
  /** BoardWeave B2b: highlight one exact component on the current page only.
   *  Matches designator case-sensitively on this page's own records; never
   *  searches another page, never moves the camera or changes zoom, never
   *  changes layers. Rejects unknown/ambiguous/hidden/not-rendered/wrong-page
   *  or wrong-object targets and stale generations. Reports `offscreen`. */
  highlightCurrent(ref: ScopedSelectionRef, generation: ScopedGeneration): ScopedHighlightResult;
  /** BoardWeave B2b: explicit locate of the currently highlighted object. Only
   *  valid for the still-shown, still-selected, still-visible object from the
   *  same generation's highlight; never re-selects or reveals layers. */
  locateCurrent(ref: ScopedSelectionRef, generation: ScopedGeneration, options?: FitSelectionOptions): ScopedLocateResult;
  /** switch chrome theme at runtime (canvas keeps document colors) */
  setTheme(theme: Theme): void;
  /** switch UI language at runtime (rebuilds all labels) */
  setLang(lang: Lang): void;
  /** show/hide toolbar & side panels at runtime */
  setChrome(flags: Partial<ChromeFlags>): void;
  getModel(): ProjectModel | null;
  /** render a loaded document offscreen as PNG/SVG (no need to open it on screen) */
  exportImage(options?: ExportImageOptions): Promise<ExportImageResult>;
  /** every openable document (sheets, PCB, library symbols…) in tree order */
  listDocuments(): { nodeId: string; title: string; docType: string }[];
  destroy(): void;
}

export function createViewer(host: HTMLElement, opts: CreateViewerOptions = {}): EextViewer {
  const shell = new Shell(host, {
    theme: opts.theme,
    chrome: opts.chrome,
    lang: opts.lang,
    onSelect: opts.onSelect,
    onLoaded: opts.onLoaded,
    onError: opts.onError,
  });
  if (opts.files?.length) void shell.loadFiles(opts.files);
  return {
    annotations: shell.annotations.api,
    loadFiles: (files) => shell.loadFiles(files),
    loadMap: (map) => shell.loadMap(map),
    open: (nodeId) => shell.openNodeId(nodeId),
    openAndWait: (nodeId) => shell.openNodeAndWait(nodeId),
    selectByDesignators: (designators) => shell.selectByDesignators(designators),
    clearSelection: () => shell.clearSelection(),
    fit: () => shell.fitCurrent(),
    fitSelection: (options) => shell.fitSelection(options),
    loadScopedAndWait: (input, generation) => shell.loadScopedAndWait(input, generation),
    highlightCurrent: (ref, generation) => shell.highlightCurrent(ref, generation),
    locateCurrent: (ref, generation, options) => shell.locateCurrent(ref, generation, options),
    setTheme: (theme) => shell.setTheme(theme),
    setLang: (lang) => shell.setLang(lang),
    setChrome: (flags) => shell.setChrome(flags),
    getModel: () => shell.getModel(),
    exportImage: (options) => shell.exportImage(options),
    listDocuments: () => shell.listDocuments(),
    destroy: () => shell.destroy(),
  };
}

export type { ProjectModel, TreeNode, RenderObject, Theme, ChromeFlags, Lang, ExportImageOptions, ExportImageResult };
export type { AnnotationApi, Annotation, AnnotationSnapshot } from './ui/annotations';

export { createRelationSurface, type BoardProjection, type RelationSurface, type RelationHit, type TraceDisplayRequest, type TraceDisplayInfo, type TraceDisplayFilter } from './relationProjection';
