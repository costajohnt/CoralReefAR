import type { PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import type { Mat4Like, TrackingProvider } from '@reef/shared';

/** Move the camera to the tracked phone, with the lens of the camera feed. */
export function applyCameraPose(
  camera: PerspectiveCamera,
  pose: Mat4Like,
  projection?: ArrayLike<number>,
): void {
  camera.matrix.fromArray(pose.elements);
  camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
  if (projection) {
    camera.projectionMatrix.fromArray(projection);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  }
  // Taps raycast between frames, so do not wait for the next render.
  camera.updateMatrixWorld(true);
}

/**
 * Render through a tracker that owns the frame loop and draws the camera feed
 * on our canvas. Returns false, changing nothing, for trackers that don't: the
 * app then keeps its own loop and a fixed camera.
 */
export function renderWithTracker(
  tracker: TrackingProvider,
  view: { camera: PerspectiveCamera; scene: Scene; renderer: WebGLRenderer },
  frame: (t: number) => void,
): boolean {
  if (!tracker.onRender) return false;
  const { camera, scene, renderer } = view;
  // Fog distances are in metres, but the engine's world units are not.
  scene.fog = null;
  // Clearing colour would wipe the camera feed.
  renderer.autoClear = false;
  tracker.onFrame((pose, _t, projection) => applyCameraPose(camera, pose, projection));
  tracker.onRender((t) => {
    // The engine changed GL state behind three's back to draw the feed.
    renderer.resetState();
    renderer.clearDepth();
    frame(t);
  });
  return true;
}
