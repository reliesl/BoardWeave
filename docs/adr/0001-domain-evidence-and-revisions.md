# ADR 0001: Domain evidence and revision boundaries

Status: accepted implementation direction; M0 implementation and regression review in progress.

Tracking: https://github.com/reliesl/BoardWeave/issues/3

## Context

A board design may be used multiple times in a device. Repeated names, connector shapes and geometrically plausible placement do not prove identity or electrical continuity. A planned connection must not silently become a fact about an existing device. Source changes can invalidate previously confirmed references.

## Decision

- Keep design identity, instance identity and source document/component/pin scopes separate. Display names are not keys. Historical snapshots are not additional current nets.
- Store explicit cross-instance endpoint pairs. Network labels never join boards implicitly.
- Treat planning, documented wiring and physical verification as distinct evidence kinds, not automatic confidence upgrades. Confirmation and evidence applicability are separate conditions. None proves safety or permanent continuity.
- Default device investigation excludes planning edges. Planning queries label their results. Stop at unknown, unsupported, uncovered or stale boundaries; traversal budget exhaustion is explicit truncation.
- Use one in-memory coordinator per project. Commands and update previews carry a base revision. Reject stale operations; validate the full candidate before publication.
- Undo restores content together, including dependent records, layout and resource references, while the coordinator revision always increases. Old commands cannot become valid again through undo. A new edit clears the redo branch.
- Register accepted `(designId, snapshotRevision)` contents as immutable integrity metadata. Undo and clearing redo do not erase this registry. Reusing a revision for different projected content is rejected even when the caller repeats the same source hash. Restoring identical registered contents is allowed.
- The registry is host state, not part of `ProjectState`. It serializes to plain data and can be restored, and a coordinator accepts a registry so a host can persist and re-inject it. A coordinator built from the project alone can only see current and retained history revisions, so it cannot detect a revision retired before that save; this limitation is documented and tested rather than hidden.
- `draft` and `candidate` are pre-confirmation states and carry no confirmation. `pending` may keep the confirmation recorded before a source change invalidated the link, because the audit trail is not erased by a downgrade.
- A source update that invalidates a confirmed link downgrades it to `pending`; it never deletes the link or its recorded confirmation. Returning source data does not silently re-confirm it. A `pending` link may be retired explicitly by the user, or replaced by a new link confirmed against current evidence. An already `confirmed` link cannot be confirmed again in place, because that would overwrite its recorded confirmation.
- A command that changes no domain content consumes no revision and creates no undo step. Rejecting it instead would make idempotent retries fail.
- Source and resource hashes are caller declarations: the core has no source bytes and cannot certify their truth. The adapter is responsible for source-byte hashing and projection correctness. The core validates structure, references, revision consistency and atomic state changes; its candidate comparisons establish only that the reviewed domain data was not substituted.
- Keep relationship layout separate from per-scheme assembly placement. A new instance is unplaced, not implicitly at world origin.
- Use independent TypeScript domain code and original synthetic tests, without UI or host imports.

## Consequences and exclusions

This makes uncertainty visible and prevents accidental connectivity, but requires explicit evidence entry and rebinding after source changes. The initial implementation does not reconstruct EDA files, solve device behavior, certify compatibility, render 3D, save portable projects, or implement multi-window IPC. In-memory atomicity and reference retention do not prove crash-safe file persistence. Synthetic tests do not replace real adapter and geometry validation.

The domain package is developed separately from unmerged documentation changes; this ADR is self-contained and does not claim that the public product is already complete. No third-party design files, model geometry or screenshots are required by its tests.
