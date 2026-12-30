import { describe, expect, test } from 'vitest';
import { Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, SphereGeometry, Vector3 } from 'three';
import { SIM_MAX_PER_KIND, type SimDelta, type SimKind } from '@reef/shared';
import { BARNACLES_NAME, decorate, tidyDecorations } from './simDecor.js';

const fakePolyp = (color = 0xcc4477): Mesh<SphereGeometry, MeshStandardMaterial> =>
  new Mesh(new SphereGeometry(0.1, 8, 6), new MeshStandardMaterial({ color, roughness: 0.7 }));
const delta = (kind: SimKind, createdAt = 0, params: Record<string, number> = {}): SimDelta =>
  ({ polypId: 1, kind, params, createdAt });
const barnaclesOf = (polyp: Mesh): InstancedMesh => polyp.getObjectByName(BARNACLES_NAME) as InstancedMesh;

describe('tidyDecorations', () => {
  test('drops repeats and keeps the newest of each kind up to its cap, oldest first', () => {
    const many = Array.from({ length: 20 }, (_, i) => delta('barnacle', i));
    const kept = tidyDecorations([...many, ...many, delta('algae', 3)]);
    expect(kept.filter((d) => d.kind === 'algae')).toHaveLength(1);
    const barnacles = kept.filter((d) => d.kind === 'barnacle').map((d) => d.createdAt);
    expect(barnacles).toEqual(many.slice(-SIM_MAX_PER_KIND.barnacle).map((d) => d.createdAt));
  });

  test('leaves a tidy list as it is, including two kinds from one tick', () => {
    const list = [delta('algae', 1), delta('weather', 1), delta('algae', 2)];
    expect(tidyDecorations(list)).toEqual(list);
  });
});

describe('decorate', () => {
  test('all barnacles of a coral are one instanced mesh on its surface', () => {
    const polyp = fakePolyp();
    decorate(polyp, [delta('barnacle', 1, { u: 1, v: 1, size: 0.5 }), delta('barnacle', 2)]);
    expect(polyp.children).toHaveLength(1);
    const mesh = barnaclesOf(polyp);
    expect(mesh.count).toBe(2);
    for (let i = 0; i < mesh.count; i++) {
      const m = new Matrix4();
      mesh.getMatrixAt(i, m);
      const p = new Vector3().setFromMatrixPosition(m);
      expect(Math.hypot(p.x, p.z)).toBeLessThanOrEqual(0.061);
      expect(p.y).toBeLessThanOrEqual(0.041); // false for NaN too
      expect(m.getMaxScaleOnAxis()).toBeCloseTo(0.5);
    }
  });

  test('algae turns the colour greener; weather lowers its saturation', () => {
    const algae = fakePolyp(0xff0000);
    decorate(algae, [delta('algae')]);
    expect(algae.material.color.g).toBeGreaterThan(0);
    expect(algae.material.color.r).toBeLessThan(1);

    const weather = fakePolyp(0xff4477);
    const before = weather.material.color.getHSL({ h: 0, s: 0, l: 0 });
    decorate(weather, [delta('weather')]);
    const after = weather.material.color.getHSL({ h: 0, s: 0, l: 0 });
    expect(after.s).toBeCloseTo(before.s * 0.8, 5);
    expect(after.l).toBeCloseTo(before.l, 5);
  });

  test('replaces what was there, and an empty list restores the plain coral', () => {
    const polyp = fakePolyp();
    const plain = polyp.material.color.getHex();
    decorate(polyp, [delta('algae'), delta('barnacle')]);
    decorate(polyp, [delta('algae'), delta('barnacle')]);
    expect(polyp.children).toHaveLength(1);
    decorate(polyp, []);
    expect(polyp.children).toHaveLength(0);
    expect(polyp.material.color.getHex()).toBe(plain);
  });

  test('a target without a material only gets barnacles', () => {
    expect(() => decorate(new Group(), [delta('algae'), delta('weather')])).not.toThrow();
  });
});
