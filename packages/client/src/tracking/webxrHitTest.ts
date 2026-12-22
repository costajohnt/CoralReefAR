import { Matrix4 } from 'three';
import type {
  AnchorFoundHandler, AnchorLostHandler, FrameHandler,
  TrackingInitOptions, TrackingProvider,
} from '@reef/shared';

/** About 37 degrees of tilt: tolerates noisy floors, refuses walls. */
const MIN_SURFACE_UP = 0.8;

/**
 * Markerless phone AR (#116): a WebXR `immersive-ar` session with hit-test.
 * The hit-test source follows the centre of the view (placementGuide.ts draws
 * the reticle there), and the first screen tap that lands while a surface is
 * found places the reef. Opt-in via `?tracker=webxr`; iOS Safari has no
 * `navigator.xr` and falls back to the marker path.
 *
 * Once placed, the pose follows an XRAnchor so the device can correct drift.
 * Without anchor support the reef stays at the hit pose from the tap.
 */
export async function isWebXRHitTestSupported(xr: XRSystem | undefined): Promise<boolean> {
  if (!xr) return false;
  return xr.isSessionSupported('immersive-ar').catch(() => false);
}

/**
 * Request the session and return an initialised provider, or null when the
 * device cannot run it (no WebXR, no immersive-ar, or hit-test refused). Must
 * run close to the user's tap: requestSession needs transient activation.
 */
export async function startWebXRTracker(
  xr: XRSystem | undefined,
  overlayRoot: Element | null,
): Promise<WebXRHitTestProvider | null> {
  if (!xr || !(await isWebXRHitTestSupported(xr))) return null;
  const provider = new WebXRHitTestProvider(xr, overlayRoot);
  try {
    await provider.init();
    return provider;
  } catch (e) {
    console.warn('WebXR hit-test session unavailable; using the marker path', e);
    await provider.destroy();
    return null;
  }
}

export class WebXRHitTestProvider implements TrackingProvider {
  readonly name = 'webxr' as const;
  private _session: XRSession | null = null;
  private localSpace: XRReferenceSpace | null = null;
  private hitTestSource: XRHitTestSource | null = null;
  // Surface under the reticle until placement, then the placed reef's pose.
  private latestPose: Matrix4 | null = null;
  private anchor: XRAnchor | null = null;
  private placeRequested = false;
  private placed = false;
  private anchorFound: AnchorFoundHandler[] = [];
  private anchorLost: AnchorLostHandler[] = [];
  private frameCbs: FrameHandler[] = [];

  constructor(private readonly xr: XRSystem, private readonly overlayRoot: Element | null) {}

  get session(): XRSession | null { return this._session; }
  /** Before placement: true when the last frame's hit test found a surface. */
  get hasSurface(): boolean { return this.latestPose !== null; }

  async init(_opts?: TrackingInitOptions): Promise<void> {
    const session = await this.xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test'],
      optionalFeatures: ['anchors', 'dom-overlay'],
      ...(this.overlayRoot ? { domOverlay: { root: this.overlayRoot } } : {}),
    });
    this._session = session;
    session.addEventListener('end', () => this.handleEnd());
    // A screen tap arrives as a transient input source's `select`.
    session.addEventListener('select', () => {
      if (!this.placed) this.placeRequested = true;
    });
    // Without this, a tap on an overlay button is also an XR `select`.
    this.overlayRoot?.addEventListener('beforexrselect', (e) => {
      if ((e.target as Element).closest('button, a, input, select')) e.preventDefault();
    });
    this.localSpace = await session.requestReferenceSpace('local');
    const viewer = await session.requestReferenceSpace('viewer');
    this.hitTestSource = (await session.requestHitTestSource?.({ space: viewer })) ?? null;
    if (!this.hitTestSource) throw new Error('hit-test source unavailable');
  }

  onAnchorFound(cb: AnchorFoundHandler): void { this.anchorFound.push(cb); }
  onAnchorLost(cb: AnchorLostHandler): void { this.anchorLost.push(cb); }
  onFrame(cb: FrameHandler): void { this.frameCbs.push(cb); }

  async start(): Promise<void> {
    const session = this._session;
    if (!session) throw new Error('not initialized');
    const loop: XRFrameRequestCallback = (t, frame) => {
      if (this._session !== session) return;
      this.onXRFrame(frame);
      for (const cb of this.frameCbs) cb(this.latestPose ?? new Matrix4(), t);
      session.requestAnimationFrame(loop);
    };
    session.requestAnimationFrame(loop);
  }

  private onXRFrame(frame: XRFrame): void {
    if (!this.localSpace) return;
    if (this.placed) {
      // A null pose means tracking is lost: hold the last good one.
      const pose = this.anchor && frame.getPose(this.anchor.anchorSpace, this.localSpace);
      if (pose) this.latestPose = new Matrix4().fromArray(pose.transform.matrix);
      return;
    }
    if (!this.hitTestSource) return;
    const hit = frame.getHitTestResults(this.hitTestSource)[0];
    const pose = hit?.getPose(this.localSpace) ?? undefined;
    // matrix[5] is how far the surface normal (the pose's +Y) points up: skip
    // walls and ceilings, or the reef would grow sideways.
    const level = pose !== undefined && pose.transform.matrix[5]! > MIN_SURFACE_UP;
    this.latestPose = level ? new Matrix4().fromArray(pose.transform.matrix) : null;
    if (!this.placeRequested) return;
    this.placeRequested = false;
    if (!hit || !this.latestPose) return;
    this.placed = true;
    this.hitTestSource.cancel();
    this.hitTestSource = null;
    void this.trackAnchor(hit);
    for (const cb of this.anchorFound) cb({ id: 'floor', pose: this.latestPose });
  }

  /** Runs inside the hit's frame: createAnchor rejects once that frame is over. */
  private async trackAnchor(hit: XRHitTestResult): Promise<void> {
    try {
      const anchor = await hit.createAnchor?.();
      // The session can end while the anchor is being created.
      if (anchor && this._session) this.anchor = anchor;
    } catch (e) {
      console.warn('XRAnchor unavailable; the reef keeps its tap-time pose', e);
    }
  }

  private handleEnd(): void {
    if (!this._session) return;
    this._session = null;
    this.hitTestSource = null;
    this.anchor = null;
    for (const cb of this.anchorLost) cb('floor');
  }

  async stop(): Promise<void> {
    await this._session?.end().catch(() => undefined);
  }

  async destroy(): Promise<void> {
    this.hitTestSource?.cancel();
    await this.stop();
    this.anchorFound = [];
    this.anchorLost = [];
    this.frameCbs = [];
  }
}
