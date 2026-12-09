# M0 regression acceptance matrix

Status: implementation in progress; not yet accepted. Tracking: https://github.com/reliesl/BoardWeave/issues/3

The tests use original synthetic data. Counts of assertions are not counts of verified hardware connections. The package's test and static type-check commands are separate checks. Both must pass; final acceptance also requires review of the actual changes and exclusions.

| ID | Required behavior | Current result |
| --- | --- | --- |
| M0-01 | Same-label nets remain isolated between designs and instances | Pending |
| M0-02 | Names/order do not define identity; duplicate or ambiguous IDs rejected | Pending |
| M0-03 | Cannot confirm an unbound draft; no state mutation on refusal | Pending |
| M0-04 | Confirmed planning edges excluded from device investigation | Pending |
| M0-05 | Evidence for the wrong device or revision excluded with reason | Pending |
| M0-06 | No implicit aliases, unknown internal shorts or false open circuits for missing pages | Pending |
| M0-07 | Explicit branches preserved, cycles terminate, reversed duplicate pairs rejected | Pending |
| M0-08 | Budget exhaustion returns explicit truncation | Pending |
| M0-09 | Preview/cancel leave content, revision and history unchanged | Pending |
| M0-10 | Intervening edits and tampered candidates cannot bypass preview guards | Pending |
| M0-11 | Deleted/ambiguous references invalidate edges and retain records for review | Pending |
| M0-12 | Failed transaction leaves no partial state, references or history | Pending |
| M0-13 | Undo/redo restore content, monotonically advance revision; new edit clears redo | Pending |
| M0-14 | Two writers sharing a base revision cannot silently overwrite | Pending |
| M0-15 | Caller mutation of inputs or returned snapshots cannot mutate authority | Pending |
| M0-16 | Instances/schemes isolated; relationship layout separate from assembly; initially unplaced | Pending |
| M0-17 | Invalid enums, empty IDs, invalid references and nonfinite coordinates rejected | Pending |
| M0-18 | Two clean deterministic runs require no EDA, browser, network or private fixture | Pending |

## A/B checkpoint

Strict TypeScript 5.9.3 checking and two complete Node test runs passed: 29 tests each (14 identity and 15 connection/tracing tests). The matrix above remains pending final integrated M0 acceptance, not a claim that transaction requirements already pass.

- `test/identity.test.ts`: scoped identity, current/history separation, schema/accessor rejection, detached inputs and sparse unplaced schemes (M0-01/02/15/16/17).
- `test/connections.test.ts`: explicit confirmation, planning separation, device/dual-revision/source applicability, timestamp validity and duplicate pairs (M0-03/04/05/07/17).
- `test/tracing.test.ts`: scoped networks, explicit branches/cycles, unknown boundaries, failed-document exclusion, stale connections and deterministic budget truncation (M0-01/05/06/07/08/17).

Review fixes include excluding failed-document targets before emitting proven edges and enforcing timestamp validity consistently between commands and queries. A suspected regex escaping issue was disproved by successful positive execution; no speculative regex repair was made. Tests are original synthetic fixtures, not physical connectivity certification.

## Review requirements

State-preservation tests compare before/after content rather than only observing an exception. Unknown boundary reporting must distinguish missing input from confirmed lack of edges. Runtime validation is required even when static types compile. Failure-path tests must use production APIs rather than duplicating implementation logic in the test.

Not covered: full EDA parsing, true connector mating, real assembly coordinates, model identity, GUI behavior, IPC, disk save/recovery, crash safety and electrical compatibility. These remain separate integration gates.
