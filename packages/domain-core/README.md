# BoardWeave domain core (M0)

Implementation in progress. This package is not a desktop application or an EDA importer. It has no runtime third-party dependencies. Original synthetic fixtures are used; no private hardware projects are required.

Tracking: https://github.com/reliesl/BoardWeave/issues/3

## Toolchain

- Node.js 24 or newer (development verified with 24.21.0).
- TypeScript 5.9.3 and Node type definitions 22.20.5, declared as exact development dependencies.
- No emitted JavaScript is needed for tests: Node runs erasable TypeScript directly. This does **not** perform static type checking.

From this package directory, with the declared development tools already available:

```sh
npm test
npm run typecheck
```

A separately provisioned compiler can also run `tsc --noEmit -p tsconfig.json`; use its installed type root when necessary. The source contains no machine-specific paths. Provisioning dependencies is separate from test execution; the scripts do not download packages or run EDA software. There is no claim of a verified lockfile-based clean installation yet.

## Validation boundary

The identity layer validates data shape, scoped IDs and references. Passing `validateProject` or `createProject` does **not** establish that a confirmed connection is currently applicable or electrically effective. Stored records may contain historical confirmation evidence; the connection layer must separately check binding, both endpoint revisions, evidence selection and device applicability before traversing them. The coordinator must compose these domain checks rather than treat schema acceptance as wiring confirmation.

Hashes supplied with source documents/resources are declarations by the adapter, not proof that this package read or verified source bytes. Missing assembly placement means `unplaced`, never an implicit transform at origin.

## Connection and tracing API

`confirmConnection(project, id, by, at, evidenceIds)` returns a detached proposed state without incrementing revision. Explicit confirmation accepts draft/candidate/pending records only when both endpoints bind uniquely and selected evidence matches the device, ordered endpoints and each endpoint's current revision. It does not upgrade evidence kind. Route actual edits through the coordinator once implemented.

`connectionStatus`, `connectionStatuses` and `effectiveConnections` are read-only queries. The default `device` mode excludes planning-only connections; `planning` mode preserves planning evidence labels. Stored invalid confirmation/evidence timestamps produce explicit ineffective reasons rather than destroying historical records. Command timestamps must be valid UTC ISO calendar timestamps.

`trace(project, start, { mode?, maxVisited? })` returns endpoints, evidence-bearing edges, boundaries and a truncation flag. The default visit budget is 1000. Explicit net members remain instance-scoped; unknown components do not imply internal pin-to-pin conduction. Failed-document targets produce boundaries, not proven edges. Fixed lexical ordering keeps bounded traversal independent of connection-array order. This is an electrical connectivity query, not a functional simulation.

A/B verification: strict TypeScript checking and two independent complete test runs passed (29 tests per run). Coordinator isolation, update and undo/redo acceptance is still pending.

## Scope

Design and instance identity, explicit connection evidence, bounded electrical traversal, revision-guarded transactions and linear undo/redo are the M0 targets. See [ADR 0001](../../docs/adr/0001-domain-evidence-and-revisions.md) and the [acceptance matrix](../../docs/testing/domain-core.md).

No UI, 3D rendering, disk persistence, functional simulation or electrical safety certification is included. Implementation API and verification results will be recorded as the relevant units are reviewed; the presence of this README is not a test-pass receipt.
