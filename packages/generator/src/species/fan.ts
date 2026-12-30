import type { RNG } from '../rng.js';
import type { GeneratedPolyp } from '../generate.js';
import { tintColor, type Rgb } from './_common.js';

/**
 * Gorgonian fan: 2D L-system in the XY plane, extruded slightly along Z,
 * tilted and given a gentle curve.
 */
export function generateFan(rng: RNG, baseColor: Rgb): GeneratedPolyp {
  const iterations = rng.int(3, 4);
  const angle = rng.range(20, 32) * (Math.PI / 180);
  const initialLength = rng.range(0.04, 0.06);
  const lengthDecay = rng.range(0.75, 0.85);
  const thickness = rng.range(0.003, 0.006);

  // Rule yields 3 F's per F. 4 iterations → 81 segments.
  let s = 'F';
  for (let i = 0; i < iterations; i++) {
    let n = '';
    for (const c of s) n += c === 'F' ? 'F[+F][-F]' : c;
    s = n;
  }

  type Seg = { x1: number; y1: number; x2: number; y2: number };
  const segs: Seg[] = [];
  const stack: { x: number; y: number; a: number; l: number }[] = [];
  let st = { x: 0, y: 0, a: Math.PI / 2, l: initialLength };
  let maxY = 0, maxX = 0;
  // Track the segment whose endpoint reaches the highest Y. The seg-by-seg
  // bend pass below uses midY/maxY to compute each segment's z offset, so
  // we record both the endpoint x/y AND the midY needed to reconstruct the
  // tip's z value once curveAmp is known.
  let tipSeg: { x: number; y: number; midY: number } = { x: 0, y: 0, midY: 0 };

  for (const c of s) {
    if (c === 'F') {
      const x2 = st.x + Math.cos(st.a) * st.l;
      const y2 = st.y + Math.sin(st.a) * st.l;
      segs.push({ x1: st.x, y1: st.y, x2, y2 });
      if (y2 > maxY) {
        maxY = y2;
        tipSeg = { x: x2, y: y2, midY: (st.y + y2) / 2 };
      }
      st = { ...st, x: x2, y: y2, l: st.l * lengthDecay };
      if (Math.abs(x2) > maxX) maxX = Math.abs(x2);
    } else if (c === '+') st = { ...st, a: st.a + angle };
    else if (c === '-') st = { ...st, a: st.a - angle };
    else if (c === '[') stack.push({ ...st });
    else if (c === ']') {
      const p = stack.pop();
      if (p) st = p;
    }
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  const curveAmp = rng.range(0.01, 0.03);
  for (const seg of segs) {
    const midY = (seg.y1 + seg.y2) / 2;
    const bendZ = Math.sin((midY / (maxY || 1)) * Math.PI) * curveAmp;
    const color = tintColor(rng, baseColor, 0.1);
    addQuad(positions, normals, colors, indices,
      seg.x1, seg.y1, bendZ, seg.x2, seg.y2, bendZ, thickness, color);
  }

  return {
    mesh: {
      positions: new Float32Array(positions),
      normals: new Float32Array(normals),
      colors: new Float32Array(colors),
      indices: new Uint32Array(indices),
    },
    boundingRadius: Math.max(maxX, 0.05),
    approxHeight: Math.max(maxY, 0.05),
    // Fan tip lives on the actual tallest segment endpoint, including the
    // bend offset that the seg-by-seg pass applies. The fan's branches
    // rotate by `angle` each split, so the tallest leaf almost never sits
    // on the vertical centerline; hardcoding (0, maxY, 0) would float the
    // hotspot between blades.
    tips: [{
      position: [
        tipSeg.x,
        Math.max(tipSeg.y, 0.05),
        Math.sin((tipSeg.midY / (maxY || 1)) * Math.PI) * curveAmp,
      ] as const,
      normal: [0, 1, 0] as const,
    }],
  };
}

function addQuad(
  positions: number[], normals: number[], colors: number[], indices: number[],
  x1: number, y1: number, z1: number,
  x2: number, y2: number, z2: number,
  thickness: number,
  color: Rgb,
): void {
  const t = thickness;
  // Each segment is a ribbon spanning the segment direction and Z, so its
  // surface normal lies in the XY plane, perpendicular to the segment.
  const len = Math.hypot(x2 - x1, y2 - y1) || 1;
  const nx = (y2 - y1) / len;
  const ny = -(x2 - x1) / len;
  const verts: [number, number, number][] = [
    [x1, y1, z1 - t], [x2, y2, z2 - t],
    [x2, y2, z2 + t], [x1, y1, z1 + t],
  ];

  // Front face: original winding.
  const front = positions.length / 3;
  for (const v of verts) {
    positions.push(v[0], v[1], v[2]);
    normals.push(nx, ny, 0);
    colors.push(color[0], color[1], color[2]);
  }
  indices.push(front, front + 1, front + 2, front, front + 2, front + 3);

  // Back face: reversed winding on its OWN vertices with the opposite normal.
  // Sharing one 4-vertex set would light the back as if it faced the front.
  const backWind = positions.length / 3;
  for (const v of verts) {
    positions.push(v[0], v[1], v[2]);
    normals.push(-nx, -ny, 0);
    colors.push(color[0], color[1], color[2]);
  }
  indices.push(backWind, backWind + 2, backWind + 1, backWind, backWind + 3, backWind + 2);
}
