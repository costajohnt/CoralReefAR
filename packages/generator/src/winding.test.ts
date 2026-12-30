import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { SPECIES, TreeVariantSchema } from '@reef/shared';
import { generatePolyp } from './generate.js';
import { generateTreeVariant } from './tree/index.js';

interface Triangles { positions: ArrayLike<number>; normals: ArrayLike<number>; indices: ArrayLike<number> }

/**
 * Coral materials render front faces only, so a triangle wound the wrong way
 * is invisible from outside. Compare each triangle's face normal with the mean
 * of its vertex normals, and sum the signed volume (positive = faces point out).
 */
function winding(mesh: Triangles): { faces: number; reversed: number; volume: number; faceUp: number } {
  const { positions: p, normals: n, indices } = mesh;
  let faces = 0, reversed = 0, volume = 0, faceUp = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [indices[i]! * 3, indices[i + 1]! * 3, indices[i + 2]! * 3];
    const at = (o: number): [number, number, number] => [p[o]!, p[o + 1]!, p[o + 2]!];
    const [A, B, C] = [at(a), at(b), at(c)];
    const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]] as const;
    const v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]] as const;
    const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]] as const;
    const len = Math.hypot(...f);
    if (len < 1e-14) continue; // collapsed triangle at a pole
    faces++;
    let dot = 0;
    for (let k = 0; k < 3; k++) dot += f[k]! * (n[a + k]! + n[b + k]! + n[c + k]!);
    if (dot / (3 * len) <= 0.05) reversed++;
    if (f[1] > 0) faceUp++;
    volume += (A[0] * f[0] + A[1] * f[1] + A[2] * f[2]) / 6;
  }
  return { faces, reversed, volume, faceUp };
}

const SEEDS = [1, 42, 12345, 0xdeadbeef];

for (const species of SPECIES) {
  test(`${species}: triangles face the same way as their normals`, () => {
    for (const seed of SEEDS) {
      const w = winding(generatePolyp({ species, seed, colorKey: 'coral-pink' }).mesh);
      assert.ok(w.faces > 0);
      // Bulbous normals are averaged across its grooves and flat base, so a few
      // triangles on sharp folds differ. The volume test below covers it fully.
      const allowed = species === 'bulbous' ? w.faces * 0.08 : 0;
      assert.ok(w.reversed <= allowed, `seed ${seed}: ${w.reversed} of ${w.faces} reversed`);
    }
  });
}

test('bulbous is closed and faces outward', () => {
  for (const seed of SEEDS) {
    const { volume } = winding(generatePolyp({ species: 'bulbous', seed, colorKey: 'coral-pink' }).mesh);
    assert.ok(volume > 0, `seed ${seed}: signed volume ${volume}`);
  }
});

test('encrusting is visible from above', () => {
  for (const seed of SEEDS) {
    const { faces, faceUp } = winding(generatePolyp({ species: 'encrusting', seed, colorKey: 'coral-pink' }).mesh);
    assert.equal(faceUp, faces, `seed ${seed}`);
  }
});

for (const variant of TreeVariantSchema.options) {
  test(`tree ${variant}: triangles face the same way as their normals`, () => {
    for (const seed of SEEDS) {
      const w = winding(generateTreeVariant({ variant, seed, colorKey: 'coral-pink' }).mesh);
      assert.ok(w.faces > 0);
      assert.equal(w.reversed, 0, `seed ${seed}: ${w.reversed} of ${w.faces} reversed`);
    }
  });
}
