import { describe, expect, test, vi } from 'vitest';
import { Group, Matrix4, Scene } from 'three';
import type { AnchorFoundHandler, FrameHandler } from '@reef/shared';
import { guidePlacement } from './placementGuide.js';

function setup() {
  let onFound: AnchorFoundHandler = () => undefined;
  let onFrame: FrameHandler = () => undefined;
  const tracker = {
    hasSurface: false,
    onAnchorFound: (cb: AnchorFoundHandler) => { onFound = cb; },
    onFrame: (cb: FrameHandler) => { onFrame = cb; },
  };
  const scene = new Scene();
  const reef = new Group();
  const setStatus = vi.fn();
  guidePlacement(tracker, scene, reef, setStatus);
  return {
    scene, reef, setStatus,
    reticle: () => scene.getObjectByName('placement-reticle'),
    frame: (hasSurface: boolean, x = 0) => {
      tracker.hasSurface = hasSurface;
      onFrame(new Matrix4().makeTranslation(x, -1.4, -2), 0);
    },
    place: () => onFound({ id: 'floor', pose: new Matrix4() }),
  };
}

describe('guidePlacement', () => {
  test('starts with no reticle, no reef, and a status asking for a surface', () => {
    const g = setup();
    expect(g.reticle()!.visible).toBe(false);
    expect(g.reef.visible).toBe(false);
    expect(g.setStatus).toHaveBeenLastCalledWith(expect.stringMatching(/looking for a surface/i));
  });

  test('the reticle sits on the surface and hides when it is lost', () => {
    const g = setup();
    g.frame(true, 0.5);
    expect(g.reticle()!.visible).toBe(true);
    expect(g.reticle()!.position.toArray()).toEqual([0.5, -1.4, -2]);
    expect(g.setStatus).toHaveBeenLastCalledWith(expect.stringMatching(/tap to place/i));
    g.frame(false);
    expect(g.reticle()!.visible).toBe(false);
    expect(g.setStatus).toHaveBeenLastCalledWith(expect.stringMatching(/looking for a surface/i));
  });

  test('the status is announced on change only, not every frame', () => {
    const g = setup();
    g.setStatus.mockClear();
    for (let i = 0; i < 5; i++) g.frame(true);
    expect(g.setStatus).toHaveBeenCalledTimes(1);
  });

  test('after placement the reticle is gone and the reef follows the pose', () => {
    const g = setup();
    g.frame(true);
    g.place();
    g.setStatus.mockClear();
    g.frame(true, 0.2);
    expect(g.reticle()).toBeUndefined();
    expect(g.reef.position.toArray()).toEqual([0.2, -1.4, -2]);
    expect(g.setStatus).not.toHaveBeenCalled();
  });
});
