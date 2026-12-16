# Changes to easyeda-viewer 0.7.15

This directory is a copy of the upstream project **easyeda-viewer** version
**0.7.15** (Apache-2.0, https://github.com/easyeda/easyeda-viewer). The
upstream sources were copied byte for byte from the verified 0.7.15 release;
only the three changes below were made. Everything else in `src/` is
unchanged.

Baseline: the upstream 0.7.15 file set, hash-verified before import. The
repository commit that imported this copy, including all three changes below,
is `0ba54fc248313d3826a3844a01ac11e206250e65` (`feat: add the read-only
studio on a vendored easyeda-viewer`); that commit is on the feature branch
until it is reviewed and merged.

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

Within `src/`, no other upstream file is modified: the parser, camera and
renderer are byte-identical to upstream 0.7.15. Outside `src/`, only
`package.json` was adapted for vendoring (renamed, marked private, scripts
dropped, runtime dependencies moved to `peerDependencies`); `index.html`,
`tsconfig.json` and `LICENSE` are byte-identical to upstream, and `NOTICE` and
this file are new. Packaging carries no upstream behaviour.

## Known limitation carried over

Fitting by component body bounding box can crop designator text and nearby
circuitry that lie outside that box. This is a property of how object boxes
are built upstream; BoardWeave does not fix it here and must not silently
present the fitted view as complete.
