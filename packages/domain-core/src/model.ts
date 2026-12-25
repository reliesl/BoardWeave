// IDs are opaque strings. Names and array order never participate in identity.
export type ProjectRevision = number;
export type SnapshotRevision = string;
export type BoardDesignId = string;
export type BoardInstanceId = string;
export type DeviceId = string;
export const EVIDENCE_KINDS = ['planning', 'documented', 'physical'] as const;
export type EvidenceKind = typeof EVIDENCE_KINDS[number];
export interface SourceRef {
  readonly projectId: string;
  readonly documentId: string;
  readonly componentId: string;
  readonly pinId: string; // unique within the component, not the document
}
export interface InstanceEndpointRef extends SourceRef { readonly instanceId: string }
export interface SourcePin { readonly pinId: string; readonly displayName: string }
export interface SourceComponent {
  readonly componentId: string;
  readonly displayName: string;
  readonly kind: 'connector' | 'unknown';
  readonly pins: readonly SourcePin[];
}
export interface SourceNet {
  readonly netId: string;
  readonly displayName: string;
  readonly members: readonly SourceRef[];
}
export interface SnapshotDocument {
  readonly projectId: string;
  readonly documentId: string;
  readonly contentHash: string;
  readonly coverage: 'complete' | 'partial' | 'failed';
  readonly coverageDetail: readonly string[];
  readonly components: readonly SourceComponent[];
}
export interface BoardSnapshot {
  readonly revision: string;
  readonly projectorVersion: string;
  readonly documents: readonly SnapshotDocument[];
  readonly nets: readonly SourceNet[];
  // Explicit tombstones and ambiguity come from the projection, never from name matching.
  readonly deleted: readonly SourceRef[];
  readonly ambiguous: readonly SourceRef[];
}
export interface BoardDesign {
  readonly designId: string;
  readonly displayName: string;
  readonly currentSnapshot: BoardSnapshot;
  readonly historySnapshots: readonly BoardSnapshot[];
}
export interface BoardInstance { readonly instanceId: string; readonly designId: string; readonly displayName: string }
export type EndpointBinding =
  | { readonly status: 'unique'; readonly endpoint: InstanceEndpointRef; readonly revision: string }
  | { readonly status: 'ambiguous' | 'deleted' | 'uncovered' | 'missing'; readonly endpoint: InstanceEndpointRef };
export interface EndpointRevision { readonly endpoint: InstanceEndpointRef; readonly revision: string }
export interface EvidenceAttestation {
  readonly observer:string; readonly citation:string; readonly locator:string; readonly observedAt:string;
}
export interface EvidenceRecord {
  readonly attestation?:EvidenceAttestation;
  readonly evidenceId: string;
  readonly kind: EvidenceKind;
  readonly applicableDeviceId: string;
  readonly endpoints: readonly [EndpointRevision, EndpointRevision];
  readonly source: string;
  readonly recordedAt: string;
}
export interface ConnectionConfirmation {
  readonly by: string; readonly at: string;
  readonly endpoints: readonly [EndpointRevision, EndpointRevision];
  readonly evidenceIds: readonly string[];
}
export type WireSide = 'left'|'right'|'top'|'bottom'|'auto';
export interface WirePlanning {
  readonly rule: string;
  // One-ended draft receipt is not electrical evidence; keep it when the user completes the line.
  readonly draftOrigin?: { readonly at:string; readonly revision:string; readonly objectId:string; readonly pinRevision:string; readonly generation:string };
  readonly bundle?: string;
  readonly branch?: readonly string[];
  readonly splice?: { readonly id: string; readonly source: string };
  readonly route?: { readonly unit: 'relation-mm'; readonly sourceSide?: WireSide; readonly targetSide?: WireSide; readonly bends?: readonly (LayoutPoint & { readonly locked?: boolean })[] };
}
export interface Connection {
  readonly planning?: WirePlanning;
  readonly connectionId: string;
  readonly state: 'draft' | 'candidate' | 'confirmed' | 'pending';
  readonly endpoints: readonly [InstanceEndpointRef | null, InstanceEndpointRef | null];
  readonly evidence: readonly EvidenceRecord[];
  readonly confirmation: ConnectionConfirmation | null;
  readonly confirmationHistory?:readonly ConnectionConfirmation[];
}
export type NoteTarget =
  | { readonly kind: 'endpoint'; readonly endpoint: InstanceEndpointRef }
  | { readonly kind: 'instance'; readonly instanceId: string }
  | { readonly kind: 'design'; readonly designId: string }
  | { readonly kind: 'connection'; readonly connectionId: string }
  | { readonly kind: 'resource'; readonly resourceId: string };
export interface NoteRecordTarget { readonly target: NoteTarget; readonly status: 'resolved' | 'orphaned' }
export interface NoteRecord {
  readonly recordId: string; readonly text: string; readonly seenAtRevision: number;
  readonly targets: readonly NoteRecordTarget[];
}
export interface ResourceRef {
  readonly resourceId: string; readonly kind: 'step-model' | 'image' | 'document' | 'mesh-cache' | 'other';
  readonly sourceHash: string; readonly displayName: string;
}
export interface LayoutPoint { readonly x: number; readonly y: number }
export interface RelationLayoutPosition { readonly instanceId: string; readonly point: LayoutPoint }
export interface RelationLayout { readonly layoutId: string; readonly positions: readonly RelationLayoutPosition[] }
export interface Vector3 { readonly x: number; readonly y: number; readonly z: number }
export interface AssemblyTransform { readonly position: Vector3; readonly rotationDeg: Vector3 }
export type AssemblyPlacement = { readonly state: 'unplaced' } | { readonly state: 'placed'; readonly transform: AssemblyTransform };
export interface AssemblySchemePlacement { readonly instanceId: string; readonly placement: AssemblyPlacement }
export interface AssemblyScheme { readonly schemeId: string; readonly displayName: string; readonly placements: readonly AssemblySchemePlacement[] }
export interface ProjectState {
  // Explicitly supplied equipment identity. Never infer it from the workspace/board name.
  readonly deviceContext?: { readonly deviceId:string; readonly namedBy:string; readonly namedAt:string };
  readonly projectId: string; readonly deviceId: string; readonly revision: number;
  readonly designs: readonly BoardDesign[]; readonly instances: readonly BoardInstance[];
  readonly connections: readonly Connection[]; readonly notes: readonly NoteRecord[];
  readonly resources: readonly ResourceRef[]; readonly layouts: readonly RelationLayout[];
  readonly schemes: readonly AssemblyScheme[];
}
