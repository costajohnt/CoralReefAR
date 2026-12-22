import { describe, it, expect, vi } from 'vitest';
import { Vector3, type Mesh } from 'three';
import { VisitorFish, VISITOR_FISH_SCALE, toTabletop } from './visitorFish.js';

const v = (id: string, x: number) => ({ id, p: [x, 1.4, 0] as [number, number, number], q: [0, 0, 0, 1] as [number, number, number, number] });

describe('VisitorFish', () => {
  it('adds one scaled fish per visitor and moves it to the interpolated pose', () => {
    const fish = new VisitorFish();
    fish.ingest([v('a', 0), v('b', 2)], 1000);
    fish.update(1000);
    expect(fish.count()).toBe(2);
    const a = fish.object3d.children[0]!;
    expect(a.scale.x).toBe(VISITOR_FISH_SCALE);
    fish.ingest([v('a', 1)], 1200);
    fish.update(1600); // render time 1200
    expect(a.position.x).toBeCloseTo(1);
  });

  it('removes and disposes a fish once its visitor goes stale', () => {
    const fish = new VisitorFish();
    fish.ingest([v('a', 0)], 1000);
    fish.update(1000);
    const meshes: Mesh[] = [];
    fish.object3d.traverse((o) => { if ((o as Mesh).isMesh) meshes.push(o as Mesh); });
    const spies = meshes.map((m) => vi.spyOn(m.geometry, 'dispose'));
    fish.update(3500);
    expect(fish.count()).toBe(0);
    expect(fish.object3d.children).toHaveLength(0);
    expect(spies.every((s) => s.mock.calls.length > 0)).toBe(true);
  });

  it('toTabletop keeps the bearing and brings any head into the tabletop frame', () => {
    for (const [x, y, z] of [[1.2, 1.5, 0], [-0.3, 1.1, 0.4], [20, 20, -20], [0, 1.6, 0], [0.5, -3, 0.5]] as const) {
      const p = new Vector3(x, y, z);
      toTabletop(p);
      expect(Math.hypot(p.x, p.z)).toBeLessThan(0.35);
      expect(p.y).toBeGreaterThanOrEqual(0.04);
      expect(p.y).toBeLessThanOrEqual(0.16);
      if (x || z) expect(Math.atan2(p.z, p.x)).toBeCloseTo(Math.atan2(z, x));
    }
  });

  it('draws at the remapped position and scale', () => {
    const fish = new VisitorFish(1.5, toTabletop);
    fish.ingest([v('a', 1.2)], 1000);
    fish.update(1000);
    const a = fish.object3d.children[0]!;
    expect(a.scale.x).toBe(1.5);
    expect(a.position.x).toBeCloseTo(1.2 * 0.34 / 1.6);
  });

  it('clear() drops every fish', () => {
    const fish = new VisitorFish();
    fish.ingest([v('a', 0), v('b', 1)], 1000);
    fish.update(1000);
    fish.clear();
    expect(fish.count()).toBe(0);
  });
});
