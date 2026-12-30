import { describe, it, expect } from 'vitest';
import type { PublicPolyp } from '@reef/shared';
import { Reef } from '../scene/reef.js';
import { HotspotLayer } from './hotspotLayer.js';

function polyp(id: number, species: PublicPolyp['species']): PublicPolyp {
  return {
    id,
    species,
    seed: id * 17,
    colorKey: 'coral-pink',
    position: [0, 0, 0],
    orientation: [0, 0, 0, 1],
    scale: 1,
    createdAt: Date.now(),
  };
}

/** Add with the tips the Reef kept from building the coral, as QuestApp does. */
function add(layer: HotspotLayer, p: PublicPolyp): void {
  const reef = new Reef();
  reef.addPolyp(p);
  layer.addPolyp(p, reef.tips(p.id));
}

describe('HotspotLayer', () => {
  it('starts empty', () => {
    const layer = new HotspotLayer();
    expect(layer.object3d.children).toHaveLength(0);
    expect(layer.hotspots()).toHaveLength(0);
  });

  it('adding a branching polyp creates 1-3 hotspot meshes', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(1, 'branching'));
    const hs = layer.hotspots();
    expect(hs.length).toBeGreaterThanOrEqual(1);
    expect(hs.length).toBeLessThanOrEqual(3);
  });

  it('adding a bulbous polyp creates exactly 1 hotspot', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(2, 'bulbous'));
    expect(layer.hotspots()).toHaveLength(1);
  });

  it('adding an encrusting polyp creates zero hotspots but still registers the polyp', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(3, 'encrusting'));
    expect(layer.hotspots()).toHaveLength(0);
    // removePolyp on a registered (but empty) polyp must not throw.
    expect(() => layer.removePolyp(3)).not.toThrow();
  });

  it('add is idempotent — re-adding the same polyp does not duplicate', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(4, 'bulbous'));
    add(layer, polyp(4, 'bulbous'));
    expect(layer.hotspots()).toHaveLength(1);
  });

  it('removePolyp drops all that polyp\'s hotspots', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(5, 'branching'));
    const before = layer.hotspots().length;
    layer.removePolyp(5);
    const after = layer.hotspots().length;
    expect(after).toBe(0);
    expect(before).toBeGreaterThan(0);
  });

  it('clear drops every hotspot across polyps', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(1, 'branching'));
    add(layer, polyp(2, 'bulbous'));
    add(layer, polyp(3, 'fan'));
    expect(layer.hotspots().length).toBeGreaterThan(0);
    layer.clear();
    expect(layer.hotspots()).toHaveLength(0);
  });

  it('encodeHotspotId / decodeHotspotId round-trips', () => {
    const id = HotspotLayer.encodeHotspotId(42, 2);
    const decoded = HotspotLayer.decodeHotspotId(id);
    expect(decoded).toEqual({ polypId: 42, tipIdx: 2 });
  });

  it('encodeHotspotId throws on out-of-range tipIdx (catches silent collisions)', () => {
    expect(() => HotspotLayer.encodeHotspotId(1, 16)).toThrow(RangeError);
    expect(() => HotspotLayer.encodeHotspotId(1, -1)).toThrow(RangeError);
  });

  it('hotspotTransform resolves a live hotspot to a world pose', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(7, 'bulbous'));
    const hs = layer.hotspots()[0]!;
    const id = hs.userData.hotspotId as number;
    layer.object3d.updateMatrixWorld(true);
    const transform = layer.hotspotTransform(id);
    expect(transform).not.toBeNull();
    expect(transform!.worldPosition.y).toBeGreaterThan(0);
  });

  it('hotspotTransform returns null for a since-removed hotspot', () => {
    const layer = new HotspotLayer();
    add(layer, polyp(8, 'bulbous'));
    const hs = layer.hotspots()[0]!;
    const id = hs.userData.hotspotId as number;
    layer.removePolyp(8);
    expect(layer.hotspotTransform(id)).toBeNull();
  });

  it('#97: removePolyp clears the group\'s children to release wrapper references', () => {
    // After removal the group should have no children — group.clear() severs
    // the parent link on each hotspot Mesh so wrappers are collected promptly.
    // (Geometry/material are shared singletons and are intentionally NOT
    // disposed here; only the per-polyp Group wrapper is torn down.)
    const layer = new HotspotLayer();
    add(layer, polyp(9, 'bulbous'));
    // Capture the group reference before removal so we can inspect it after.
    const groups = Array.from((layer as unknown as {
      byPolypId: Map<number, import('three').Group>;
    }).byPolypId.values());
    const group = groups[0]!;
    expect(group.children.length).toBeGreaterThan(0);

    layer.removePolyp(9);

    expect(group.children).toHaveLength(0);
  });
});
