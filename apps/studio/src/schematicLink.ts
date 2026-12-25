import { parseStream, scopedObjectId, sha256Hex, type ScopedBoard } from './docIndex.ts';

export interface SchematicLinkRef {
  readonly projectId: string; readonly instanceId: string; readonly revision: string;
  readonly documentId: string; readonly componentId: string;
}
export type SchematicLink =
  | { ok: false; reason: string }
  | { ok: true; proof: 'source-identity'; level: 'component'; reason: string;
      projectId: string; instanceId: string; revision: string; documentId: string;
      componentId: string; objectId: string; designator: string; uniqueId: string; channelId: string | null };

type Component = {
  doc: string; id: string; kind: 'PCB' | 'SCH_PAGE'; page: number | null;
  uid: unknown[]; channel: unknown[];
};
// ScopedBoard is a read-only product of archive intake. Cache per board, not by
// filename/design/revision: two instances of the same design never share objects.
const cache = new WeakMap<ScopedBoard, Component[] | null>();
function inventory(board: ScopedBoard): Component[] | null {
  if (cache.has(board)) return cache.get(board)!;
  const fail = () => { cache.set(board, null); return null; };
  const files = board.snapshot.origin.files;
  if (files.kind !== 'present' || board.index.documents.length !== board.documents.length) return fail();
  const out: Component[] = [], seen = new Set<string>();
  for (const doc of board.documents) {
    const meta = board.index.documentById.get(doc.documentId);
    if (!meta || meta.state !== 'parsed' || seen.has(doc.documentId)) return fail();
    seen.add(doc.documentId);
    const digest = files.items.filter(f => f.fileName === doc.fileName);
    if (digest.length !== 1 || digest[0]!.sha256 !== doc.sha256 || digest[0]!.byteLength !== doc.byteLength ||
        sha256Hex(doc.text) !== doc.sha256) return fail();
    const parsed = parseStream(doc.text), primary = parsed.segments.filter(s => s.uuid === doc.documentId);
    const kind = meta.docType === 'pcb' ? 'PCB' : meta.docType === 'schematic' ? 'SCH_PAGE' : null;
    if (!kind || parsed.badLines.length || primary.length !== 1 || primary[0]!.docType !== kind) return fail();
    // Examine only the primary document, never a dependency (symbol/footprint).
    // Intake rejects historical/deleted object records and excludes deleted documents.
    const records = primary[0]!.records, z = records.find(r => r.type === 'META')?.data.zIndex;
    const page = typeof z === 'number' && Number.isSafeInteger(z) && z > 0 ? z : null;
    const components = new Map<string, Component>();
    for (const r of records) {
      if (r.type !== 'COMPONENT') continue;
      const row: Component = { doc: doc.documentId, id: r.id, kind, page, uid: [], channel: [] };
      const attrs = r.data.attrs;
      if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
        if ('Unique ID' in attrs) row.uid.push(attrs['Unique ID']);
        if ('Channel ID' in attrs) row.channel.push(attrs['Channel ID']);
      }
      components.set(r.id, row); out.push(row);
    }
    for (const r of records) {
      const {parentId, key, value} = r.data;
      if (r.type !== 'ATTR' || typeof parentId !== 'string') continue;
      const c = components.get(parentId);
      if (key === 'Unique ID') c?.uid.push(value);
      if (key === 'Channel ID') c?.channel.push(value);
    }
  }
  cache.set(board, out); return out;
}
const refuse = (reason: string): SchematicLink => ({ ok: false, reason });

/** Resolve only a component in the accepted instance/revision, not a corresponding pin or net. */
export function resolveSchematicLink(board: ScopedBoard, ref: SchematicLinkRef): SchematicLink {
  const {snapshot, index} = board;
  if (ref.projectId !== snapshot.projectId || ref.instanceId !== board.instanceId ||
      board.instanceId !== snapshot.boardInstanceId || board.boardRef !== snapshot.boardDesignId ||
      ref.revision !== snapshot.snapshotRevision || index.snapshotRevision !== ref.revision || index.projectId !== ref.projectId)
    return refuse('板实例、工程或来源修订不一致，不能沿用原映射。');
  const src = index.deviceById.get(ref.componentId), object = scopedObjectId(ref.documentId, ref.componentId);
  if (!object || src?.documentId !== ref.documentId || index.documentById.get(ref.documentId)?.docType !== 'pcb')
    return refuse('当前修订没有这个 PCB 器件。');
  const rows = inventory(board);
  if (!rows) return refuse('来源页未覆盖或文档摘要不一致，不能核实映射。');
  const from = rows.find(r => r.doc === ref.documentId && r.id === object);
  const uid = from?.uid[0];
  if (!from || from.uid.length !== 1 || typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) || /^(?:unknown|null|none|undefined|n\/a|-+)$/i.test(uid))
    return refuse('PCB 器件缺少唯一且可核实的来源身份，不能按位号猜测。');
  const same = rows.filter(r => r.uid.includes(uid)), targets = same.filter(r => r.kind === 'SCH_PAGE');
  if (same.filter(r => r.kind === 'PCB').length !== 1 || targets.length > 1 || (targets[0] && targets[0].uid.length !== 1))
    return refuse('多个对象或属性声明了同一来源身份，映射有歧义。');
  const target = targets[0];
  if (!target) return refuse('本实例的已读原理图中没有相同来源身份。');
  const channel = from.channel[0], schChannel = target.channel[0];
  // A stated PCB channel is corroboration only. In the supported single-sheet
  // object form it names $<page index><raw object id>; do not parse a suffix or
  // use a matching channel without the independent one-to-one Unique ID.
  if (from.channel.length > 1 || target.channel.length > 1 ||
      (from.channel.length && typeof channel !== 'string') || (target.channel.length && typeof schChannel !== 'string') ||
      (channel && (!target.page || channel !== `$${target.page}${target.id}`)) || (schChannel && schChannel !== channel))
    return refuse('通道身份与来源页或器件记录不一致，映射未核实。');
  const componentId = `cmp:${target.doc}:${target.id}`, device = index.deviceById.get(componentId);
  if (device?.documentId !== target.doc || device.designator.kind !== 'value' || !device.designator.value.trim())
    return refuse('来源原理图器件不在可定位的快照记录中。');
  return { ok: true, proof: 'source-identity', level: 'component', projectId: ref.projectId,
    instanceId: ref.instanceId, revision: ref.revision, documentId: target.doc, componentId, objectId: target.id,
    designator: device.designator.value, uniqueId: uid, channelId: typeof channel === 'string' && channel ? channel : null,
    reason: `两图器件的 Unique ID 唯一且相同${channel ? '，Channel ID 与来源页和对象一致' : ''}；仅核实器件，不证明原理图引脚或网络。` };
}
