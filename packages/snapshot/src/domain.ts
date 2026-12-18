/**
 * M1-D: snapshot indexing, M0 projection and the domain-side selection guard.
 *
 * The snapshot package records what one EDA export actually contained; the
 * domain core owns identity, connections and evidence. This module is the only
 * bridge between the two:
 *
 * - `indexBoardSnapshot` validates a snapshot once and derives the lookups a
 *   viewer needs, so a selection never walks raw export structure;
 * - `toDomainSnapshot` projects the snapshot into M0 shape so domain checks run
 *   against the same identities — it adds no tombstone and no ambiguity the
 *   snapshot did not state;
 * - `guardSelection` decides whether one designator may be highlighted against
 *   one document of the currently active snapshot. It never falls back to a
 *   nearest object, never resolves an ambiguous designator by picking one, and
 *   never reports an unknown or uncovered document as a usable target.
 *
 * The module has no third-party and no Node dependency: fingerprints come from
 * the bundled `sha256.ts`, so the same code runs in the Node tests and in the
 * browser studio. Domain types and validation come from `domain-core`.
 */

import type {
  BoardSnapshot as DomainBoardSnapshot,
  SnapshotDocument as DomainSnapshotDocument,
  SourceComponent,
  SourceNet,
  SourcePin,
  SourceRef,
} from '../../domain-core/src/model.ts';
import { validateSnapshot } from '../../domain-core/src/validation.ts';

import type {
  BoardSnapshot,
  CoverageNote,
  CoverageState,
  DocumentCoverage,
  Presence,
  SnapshotDevice,
  SnapshotNet,
  SnapshotPin,
} from './model.ts';
import { sha256Hex } from './sha256.ts';
import { SnapshotError, validateBoardSnapshot } from './validation.ts';

/**
 * Version tag of the M1 → M0 projection. The projection is a derivation, not
 * the source, so consumers may compare this tag before trusting a revision.
 */
const PROJECTOR_VERSION = 'boardweave-m1-projection/1';

/**
 * The stated text of a presence, or `undefined` when the export stated none.
 * A stated but blank value is not a usable label and is reported as unstated
 * here; the snapshot record itself keeps the absent / null / empty distinction.
 */
function statedText(presence: Presence<string>): string | undefined {
  if (presence.kind !== 'value') return undefined;
  return presence.value.trim() === '' ? undefined : presence.value;
}

/**
 * Lookups over one validated snapshot. Every field is read-only: the index is a
 * derivation, and the snapshot it was built from stays the authority.
 */
export interface SnapshotIndex {
  readonly snapshotRevision: string;
  readonly projectId: string;
  /** Overall coverage of the indexed snapshot; `complete` is required to confirm. */
  readonly coverageState: CoverageState;
  readonly documents: readonly DocumentCoverage[];
  readonly documentById: ReadonlyMap<string, DocumentCoverage>;
  /**
   * Devices that may be treated as covered: every device the snapshot lists
   * whose own document is listed by the same snapshot. Orphan devices are
   * deliberately absent here — see `orphanDeviceIds`.
   */
  readonly deviceById: ReadonlyMap<string, SnapshotDevice>;
  /** Devices grouped by the document they claim, in snapshot order. */
  readonly devicesByDocument: ReadonlyMap<string, readonly SnapshotDevice[]>;
  /**
   * Devices whose `documentId` has no document entry in this snapshot. The
   * M1-A contract already rejects such a snapshot, so this list is a defensive
   * record rather than an expected state: nothing here is ever indexed as
   * covered, and the guard refuses a device it cannot find in `deviceById`.
   */
  readonly orphanDeviceIds: readonly string[];
  /**
   * Stated, non-blank designators of the devices that claim `documentId`, in
   * snapshot order and without de-duplication (two devices may share one
   * designator; seeing both is what makes ambiguity visible to the caller).
   */
  designatorsIn(documentId: string): readonly string[];
}

/**
 * Validate a snapshot and derive its lookups.
 *
 * Throws `SnapshotError` for a malformed snapshot, and also for a snapshot that
 * repeats a device identity; a repeated identity would make every later lookup
 * depend on array order, which M1 never allows to carry meaning.
 */
export function indexBoardSnapshot(snapshot: BoardSnapshot): SnapshotIndex {
  validateBoardSnapshot(snapshot);

  const documents = snapshot.documents.kind === 'present' ? snapshot.documents.items : [];
  const documentById = new Map<string, DocumentCoverage>();
  for (const document of documents) {
    if (documentById.has(document.documentId)) {
      throw new SnapshotError(
        'DUPLICATE_DOCUMENT',
        `snapshot lists document ${document.documentId} more than once`,
      );
    }
    documentById.set(document.documentId, document);
  }

  const devices = snapshot.devices.kind === 'present' ? snapshot.devices.items : [];
  const deviceById = new Map<string, SnapshotDevice>();
  const devicesByDocument = new Map<string, SnapshotDevice[]>();
  const orphanDeviceIds: string[] = [];
  const seenDeviceIds = new Set<string>();

  for (const device of devices) {
    if (seenDeviceIds.has(device.deviceId)) {
      throw new SnapshotError(
        'DUPLICATE_DEVICE',
        `snapshot lists device ${device.deviceId} more than once`,
      );
    }
    seenDeviceIds.add(device.deviceId);

    const bucket = devicesByDocument.get(device.documentId);
    if (bucket === undefined) devicesByDocument.set(device.documentId, [device]);
    else bucket.push(device);

    if (documentById.has(device.documentId)) deviceById.set(device.deviceId, device);
    else orphanDeviceIds.push(device.deviceId);
  }

  return {
    snapshotRevision: snapshot.snapshotRevision,
    projectId: snapshot.projectId,
    coverageState: snapshot.coverage.state,
    documents,
    documentById,
    deviceById,
    devicesByDocument,
    orphanDeviceIds,
    designatorsIn: (documentId: string): readonly string[] => {
      const bucket = devicesByDocument.get(documentId);
      if (bucket === undefined) return [];
      const designators: string[] = [];
      for (const device of bucket) {
        const designator = statedText(device.designator);
        if (designator !== undefined) designators.push(designator);
      }
      return designators;
    },
  };
}

/**
 * A projection fingerprint for one document of one snapshot revision.
 *
 * This is NOT the source file digest. `DocumentCoverage` carries no file link,
 * `origin.files` names files rather than documents, and a source digest would
 * claim the export file's bytes for a projected document. M1 therefore has no
 * source hash it could honestly hand to the domain core, while the domain
 * contract requires a stable 64-lowercase-hex `contentHash`. The value below is
 * derived only from the snapshot revision and the document identity, so it
 * identifies the projection, not the source content: a content-change
 * comparison must not treat a changed `contentHash` as changed bytes.
 */
function projectionContentHash(snapshotRevision: string, documentId: string): string {
  return sha256Hex(`snapshot:${snapshotRevision}:${documentId}`);
}

function projectionCoverage(
  state: DocumentCoverage['state'],
  coverageState: CoverageState,
): 'complete' | 'partial' | 'failed' {
  if (state !== 'parsed') return 'failed';
  if (coverageState === 'complete') return 'complete';
  if (coverageState === 'partial') return 'partial';
  return 'failed';
}

/**
 * A `failed` document contributes no components, so the coverage detail is the
 * only place its reason survives. Reason codes are the M1 coverage vocabulary
 * (never free-form parser text); a document with no note keeps a fixed code
 * instead of an empty list, which the domain contract forbids off `complete`.
 */
function projectionDetail(
  document: DocumentCoverage,
  notesByDocument: ReadonlyMap<string, readonly CoverageNote[]>,
  coverageState: CoverageState,
): string[] {
  const codes: string[] = [];
  for (const note of notesByDocument.get(document.documentId) ?? []) {
    if (!codes.includes(note.code)) codes.push(note.code);
  }
  if (codes.length > 0) return codes;
  return [document.state === 'parsed' ? `coverage-state:${coverageState}` : `document-state:${document.state}`];
}

function componentDisplayName(device: SnapshotDevice): string {
  // Display only: a blank stated designator falls back to the identity rather
  // than showing an empty label. Identity itself stays the deviceId.
  return statedText(device.designator) ?? device.deviceId;
}

function pinDisplayName(pin: SnapshotPin): string {
  // Stated name first, then the stated number; never the pinId, which is
  // identity rather than display data.
  return statedText(pin.name) ?? statedText(pin.number) ?? '';
}

function netDisplayName(net: SnapshotNet): string {
  return statedText(net.name) ?? net.netId;
}

function pinKey(documentId: string, deviceId: string, pinId: string): string {
  return JSON.stringify([documentId, deviceId, pinId]);
}

/**
 * Project a snapshot into the M0 domain shape used for identity and revision
 * checks.
 *
 * Judgement calls, all forced by information M1 does not carry:
 *
 * - `deleted` and `ambiguous` stay empty. M1 has no tombstone evidence, and
 *   inferring removal from a missing name or a different revision would be
 *   exactly the guess this project forbids. Absence in one snapshot is never
 *   reported as deletion.
 * - document coverage `complete` / `partial` / `failed` comes from the document
 *   state first and the snapshot coverage second; a failed or unsupported
 *   document is never projected as parsed.
 * - a document that is not `parsed` contributes no components, so its devices
 *   cannot be selected and their pins are not net members either.
 * - a net member is projected only when its device, its owning parsed document
 *   and its pin are all present in this projection; otherwise the member is
 *   dropped because M0 requires every member to resolve to a live pin. A pin
 *   claimed by more than one snapshot net keeps its first net, and a pin that
 *   does not exist is dropped, so the projection never invents an endpoint.
 * - documents that the snapshot only lists as uncovered are not projected at
 *   all (they have no document entry); they must not be read as deleted.
 */
export function toDomainSnapshot(snapshot: BoardSnapshot): DomainBoardSnapshot {
  validateBoardSnapshot(snapshot);

  const documents = snapshot.documents.kind === 'present' ? snapshot.documents.items : [];
  const devices = snapshot.devices.kind === 'present' ? snapshot.devices.items : [];
  const nets = snapshot.nets.kind === 'present' ? snapshot.nets.items : [];
  const coverageState = snapshot.coverage.state;

  const notesByDocument = new Map<string, CoverageNote[]>();
  for (const note of snapshot.coverage.notes.kind === 'present' ? snapshot.coverage.notes.items : []) {
    const bucket = notesByDocument.get(note.documentId);
    if (bucket === undefined) notesByDocument.set(note.documentId, [note]);
    else bucket.push(note);
  }

  const devicesByDocument = new Map<string, SnapshotDevice[]>();
  const deviceById = new Map<string, SnapshotDevice>();
  for (const device of devices) {
    const bucket = devicesByDocument.get(device.documentId);
    if (bucket === undefined) devicesByDocument.set(device.documentId, [device]);
    else bucket.push(device);
    if (!deviceById.has(device.deviceId)) deviceById.set(device.deviceId, device);
  }

  const projectedPinKeys = new Set<string>();
  const projectedDocuments: DomainSnapshotDocument[] = [];
  for (const document of documents) {
    const documentDevices = devicesByDocument.get(document.documentId) ?? [];
    const components: SourceComponent[] = [];
    if (document.state === 'parsed') {
      for (const device of documentDevices) {
        const pins: SourcePin[] = [];
        const devicePins = device.pins.kind === 'present' ? device.pins.items : [];
        for (const pin of devicePins) {
          pins.push({ pinId: pin.pinId, displayName: pinDisplayName(pin) });
          projectedPinKeys.add(pinKey(document.documentId, device.deviceId, pin.pinId));
        }
        components.push({
          componentId: device.deviceId,
          displayName: componentDisplayName(device),
          // M1 has no connector classification. Claiming 'connector' from a
          // designator prefix or pin count would invent evidence.
          kind: 'unknown',
          pins,
        });
      }
    }

    const coverage = projectionCoverage(document.state, coverageState);
    projectedDocuments.push({
      projectId: snapshot.projectId,
      documentId: document.documentId,
      contentHash: projectionContentHash(snapshot.snapshotRevision, document.documentId),
      coverage,
      coverageDetail: coverage === 'complete' ? [] : projectionDetail(document, notesByDocument, coverageState),
      components,
    });
  }

  const claimedPinKeys = new Set<string>();
  const projectedNets: SourceNet[] = [];
  for (const net of nets) {
    const members: SourceRef[] = [];
    const netMembers = net.members.kind === 'present' ? net.members.items : [];
    for (const member of netMembers) {
      const device = deviceById.get(member.deviceId);
      if (device === undefined) continue;
      const key = pinKey(device.documentId, device.deviceId, member.pinId);
      if (!projectedPinKeys.has(key)) continue;
      if (claimedPinKeys.has(key)) continue;
      claimedPinKeys.add(key);
      members.push({
        projectId: snapshot.projectId,
        documentId: device.documentId,
        componentId: device.deviceId,
        pinId: member.pinId,
      });
    }
    projectedNets.push({ netId: net.netId, displayName: netDisplayName(net), members });
  }

  const projection: DomainBoardSnapshot = {
    revision: snapshot.snapshotRevision,
    projectorVersion: PROJECTOR_VERSION,
    documents: projectedDocuments,
    nets: projectedNets,
    deleted: [],
    ambiguous: [],
  };

  // The projection must be acceptable to the domain contract before any caller
  // sees it; a broken projection is a bug here, not a caller's problem.
  validateSnapshot(projection);
  return projection;
}

/** Why a selection was refused, in the order `guardSelection` checks them. */
export type SelectionRefusal =
  | 'stale-snapshot'
  | 'unknown-document'
  | 'uncovered-document'
  | 'absent-designator'
  | 'unknown-designator'
  | 'ambiguous-designator'
  | 'orphan-device';

export type SelectionDecision =
  | {
      readonly status: 'allowed';
      readonly snapshotRevision: string;
      readonly documentId: string;
      readonly deviceId: string;
      readonly designator: string;
      readonly designatorSource: 'stated';
      readonly pins: readonly SnapshotPin[];
      readonly confirmed: boolean;
      readonly fingerprint: string;
    }
  | { readonly status: 'refused'; readonly reason: SelectionRefusal };

function refuse(reason: SelectionRefusal): SelectionDecision {
  return { status: 'refused', reason };
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  return value;
}

function selectionFingerprint(
  snapshotRevision: string,
  documentId: string,
  deviceId: string,
  designator: string,
): string {
  return sha256Hex(JSON.stringify([snapshotRevision, documentId, deviceId, designator]));
}

/**
 * Resolve one requested designator to one device of one snapshot document.
 *
 * Rules are applied in order and each refusal is final; the caller must not
 * retry against a neighbouring object, a neighbouring revision or a same-named
 * device elsewhere:
 *
 * 1. the request must name the snapshot the index describes AND the active
 *    revision — a stale request is refused before anything is highlighted;
 * 2. the document must be known (`unknown-document`), and its rows must have
 *    actually been parsed (`uncovered-document` — failed and unsupported
 *    documents never offer selectable devices);
 * 3. a blank request is `absent-designator`; when every device row of the
 *    document lacks a stated designator the same reason is returned, because
 *    the document cannot be addressed by designator at all;
 * 4. zero matches is `unknown-designator`, more than one is
 *    `ambiguous-designator` (case-sensitive, whitespace-trimmed comparison);
 * 5. a matched device the index does not cover is `orphan-device`.
 *
 * On success the fingerprint covers the revision, document, device and the
 * stated designator; it is stable for repeated calls and changes with the
 * snapshot revision.
 */
export function guardSelection(
  index: SnapshotIndex,
  request: { readonly snapshotRevision: string; readonly documentId: string; readonly designator: string },
  activeRevision: string,
): SelectionDecision {
  if (index === null || typeof index !== 'object') throw new TypeError('index must be a SnapshotIndex');
  if (request === null || typeof request !== 'object') throw new TypeError('request must be an object');

  const requestedRevision = requireString(request.snapshotRevision, 'request.snapshotRevision');
  const documentId = requireString(request.documentId, 'request.documentId');
  const requestedDesignator = requireString(request.designator, 'request.designator');
  const active = requireString(activeRevision, 'activeRevision');

  // A request against a snapshot the index does not describe is stale even if
  // the caller passed the active revision, because the lookups would answer
  // from a different snapshot than the one being highlighted.
  if (requestedRevision !== active || index.snapshotRevision !== active) return refuse('stale-snapshot');

  const document = index.documentById.get(documentId);
  if (document === undefined) return refuse('unknown-document');
  if (document.state !== 'parsed') return refuse('uncovered-document');

  const wanted = requestedDesignator.trim();
  if (wanted === '') return refuse('absent-designator');

  const devices = index.devicesByDocument.get(documentId) ?? [];
  const matches: SnapshotDevice[] = [];
  let statedCount = 0;
  for (const device of devices) {
    const designator = statedText(device.designator);
    if (designator === undefined) continue;
    statedCount += 1;
    if (designator.trim() === wanted) matches.push(device);
  }

  if (matches.length === 0) {
    // Devices exist but none carries a stated designator: the export did not
    // populate the only field that could address them.
    if (devices.length > 0 && statedCount === 0) return refuse('absent-designator');
    return refuse('unknown-designator');
  }
  if (matches.length > 1) return refuse('ambiguous-designator');

  const device = matches[0];
  if (device === undefined) return refuse('unknown-designator');

  const indexed = index.deviceById.get(device.deviceId);
  if (indexed === undefined || indexed.documentId !== documentId) return refuse('orphan-device');

  const designator = statedText(device.designator);
  if (designator === undefined) return refuse('absent-designator');

  return {
    status: 'allowed',
    snapshotRevision: index.snapshotRevision,
    documentId,
    deviceId: device.deviceId,
    designator,
    designatorSource: 'stated',
    pins: device.pins.kind === 'present' ? device.pins.items.slice() : [],
    confirmed: isConfirmedDevice(index, device.deviceId),
    fingerprint: selectionFingerprint(index.snapshotRevision, documentId, device.deviceId, designator),
  };
}

/**
 * A device is confirmed only when every piece of evidence a highlight implies is
 * actually present in this snapshot: the device is indexed, its document was
 * parsed, the snapshot as a whole is complete, the designator was stated, and a
 * non-empty pin collection was carried.
 *
 * A partial snapshot, a failed document, an absent designator, an unindexed
 * device, a zero-pin device and an unknown id are all `false`. Unknown is never
 * confirmed, and neither is a row with nothing stated to confirm.
 */
export function isConfirmedDevice(index: SnapshotIndex, deviceId: string): boolean {
  if (index === null || typeof index !== 'object') return false;
  if (typeof deviceId !== 'string') return false;

  const device = index.deviceById.get(deviceId);
  if (device === undefined) return false;

  const document = index.documentById.get(device.documentId);
  if (document === undefined || document.state !== 'parsed') return false;

  if (index.coverageState !== 'complete') return false;
  if (statedText(device.designator) === undefined) return false;
  // An absent collection is an unknown pin set, and a stated empty collection
  // carries nothing that a pin-level confirmation could stand on: a zero-pin
  // device stays selectable but is never reported as confirmed.
  if (device.pins.kind !== 'present' || device.pins.items.length === 0) return false;

  return true;
}

/** Ids of the devices that pass `isConfirmedDevice`, ascending. */
export function confirmableDeviceIds(snapshot: BoardSnapshot): readonly string[] {
  const index = indexBoardSnapshot(snapshot);
  const ids: string[] = [];
  for (const deviceId of index.deviceById.keys()) {
    if (isConfirmedDevice(index, deviceId)) ids.push(deviceId);
  }
  return ids.sort();
}

/**
 * Fingerprint of "this designator in this document of this snapshot", used by
 * the UI to tell a relocated highlight from a new snapshot of the same
 * designator. It deliberately excludes the device id: the question is whether
 * the designator moved, not which device answered.
 */
export function designatorFingerprint(
  snapshotRevision: string,
  documentId: string,
  designator: string,
): string {
  const revision = requireString(snapshotRevision, 'snapshotRevision');
  const document = requireString(documentId, 'documentId');
  const stated = requireString(designator, 'designator');
  return sha256Hex(JSON.stringify([revision, document, stated]));
}
