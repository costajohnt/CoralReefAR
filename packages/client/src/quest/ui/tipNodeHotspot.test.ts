import { describe, it, expect } from 'vitest';
import type { Mesh } from 'three';
import { createTipHotspot } from './tipNodeHotspot.js';

describe('tipNodeHotspot', () => {
  it('createTipHotspot returns a Mesh tagged with the supplied hotspotId', () => {
    const h = createTipHotspot(42);
    expect(h.userData.hotspotId).toBe(42);
    expect((h as Mesh).isMesh).toBe(true);
  });

  it('two hotspots with different ids share the same geometry instance', () => {
    // Shared geometry is intentional — many hotspots, identical sphere.
    const a = createTipHotspot(1);
    const b = createTipHotspot(2);
    expect(a.geometry).toBe(b.geometry);
  });
});
