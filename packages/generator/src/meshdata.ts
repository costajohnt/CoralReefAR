/**
 * Framework-agnostic mesh data. The generator emits this; the client adapts
 * it into a Three.js BufferGeometry. Keeps the generator importable from the
 * server (where Three isn't available) for seed-reef baking.
 */
export interface MeshData {
  positions: Float32Array;   // xyz triplets
  normals: Float32Array;     // xyz triplets
  colors: Float32Array;      // rgb triplets
  indices: Uint32Array;
}
