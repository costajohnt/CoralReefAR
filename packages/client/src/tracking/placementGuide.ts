import { DoubleSide, Mesh, MeshBasicMaterial, RingGeometry, type Object3D } from 'three';
import { disposeTree } from '../scene/dispose.js';
import { applyAnchorPose } from './anchor.js';
import type { WebXRHitTestProvider } from './webxrHitTest.js';

/**
 * Drives what the visitor sees around WebXR placement (#116): a reticle on the
 * detected surface and matching status text until the reef is placed, then the
 * reef following its anchor pose every frame.
 */
export function guidePlacement(
  tracker: Pick<WebXRHitTestProvider, 'hasSurface' | 'onAnchorFound' | 'onFrame'>,
  scene: Object3D,
  reefAnchor: Object3D,
  setStatus: (text: string) => void,
): void {
  // Until it is placed, the reef would float where the phone started.
  reefAnchor.visible = false;

  const reticle = new Mesh(
    new RingGeometry(0.12, 0.15, 48).rotateX(-Math.PI / 2),
    new MeshBasicMaterial({ color: 0x2ec4b6, side: DoubleSide }),
  );
  reticle.name = 'placement-reticle';
  scene.add(reticle);

  let placed = false;
  tracker.onAnchorFound(() => {
    placed = true;
    reticle.removeFromParent();
    disposeTree(reticle);
  });

  const showSurface = (found: boolean): void => {
    reticle.visible = found;
    setStatus(found
      ? 'Tap to place the reef on the ring.'
      : 'Looking for a surface. Move your phone slowly over the floor.');
  };
  showSurface(false);

  tracker.onFrame((pose) => {
    if (placed) {
      applyAnchorPose(reefAnchor, pose.elements);
      return;
    }
    if (tracker.hasSurface) applyAnchorPose(reticle, pose.elements);
    // Only on change: the status is an aria-live region.
    if (tracker.hasSurface !== reticle.visible) showSurface(tracker.hasSurface);
  });
}
