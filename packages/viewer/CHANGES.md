# Changes to easyeda-viewer 0.7.15

This directory is a copy of the upstream project **easyeda-viewer** version
**0.7.15** (Apache-2.0, https://github.com/easyeda/easyeda-viewer). The
baseline is the hash-verified upstream 0.7.15 file set. The original import
included changes 1–3 below. Change 4 is a subsequent parser fix, with its own
regression tests (5).

The repository commit that imported the original copy
is `0ba54fc248313d3826a3844a01ac11e206250e65` (`feat: add the read-only
studio on a vendored easyeda-viewer`).

## 1. Added — `src/ui/fit-selection.ts` (new file, 63 lines)

New pure function `calculateSelectionFit(boxes, width, height, options)` plus
the `FitSelectionOptions` / `FitSelectionResult` types. It computes a scale
and centre that fit a set of world-space bounding boxes into the viewport with
a CSS-pixel margin, and refuses (rather than silently cropping) when the
result would fall below the camera's minimum scale, when the viewport is too
small, or when every box is missing or invalid.

Behaviour added by BoardWeave: nothing in the upstream code calls this file.

## 2. Changed — `src/embed.ts` (13 lines added, 0 removed)

Exposes the new capabilities on the public embedding API:

- re-exports `FitSelectionOptions` and `FitSelectionResult`;
- adds `fitSelection(options?): FitSelectionResult` to the `EextViewer`
  interface, with a doc comment stating that it does not select, does not fire
  `onSelect`, rejects hidden selected objects, never opens or searches another
  document, and keeps an explicit view across ordinary resizes;
- adds `openAndWait(nodeId): Promise<boolean>` to `EextViewer` (change 3);
- forwards both calls to the shell implementation.

No upstream behaviour was removed or altered by this change.

## 3. Changed — `src/ui/shell.ts` (the fit/selection additions plus the awaited open below)

- Tracks the full current selection (`selectedObjects`) in addition to the
  single primary object (`selected`), so a multi-object selection can be
  fitted. `selectMany` records it; `setModel` clears it so a new project
  cannot reuse the previous selection.
- Records, when a document is opened, whether its view came from a cache or a
  fresh fit, and marks a freshly fitted document as having no explicit view.
  This keeps an explicit `fitSelection` view across ordinary resizes instead
  of letting the automatic re-fit take it over.
- Adds `fitSelection(options)` which filters the recorded selection to objects
  that still belong to the currently opened document, refuses when any of them
  or one of their ancestors is hidden, calls `calculateSelectionFit`, and only
  on success marks the view explicit and moves the camera. It never selects,
  never reveals layers, and never fires `onSelect`.
- Adds `openNodeAndWait(nodeId): Promise<boolean>` (change 3): awaits the same
  `openNode` path used by `openNodeId`, so a host can wait for a document to be
  shown before acting on it (for example selecting a designator). It resolves
  true only when that node is the one now displayed and a document is opened;
  it returns false for a non-openable id or when the open fails and the
  previous document (if any) stays shown. `openNodeId` keeps its
  fire-and-forget behaviour; upstream callers are untouched.

## 4. Changed — `src/core/parse/records.ts` (segment cache)

- Scope one entry to the exact input view. Reuse requires the same file key
  and a byte-for-byte match against a private copy. A hit scans the input;
  filenames, equal lengths and shared backing buffers are not identities.
- Cached parse results are deeply frozen. Treat all results as read-only.
  Keep distinct input views for projects that can change independently;
  editing a shared input does not preserve the previous model's source bytes.
- Weak ownership plus least-recently-used eviction limits the cache to eight
  views and 32 MiB of source snapshots in total, not 32 MiB of heap. Larger
  inputs and shared-memory views are parsed without caching.
- `clearSegCache(bytes)` releases one view, without invalidating other views
  or previously returned segments. `clearSegCache()` retains its explicit
  full-reset behavior. Loading a project does not issue a global reset.

## 5. Added — `test/segment-cache.test.ts`

Original synthetic tests under Apache-2.0 cover tree construction and lazy
opening across live projects, changes in place, isolation, release and eviction.
These are reader tests, not a browser or selection lifecycle test.

## 6. Changed — scoped loading and selection

- `src/embed.ts`: exposes `loadScopedAndWait`, `highlightCurrent`, and
  `locateCurrent`. Give each load a fresh generation token. Await its result
  before selecting. These entry points do not fall back to `selectByDesignators`.
- `src/ui/shell.ts`: a scoped load needs a successful open recorded for that
  attempt and the requested document. A matching page ID alone is insufficient:
  the annotation bridge can discard a return value, and rendering can fail
  after the page identity is assigned. The scoped success event follows the
  completed open. Ordinary loads retain their model-available event timing.
  Superseded operations cannot authorize locating the previous selection.
- On the current page a component must have a unique, case-sensitive match in
  the page's own Designator attributes and a visible rendered object. If given,
  the source object ID must agree. Highlighting does not pan, zoom or switch
  documents. A partially visible body is not offscreen. Explicit locate checks
  the object again before fitting its body; the cropping limitation below applies.
- `test/scoped-selection.test.ts`: original synthetic adapter tests exercise
  failure, recovery, supersession, identity, visibility and camera decisions.
  They use scene doubles, not pixel rendering or an end-user Studio session.

## 7. Changed — a legible marker for scoped PCB components

- `src/ui/shell.ts`: when a current-page PCB highlight resolves a component
  with usable body bounds, draw four solid cyan corners on a dark underlay,
  six CSS pixels outside the body, with the matched designator in an external
  tag. The center remains transparent. Zooming keeps the corner strokes and
  text screen-sized. The tag moves below the body if there is no room above,
  and is omitted when neither fits. Clearing selection removes the whole marker.
  This is paint only: no camera movement, no change to identity checks, and
  no restyling of schematic, free-pick, or batch selections.
- `test/scoped-selection.test.ts`: synthetic scene checks cover the corners,
  label, zoom and clear behavior, and preservation of the ordinary outline.

## 8. Local multi-board projection

- `src/embed.ts` exports an additive read-only relation surface. `src/relationProjection.ts` mounts scoped PCB drawings under a single camera, preserving per-instance identity, visible object candidates and copper anchors. Releasing a handle invalidates it.
- `src/core/render/layers.ts` and `src/core/render/pcb.ts` attach optional pad evidence at render time. Standalone drawing and click behavior remain unchanged. `test/relationProjection.test.ts` uses original fixtures for this interface.

## 9. Exact pad selection on a relation projection

- `src/relationProjection.ts` adds per-pad candidates and a single pad marker. They share the copper centre, visibility and source checks used by the instance's anchors. Coincident distinct pads are returned separately; duplicate bindings and unowned hits cannot choose a pin. Component picking remains available. Tests are in `test/relationProjection.test.ts`.

## 10. Scoped trace paint and reversible display filters

The relation projection can recolor existing pad, track, via and filled-copper ink without selecting objects, adding routes, or moving the camera. A network needs an exact document/instance/revision match and an authoritative placed pad binding. Unproven spans, missing fills and unmapped graphics are reported separately. The view remembers original paint, opacity and layer visibility across filter changes and restores them on exit. The renderer exposes placed component artwork wrappers for this view. Placed pad labels and ratsnest lookups now use the full PAD_NET binding (including pad ID), so two same-number pads cannot inherit each other's net ink. During trace the ordinary inferred ratsnest is suppressed. Scene tests cover hidden layers, duplicate pin numbers, isolation and restoration.

No other upstream source files were modified. Outside `src/`, `package.json`
was adapted for vendoring (renamed, marked private, scripts dropped, runtime
dependencies moved to `peerDependencies`); `index.html`, `tsconfig.json` and
`LICENSE` are byte-identical to upstream. `NOTICE` and this file are new.

## Known limitation carried over

Fitting by component body bounding box can crop designator text and nearby
circuitry that lie outside that box. This is a property of how object boxes
are built upstream; BoardWeave does not fix it here and must not silently
present the fitted view as complete.
