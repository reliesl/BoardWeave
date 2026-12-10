# M0 regression acceptance matrix

Status: A/B/C implementation complete, unit matrix green; awaiting review acceptance and public sync. Tracking: https://github.com/reliesl/BoardWeave/issues/3

The tests use original synthetic data. Counts of assertions are not counts of verified hardware connections. The package's test and static type-check commands are separate checks. Both must pass; final acceptance also requires review of the actual changes and exclusions.

| ID | Required behavior | Current result |
| --- | --- | --- |
| M0-01 | Same-label nets remain isolated between designs and instances | Pass (`connections`, `tracing`) |
| M0-02 | Names/order do not define identity; duplicate or ambiguous IDs rejected | Pass (`identity`) |
| M0-03 | Cannot confirm an unbound draft; no state mutation on refusal | Pass (`connections`, `transactions`) |
| M0-04 | Confirmed planning edges excluded from device investigation | Pass (`connections`, `tracing`) |
| M0-05 | Evidence for the wrong device or revision excluded with reason | Pass (`connections`, `tracing`) |
| M0-06 | No implicit aliases, unknown internal shorts or false open circuits for missing pages | Pass (`tracing`) |
| M0-07 | Explicit branches preserved, cycles terminate, reversed duplicate pairs rejected | Pass (`connections`, `tracing`) |
| M0-08 | Budget exhaustion returns explicit truncation | Pass (`tracing`) |
| M0-09 | Preview/cancel leave content, revision and history unchanged | Pass (`transactions`) |
| M0-10 | Intervening edits and tampered candidates cannot bypass preview guards | Pass (`transactions`) |
| M0-11 | Deleted/ambiguous references invalidate edges and retain records for review | Pass (`transactions`) |
| M0-12 | Failed transaction leaves no partial state, references or history | Pass (`transactions`) |
| M0-13 | Undo/redo restore content, monotonically advance revision; new edit clears redo | Pass (`transactions`) |
| M0-14 | Two writers sharing a base revision cannot silently overwrite | Pass (`transactions`) |
| M0-15 | Caller mutation of inputs or returned snapshots cannot mutate authority | Pass (`identity`, `transactions`) |
| M0-16 | Instances/schemes isolated; relationship layout separate from assembly; initially unplaced | Pass (`identity`, `transactions`) |
| M0-17 | Invalid enums, empty IDs, invalid references and nonfinite coordinates rejected | Pass (`validation`, `transactions`) |
| M0-18 | Two clean deterministic runs require no EDA, browser, network or private fixture | Pass (runner receipt) |

## A/B checkpoint

Strict TypeScript 5.9.3 checking and two complete Node test runs passed: 29 tests each (14 identity and 15 connection/tracing tests).

- `test/identity.test.ts`: scoped identity, current/history separation, schema/accessor rejection, detached inputs and sparse unplaced schemes (M0-01/02/15/16/17).
- `test/connections.test.ts`: explicit confirmation, planning separation, device/dual-revision/source applicability, timestamp validity and duplicate pairs (M0-03/04/05/07/17).
- `test/tracing.test.ts`: scoped networks, explicit branches/cycles, unknown boundaries, failed-document exclusion, stale connections and deterministic budget truncation (M0-01/05/06/07/08/17).

Review fixes include excluding failed-document targets before emitting proven edges and enforcing timestamp validity consistently between commands and queries. A suspected regex escaping issue was disproved by successful positive execution; no speculative regex repair was made. Tests are original synthetic fixtures, not physical connectivity certification.

## C checkpoint

`test/transactions.test.ts` adds 30 cases; the package now runs 61 tests, and strict checking plus two complete runs pass in one receipt (`validation/m0-domain/checks-*.json`, not part of the public package).

- Payload validation happens before any mutation: malformed operations raise `DomainError`, not a raw `TypeError`, and the state is unchanged (M0-12/17).
- A preview is bound to the base revision and a random token. Replaying it, cancelling it twice, or applying it after an intervening edit fails and leaves content, revision and history untouched (M0-09/10).
- The registry of accepted `(designId, snapshotRevision)` contents lives outside the coordinator's undo/redo history, so undo cannot launder a conflicting revision. It serializes to plain data and restores from it; restored input is untrusted, so malformed JSON, non-canonical keys and duplicate entries that disagree are rejected instead of being stored inert, and two coordinators constructed over the same registry reject a conflicting second write (M0-14).
- A source update that invalidates a confirmed link downgrades it to `pending`; returning source data does not re-confirm it, and a `pending` link is retired or rebound explicitly rather than deleted (M0-03/11).
- Every accepted command, including undo and redo, advances the revision; a command that changes no content consumes no revision and creates no undo step.
- Returned and stored states are detached copies; mutating a returned snapshot or a constructor input does not change authority (M0-15).

Known boundary, asserted rather than hidden: the snapshot registry is host state, not part of `ProjectState`. A coordinator built from a saved project alone can only see revisions retained in its history, so it cannot detect a revision retired before that save. The package therefore exposes `serialize()`/`restore()` and an optional registry constructor argument; persisting the entries beside the project is an adapter/host obligation for the next gate, and the test simulates both the trimmed save and the restored registry.
- Draft and candidate links may not carry a confirmation; only `pending` may retain the one recorded before a downgrade. A draft link is rebindable, a pending or confirmed one is not (M0-17).

## Review requirements

State-preservation tests compare before/after content rather than only observing an exception. Unknown boundary reporting must distinguish missing input from confirmed lack of edges. Runtime validation is required even when static types compile. Failure-path tests must use production APIs rather than duplicating implementation logic in the test.

Not covered: full EDA parsing, true connector mating, real assembly coordinates, model identity, GUI behavior, IPC, disk save/recovery, crash safety and electrical compatibility. These remain separate integration gates.
