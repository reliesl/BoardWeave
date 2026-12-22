# Local structured reads: scope and source

The Studio read adapter is an in-process module, not a network or model endpoint. A trusted host owns `createReadQueryHost(getCurrentProject, clock?)` and keeps `issue` and `revoke` private. Only the task's object handle and bound `readQuery` should be passed to its caller. Handles are not serializable: even an identical-looking handle from another host is refused. A request cannot grant itself permissions. This is not a sandbox for arbitrary code running in the same JavaScript realm.

`getCurrentProject` supplies an immutable, validated domain `ProjectState`. Keep the same object while it is current; replace it on changes or reload, even at the same revision. Do not pass a function that creates a new clone on every read. Instance identities refer to the assembly project; `ref.projectId` identifies the source document's project and may differ from the assembly ID. Never resolve by display name. The archive intake already exposes the current domain snapshot for each selected board; an absent document or pin in a projection is not proof of deletion or disconnection.

```ts
const host = createReadQueryHost(getCurrentProject);
const grant = host.issue({ task, projectId, revision, instances: [instanceId],
  tools: ['component-analysis'], fields: ['names', 'nets'], expiresAt, budget: 32 });
const q = { task, projectId, revision, target: 'memory', tool: 'component-analysis',
  fields: ['names', 'nets'], args: { ref: { instanceId, projectId: sourceProjectId, documentId, componentId }, snapshot } };
const first = host.readQuery(grant, { request: q });
host.revoke(grant);
const second = host.readQuery(grant, { format: 1, payload: q }); // { ok: false, reason: 'unauthorized' }
```

Both wire forms accept exactly the shown keys. `fields` is required: `[]` returns the fixed identity/provenance fields only. A grant covers whole listed instances and their current snapshots, not every instance of the same design. Tools, optional fields, task, project, revision, output target and per-call budget are checked. Expiry is an exclusive millisecond deadline. The live state, expiry and grant membership are checked again before returning data. Under the immutable-state contract a replaced source cannot validate an old result. Errors contain only a reason, not echoed input or partially computed data. Results are detached and read-only with respect to the project.

| Tool | Arguments | Result boundary |
|---|---|---|
| `project-understanding` | `{}` | Authorized instances/designs, current snapshot revision, observed document IDs, declared content hashes and coverage. Freshness is unknown. Budget counts instance and document entries. |
| `component-analysis` | `{ ref, snapshot }` | Exact component and optionally one pin. `pins` lists only recorded pins. Names are optional. A requested net may be absent (`null`, unknown). With `nets` alone disclose membership only; a projected net ID may contain its name, so this ID requires both `names` and `nets`. Budget counts returned pins. |
| `signal-tracing` | `{ref, snapshot, limit, mode?}` (pin required) | Defaults to `device`. Only `planning` mode admits effective planning links. Returns endpoints, edges with sources, stop reasons and `truncated`. `reachable` means the authorized subgraph has an effective edge, not that all evidence is complete. `no-valid-path` means no permitted effective edge here, not physical disconnection; partial/missing knowledge with no edge is `unknown`. A visit-limit cut is `truncated`. |
| `wiring-review` | `{pair: [left, right]}`, each slot `null` or `{ref, snapshot}` | Rechecks each non-null pin's source revision. Reports `duplicate` (including reversed pairs), `self` or `unbound`. No issue means none of those structural checks found a problem; `electrical: 'unsupported'` always applies. It neither creates a connection nor confirms one. |

Tracing filters instances and connection evidence **before** following domain edges. A route cannot traverse an ungranted instance and re-enter a granted one. Only requested proof IDs, their kinds and endpoint/revision bindings are returned under `evidence`; never raw notes, free-form evidence text or historical snapshots. A net source can be reported without its name-bearing ID. Unrelated historical evidence is omitted, but a connection cannot become effective if a selected proof was outside scope. Sorting makes the wire results independent of input order. Returned references use the fixed identity fields; never place secrets in those fields. Results describe the granted scope only.

`limit` is a positive visit count, no larger than the grant budget (1–128). Each edge and boundary list and the total number of disclosed evidence records must separately fit the grant budget; otherwise the whole call returns `budget` with no partial data. The domain trace still runs on trusted project state, so this is not a bound on execution time. An immutable host-policy change must revoke the old handle and issue a new one. Expired/stale handles cannot be re-used after an observed expiry/replacement. The trusted clock and current-state provider must be synchronous; no network targets are accepted.

For a live domain coordinator, use `createCoordinatorQueryHost(() => activeCoordinator)` from the Studio document index. It caches the coordinator's detached `read()` result privately until its revision or the coordinator itself changes. No history, UI hooks or extra connection table are needed. If the host has no verified project/assembly state, do not issue a grant or invent edges from the board archive.

`contentHash` is the domain projection's document identifier for content; it is not necessarily a verified digest of the original export bytes. A per-call budget is not a CPU, wall-clock, or cumulative task quota. Host code must end or revoke the task when finished. Keep policy objects, private source material and build outputs outside public fixtures.

## Reproduce the query contract

From the repository root, with Node 24 and an existing esbuild CLI on PATH (Bash):

```sh
d=$(mktemp -d)
printf 'export function createViewer(){throw Error("No viewer in a query test")}\n' > "$d/no-viewer.mjs"
esbuild apps/studio/test/readQueries.test.ts --bundle --platform=node --format=esm --target=node24 --alias:@boardweave/viewer="$d/no-viewer.mjs" --outfile="$d/read-tests.mjs" && node --test "$d/read-tests.mjs"
```

The synthetic suite uses the real domain resolution and trace rules. Only the unused canvas factory is replaced; the test does not create a browser, modify a project, start a server, or call a model. In a two-instance fixture, a planning-only bridge must stop the default device read at the starting pin; planning mode may cross it. A separate documented bridge is effective in device mode. A limited traversal must identify truncation, not claim that the remaining pins are disconnected.
