import { Group, Object3D, Quaternion, Vector3 } from 'three';
import type { TipNode } from '@reef/generator';
import type { PublicPolyp } from '@reef/shared';
import { createTipHotspot } from './ui/tipNodeHotspot.js';

/**
 * Quest-only layer that mirrors the live Reef and parents a small set of
 * "tip" hotspot meshes for each polyp. A hotspot's world position is the
 * tip position from the generator, transformed through the polyp's
 * world transform.
 *
 * The Reef class itself is shared across all client surfaces (phone AR,
 * playground, tree, quest) — adding hotspots there would force them onto
 * surfaces that don't want them. This layer plugs in alongside the Reef
 * via Quest's add/remove dispatch.
 *
 * Hotspots are identified by a stable id derived from `polypId * 16 + tipIdx`,
 * which leaves room for up to 16 tips per polyp (we use at most 3 today).
 */
export class HotspotLayer {
  readonly object3d = new Group();
  /** parent group per polyp id, so we can drop them all on removePolyp */
  private byPolypId = new Map<number, Group>();

  static encodeHotspotId(polypId: number, tipIdx: number): number {
    // 16 slots per polyp keeps the encoding sparse but compact. Assert
    // here so a future species that exposes >=16 tips fails loudly
    // instead of silently aliasing onto polypId+1's tip 0.
    if (tipIdx < 0 || tipIdx >= 16) {
      throw new RangeError(`tipIdx ${tipIdx} out of [0, 16)`);
    }
    return polypId * 16 + tipIdx;
  }

  static decodeHotspotId(hotspotId: number): { polypId: number; tipIdx: number } {
    return { polypId: Math.floor(hotspotId / 16), tipIdx: hotspotId % 16 };
  }

  /** `tips` come from the Reef, which generated the polyp (see Reef.tips). */
  addPolyp(polyp: PublicPolyp, tips: readonly TipNode[]): void {
    if (this.byPolypId.has(polyp.id)) return;
    if (tips.length === 0) {
      // Nothing to attach; still register an empty group so removePolyp
      // remains a symmetric operation.
      this.byPolypId.set(polyp.id, new Group());
      return;
    }
    const group = new Group();
    // Mirror the polyp's local transform so hotspot meshes follow it.
    group.position.set(polyp.position[0], polyp.position[1], polyp.position[2]);
    group.quaternion.set(
      polyp.orientation[0], polyp.orientation[1], polyp.orientation[2], polyp.orientation[3],
    );
    group.scale.setScalar(polyp.scale);
    tips.forEach((tip, tipIdx) => {
      const id = HotspotLayer.encodeHotspotId(polyp.id, tipIdx);
      const mesh = createTipHotspot(id);
      mesh.position.set(tip.position[0], tip.position[1], tip.position[2]);
      mesh.userData.tipNormal = tip.normal;
      group.add(mesh);
    });
    this.byPolypId.set(polyp.id, group);
    this.object3d.add(group);
  }

  removePolyp(polypId: number): void {
    const group = this.byPolypId.get(polypId);
    if (!group) return;
    this.object3d.remove(group);
    // Explicitly detach hotspot meshes from the group before dropping the
    // reference so the wrappers are freed without waiting on a GC cycle to
    // notice the parent chain is gone (#97). Hotspot geometry and materials
    // are module-scoped singletons (see tipNodeHotspot.ts) and must NOT be
    // disposed here — only the per-polyp Group wrappers are cleaned up.
    group.clear();
    this.byPolypId.delete(polypId);
  }

  clear(): void {
    for (const id of Array.from(this.byPolypId.keys())) this.removePolyp(id);
  }

  hotspots(): Object3D[] {
    const out: Object3D[] = [];
    for (const group of this.byPolypId.values()) {
      for (const child of group.children) out.push(child);
    }
    return out;
  }

  /**
   * Resolve a hotspot id back to its world-space transform — used by
   * QuestApp when starting a compose at a hit hotspot. Returns null if
   * the hotspot has been removed since the pick.
   */
  hotspotTransform(hotspotId: number): { worldPosition: Vector3; worldQuaternion: Quaternion } | null {
    const { polypId } = HotspotLayer.decodeHotspotId(hotspotId);
    const group = this.byPolypId.get(polypId);
    if (!group) return null;
    // Look up by hotspotId rather than child index. Children-array
    // ordering was an implementation detail that future additions
    // (labels, glow meshes) would silently break.
    const mesh = group.children.find((c) => c.userData.hotspotId === hotspotId);
    if (!mesh) return null;
    const worldPosition = new Vector3();
    const worldQuaternion = new Quaternion();
    mesh.getWorldPosition(worldPosition);
    mesh.getWorldQuaternion(worldQuaternion);
    return { worldPosition, worldQuaternion };
  }
}
