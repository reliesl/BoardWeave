import type { AssemblyPlacement, AssemblyScheme, BoardDesign, BoardInstance, BoardSnapshot, EndpointBinding, InstanceEndpointRef, ProjectState } from './model.ts';
import { requireDomain, sourceKey, validateDesign, validateEndpoint, validateInstance, validateProject, validateSnapshot } from './validation.ts';
export { sourceKey } from './validation.ts';
export function endpointKey(endpoint: InstanceEndpointRef): string {
  validateEndpoint(endpoint);
  return JSON.stringify([endpoint.instanceId, endpoint.projectId, endpoint.documentId, endpoint.componentId, endpoint.pinId]);
}
export function resolveEndpoint(project: ProjectState, endpoint: InstanceEndpointRef): EndpointBinding {
  validateProject(project);
  validateEndpoint(endpoint);
  const instance = project.instances.find(i => i.instanceId === endpoint.instanceId);
  const design = project.designs.find(d => d.designId === instance?.designId);
  if (!design) return { status: 'missing', endpoint: structuredClone(endpoint) };
  return bindSnapshot(design.currentSnapshot, endpoint);
}
function bindSnapshot(snapshot: BoardSnapshot, endpoint: InstanceEndpointRef): EndpointBinding {
  const result = (status: 'deleted' | 'ambiguous' | 'uncovered' | 'missing'): EndpointBinding => ({ status, endpoint: structuredClone(endpoint) });
  const key = sourceKey(endpoint);
  if (snapshot.deleted.some(r => sourceKey(r) === key)) return result('deleted');
  if (snapshot.ambiguous.some(r => sourceKey(r) === key)) return result('ambiguous');
  const document = snapshot.documents.find(d => d.projectId === endpoint.projectId && d.documentId === endpoint.documentId);
  if (!document) return result('uncovered');
  if (document.coverage === 'failed') return result('uncovered');
  const pin = document.components.find(c => c.componentId === endpoint.componentId)?.pins.find(p => p.pinId === endpoint.pinId);
  if (pin) return { status: 'unique', endpoint: structuredClone(endpoint), revision: snapshot.revision };
  return result(document.coverage === 'partial' ? 'uncovered' : 'missing');
}
// Historical lookup is explicit and cannot affect current resolution.
export function resolveHistoricalEndpoint(project: ProjectState, endpoint: InstanceEndpointRef, revision: string): EndpointBinding {
  validateProject(project);
  validateEndpoint(endpoint);
  const instance = project.instances.find(i => i.instanceId === endpoint.instanceId);
  const design = project.designs.find(d => d.designId === instance?.designId);
  const snapshot = design?.historySnapshots.find(s => s.revision === revision);
  requireDomain(snapshot, 'MISSING_REFERENCE', 'Historical snapshot');
  return bindSnapshot(snapshot, endpoint);
}
export function createSnapshot(value: unknown): BoardSnapshot { validateSnapshot(value); return structuredClone(value); }
export function createDesign(value: unknown): BoardDesign { validateDesign(value); return structuredClone(value); }
export function createInstance(value: unknown, designs: readonly BoardDesign[]): BoardInstance {
  validateInstance(value); requireDomain(designs.some(d => d.designId === value.designId), 'MISSING_REFERENCE', 'Instance design'); return structuredClone(value);
}
export function createProject(value: unknown): ProjectState { validateProject(value); return structuredClone(value); }
// Sparse schemes are allowed: omitted placement means explicitly unknown, never origin.
export function placementFor(scheme: AssemblyScheme, instanceId: string): AssemblyPlacement {
  return structuredClone(scheme.placements.find(p => p.instanceId === instanceId)?.placement ?? { state: 'unplaced' });
}
export function addInstance(project: ProjectState, value: unknown): ProjectState {
  const instance = createInstance(value, project.designs);
  return createProject({ ...project, instances: [...project.instances, instance], schemes: project.schemes.map(s => ({ ...s, placements: [...s.placements, { instanceId: instance.instanceId, placement: { state: 'unplaced' } }] })) });
}
