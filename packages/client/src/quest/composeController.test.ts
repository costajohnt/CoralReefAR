import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Euler, Group, Quaternion, Vector3 } from 'three';
import type { PublicPolyp } from '@reef/shared';
import { RateLimitError, submitPolyp } from '../net/api.js';
import { ComposeController, shortestAngleDelta, submitErrorText, type ComposeTarget } from './composeController.js';

vi.mock('../net/api.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../net/api.js')>(),
  submitPolyp: vi.fn(),
}));

const deg = (d: number): number => (d * Math.PI) / 180;
const saved: PublicPolyp = {
  id: 7, species: 'fan', seed: 1, colorKey: 'coral-pink',
  position: [0, 0, 0], orientation: [0, 0, 0, 1], scale: 1, createdAt: 0,
};

let object3d: Group;
let addPolyp: ReturnType<typeof vi.fn<(p: PublicPolyp) => void>>;
let target: ComposeTarget;
let composer: ComposeController;

beforeEach(() => {
  object3d = new Group();
  object3d.position.set(1, 0, 0);
  object3d.updateMatrixWorld(true);
  addPolyp = vi.fn<(p: PublicPolyp) => void>();
  target = { object3d, live: { addPolyp } };
  composer = new ComposeController();
  vi.mocked(submitPolyp).mockReset().mockResolvedValue(saved);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('ComposeController', () => {
  it('refuses a spot more than 1 m from the reef, without a preview', () => {
    expect(composer.begin(target, new Vector3(2.5, 0, 0), 0)).toMatch(/closer to the reef center/);
    expect(composer.active).toBe(false);
    expect(object3d.children).toHaveLength(0);
  });

  it('plants what the preview showed, turned by the twist, and shows it at once', async () => {
    composer.species = 'fan';
    expect(composer.begin(target, new Vector3(1.3, 0.2, -0.1), deg(170))).toBeNull();
    composer.twist(deg(-170)); // 20° onwards, across the ±180° seam
    expect(object3d.children[0]!.rotation.y).toBeCloseTo(deg(20));

    expect(await composer.commit()).toBeNull();
    const sent = vi.mocked(submitPolyp).mock.calls[0]![0];
    expect(sent.species).toBe('fan');
    expect(sent.position).toEqual([expect.closeTo(0.3), expect.closeTo(0.2), expect.closeTo(-0.1)]);
    const yaw = new Euler().setFromQuaternion(new Quaternion(...sent.orientation), 'YXZ').y;
    expect(yaw).toBeCloseTo(deg(20));
    expect(addPolyp).toHaveBeenCalledWith(saved);
    expect(object3d.children).toHaveLength(0);
  });

  it('cancel removes the preview, and a later commit sends nothing', async () => {
    composer.begin(target, new Vector3(1, 0, 0), 0);
    composer.cancel();
    composer.cancel();
    expect(object3d.children).toHaveLength(0);
    expect(await composer.commit()).toBeNull();
    expect(submitPolyp).not.toHaveBeenCalled();
  });

  it('a failed plant resolves to a message', async () => {
    vi.mocked(submitPolyp).mockRejectedValue(new RateLimitError(5_000));
    composer.begin(target, new Vector3(1, 0, 0), 0);
    expect(await composer.commit()).toBe('Slow down. Wait 5s.');
    expect(addPolyp).not.toHaveBeenCalled();
  });
});

describe('submitErrorText', () => {
  it('explains a 400 as a spot that is too far away', () => {
    expect(submitErrorText(new Error('submitPolyp 400'))).toMatch(/closer to the reef center/);
  });
  it('logs anything unexpected', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(submitErrorText(new Error('submitPolyp 500'))).toMatch(/Try again/);
    expect(warn).toHaveBeenCalled();
  });
});

describe('shortestAngleDelta', () => {
  it.each([[0.5, 0.2, 0.3], [0.2, 0.5, -0.3], [deg(170), deg(-170), deg(-20)], [deg(-170), deg(170), deg(20)]])(
    'from %f back to %f is %f', (current, initial, delta) => {
      expect(shortestAngleDelta(current, initial)).toBeCloseTo(delta, 6);
    });
});
