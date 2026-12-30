import { Euler, Quaternion, type Mesh, type MeshStandardMaterial, type Object3D, type Vector3 } from 'three';
import type { PublicPolyp, Species } from '@reef/shared';
import { generatePolyp } from '@reef/generator';
import { RateLimitError, submitPolyp } from '../net/api.js';
import { RoomError } from '../net/room.js';
import { disposeTree } from '../scene/dispose.js';
import { polypMesh } from '../scene/meshAdapter.js';

/** The part of a PlacedReef that planting needs. */
export interface ComposeTarget {
  readonly object3d: Object3D;
  readonly live: { addPolyp(polyp: PublicPolyp): void };
}

interface Compose {
  target: ComposeTarget;
  species: Species;
  colorKey: string;
  seed: number;
  /** Wrist yaw at pinch start; the coral turns by the change since then. */
  initialYaw: number;
  preview: Mesh;
  yaw: number;
}

// The server's PolypInputSchema accepts ±1 m around the anchor.
const MAX_REEF_LOCAL_COORD = 1;
const TOO_FAR = 'Pinch closer to the reef center to plant a polyp.';

/** Planting on Quest: pinch to begin, twist to turn the preview, let go to plant. */
export class ComposeController {
  species: Species = 'branching';
  colorKey = 'coral-pink';
  private current: Compose | null = null;

  get active(): boolean { return this.current !== null; }

  /** Start a preview at world position `at`. Returns why not, if it can't. */
  begin(target: ComposeTarget, at: Vector3, initialYaw: number): string | null {
    // Refuse here rather than show a preview that the server will reject.
    const local = target.object3d.worldToLocal(at.clone());
    if (Math.max(Math.abs(local.x), Math.abs(local.y), Math.abs(local.z)) > MAX_REEF_LOCAL_COORD) return TOO_FAR;

    const { species, colorKey } = this;
    const seed = Math.floor(Math.random() * 0xffffffff);
    const preview = polypMesh(generatePolyp({ species, seed, colorKey }).mesh);
    // Dimmed, to tell a preview from a planted coral.
    const material = preview.material as MeshStandardMaterial;
    material.opacity = 0.55;
    material.emissiveIntensity = 0.5;
    preview.position.copy(local);
    target.object3d.add(preview);
    this.current = { target, species, colorKey, seed, initialYaw, preview, yaw: 0 };
    return null;
  }

  /** Turn the preview with the wrist. */
  twist(wristYaw: number): void {
    if (!this.current) return;
    this.current.yaw = shortestAngleDelta(wristYaw, this.current.initialYaw);
    this.current.preview.rotation.y = this.current.yaw;
  }

  /** Drop the preview without planting. Safe to call at any time. */
  cancel(): void {
    if (!this.current) return;
    this.current.preview.removeFromParent();
    disposeTree(this.current.preview);
    this.current = null;
  }

  /** Plant the coral. Resolves to a message for the visitor if that failed. */
  async commit(): Promise<string | null> {
    const c = this.current;
    if (!c) return null;
    const { x, y, z } = c.preview.position;
    this.cancel();
    const q = new Quaternion().setFromEuler(new Euler(0, c.yaw, 0, 'YXZ'));
    try {
      const saved = await submitPolyp({
        species: c.species,
        seed: c.seed,
        colorKey: c.colorKey,
        position: [x, y, z],
        orientation: [q.x, q.y, q.z, q.w],
        scale: 1,
        surface: 'quest',
      });
      c.target.live.addPolyp(saved);
      return null;
    } catch (err) {
      return submitErrorText(err);
    }
  }
}

export function submitErrorText(err: unknown): string {
  if (err instanceof RateLimitError) return `Slow down. Wait ${Math.ceil(err.retryAfterMs / 1000)}s.`;
  if (err instanceof RoomError) return err.message;
  // Most often a position outside the ±1 m the server accepts.
  if (err instanceof Error && err.message.includes('400')) return TOO_FAR;
  console.warn('submitPolyp failed', err);
  return 'Could not plant polyp. Try again.';
}

/** (current - initial) wrapped to (-π, π], so the coral never spins the long way round. */
export function shortestAngleDelta(current: number, initial: number): number {
  let d = current - initial;
  if (d > Math.PI) d -= 2 * Math.PI;
  else if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}
