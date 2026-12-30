import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { generatePolyp } from './generate.js';
import type { Species } from '@reef/shared';

// Per-species golden hash of the generated mesh at a fixed seed+color.
// If the generation algorithm changes unintentionally (noise, indexing,
// scaling), the hash flips and these tests fail. When changes are
// intentional, regenerate the hashes by running the test once, reading the
// actual values from the failure message, and pasting them back in.
const FIXED_SEED = 12345;
const FIXED_COLOR = 'coral-pink';

const EXPECTED: Record<Species, {
  vertexCount: number;
  triangleCount: number;
  sha256: string;
}> = {
  branching:  { vertexCount: 2560, triangleCount: 2560, sha256: 'deec0b20e1cd3e0726b92536df8eabbe871deaba6bbdd0e0506382290ba881a5' },
  bulbous:    { vertexCount:  551, triangleCount: 1008, sha256: 'df04965611581c609942f0912a1dab12a2a171fdfe675206e42611faa15b86d9' },
  fan:        { vertexCount:  648, triangleCount:  324, sha256: 'da017683c9b91dca8acd89ae9a91873ba0fd8059b1aa5ec1774646aec4454923' },
  tube:       { vertexCount:  168, triangleCount:  240, sha256: '3eaeaed9d2081df23ebcf15cbc70e0f55fd9dafd3b2de406aeb7e84709ae4e4c' },
  encrusting: { vertexCount:  121, triangleCount:  220, sha256: 'f5925126942572a1a1fa9510594a79df1ea681b5f6cb891ddb57f923f62ff57a' },
};

function hashMesh(positions: Float32Array, normals: Float32Array, colors: Float32Array, indices: Uint32Array): string {
  const h = createHash('sha256');
  h.update(Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength));
  h.update(Buffer.from(normals.buffer, normals.byteOffset, normals.byteLength));
  h.update(Buffer.from(colors.buffer, colors.byteOffset, colors.byteLength));
  h.update(Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength));
  return h.digest('hex');
}

const SPECIES: Species[] = ['branching', 'bulbous', 'fan', 'tube', 'encrusting'];

// Structural invariants — complement the hash goldens. A mesh that passes
// the hash is still fatal at render time if it contains NaN, has indices
// past the vertex buffer, or has non-unit normals.
for (const species of SPECIES) {
  test(`mesh invariants: ${species} arrays are finite and well-formed`, () => {
    const { mesh } = generatePolyp({ species, seed: FIXED_SEED, colorKey: FIXED_COLOR });
    const vertexCount = mesh.positions.length / 3;

    for (let i = 0; i < mesh.positions.length; i++) {
      assert.ok(Number.isFinite(mesh.positions[i]), `positions[${i}] is not finite`);
    }
    for (let i = 0; i < mesh.normals.length; i++) {
      assert.ok(Number.isFinite(mesh.normals[i]), `normals[${i}] is not finite`);
    }
    for (let i = 0; i < mesh.colors.length; i++) {
      const v = mesh.colors[i]!;
      assert.ok(Number.isFinite(v), `colors[${i}] is not finite`);
      assert.ok(v >= 0 && v <= 1, `colors[${i}] = ${v} outside [0,1]`);
    }
    for (let i = 0; i < mesh.indices.length; i++) {
      const idx = mesh.indices[i]!;
      assert.ok(idx >= 0 && idx < vertexCount,
        `indices[${i}] = ${idx} out of range [0, ${vertexCount})`);
    }
    // Spot-check normal unit length at each vertex.
    for (let v = 0; v < vertexCount; v++) {
      const nx = mesh.normals[v * 3]!;
      const ny = mesh.normals[v * 3 + 1]!;
      const nz = mesh.normals[v * 3 + 2]!;
      const len = Math.hypot(nx, ny, nz);
      assert.ok(Math.abs(len - 1) < 1e-3, `normal at vertex ${v} length ${len}`);
    }
  });
}

// Orientation invariants — the unit-length check above passes a normal that is
// unit length but points the wrong way. These catch the two orientation bugs
// fixed in #99: the fan back face was lit as if it faced front, and tube side
// normals ignored the cylinder's tilt.

test('orientation: each fan ribbon has a back copy with the negated normal', () => {
  const { mesh } = generatePolyp({ species: 'fan', seed: FIXED_SEED, colorKey: FIXED_COLOR });
  const n = mesh.normals;
  // addQuad emits 4 front vertices, then the same 4 positions for the back.
  for (let v = 0; v < n.length / 3; v += 8) {
    for (let k = 0; k < 12; k++) {
      assert.equal(n[v * 3 + 12 + k]! + n[v * 3 + k]!, 0, `ribbon at vertex ${v}`);
    }
  }
});

test('orientation: tilted tube side normals account for the tilt (non-zero Y)', () => {
  const { mesh } = generatePolyp({ species: 'tube', seed: FIXED_SEED, colorKey: FIXED_COLOR });
  let tiltedSide = false;
  for (let v = 0; v < mesh.normals.length / 3; v++) {
    const nx = mesh.normals[v * 3]!;
    const ny = mesh.normals[v * 3 + 1]!;
    const nz = mesh.normals[v * 3 + 2]!;
    // A side-wall normal (radial component present, so not the (0,1,0) cap).
    // The old code forced ny = 0 on every side; a tilted cylinder must not.
    if (Math.hypot(nx, nz) > 0.01 && Math.abs(ny) > 0.01) {
      tiltedSide = true;
      break;
    }
  }
  assert.ok(tiltedSide, 'a tilted cylinder must produce side normals with a Y component');
});

// Bootstrap: compute hashes the first time, print them so they can be pasted
// into EXPECTED. After that the test asserts they stay stable.
for (const species of SPECIES) {
  test(`golden: ${species} is deterministic at fixed seed+color`, () => {
    const result = generatePolyp({ species, seed: FIXED_SEED, colorKey: FIXED_COLOR });
    const vertexCount = result.mesh.positions.length / 3;
    const triangleCount = result.mesh.indices.length / 3;
    const sha256 = hashMesh(
      result.mesh.positions,
      result.mesh.normals,
      result.mesh.colors,
      result.mesh.indices,
    );

    const expected = EXPECTED[species];
    if (!expected.sha256) {
      // First-run bootstrap: emit the hash and fail loudly so the author pastes it back in.
      console.log(`\n[golden-bootstrap] ${species}:`);
      console.log(`  { vertexCount: ${vertexCount}, triangleCount: ${triangleCount}, sha256: '${sha256}' }`);
      assert.fail(`golden for ${species} not yet recorded — paste the value above into EXPECTED and re-run`);
    }

    assert.equal(vertexCount, expected.vertexCount, `${species} vertex count drift`);
    assert.equal(triangleCount, expected.triangleCount, `${species} triangle count drift`);
    assert.equal(sha256, expected.sha256, `${species} mesh hash drift`);
  });
}
