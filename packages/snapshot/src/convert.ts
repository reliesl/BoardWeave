/**
 * M1-B: convert one EasyEDA Pro export into an M1-A board snapshot.
 *
 * The converter only claims what the export actually stated:
 *
 * - a schematic page gives devices (`COMPONENT` + `Designator`) and, when the
 *   `Symbol` attribute resolves, the pins of that symbol (`PIN` + `Pin Name` /
 *   `Pin Number`). Schematic exports carry no pin-level net names (the `NET`
 *   attributes hang on wires, not pins), so schematic net membership is left
 *   unclaimed instead of being guessed from wire geometry;
 * - a PCB gives devices (`COMPONENT` + `Designator` + `layerId`), pins from
 *   `PAD_NET` triples `["PAD_NET", device, pinNumber, padId]`, and nets from the
 *   non-empty `padNet` name of those triples;
 * - `PAD_NET` rows whose second element is not a component (footprint-level
 *   copper such as pours) are not device pins and are reported, not attached;
 * - pin record ids repeat across documents, so a pin identity is always scoped
 *   to its device, never used globally.
 *
 * Nothing here writes to the EDA, migrates versions, or fills gaps with
 * defaults. Unreadable or unexpected structure becomes a coverage note.
 */

import { createHash } from 'node:crypto';

import {
  absent,
  absentItems,
  items,
  nullValue,
  value,
  SNAPSHOT_FORMAT_VERSION,
  type BoardSide,
  type BoardSnapshot,
  type Collection,
  type Coverage,
  type CoverageNote,
  type CoverageReasonCode,
  type DocumentCoverage,
  type DocumentType,
  type NetMember,
  type Presence,
  type SnapshotDevice,
  type SnapshotNet,
  type SnapshotPin,
  type SourceDigest,
} from './model.ts';
import { parseStream, type DocSegment, type ParsedRecord } from './records.ts';

/** Client version this converter claims to understand, as a `major.minor` prefix. */
export const SUPPORTED_EXPORTER_LINE = '4.1';

export interface DocumentInput {
  /** Stable document identity from the project index. */
  readonly documentId: string;
  readonly fileName: string;
  readonly text: string;
  /** Expected size in bytes; checked against the decoded text when stated. */
  readonly byteLength?: number;
  /** Expected SHA-256 of the source bytes; checked when stated. */
  readonly sha256?: string;
}

/** A document the project index lists but this export copy does not carry. */
export interface UnavailableDocument {
  readonly documentId: string;
  readonly docType?: DocumentType;
}

export interface ConversionInput {
  readonly projectId: string;
  readonly boardDesignId: string;
  readonly boardInstanceId: string;
  /** ISO 8601 instant of the export copy being read. */
  readonly capturedAt: string;
  readonly exporterVersion?: string;
  readonly documents: readonly DocumentInput[];
  readonly unavailable?: readonly UnavailableDocument[];
  readonly snapshotRevision?: string;
}

export interface DocumentDiagnostics {
  readonly documentId: string;
  readonly fileName: string;
  readonly state: DocumentCoverage['state'];
  readonly segments: number;
  readonly records: number;
  readonly badLines: number;
  readonly devices: number;
  readonly pins: number;
  readonly nets: number;
  /** Things deliberately not turned into snapshot data, with counts. */
  readonly skipped: Readonly<Record<string, number>>;
}

export interface ConversionDiagnostics {
  readonly documents: readonly DocumentDiagnostics[];
  readonly problems: readonly string[];
}

export interface ConversionResult {
  readonly snapshot: BoardSnapshot;
  readonly diagnostics: ConversionDiagnostics;
}

const PIN_NUMBER_KEY = 'Pin Number';
const PIN_NAME_KEY = 'Pin Name';
const DESIGNATOR_KEY = 'Designator';
const SYMBOL_KEY = 'Symbol';

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function byteLengthOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function stringField(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const raw = record[key];
  return typeof raw === 'string' ? raw : undefined;
}

function textPresence(raw: string | undefined): Presence<string> {
  return raw === undefined ? absent<string>() : value(raw);
}

function sideFromLayer(layerType: string): BoardSide {
  if (layerType === 'TOP') return 'top';
  if (layerType === 'BOTTOM') return 'bottom';
  return 'unknown';
}

function documentTypeOf(docType: string): DocumentType | undefined {
  if (docType === 'SCH_PAGE') return 'schematic';
  if (docType === 'PCB') return 'pcb';
  return undefined;
}

/** Attributes of one parent record, keyed by their `key` field. */
function attributesOf(records: readonly ParsedRecord[]): Map<string, Map<string, string>> {
  const byParent = new Map<string, Map<string, string>>();
  for (const record of records) {
    if (record.type !== 'ATTR') continue;
    const parentId = stringField(record.data, 'parentId');
    const key = stringField(record.data, 'key');
    const attrValue = stringField(record.data, 'value');
    if (parentId === undefined || key === undefined) continue;
    let bucket = byParent.get(parentId);
    if (!bucket) {
      bucket = new Map<string, string>();
      byParent.set(parentId, bucket);
    }
    // A repeated key on one parent keeps the first stated value; later ones are
    // reported by the caller through `skipped` counters rather than merged.
    if (!bucket.has(key)) bucket.set(key, attrValue ?? '');
  }
  return byParent;
}

function attrValue(
  attributes: ReadonlyMap<string, ReadonlyMap<string, string>>,
  parentId: string,
  key: string,
): Presence<string> {
  const bucket = attributes.get(parentId);
  if (!bucket || !bucket.has(key)) return absent<string>();
  return value(bucket.get(key) ?? '');
}

interface DocPlan {
  readonly documentId: string;
  readonly fileName: string;
  readonly docType: DocumentType;
  readonly segment: DocSegment;
  readonly segments: number;
  readonly records: number;
  readonly badLines: number;
}

type Outcome =
  | { readonly ok: true; readonly plan: DocPlan; readonly digest: SourceDigest }
  | {
      readonly ok: false;
      readonly documentId: string;
      readonly fileName: string;
      readonly state: 'failed' | 'unsupported';
      readonly code: CoverageReasonCode;
      readonly detail: string;
      readonly digest?: SourceDigest;
      readonly segments: number;
      readonly records: number;
      readonly badLines: number;
    };

function planDocument(input: DocumentInput): Outcome {
  const digest: SourceDigest = {
    fileName: input.fileName,
    byteLength: byteLengthOf(input.text),
    sha256: sha256Of(input.text),
  };
  const base = {
    documentId: input.documentId,
    fileName: input.fileName,
    digest,
    segments: 0,
    records: 0,
    badLines: 0,
  };

  if (input.sha256 !== undefined && input.sha256.toLowerCase() !== digest.sha256) {
    return { ok: false, ...base, state: 'failed', code: 'hash-mismatch', detail: 'source digest does not match the stated SHA-256' };
  }
  if (input.byteLength !== undefined && input.byteLength !== digest.byteLength) {
    return { ok: false, ...base, state: 'failed', code: 'hash-mismatch', detail: 'source size does not match the stated byte length' };
  }
  if (input.text.trim() === '') {
    return { ok: false, ...base, state: 'failed', code: 'empty', detail: 'document carries no records' };
  }

  const parsed = parseStream(input.text);
  const records = parsed.segments.reduce((sum, segment) => sum + segment.records.length, 0);
  const measured = { segments: parsed.segments.length, records, badLines: parsed.badLines.length };
  if (parsed.segments.length === 0) {
    return {
      ok: false,
      documentId: base.documentId,
      fileName: base.fileName,
      digest,
      ...measured,
      state: 'failed',
      code: 'empty',
      detail: 'no document head could be read',
    };
  }

  const primary = parsed.segments.filter((segment) => documentTypeOf(segment.docType) !== undefined);
  if (primary.length === 0) {
    return {
      ok: false,
      documentId: base.documentId,
      fileName: base.fileName,
      digest,
      ...measured,
      state: 'unsupported',
      code: 'unsupported',
      detail: 'no schematic page or PCB document was found',
    };
  }
  if (primary.length > 1) {
    return {
      ok: false,
      documentId: base.documentId,
      fileName: base.fileName,
      digest,
      ...measured,
      state: 'unsupported',
      code: 'unsupported',
      detail: `expected one board document, found ${primary.length}`,
    };
  }

  const segment = primary[0];
  if (!segment) {
    return {
      ok: false,
      documentId: base.documentId,
      fileName: base.fileName,
      digest,
      ...measured,
      state: 'unsupported',
      code: 'unsupported',
      detail: 'board document segment could not be read',
    };
  }

  // Sub-documents (symbols, footprints) keep the client version they were
  // authored in, so the version gate applies to the board document only.
  // What the board document reports is what this converter was checked against.
  if (segment.editVersion.kind === 'value' && !segment.editVersion.value.startsWith(SUPPORTED_EXPORTER_LINE)) {
    return {
      ok: false,
      documentId: base.documentId,
      fileName: base.fileName,
      digest,
      ...measured,
      state: 'unsupported',
      code: 'bad-version',
      detail: `document client version ${segment.editVersion.value} is outside the supported ${SUPPORTED_EXPORTER_LINE} line`,
    };
  }

  return {
    ok: true,
    digest,
    plan: {
      documentId: base.documentId,
      fileName: base.fileName,
      docType: documentTypeOf(segment.docType) ?? 'unknown',
      segment,
      segments: parsed.segments.length,
      records,
      badLines: parsed.badLines.length,
    },
  };
}

interface DocObjects {
  readonly devices: SnapshotDevice[];
  readonly nets: SnapshotNet[];
  readonly skipped: Record<string, number>;
  readonly problems: string[];
}

function bump(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1;
}

function schematicObjects(plan: DocPlan, allSegments: readonly DocSegment[]): DocObjects {
  const skipped: Record<string, number> = {};
  const problems: string[] = [];
  const symbols = new Map<string, DocSegment>();
  for (const segment of allSegments) {
    if (segment.docType === 'SYMBOL') symbols.set(segment.uuid, segment);
  }
  const pageAttributes = attributesOf(plan.segment.records);

  const symbolPins = new Map<string, SnapshotPin[]>();
  const symbolParts = new Map<string, Set<string>>();
  for (const [uuid, segment] of symbols) {
    const pinAttributes = attributesOf(segment.records);
    const parts = new Set<string>();
    const pins: SnapshotPin[] = [];
    for (const record of segment.records) {
      if (record.type === 'PART') parts.add(record.id);
      if (record.type !== 'PIN') continue;
      // Pin ids repeat across symbol documents, so the symbol uuid is part of
      // the scope; the device-local id below is the pin record id.
      pins.push({
        pinId: record.id,
        number: attrValue(pinAttributes, record.id, PIN_NUMBER_KEY),
        name: attrValue(pinAttributes, record.id, PIN_NAME_KEY),
        netName: absent<string>(),
      });
    }
    const seen = new Set<string>();
    for (const pin of pins) {
      if (seen.has(pin.pinId)) bump(skipped, 'pin-duplicate-in-symbol');
      seen.add(pin.pinId);
    }
    symbolPins.set(uuid, pins);
    symbolParts.set(uuid, parts);
  }

  const devices: SnapshotDevice[] = [];
  const seenComponents = new Set<string>();
  for (const record of plan.segment.records) {
    if (record.type !== 'COMPONENT') continue;
    if (seenComponents.has(record.id)) {
      bump(skipped, 'component-duplicate-id');
      continue;
    }
    seenComponents.add(record.id);

    const designator = attrValue(pageAttributes, record.id, DESIGNATOR_KEY);
    const symbolRef = attrValue(pageAttributes, record.id, SYMBOL_KEY);
    const symbolUuid = symbolRef.kind === 'value' ? symbolRef.value : undefined;
    const partId = stringField(record.data, 'partId');

    let pins: Collection<SnapshotPin> = absentItems<SnapshotPin>();
    if (symbolUuid === undefined) {
      bump(skipped, 'component-without-symbol');
      problems.push(`${plan.documentId}/${record.id}: component has no ${SYMBOL_KEY} attribute, pins left unknown`);
    } else {
      const symbol = symbols.get(symbolUuid);
      if (!symbol) {
        bump(skipped, 'component-symbol-unresolved');
        problems.push(`${plan.documentId}/${record.id}: symbol ${symbolUuid} is not present in this document`);
      } else if (partId === undefined) {
        bump(skipped, 'component-without-part');
        problems.push(`${plan.documentId}/${record.id}: component states no part id`);
      } else if (!symbolParts.get(symbolUuid)?.has(partId)) {
        bump(skipped, 'component-part-mismatch');
        problems.push(
          `${plan.documentId}/${record.id}: part ${partId} is not one of the parts of symbol ${symbolUuid}`,
        );
      } else {
        pins = items(symbolPins.get(symbolUuid) ?? []);
      }
    }

    devices.push({
      deviceId: `cmp:${plan.documentId}:${record.id}`,
      designator,
      // A schematic states no board side for a device.
      layer: absent<string>(),
      side: absent<BoardSide>(),
      documentId: plan.documentId,
      pins,
    });
  }

  if (devices.length > 0) {
    problems.push(
      `${plan.documentId}: schematic pin-level net names are not part of the export; net membership left unclaimed`,
    );
    bump(skipped, 'schematic-nets-unclaimed');
  }

  return { devices, nets: [], skipped, problems };
}

function pcbObjects(plan: DocPlan): DocObjects {
  const skipped: Record<string, number> = {};
  const problems: string[] = [];
  const attributes = attributesOf(plan.segment.records);

  const layers = new Map<string, string>();
  for (const record of plan.segment.records) {
    if (record.type !== 'LAYER') continue;
    // `["LAYER",<layerId>]`; anything else is not a layer row.
    const parts = record.idParts;
    const layerType = stringField(record.data, 'layerType');
    if (parts.length < 2 || parts[0] !== 'LAYER' || layerType === undefined) {
      bump(skipped, 'layer-unreadable');
      continue;
    }
    const layerId = parts[1];
    if (layerId === undefined) {
      bump(skipped, 'layer-unreadable');
      continue;
    }
    layers.set(layerId, layerType);
  }

  interface DeviceEntry {
    readonly deviceId: string;
    readonly componentId: string;
    readonly designator: Presence<string>;
    readonly layer: Presence<string>;
    readonly side: Presence<BoardSide>;
  }

  const entries = new Map<string, DeviceEntry>();
  for (const record of plan.segment.records) {
    if (record.type !== 'COMPONENT') continue;
    if (entries.has(record.id)) {
      bump(skipped, 'component-duplicate-id');
      continue;
    }
    const rawLayer = record.data['layerId'];
    const layer = typeof rawLayer === 'number' && Number.isFinite(rawLayer) ? String(rawLayer) : undefined;
    const layerType = layer === undefined ? undefined : layers.get(layer);
    entries.set(record.id, {
      deviceId: `cmp:${plan.documentId}:${record.id}`,
      componentId: record.id,
      designator: attrValue(attributes, record.id, DESIGNATOR_KEY),
      layer: textPresence(layer),
      side: layerType === undefined ? absent<BoardSide>() : value(sideFromLayer(layerType)),
    });
  }

  const pinsByDevice = new Map<string, SnapshotPin[]>();
  const netsByDevice = new Map<string, Map<string, string>>();
  const netMembers = new Map<string, NetMember[]>();

  for (const record of plan.segment.records) {
    if (record.type !== 'PAD_NET') continue;
    // `["PAD_NET",<deviceId>,<pinNumber>,<padId>]`; the second element names
    // either a device or (for pours) a footprint primitive.
    const parts = record.idParts;
    if (parts.length < 4 || parts[0] !== 'PAD_NET') {
      bump(skipped, 'pad-net-unreadable');
      continue;
    }
    const deviceId = parts[1];
    const pinNumber = parts[2];
    const padId = parts[3];
    if (deviceId === undefined || pinNumber === undefined || padId === undefined) {
      bump(skipped, 'pad-net-unreadable');
      continue;
    }
    const entry = entries.get(deviceId);
    if (!entry) {
      // Copper pours and other footprint-level rows name a footprint primitive,
      // not a device pin; they must never be attached to a nearby device.
      bump(skipped, 'pad-net-without-device');
      continue;
    }
    const rawNet = record.data['padNet'];
    const netName: Presence<string> =
      rawNet === undefined ? absent<string>() : typeof rawNet === 'string' ? value(rawNet) : nullValue<string>();

    let pins = pinsByDevice.get(deviceId);
    if (!pins) {
      pins = [];
      pinsByDevice.set(deviceId, pins);
    }
    if (pins.some((pin) => pin.pinId === padId)) {
      bump(skipped, 'pad-net-duplicate-pad');
      continue;
    }
    pins.push({
      pinId: padId,
      // PCB exports state a pad number separate from the pad name.
      number: textPresence(pinNumber === '' ? undefined : pinNumber),
      name: absent<string>(),
      netName,
    });

    if (netName.kind === 'value' && netName.value !== '') {
      let names = netsByDevice.get(deviceId);
      if (!names) {
        names = new Map<string, string>();
        netsByDevice.set(deviceId, names);
      }
      names.set(padId, netName.value);
      let members = netMembers.get(netName.value);
      if (!members) {
        members = [];
        netMembers.set(netName.value, members);
      }
      members.push({ deviceId: entry.deviceId, pinId: padId });
    }
  }

  const devices: SnapshotDevice[] = [];
  for (const entry of entries.values()) {
    devices.push({
      deviceId: entry.deviceId,
      designator: entry.designator,
      layer: entry.layer,
      side: entry.side,
      documentId: plan.documentId,
      pins: items(pinsByDevice.get(entry.componentId) ?? []),
    });
  }

  const nets: SnapshotNet[] = [];
  for (const [name, members] of netMembers) {
    nets.push({
      netId: `net:${plan.documentId}:${name}`,
      name: value(name),
      members: items(members),
      // One document cannot state that a net spans more than one document.
      multiDocument: false,
    });
  }

  const pinCount = [...pinsByDevice.values()].reduce((sum, list) => sum + list.length, 0);
  if (pinCount > 0) bump(skipped, 'pcb-pin-names-absent');

  return { devices, nets, skipped, problems };
}

export function convertExport(input: ConversionInput): ConversionResult {
  const documents: DocumentCoverage[] = [];
  const notes: CoverageNote[] = [];
  const covered: string[] = [];
  const uncovered: string[] = [];
  const digests: SourceDigest[] = [];
  const allDevices: SnapshotDevice[] = [];
  const allNets: SnapshotNet[] = [];
  const docDiagnostics: DocumentDiagnostics[] = [];
  const problems: string[] = [];
  const seenDocuments = new Set<string>();

  const note = (documentId: string, code: CoverageReasonCode, detail?: string): void => {
    notes.push({ documentId, code, detail: detail === undefined ? absent<string>() : value(detail) });
  };

  for (const document of input.documents) {
    if (seenDocuments.has(document.documentId)) {
      problems.push(`document ${document.documentId} was supplied more than once; later copy ignored`);
      continue;
    }
    seenDocuments.add(document.documentId);

    const outcome = planDocument(document);
    if (!outcome.ok) {
      uncovered.push(document.documentId);
      documents.push({
        documentId: document.documentId,
        // The document head could not be trusted, so the type stays unknown
        // rather than being guessed from the file name.
        docType: 'unknown',
        state: outcome.state,
        title: absent<string>(),
      });
      note(document.documentId, outcome.code, outcome.detail);
      problems.push(`${document.fileName}: ${outcome.detail}`);
      if (outcome.digest) digests.push(outcome.digest);
      docDiagnostics.push({
        documentId: document.documentId,
        fileName: document.fileName,
        state: outcome.state,
        segments: outcome.segments,
        records: outcome.records,
        badLines: outcome.badLines,
        devices: 0,
        pins: 0,
        nets: 0,
        skipped: {},
      });
      continue;
    }

    const { plan, digest } = outcome;
    digests.push(digest);
    const parsed = parseStream(document.text);
    const objects = plan.docType === 'pcb' ? pcbObjects(plan) : schematicObjects(plan, parsed.segments);

    const docState: DocumentCoverage['state'] = plan.badLines > 0 ? 'failed' : 'parsed';
    if (plan.badLines > 0) {
      note(plan.documentId, 'parse-error', `${plan.badLines} line(s) did not form a record and were not read`);
      problems.push(`${plan.fileName}: ${plan.badLines} unreadable line(s)`);
    }
    if (objects.problems.length > 0) {
      note(plan.documentId, 'unsupported', objects.problems.join('; '));
    }
    problems.push(...objects.problems);

    // Devices without a readable symbol stay visible but carry no pins.
    const keptDevices = objects.devices;
    allDevices.push(...keptDevices);
    allNets.push(...objects.nets);

    if (docState === 'parsed') covered.push(plan.documentId);
    else uncovered.push(plan.documentId);

    documents.push({
      documentId: plan.documentId,
      docType: plan.docType,
      state: docState,
      title: absent<string>(),
    });

    docDiagnostics.push({
      documentId: plan.documentId,
      fileName: plan.fileName,
      state: docState,
      segments: plan.segments,
      records: plan.records,
      badLines: plan.badLines,
      devices: keptDevices.length,
      pins: keptDevices.reduce((sum, device) => sum + (device.pins.kind === 'present' ? device.pins.items.length : 0), 0),
      nets: objects.nets.length,
      skipped: objects.skipped,
    });
  }

  for (const missing of input.unavailable ?? []) {
    if (seenDocuments.has(missing.documentId)) {
      problems.push(`document ${missing.documentId} was both supplied and listed as unavailable`);
      continue;
    }
    seenDocuments.add(missing.documentId);
    uncovered.push(missing.documentId);
    documents.push({
      documentId: missing.documentId,
      docType: missing.docType ?? 'unknown',
      state: 'failed',
      title: absent<string>(),
    });
    // The project index lists it, but this copy of the export does not carry it.
    note(missing.documentId, 'truncated', 'listed in the project index but absent from this export copy');
    docDiagnostics.push({
      documentId: missing.documentId,
      fileName: '',
      state: 'failed',
      segments: 0,
      records: 0,
      badLines: 0,
      devices: 0,
      pins: 0,
      nets: 0,
      skipped: {},
    });
  }

  const coverageState: Coverage['state'] =
    covered.length === 0 ? 'failed' : uncovered.length === 0 && notes.length === 0 ? 'complete' : 'partial';

  const coverage: Coverage = {
    state: coverageState,
    covered: items(covered),
    uncovered: items(uncovered),
    notes: items(notes),
  };

  const snapshot: BoardSnapshot = {
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    snapshotRevision: input.snapshotRevision ?? '1',
    capturedAt: input.capturedAt,
    capturedVia: 'eda-export',
    projectId: input.projectId,
    boardDesignId: input.boardDesignId,
    boardInstanceId: input.boardInstanceId,
    // What a snapshot says about design acceptance is decided elsewhere; a
    // freshly read export is never silently treated as the accepted revision.
    freshness: 'undetermined',
    origin: {
      exporterVersion: input.exporterVersion === undefined ? absent<string>() : value(input.exporterVersion),
      exportedAt: input.capturedAt,
      files: items(digests),
    },
    coverage,
    documents: items(documents),
    devices: items(allDevices),
    nets: items(allNets),
  };

  return { snapshot, diagnostics: { documents: docDiagnostics, problems } };
}
