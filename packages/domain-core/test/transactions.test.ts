import test from 'node:test';
import assert from 'node:assert/strict';
import type { BoardSnapshot, Connection, EvidenceRecord, ProjectState } from '../src/model.ts';
import { DomainCoordinator, SnapshotRegistry, applyCommand, prepareCommand } from '../src/transactions.ts';
import { DomainError, validateProject } from '../src/validation.ts';
import { endpoint, project, snapshot } from './fixtures.ts';
const code = (expected: string) => (error: unknown) => error instanceof DomainError && error.code === expected;
const update = (revision: string) => ({ type: 'updateSnapshot' as const, designId: 'design-a', snapshot: snapshot(revision) });

function evidence(kind: EvidenceRecord['kind'] = 'physical'): EvidenceRecord {
  return { evidenceId: 'ev-1', kind, applicableDeviceId: 'device-alpha', endpoints: [{ endpoint: endpoint(), revision: 'r1' }, { endpoint: endpoint('board-1', 'socket-b'), revision: 'r1' }], source: 'synthetic-photo', recordedAt: '2026-12-08T00:00:00Z' };
}
function confirmed(): Connection {
  return { connectionId: 'link-a', state: 'confirmed', endpoints: [endpoint(), endpoint('board-1', 'socket-b')], evidence: [evidence()], confirmation: { by: 'user-alpha', at: '2026-12-08T00:00:00Z', endpoints: [{ endpoint: endpoint(), revision: 'r1' }, { endpoint: endpoint('board-1', 'socket-b'), revision: 'r1' }], evidenceIds: ['ev-1'] } };
}
function withLink(noteTargets = false): ProjectState {
  const base = project();
  return {
    ...base,
    connections: [confirmed()],
    notes: noteTargets ? [{ recordId: 'note-a', text: 'Check the joint', seenAtRevision: 0, targets: [{ target: { kind: 'endpoint', endpoint: endpoint('board-1', 'socket-b') }, status: 'resolved' }] }] : [],
  };
}
function withoutSocketBPin(revision: string): BoardSnapshot {
  const base = snapshot(revision);
  return { ...base, documents: base.documents.map(document => ({ ...document, components: document.components.map(component => component.componentId === 'socket-b' ? { ...component, pins: [] } : component) })) };
}

test('M0-09 a stale expected revision is rejected without changing state', () => {
  const c = new DomainCoordinator(project());
  assert.throws(() => c.execute({ expectedRevision: 1, label: 'stale', operations: [update('r2')] }), code('STALE_REVISION'));
  assert.equal(c.revision, 0);
  assert.deepEqual(c.read(), project());
});
test('M0-09 an accepted command bumps the revision by exactly one and returns a deep clone', () => {
  const c = new DomainCoordinator(project());
  const next = c.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  assert.equal(next.revision, 1);
  assert.equal(c.revision, 1);
  assert.equal(next.designs[0]!.currentSnapshot.revision, 'r2');
  assert.deepEqual(next.designs[0]!.historySnapshots.map(item => item.revision), ['r1']);
  (next.designs[0]!.currentSnapshot.documents[0]!.components[0]!.pins[0] as { pinId: string }).pinId = 'tampered';
  (next as { revision: number }).revision = 99;
  assert.equal(c.read().revision, 1);
  assert.equal(c.read().designs[0]!.currentSnapshot.documents[0]!.components[0]!.pins[0]!.pinId, '1');
});
test('M0-15 the coordinator detaches its input state', () => {
  const input = project();
  const c = new DomainCoordinator(input);
  (input.designs[0]!.currentSnapshot.documents[0]!.components[0] as { displayName: string }).displayName = 'mutated';
  assert.notEqual(c.read().designs[0]!.currentSnapshot.documents[0]!.components[0]!.displayName, 'mutated');
});
test('M0-10 preview is isolated and applyPreview commits the previewed candidate', () => {
  const c = new DomainCoordinator(project());
  const preview = c.preview({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  assert.equal(c.revision, 0);
  assert.equal(c.read().designs[0]!.currentSnapshot.revision, 'r1');
  assert.equal(preview.baseRevision, 0);
  assert.equal(preview.resultRevision, 1);
  assert.deepEqual(preview.changes, ['design:design-a snapshot r1 -> r2']);
  const applied = c.applyPreview(0, preview.token);
  assert.equal(applied.revision, 1);
  assert.equal(applied.designs[0]!.currentSnapshot.revision, 'r2');
  assert.throws(() => c.applyPreview(1, preview.token), code('STALE_PREVIEW'));
});
test('M0-10 cancelling or superseding a preview invalidates its token', () => {
  const c = new DomainCoordinator(project());
  const first = c.preview({ expectedRevision: 0, label: 'one', operations: [update('r2')] });
  c.cancelPreview(first.token);
  assert.throws(() => c.applyPreview(0, first.token), code('STALE_PREVIEW'));
  const second = c.preview({ expectedRevision: 0, label: 'two', operations: [update('r2')] });
  c.execute({ expectedRevision: 0, label: 'direct', operations: [update('r3')] });
  assert.throws(() => c.applyPreview(1, second.token), code('STALE_PREVIEW'));
  assert.equal(c.read().designs[0]!.currentSnapshot.revision, 'r3');
});
test('M0-10 preview rejects a stale expected revision', () => {
  const c = new DomainCoordinator(project());
  c.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  assert.throws(() => c.preview({ expectedRevision: 0, label: 'stale', operations: [update('r3')] }), code('STALE_REVISION'));
  assert.equal(c.revision, 1);
});
test('M0-11 undo restores content with a higher revision and redo re-applies it', () => {
  const c = new DomainCoordinator(project());
  c.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  const undone = c.undo(1);
  assert.equal(undone.revision, 2);
  assert.equal(undone.designs[0]!.currentSnapshot.revision, 'r1');
  const redone = c.redo(2);
  assert.equal(redone.revision, 3);
  assert.equal(redone.designs[0]!.currentSnapshot.revision, 'r2');
  assert.throws(() => c.undo(1), code('STALE_REVISION'));
});
test('M0-11 a new command clears the redo stack and empty undo/redo are rejected', () => {
  const c = new DomainCoordinator(project());
  assert.throws(() => c.undo(0), code('NOTHING_TO_UNDO'));
  c.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  c.undo(1);
  c.execute({ expectedRevision: 2, label: 'other', operations: [update('r3')] });
  assert.throws(() => c.redo(3), code('NOTHING_TO_REDO'));
});
test('M0-12 a snapshot revision is immutable content even after undo clears redo', () => {
  const c = new DomainCoordinator(project());
  c.execute({ expectedRevision: 0, label: 'a', operations: [update('r2')] });
  c.undo(1);
  const changed: BoardSnapshot = { ...snapshot('r2'), projectorVersion: 'synthetic-v2' };
  assert.throws(() => c.execute({ expectedRevision: 2, label: 'b', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: changed }] }), code('SNAPSHOT_REVISION_CONFLICT'));
  assert.equal(c.revision, 2);
  const restored = c.execute({ expectedRevision: 2, label: 'restore', operations: [update('r2')] });
  assert.equal(restored.revision, 3);
  assert.deepEqual(restored.designs[0]!.currentSnapshot, snapshot('r2'));
});
test('M0-12 the registry scopes revisions per design', () => {
  const registry = new SnapshotRegistry([{ designId: 'design-a', snapshots: [snapshot('r1')] }]);
  const different: BoardSnapshot = { ...snapshot('r1'), projectorVersion: 'synthetic-v2' };
  registry.check('design-b', different);
  assert.throws(() => registry.check('design-a', different), code('SNAPSHOT_REVISION_CONFLICT'));
  registry.retain('design-b', different);
  registry.check('design-b', different);
});
test('M0-12 a rehydrated coordinator cannot detect revisions retired before the save', () => {
  // Documented M0 boundary: the registry is host state, not part of ProjectState. A caller that reloads only the
  // project loses retired revisions; persisting the registry is the host's obligation (see ADR 0001).
  const c = new DomainCoordinator(project());
  c.execute({ expectedRevision: 0, label: 'a', operations: [update('r2')] });
  c.undo(1);
  const reloaded = new DomainCoordinator(c.read());
  const changed: BoardSnapshot = { ...snapshot('r2'), projectorVersion: 'synthetic-v2' };
  const accepted = reloaded.execute({ expectedRevision: 2, label: 'b', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: changed }] });
  assert.equal(accepted.designs[0]!.currentSnapshot.projectorVersion, 'synthetic-v2');
});
test('M0-13 a failed operation leaves state, undo stack and registry untouched', () => {
  const c = new DomainCoordinator(project());
  const bad = { type: 'updateSnapshot' as const, designId: 'design-absent', snapshot: snapshot('r9') };
  assert.throws(() => c.execute({ expectedRevision: 0, label: 'partial', operations: [update('r2'), bad] }), code('MISSING_REFERENCE'));
  assert.equal(c.revision, 0);
  assert.throws(() => c.undo(0), code('NOTHING_TO_UNDO'));
  assert.equal(c.read().designs[0]!.currentSnapshot.revision, 'r1');
  const ok = c.execute({ expectedRevision: 0, label: 'retry', operations: [update('r9')] });
  assert.equal(ok.designs[0]!.currentSnapshot.revision, 'r9');
});
test('M0-14 a snapshot update downgrades a confirmed link to pending and orphans its note', () => {
  const c = new DomainCoordinator(withLink(true));
  assert.equal(c.read().connections[0]!.state, 'confirmed');
  const next = c.execute({ expectedRevision: 0, label: 'source-update', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: withoutSocketBPin('r2') }] });
  assert.equal(next.connections[0]!.state, 'pending');
  assert.equal(next.connections[0]!.confirmation!.evidenceIds[0], 'ev-1');
  assert.equal(next.notes[0]!.targets[0]!.status, 'orphaned');
  const preview = c.preview({ expectedRevision: 1, label: 'back', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: snapshot('r3') }] });
  assert.ok(preview.changes.includes('note:note-a target resolved'));
  // Returning source data never silently re-confirms a link; the user confirms again explicitly.
  assert.equal(preview.changes.some(change => change.startsWith('connection:link-a')), false);
  const restored = c.applyPreview(1, preview.token);
  assert.equal(restored.connections[0]!.state, 'pending');
  assert.equal(restored.notes[0]!.targets[0]!.status, 'resolved');
});
test('M0-14 a pending link can be retired explicitly but never re-confirmed on stale evidence', () => {
  const c = new DomainCoordinator(withLink());
  c.execute({ expectedRevision: 0, label: 'source-update', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: withoutSocketBPin('r2') }] });
  assert.equal(c.read().connections[0]!.state, 'pending');
  c.execute({ expectedRevision: 1, label: 'source-return', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: snapshot('r3') }] });
  assert.throws(() => c.execute({ expectedRevision: 2, label: 'confirm', operations: [{ type: 'confirmConnection', connectionId: 'link-a', by: 'user-alpha', at: '2026-12-08T00:00:00Z', evidenceIds: ['ev-1'] }] }), code('INAPPLICABLE_EVIDENCE'));
  const retired = c.execute({ expectedRevision: 2, label: 'retire', operations: [{ type: 'removeConnection', connectionId: 'link-a' }] });
  assert.equal(retired.connections.length, 0);
});
test('M0-15 draft connections can be added, rebound and removed; confirmed ones cannot be removed', () => {
  const c = new DomainCoordinator(project());
  const draft: Connection = { connectionId: 'link-draft', state: 'candidate', endpoints: [endpoint(), endpoint('board-1', 'socket-b')], evidence: [], confirmation: null };
  c.execute({ expectedRevision: 0, label: 'add', operations: [{ type: 'addConnection', connection: draft }] });
  const rebound = c.execute({ expectedRevision: 1, label: 'rebind', operations: [{ type: 'setConnectionEndpoints', connectionId: 'link-draft', endpoints: [null, endpoint('board-1', 'socket-b')] }] });
  assert.equal(rebound.connections[0]!.state, 'draft');
  assert.equal(rebound.connections[0]!.endpoints[0], null);
  const removed = c.execute({ expectedRevision: 2, label: 'remove', operations: [{ type: 'removeConnection', connectionId: 'link-draft' }] });
  assert.equal(removed.connections.length, 0);
  const locked = new DomainCoordinator(withLink());
  assert.throws(() => locked.execute({ expectedRevision: 0, label: 'remove', operations: [{ type: 'removeConnection', connectionId: 'link-a' }] }), code('CONFIRMED_CONNECTION'));
});
test('M0-15 confirming a connection requires matching current evidence', () => {
  const c = new DomainCoordinator(project());
  const draft: Connection = { connectionId: 'link-evidence', state: 'candidate', endpoints: [endpoint(), endpoint('board-1', 'socket-b')], evidence: [], confirmation: null };
  c.execute({ expectedRevision: 0, label: 'add', operations: [{ type: 'addConnection', connection: draft }] });
  assert.throws(() => c.execute({ expectedRevision: 1, label: 'confirm', operations: [{ type: 'confirmConnection', connectionId: 'link-evidence', by: 'user-alpha', at: '2026-12-08T00:00:00Z', evidenceIds: ['ev-1'] }] }), code('MISSING_REFERENCE'));
  assert.equal(c.revision, 1);
  // The same undirected endpoint pair cannot exist twice, so evidence is attached by replacing the draft.
  assert.throws(() => c.execute({ expectedRevision: 1, label: 'duplicate', operations: [{ type: 'addConnection', connection: { ...draft, connectionId: 'link-other', evidence: [evidence()] } }] }), code('DUPLICATE_CONNECTION'));
  c.execute({ expectedRevision: 1, label: 'remove', operations: [{ type: 'removeConnection', connectionId: 'link-evidence' }] });
  c.execute({ expectedRevision: 2, label: 'add-evidence', operations: [{ type: 'addConnection', connection: { ...draft, evidence: [evidence()] } }] });
  const confirmedNow = c.execute({ expectedRevision: 3, label: 'confirm', operations: [{ type: 'confirmConnection', connectionId: 'link-evidence', by: 'user-alpha', at: '2026-12-08T00:00:00Z', evidenceIds: ['ev-1'] }] });
  assert.equal(confirmedNow.connections[0]!.state, 'confirmed');
  assert.equal(confirmedNow.revision, 4);
  // Re-confirming an already confirmed link would overwrite its recorded confirmation.
  assert.throws(() => c.execute({ expectedRevision: 4, label: 'reconfirm', operations: [{ type: 'confirmConnection', connectionId: 'link-evidence', by: 'user-beta', at: '2026-12-09T00:00:00Z', evidenceIds: ['ev-1'] }] }), code('ALREADY_CONFIRMED'));
  assert.equal(c.read().connections[0]!.confirmation!.by, 'user-alpha');
});
test('M0-16 malformed payloads fail as DomainError instead of TypeError', () => {
  const c = new DomainCoordinator(project());
  const bad: unknown[] = [
    { type: 'updateSnapshot', designId: 'design-a', snapshot: null },
    { type: 'addConnection', connection: null },
    { type: 'setNotes', value: {} },
    { type: 'setNotes', value: [{ recordId: 'note-x', text: 'x', seenAtRevision: 0, targets: 5 }] },
    { type: 'setConnectionEndpoints', connectionId: 'link-a', endpoints: [null, null, null] },
    { type: 'setResources', value: 'not-an-array' },
  ];
  for (const operation of bad) {
    assert.throws(() => c.execute({ expectedRevision: 0, label: 'bad', operations: [operation as never] }), code('INVALID_INPUT'));
    assert.equal(c.revision, 0);
  }
});
test('M0-16 commands reject accessors, extra fields, unknown operations and empty lists', () => {
  const accessor = Object.defineProperty({ label: 'x', operations: [update('r2')] }, 'expectedRevision', { get: () => 0, enumerable: true });
  assert.throws(() => prepareCommand(accessor), code('INVALID_INPUT'));
  assert.throws(() => prepareCommand({ expectedRevision: 0, label: 'x', operations: [update('r2')], extra: true }), code('INVALID_INPUT'));
  assert.throws(() => prepareCommand({ expectedRevision: 0, label: 'x', operations: [{ type: 'unknown' }] }), code('INVALID_INPUT'));
  assert.throws(() => prepareCommand({ expectedRevision: 0, label: 'x', operations: [] }), code('INVALID_INPUT'));
  assert.throws(() => prepareCommand({ expectedRevision: 0, label: '  ', operations: [update('r2')] }), code('INVALID_INPUT'));
  assert.throws(() => prepareCommand({ expectedRevision: 0, label: 'x', operations: [{ ...update('r2'), extra: 1 }] }), code('INVALID_INPUT'));
});
test('M0-16 dataOnly rejects functions, symbols, holes, foreign prototypes and undefined', () => {
  const sparse: unknown[] = new Array(1);
  const cases: unknown[] = [
    { expectedRevision: 0, label: () => 'x', operations: [update('r2')] },
    { expectedRevision: 0, label: 'x', operations: [update('r2')], [Symbol('hidden')]: 1 },
    { expectedRevision: 0, label: 'x', operations: sparse },
    { expectedRevision: 0, label: new Date(), operations: [update('r2')] },
    Object.assign(Object.create(null) as object, { expectedRevision: 0, label: 'x', operations: [update('r2')] }),
    { expectedRevision: 0, label: undefined, operations: [update('r2')] },
  ];
  for (const value of cases) assert.throws(() => prepareCommand(value), code('INVALID_INPUT'));
});
test('M0-16 nonfinite coordinates are rejected by the domain schema, not stored', () => {
  const c = new DomainCoordinator(project());
  assert.throws(() => c.execute({ expectedRevision: 0, label: 'nan', operations: [{ type: 'setLayouts', value: [{ layoutId: 'layout-1', positions: [{ instanceId: 'board-1', point: { x: Number.NaN, y: 0 } }] }] }] }), code('INVALID_INPUT'));
  assert.equal(c.revision, 0);
  assert.equal(c.read().layouts.length, 0);
});
test('M0-17 a forged resolved note status is re-derived from the actual target', () => {
  const c = new DomainCoordinator(withLink(true));
  const stripped = c.execute({ expectedRevision: 0, label: 'source-update', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: withoutSocketBPin('r2') }] });
  assert.equal(stripped.notes[0]!.targets[0]!.status, 'orphaned');
  const forged = c.read().notes.map(note => ({ ...note, text: 'Forged as resolved', targets: [{ target: { kind: 'endpoint' as const, endpoint: endpoint('board-1', 'socket-b') }, status: 'resolved' as const }] }));
  const reapplied = c.execute({ expectedRevision: 1, label: 'forge', operations: [{ type: 'setNotes', value: forged }] });
  assert.equal(reapplied.notes[0]!.targets[0]!.status, 'orphaned');
  assert.equal(reapplied.revision, 2);
});
test('M0-17 setNotes/setResources/setLayouts/setSchemes roll back atomically with undo', () => {
  const c = new DomainCoordinator(project());
  const withResource = c.execute({ expectedRevision: 0, label: 'assets', operations: [{ type: 'setResources', value: [{ resourceId: 'res-1', kind: 'step-model', sourceHash: 'sha-1', displayName: 'Board model' }] }] });
  assert.equal(withResource.resources.length, 1);
  const withLayout = c.execute({ expectedRevision: 1, label: 'layout', operations: [{ type: 'setLayouts', value: [{ layoutId: 'layout-1', positions: [{ instanceId: 'board-1', point: { x: 10, y: 20 } }] }] }] });
  assert.deepEqual(withLayout.layouts[0]!.positions[0]!.point, { x: 10, y: 20 });
  const moved = c.preview({ expectedRevision: 2, label: 'move', operations: [{ type: 'setLayouts', value: [{ layoutId: 'layout-1', positions: [{ instanceId: 'board-1', point: { x: 30, y: 20 } }] }] }] });
  assert.deepEqual(moved.changes, ['layout:layout-1 positions changed']);
  const undone = c.undo(2);
  assert.equal(undone.layouts.length, 0);
  assert.equal(undone.resources.length, 1);
  const undoneAgain = c.undo(3);
  assert.equal(undoneAgain.resources.length, 0);
  validateProject(undoneAgain);
});
test('M0-18 a no-op command consumes no revision and no undo step', () => {
  const c = new DomainCoordinator(project());
  const same = c.execute({ expectedRevision: 0, label: 'same', operations: [update('r1')] });
  assert.equal(same.revision, 0);
  assert.equal(same.designs[0]!.historySnapshots.length, 0);
  assert.throws(() => c.undo(0), code('NOTHING_TO_UNDO'));
  const preview = c.preview({ expectedRevision: 0, label: 'same', operations: [update('r1')] });
  assert.deepEqual(preview.changes, []);
  assert.equal(c.applyPreview(0, preview.token).revision, 0);
});
test('M0-18 applyCommand is pure with an explicit registry', () => {
  const registry = SnapshotRegistry.of(project());
  const base = project();
  const result = applyCommand(base, { expectedRevision: 0, label: 'import', operations: [update('r2')] }, registry);
  assert.equal(result.revision, 1);
  assert.equal(base.revision, 0);
  assert.equal(base.designs[0]!.currentSnapshot.revision, 'r1');
  // applyCommand never writes to the registry: retention is the caller's explicit step.
  assert.doesNotThrow(() => registry.check('design-a', snapshot('r2')));
  registry.retainProject(result);
  registry.check('design-a', snapshot('r2'));
});
test('M0-10 a cancelled preview leaves no retained revision', () => {
  const c = new DomainCoordinator(project());
  const preview = c.preview({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  c.cancelPreview(preview.token);
  // A different content may still take revision 1: the cancelled candidate was never accepted.
  const applied = c.execute({ expectedRevision: 0, label: 'other', operations: [update('r3')] });
  assert.equal(applied.revision, 1);
  assert.equal(applied.designs[0]!.currentSnapshot.revision, 'r3');
});
test('M0-12 a failed command does not pollute the registry for the next writer', () => {
  const c = new DomainCoordinator(project());
  assert.throws(() => c.execute({ expectedRevision: 0, label: 'bad', operations: [update('r2'), { type: 'addInstance', instance: { instanceId: 'instance-x', designId: 'missing-design', displayName: 'X' } }] }), code('MISSING_REFERENCE'));
  assert.equal(c.revision, 0);
  const accepted = c.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  assert.equal(accepted.revision, 1);
});
test('M0-11 removing a connection orphans the note that targeted it', () => {
  const draft: Connection = { connectionId: 'link-a', state: 'draft', endpoints: [endpoint(), endpoint('board-1', 'socket-b')], evidence: [], confirmation: null };
  const note = { recordId: 'note-a', text: 'Check this link', seenAtRevision: 0, targets: [{ target: { kind: 'connection' as const, connectionId: 'link-a' }, status: 'resolved' as const }] };
  const c = new DomainCoordinator({ ...withLink(true), connections: [draft], notes: [note] });
  const before = c.read().notes[0]!;
  assert.equal(before.targets[0]!.status, 'resolved');
  c.execute({ expectedRevision: 0, label: 'retire', operations: [{ type: 'removeConnection', connectionId: 'link-a' }] });
  assert.equal(c.read().connections.length, 0);
  assert.equal(c.read().notes[0]!.targets[0]!.status, 'orphaned');
  assert.equal(c.read().notes[0]!.text, before.text);
});
test('M0-17 a confirmed connection cannot be added directly and a pending one cannot be rebound', () => {
  const c = new DomainCoordinator(project());
  assert.throws(() => c.execute({ expectedRevision: 0, label: 'smuggle', operations: [{ type: 'addConnection', connection: confirmed() }] }), code('INVALID_INPUT'));
  const draft: Connection = { connectionId: 'link-b', state: 'draft', endpoints: [endpoint(), endpoint('board-1', 'socket-b')], evidence: [evidence()], confirmation: null };
  c.execute({ expectedRevision: 0, label: 'draft', operations: [{ type: 'addConnection', connection: draft }] });
  // An unconfirmed link may be rebound; the rebound link stays unconfirmed.
  const rebound = c.execute({ expectedRevision: 1, label: 'rebind', operations: [{ type: 'setConnectionEndpoints', connectionId: 'link-b', endpoints: [endpoint(), null] }] });
  assert.equal(rebound.connections[0]!.state, 'draft');
  const locked = new DomainCoordinator({ ...project(), connections: [confirmed()] });
  assert.throws(() => locked.execute({ expectedRevision: 0, label: 'rebind', operations: [{ type: 'setConnectionEndpoints', connectionId: 'link-a', endpoints: [endpoint(), null] }] }), code('CONFIRMED_CONNECTION'));
  const pending: Connection = { ...draft, connectionId: 'link-c', state: 'pending' };
  const p = new DomainCoordinator({ ...project(), connections: [pending] });
  assert.throws(() => p.execute({ expectedRevision: 0, label: 'rebind', operations: [{ type: 'setConnectionEndpoints', connectionId: 'link-c', endpoints: [endpoint(), null] }] }), code('CONFIRMED_CONNECTION'));
});
test('M0-15 an unconfirmed connection may not carry a stale confirmation', () => {
  const forged: Connection = { ...confirmed(), state: 'candidate' };
  assert.throws(() => new DomainCoordinator({ ...project(), connections: [forged] }), code('INVALID_INPUT'));
  assert.throws(() => validateProject({ ...project(), connections: [forged] }), code('INVALID_INPUT'));
});
test('M0-16 describe reports note text and resource description changes', () => {
  const c = new DomainCoordinator(withLink(true));
  const note = c.read().notes[0]!;
  const preview = c.preview({ expectedRevision: 0, label: 'edit note', operations: [{ type: 'setNotes', value: [{ ...note, text: 'Check the joint again' }] }] });
  assert.deepEqual(preview.changes, ['note:note-a text changed']);
  const resource = { resourceId: 'res-a', kind: 'document' as const, displayName: 'Doc', sourceHash: 'sha256:aa' };
  const r = new DomainCoordinator({ ...project(), resources: [resource] });
  const changed = r.preview({ expectedRevision: 0, label: 'rename', operations: [{ type: 'setResources', value: [{ ...resource, displayName: 'Renamed' }] }] });
  assert.deepEqual(changed.changes, ['resource:res-a description changed']);
  // Scheme renames and note seen-revision bumps must not look like no-ops.
  const scheme = r.read().schemes[0]!;
  assert.deepEqual(r.preview({ expectedRevision: 0, label: 'rename scheme', operations: [{ type: 'setSchemes', value: [{ ...scheme, displayName: 'Second scheme' }] }] }).changes, ['scheme:scheme-a renamed']);
  assert.deepEqual(c.preview({ expectedRevision: 0, label: 'bump note', operations: [{ type: 'setNotes', value: [{ ...note, seenAtRevision: 3 }] }] }).changes, ['note:note-a seen revision changed']);
});
test('M0-14 two coordinators sharing one registry reject the second writer', () => {
  const registry = SnapshotRegistry.of(project());
  const first = new DomainCoordinator(project(), registry);
  const second = new DomainCoordinator(project(), registry);
  first.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  second.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  // Reusing a registered snapshot revision for different content must fail even though the second writer never saw the first edit.
  assert.throws(() => second.execute({ expectedRevision: 1, label: 'forge', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: { ...snapshot('r1'), projectorVersion: 'forged-v2' } }] }), code('SNAPSHOT_REVISION_CONFLICT'));
});
test('M0-14 a restored registry keeps rejecting retired revisions after a reload', () => {
  const first = new DomainCoordinator(project());
  first.execute({ expectedRevision: 0, label: 'import', operations: [update('r2')] });
  first.execute({ expectedRevision: 1, label: 'import again', operations: [update('r3')] });
  const saved = first.read();
  const entries = SnapshotRegistry.of(first.read()).serialize();
  // Simulate a host save that only keeps the current snapshot: revision 1 content is no longer in history.
  const trimmed: ProjectState = { ...saved, designs: saved.designs.map(design => ({ ...design, historySnapshots: [] })) };
  const restored = SnapshotRegistry.restore(entries);
  const reloaded = new DomainCoordinator(trimmed, restored);
  assert.throws(() => reloaded.execute({ expectedRevision: trimmed.revision, label: 'forge', operations: [{ type: 'updateSnapshot', designId: 'design-a', snapshot: { ...snapshot('r1'), projectorVersion: 'forged-v2' } }] }), code('SNAPSHOT_REVISION_CONFLICT'));
  assert.throws(() => SnapshotRegistry.restore([['["design-a","r1"]', '{"bad":true}']]), code('INVALID_INPUT'));
  // Malformed JSON, reformatted keys and duplicate conflicting entries are coded rejections, not crashes or silent drops.
  const good = SnapshotRegistry.of(project()).serialize()[0]!;
  assert.throws(() => SnapshotRegistry.restore([['not-json', good[1]]]), code('INVALID_INPUT'));
  assert.throws(() => SnapshotRegistry.restore([[good[0], 'not-json']]), code('INVALID_INPUT'));
  assert.throws(() => SnapshotRegistry.restore([[JSON.stringify(['design-a', 'r1'], null, 1), good[1]]]), code('INVALID_INPUT'));
  const other = JSON.stringify({ ...snapshot('r1'), projectorVersion: 'forged-v2' });
  assert.throws(() => SnapshotRegistry.restore([good, [good[0], other]]), code('SNAPSHOT_REVISION_CONFLICT'));
  assert.equal(SnapshotRegistry.restore([good, good]).serialize().length, 1);
});
