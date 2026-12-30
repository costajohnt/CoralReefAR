import { Mesh, MeshBasicMaterial, SphereGeometry } from 'three';

const HOTSPOT_RADIUS_METERS = 0.015;

const sharedGeometry = new SphereGeometry(HOTSPOT_RADIUS_METERS, 12, 8);
const material = new MeshBasicMaterial({ color: 0x5dd8c9, transparent: true, opacity: 0.35 });

/**
 * Build a visible sphere marker for a tip node. Tag it with `userData.hotspotId`
 * so `pickHotspot()` can identify it via raycast. The geometry and material
 * are shared across all hotspots — they're tiny and identical so per-instance
 * allocation would be wasteful at the polyp counts we expect.
 */
export function createTipHotspot(hotspotId: number): Mesh {
  const mesh = new Mesh(sharedGeometry, material);
  mesh.userData.hotspotId = hotspotId;
  return mesh;
}
