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

`contentHash` is the domain projection's document identifier for content; it is not necessarily a verified digest of the original export bytes. A per-call budget is not a CPU, wall-clock, or cumulative task quota. Host code must end or revoke the task when finished. Keep policy objects, private source material and build outputs outside public fixtures.
