import {
  Color, InstancedMesh, Matrix4, Material, Mesh, MeshStandardMaterial, Object3D, SphereGeometry,
} from 'three';
import { SIM_MAX_PER_KIND, type SimDelta } from '@reef/shared';

export const BARNACLES_NAME = 'barnacles';
/** Radius of a barnacle whose `size` is 1. */
export const BARNACLE_RADIUS = 0.005;

/** One tick adds at most one decoration of each kind to a coral. */
const keyOf = (d: SimDelta): string => `${d.kind}:${d.createdAt}`;

/**
 * `deltas` without repeats, oldest first, keeping the newest of each kind up to
 * the cap. The server applies the same cap; this one covers a screen that
 * stays open, and older servers.
 */
export function tidyDecorations(deltas: readonly SimDelta[]): SimDelta[] {
  const seen = new Set<string>();
  const count: Partial<Record<SimDelta['kind'], number>> = {};
  const kept: SimDelta[] = [];
  for (const d of [...deltas].sort((a, b) => a.createdAt - b.createdAt).reverse()) {
    const n = count[d.kind] ?? 0;
    if (seen.has(keyOf(d)) || n >= SIM_MAX_PER_KIND[d.kind]) continue;
    seen.add(keyOf(d));
    count[d.kind] = n + 1;
    kept.push(d);
  }
  return kept.reverse();
}

/**
 * Make a polyp show exactly these decorations, whatever it showed before:
 * - barnacle: small white bump stuck to the surface
 * - algae: darken + greenify the polyp's base color
 * - weather: reduce material saturation
 *
 * The polyp arg is assumed to BE the textured Mesh — reef.ts creates polyps
 * via polypMesh(), which returns a Mesh directly.
 */
export function decorate(polyp: Object3D, deltas: readonly SimDelta[]): void {
  tint(polyp, deltas);
  growBarnacles(polyp, deltas.filter((d) => d.kind === 'barnacle'));
}

function tint(polyp: Object3D, deltas: readonly SimDelta[]): void {
  const mat = getMaterial(polyp);
  if (!mat) return;
  const base = (polyp.userData.baseColor ??= mat.color.clone()) as Color;
  mat.color.copy(base);
  for (const { kind } of deltas) {
    if (kind === 'algae') mat.color.lerp(new Color(0x4a6b2f), 0.15);
    else if (kind === 'weather') {
      const hsl = { h: 0, s: 0, l: 0 };
      mat.color.getHSL(hsl);
      mat.color.setHSL(hsl.h, hsl.s * 0.8, hsl.l);
    }
  }
}

function getMaterial(obj: Object3D): MeshStandardMaterial | undefined {
  const mesh = obj as Mesh;
  if (!mesh.isMesh) return undefined;
  const m: Material | Material[] = mesh.material;
  const single = Array.isArray(m) ? m[0] : m;
  return single instanceof MeshStandardMaterial ? single : undefined;
}

/** All of a coral's barnacles are one instanced mesh, so one draw call. */
function growBarnacles(polyp: Object3D, deltas: readonly SimDelta[]): void {
  const old = polyp.getObjectByName(BARNACLES_NAME) as InstancedMesh | undefined;
  if (old) {
    old.removeFromParent();
    old.geometry.dispose();
    (old.material as Material).dispose();
    old.dispose();
  }
  if (deltas.length === 0) return;
  const mesh = new InstancedMesh(
    new SphereGeometry(BARNACLE_RADIUS, 6, 4),
    new MeshStandardMaterial({ color: 0xefeadd, roughness: 0.9 }),
    deltas.length,
  );
  mesh.name = BARNACLES_NAME;
  deltas.forEach(({ params }, i) => {
    const size = num(params.size, 0.5);
    const v = num(params.v, 0.5);
    const theta = num(params.u, 0) * Math.PI * 2;
    const r = 0.02 + v * 0.04;
    mesh.setMatrixAt(i, new Matrix4()
      .makeScale(size, size, size)
      .setPosition(Math.cos(theta) * r, v * 0.04, Math.sin(theta) * r));
  });
  polyp.add(mesh);
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
