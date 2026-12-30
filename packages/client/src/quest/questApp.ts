import {
  Scene,
  WebGLRenderer,
  PerspectiveCamera,
  Vector3,
  Quaternion,
  Euler,
  type Object3D,
} from 'three';
import { installLights } from '../scene/lighting.js';
import { PlacementMode } from './anchor/placementMode.js';
import { ReefAnchor } from './anchor/reefAnchor.js';
import {
  persistFlagEnabled,
  loadAnchorHandle,
  saveAnchorHandle,
  clearAnchorHandle,
  type PersistentAnchorAPI,
  type PersistentAnchorSession,
} from './anchor/anchorPersistence.js';
import { WristPalette } from './ui/wristPalette.js';
import { InstructionOverlay } from './ui/instructionOverlay.js';
import { isPinching, pickPokedButton, pickHotspot } from './hand/handInteraction.js';
import { ComposeController } from './composeController.js';
import { PlacedReef } from './placedReef.js';
import { presenceFlagEnabled } from './presence/presenceBuffer.js';

export type QuestAppState =
  | 'idle'
  | 'xr-starting'
  | 'placement'
  | 'loading'
  | 'interactive'
  | 'tracking-lost'
  | 'error';

export interface QuestAppUi {
  button: HTMLButtonElement;
  status: HTMLDivElement;
}

/**
 * QuestApp owns the WebXR session lifecycle and a coarse state machine,
 * and connects what hangs off of it: the WebGL renderer, the placed reef
 * (PlacedReef), planting (ComposeController), the wrist palette and the
 * in-headset text.
 *
 * Quest deliberately does NOT implement the `Tracker` interface used by
 * the phone-AR path. WebXR owns the reference space, the render loop, and
 * the per-frame camera, which is a different abstraction than the
 * marker-based pose pipeline `Tracker` was designed for.
 */
export class QuestApp {
  private _state: QuestAppState = 'idle';
  private session: XRSession | null = null;
  private referenceSpace: XRReferenceSpace | null = null;

  private renderer: WebGLRenderer | null = null;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(70, 1, 0.01, 50);

  private readonly placement = new PlacementMode();
  private placed: PlacedReef | null = null;
  private readonly composer = new ComposeController();
  private readonly palette = new WristPalette();
  private readonly overlay = new InstructionOverlay();
  private pendingAnchorPose: { transform: XRRigidTransform } | null = null;
  private rightPinchWas = false;
  /** Set on construction; gates whether to read / write persistent handles. */
  private readonly persist: boolean = persistFlagEnabled();
  /** Set if a saved handle should be restored on the next XRFrame. */
  private pendingRestoreHandle: string | null = null;
  private lastFrameMs = 0;
  /** Last known viewer position (head). Used for palette face-toward-head. */
  private lastHeadPosition: Vector3 | null = null;
  /** Last known viewer forward vector. Used to billboard the overlay. */
  private lastHeadForward: Vector3 | null = null;
  private readonly lastHeadQuaternion = new Quaternion();
  /** Co-presence (#114), only with ?presence=1: others drawn as fish, our head pose sent. */
  private readonly presence: boolean = presenceFlagEnabled();
  // Per-frame scratch reused by the 90 Hz pose updaters so captureHeadPose /
  // updatePalettePose / handleRightHandInteraction / yawFromXrQuaternion don't
  // allocate a fresh Vector3/Quaternion/Euler every frame (#97). Their
  // consumers copy/read these values and never retain them, so reuse is safe.
  private readonly _scratchQuat = new Quaternion();
  private readonly _scratchEuler = new Euler();
  private readonly _scratchWrist = new Vector3();
  private readonly _scratchLook = new Vector3();
  private readonly _scratchThumb = new Vector3();
  private readonly _scratchIndex = new Vector3();
  /** Tracked id for the 3s transient-error fade-out timer. */
  private transientErrorTimer: ReturnType<typeof setTimeout> | null = null;
  /** Resolvers for nextFrame(), run by the next XR frame or the session's end. */
  private frameWaiters: Array<() => void> = [];

  constructor(private readonly ui: QuestAppUi) {
    // On the scene, not the anchor: the light must not turn with the reef, and
    // it stays in place across sessions and reef moves.
    installLights(this.scene);
    this.palette.onShapeSelect((s) => { this.composer.species = s; });
    this.palette.onColorSelect((c) => { this.composer.colorKey = c; });
    this.palette.onMoveReef(() => this.moveReef());
    // Register PlacementMode handlers ONCE here, not per-session, so they
    // don't accumulate across multiple Enter-MR cycles on the same app.
    this.placement.onAnchor((pose) => {
      this.pendingAnchorPose = pose;
      // Still held when the reef finishes loading, this pinch must not plant.
      this.rightPinchWas = true;
      this.setState('loading');
    });
  }

  get state(): QuestAppState {
    return this._state;
  }

  /**
   * True while `session` is the one the user is in. Every async step captures
   * its session and checks this after each await, before touching any state:
   * by then the user may have left, or left and entered again (#225).
   */
  private isCurrent(session: XRSession): boolean {
    return this.session === session;
  }

  /** Resolves after the next XR frame, or when the session ends. */
  private nextFrame(): Promise<void> {
    return new Promise((resolve) => { this.frameWaiters.push(resolve); });
  }

  private releaseFrameWaiters(): void {
    if (this.frameWaiters.length === 0) return;
    const waiters = this.frameWaiters;
    this.frameWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async start(): Promise<void> {
    // A failed start leaves `error` with no session; that may be retried.
    // `error` inside a live session is left by exiting MR.
    const canStart = this._state === 'idle' || (this._state === 'error' && !this.session);
    if (!canStart) return;
    this.setState('xr-starting');
    let session: XRSession | null = null;
    try {
      session = await navigator.xr!.requestSession('immersive-ar', {
        requiredFeatures: ['hand-tracking', 'anchors'],
        optionalFeatures: ['local-floor'],
      });
      const started = session;
      this.session = started;
      // Register 'end' listener BEFORE any later step can throw — if
      // requestReferenceSpace or renderer setup fails, we still want the
      // session's own end signal to drive cleanup if the runtime sends
      // one. The cleanup catch below covers the case where it doesn't, and
      // a late `end` from that session must not tear down the next one.
      started.addEventListener('end', () => {
        if (this.isCurrent(started)) this.handleSessionEnd();
      });
      const referenceSpace = await started.requestReferenceSpace('local-floor').catch(() =>
        started.requestReferenceSpace('local'),
      );
      if (!this.isCurrent(started)) return;
      this.referenceSpace = referenceSpace;

      // happy-dom (test env) has no WebGL2; only set up the renderer when
      // a real graphics context is available. This keeps state-machine
      // unit tests passing without elaborate WebGL mocks.
      if (typeof WebGL2RenderingContext !== 'undefined') {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2', { xrCompatible: true });
        if (gl) {
          // Only attach the canvas to the DOM after WebGL2 succeeded —
          // otherwise we'd leak an invisible canvas on browsers without
          // WebGL2.
          document.body.appendChild(canvas);
          let renderer: WebGLRenderer | null = null;
          try {
            renderer = new WebGLRenderer({ canvas, context: gl });
            renderer.xr.enabled = true;
            await renderer.xr.setSession(started);
            if (!this.isCurrent(started)) {
              renderer.dispose();
              canvas.remove();
              return;
            }
            this.renderer = renderer;
            this.scene.add(this.palette.object3d);
            this.scene.add(this.overlay.object3d);
            renderer.setAnimationLoop((_t, frame) => {
              if (frame) this.onXRFrame(frame);
            });
          } catch (rendErr) {
            // setSession (or dispose-during-creation) can reject. Clean up
            // the renderer + canvas before bubbling out to the outer catch,
            // which will handle the session and state transition.
            if (renderer) renderer.dispose();
            canvas.remove();
            throw rendErr;
          }
        }
      }

      started.addEventListener('selectstart', (ev) => {
        this.handleSelectStart(ev as XRInputSourceEvent);
      });

      // If persistence is enabled and we have a saved handle AND this
      // browser actually implements the restore API, queue the restore
      // for the next frame. Verifying the API is present here (not later
      // in onXRFrame) keeps us from setting a "Restoring..." status that
      // would otherwise stick when there's no way to actually restore.
      if (this.persist) {
        const restoreAPI = (started as XRSession & PersistentAnchorSession)
          .restorePersistentAnchor;
        const saved = loadAnchorHandle();
        if (restoreAPI && saved) this.pendingRestoreHandle = saved;
      }

      this.setState('placement');
      this.ui.status.textContent = this.pendingRestoreHandle
        ? 'Restoring the reef in its last location…'
        : 'Pinch a spot on your floor to plant the reef.';
    } catch (err) {
      // The user left during setup; handleSessionEnd already cleaned up.
      if (session && !this.isCurrent(session)) return;
      // Don't leak a session that was opened but failed during setup. Tear
      // down here, not on its `end` event, which may never come.
      // session.end() is async and might itself reject; ignore that —
      // the user is already in the error state and there's nothing
      // useful to do with another error here.
      if (session) {
        this.handleSessionEnd();
        session.end().catch(() => undefined);
      }
      this.setState('error');
      this.ui.status.textContent = `Failed to enter MR: ${(err as Error).message}`;
    }
  }

  /**
   * Turn an XRAnchor, newly created or restored, into a live reef.
   */
  private async adoptAnchor(anchor: XRAnchor, session: XRSession, isNew: boolean): Promise<void> {
    // The session may have ended while the anchor was in flight. Without this
    // check we'd build a zombie reef + open a WebSocket on a dead session.
    if (!this.isCurrent(session)) {
      anchor.delete();
      return;
    }
    const placed = new PlacedReef(new ReefAnchor(anchor), {
      presence: this.presence,
      nextFrame: () => this.nextFrame(),
    });
    this.placed = placed;
    this.scene.add(placed.object3d);
    if (isNew && this.persist) {
      await this.saveForNextSession(anchor, session);
      if (!this.isCurrent(session)) return;
    }
    try {
      await placed.live.start();
    } catch (loadErr) {
      if (!this.isCurrent(session)) return;
      this.removeReef();
      this.setState('error');
      this.ui.status.textContent = `Could not load reef: ${(loadErr as Error).message}`;
      return;
    }
    // Re-check: handleSessionEnd has already released everything.
    if (!this.isCurrent(session)) return;
    this.setState('interactive');
    this.ui.status.textContent = '';
  }

  /**
   * Ask the anchor for a UUID and save it for the next session. Best-effort:
   * a missing API or failed request is not an error for the user.
   */
  private async saveForNextSession(anchor: XRAnchor, session: XRSession): Promise<void> {
    const persistAPI = anchor as XRAnchor & PersistentAnchorAPI;
    if (!persistAPI.requestPersistentHandle) return;
    try {
      const handle = await persistAPI.requestPersistentHandle();
      if (this.isCurrent(session)) saveAnchorHandle(handle);
    } catch (persistErr) {
      // Persistence is opt-in convenience, so failure here
      // doesn't break the in-session reef; surface it via
      // console so remote-debug devs can diagnose a "never
      // restores on next session" report.
      console.warn('requestPersistentHandle failed', persistErr);
    }
  }

  /**
   * Restore failed: the handle is stale (room rearranged, anchor expired).
   * Drop it and fall back to manual placement.
   */
  private async handleRestoreFailure(session: XRSession): Promise<void> {
    // Ending a session also rejects the restore, before the `end` event fires,
    // and then the handle is still good. Only a live session gets another frame.
    await this.nextFrame();
    if (!this.isCurrent(session)) return;
    clearAnchorHandle();
    this.setState('placement');
    this.ui.status.textContent = 'Could not restore reef — pinch a new spot.';
  }

  /**
   * Release the reef and everything placed on it. The only way a reef goes
   * away: moving it, a failed load and the end of the session all come here.
   */
  private removeReef(): void {
    // First, because its preview hangs from the reef.
    this.discardCompose();
    this.placed?.dispose();
    this.placed = null;
    this.pendingAnchorPose = null;
  }

  private handleSelectStart(ev: XRInputSourceEvent): void {
    if (this._state !== 'placement') return;
    if (!this.referenceSpace) return;
    const pose = ev.frame.getPose(ev.inputSource.targetRaySpace, this.referenceSpace);
    if (!pose) return;
    this.placement.handleSelectStart(ev.inputSource, pose);
  }

  private onXRFrame(frame: XRFrame): void {
    if (!this.renderer || !this.referenceSpace) return;
    const session = this.session;
    this.releaseFrameWaiters();
    // predictedDisplayTime is the WebXR canonical clock; not every browser has it.
    const now = (frame as XRFrame & { predictedDisplayTime?: number }).predictedDisplayTime ?? performance.now();
    this.placed?.live.update(now, Math.min(0.1, Math.max(0, (now - this.lastFrameMs) / 1000)));
    this.lastFrameMs = now;

    // Persistent-anchor restore path: this fires on the first XRFrame
    // after start() if persist=1 and a saved handle exists. Restoring is
    // an async API; on success we skip placement entirely and go
    // straight to loading. On failure we drop the saved handle and let
    // the user re-pinch.
    if (this.pendingRestoreHandle && !this.placed && this._state === 'placement') {
      const handle = this.pendingRestoreHandle;
      this.pendingRestoreHandle = null;
      const restore = (session as XRSession & PersistentAnchorSession | null)
        ?.restorePersistentAnchor;
      if (restore && session) {
        this.setState('loading');
        void restore.call(session, handle).then(
          (anchor) => this.adoptAnchor(anchor, session, false),
          () => this.handleRestoreFailure(session),
        );
      }
    }

    // Promote pending pose into an XRAnchor on the first frame after
    // placement. Anchors can only be created inside an XRFrame.
    if (this.pendingAnchorPose && !this.placed && session) {
      const pose = this.pendingAnchorPose;
      this.pendingAnchorPose = null;
      const createAnchor = (frame as XRFrame & {
        createAnchor?: (pose: XRRigidTransform, space: XRSpace) => Promise<XRAnchor>;
      }).createAnchor;
      if (createAnchor) {
        void createAnchor.call(frame, pose.transform, this.referenceSpace)
          .then((anchor) => this.adoptAnchor(anchor, session, true))
          .catch((err: unknown) => {
            if (!this.isCurrent(session)) return;
            this.setState('error');
            this.ui.status.textContent = `Anchor failed: ${(err as Error).message}`;
          });
      }
    }

    if (this.placed) {
      const tracked = this.placed.track(frame, this.referenceSpace);
      // Route through the guarded transitions so entering tracking-lost always
      // discards any in-flight compose (see trackingLost).
      if (!tracked) this.trackingLost();
      else this.trackingRestored();
    }

    const hasViewerPose = this.captureHeadPose(frame);
    this.updatePresence(hasViewerPose);
    this.updatePalettePose(frame);
    this.updateOverlayPose();
    this.handleRightHandInteraction(frame);
    this.renderer.render(this.scene, this.camera);
  }

  private captureHeadPose(frame: XRFrame): boolean {
    if (!this.referenceSpace) return false;
    const viewerPose = frame.getViewerPose(this.referenceSpace);
    if (!viewerPose) return false;
    const t = viewerPose.transform;
    if (!this.lastHeadPosition) this.lastHeadPosition = new Vector3();
    this.lastHeadPosition.set(t.position.x, t.position.y, t.position.z);
    // Forward in WebXR's viewer space is local -Z. Rotate that by the viewer
    // orientation to get the world-space gaze direction. Written in place
    // (lastHeadForward + scratch quat) to avoid per-frame allocation.
    const q = t.orientation;
    this.lastHeadQuaternion.set(q.x, q.y, q.z, q.w);
    if (!this.lastHeadForward) this.lastHeadForward = new Vector3();
    this.lastHeadForward
      .set(0, 0, -1)
      .applyQuaternion(this._scratchQuat.set(q.x, q.y, q.z, q.w));
    return true;
  }

  private updatePresence(hasViewerPose: boolean): void {
    const now = performance.now();
    this.placed?.visitors?.update(now);
    // A cached pose can still place the UI, but mustn't refresh the server TTL.
    if (!hasViewerPose || !this.lastHeadPosition || this._state !== 'interactive') return;
    this.placed?.presence?.send(now, this.placed.object3d, this.lastHeadPosition, this.lastHeadQuaternion);
  }

  private updateOverlayPose(): void {
    if (!this.overlay.visible || !this.lastHeadPosition || !this.lastHeadForward) return;
    this.overlay.updatePose(this.lastHeadPosition, this.lastHeadForward);
  }

  private updatePalettePose(frame: XRFrame): void {
    if (!this.session || !this.referenceSpace) return;
    for (const source of this.session.inputSources) {
      if (source.handedness !== 'left') continue;
      if (!source.hand) continue;
      const wristJoint = source.hand.get('wrist');
      if (!wristJoint) continue;
      const pose = frame.getJointPose?.(wristJoint, this.referenceSpace);
      if (!pose) continue;
      const p = pose.transform.position;
      // Offset 4 cm above the wrist so the palette floats over the back of
      // the user's hand rather than clipping into it. The face-toward target
      // is the user's head, so the palette is always readable.
      const wristPos = this._scratchWrist.set(p.x, p.y + 0.04, p.z);
      const lookTarget = this.lastHeadPosition ?? this._scratchLook.set(p.x, p.y + 1, p.z);
      this.palette.updatePose(wristPos, lookTarget);
      return;
    }
  }

  private handleRightHandInteraction(frame: XRFrame): void {
    // Process right-hand input in tracking-lost too, but only far enough to
    // reach the wrist palette — the Move-reef button is the primary recovery
    // action when the anchor can't be re-acquired, and gating it behind
    // `interactive` left ending the session as the only escape (#98).
    // Placement stays blocked in tracking-lost (handlePinchStart enforces
    // that) because the anchor pose is stale.
    if (this._state !== 'interactive' && this._state !== 'tracking-lost') return;
    if (!this.session || !this.referenceSpace) return;
    let sawTrackedRightHand = false;
    for (const source of this.session.inputSources) {
      if (source.handedness !== 'right' || !source.hand) continue;
      const thumb = source.hand.get('thumb-tip');
      const index = source.hand.get('index-finger-tip');
      const wrist = source.hand.get('wrist');
      if (!thumb || !index || !wrist) continue;
      const thumbPose = frame.getJointPose?.(thumb, this.referenceSpace);
      const indexPose = frame.getJointPose?.(index, this.referenceSpace);
      const wristPose = frame.getJointPose?.(wrist, this.referenceSpace);
      if (!thumbPose || !indexPose || !wristPose) continue;
      sawTrackedRightHand = true;
      const thumbP = thumbPose.transform.position;
      const indexP = indexPose.transform.position;
      const thumbVec = this._scratchThumb.set(thumbP.x, thumbP.y, thumbP.z);
      const indexVec = this._scratchIndex.set(indexP.x, indexP.y, indexP.z);
      const wristYaw = this.yawFromXrQuaternion(wristPose.transform.orientation);
      const pinching = isPinching(thumbVec, indexVec, this.rightPinchWas);
      const isPinchStart = pinching && !this.rightPinchWas;
      const isPinchEnd = !pinching && this.rightPinchWas;
      this.rightPinchWas = pinching;

      if (isPinchStart) {
        this.handlePinchStart(thumbVec, indexVec, wristYaw);
      } else if (pinching) {
        this.composer.twist(wristYaw);
      } else if (isPinchEnd) {
        this.commitCompose();
      }
      return;
    }
    // Right hand isn't tracked this frame. Cancel any in-progress
    // gesture state so the next reappearance doesn't fire a phantom
    // pinch-end commit.
    if (!sawTrackedRightHand) this.cancelGestureOnHandLoss();
  }

  /**
   * Reset right-hand gesture state when tracking drops mid-interaction.
   * Committing a polyp the user can no longer see is worse than making
   * them retry the placement; we discard the compose preview and clear
   * the "was pinching" flag so the next frame with an un-pinched hand
   * doesn't read as a pinch-end transition.
   *
   * Exposed (not private) so the unit test can drive it directly —
   * the full render-loop path requires a WebGL2 context that happy-dom
   * doesn't provide.
   */
  cancelGestureOnHandLoss(): void {
    this.discardCompose();
  }

  private discardCompose(): void {
    this.composer.cancel();
    this.rightPinchWas = false;
  }

  /**
   * Handle a right-hand pinch-start. Exposed (not private) so the unit test
   * can drive the palette-poke + placement branches directly — the render-loop
   * path needs a WebGL2 context happy-dom doesn't provide.
   */
  handlePinchStart(thumb: Vector3, index: Vector3, wristYaw: number): void {
    const placed = this.placed;
    if (!placed) return;
    if (this.composer.active) return; // already composing — ignore extra starts
    // Direct-touch poke check: did the user's index fingertip land on a
    // palette button? Distance-based (not raycast) because poke is a
    // touch gesture, not a far-pointer interaction. Allowed in tracking-lost
    // so the Move-reef recovery button stays reachable (#98).
    const paletteButtons: Object3D[] = this.palette.object3d.children;
    const poked = pickPokedButton(index, paletteButtons);
    if (poked) {
      this.palette.poke(poked);
      return;
    }
    // Past the palette, everything places a polyp against the anchor, which is
    // only valid while tracking is live. In tracking-lost a pinch can reach the
    // palette (above) but must not start a compose against a stale pose.
    if (this._state !== 'interactive') return;
    // Tip-node hotspot: ray from thumb toward index hits one of the
    // visible glowing tips? Start the compose anchored at the tip's
    // world transform instead of free-space.
    const rayDir = new Vector3().subVectors(index, thumb);
    const hit = pickHotspot(thumb, rayDir, placed.hotspots.hotspots());
    const tip = hit && placed.hotspots.hotspotTransform(hit.hotspotId);
    const problem = this.composer.begin(placed, tip ? tip.worldPosition : index, wristYaw);
    if (problem) this.showTransientError(problem);
  }

  private commitCompose(): void {
    const session = this.session;
    void this.composer.commit().then((problem) => {
      if (problem && this.session === session) this.showTransientError(problem);
    });
  }

  /**
   * Show a 3-second transient error in both the 2D status div and the
   * in-XR overlay. Cancels any previous transient-error timer so
   * overlapping errors don't stack and clear each other prematurely.
   */
  private showTransientError(msg: string): void {
    this.ui.status.textContent = msg;
    this.overlay.setText(msg);
    this.overlay.show();
    if (this.transientErrorTimer !== null) {
      clearTimeout(this.transientErrorTimer);
    }
    this.transientErrorTimer = setTimeout(() => this.clearTransientError(), 3000);
  }

  private clearTransientError(): void {
    this.transientErrorTimer = null;
    this.ui.status.textContent = '';
    // Restore the overlay text to whatever the current state expects.
    this.syncOverlayToState();
  }

  private yawFromXrQuaternion(orientation: DOMPointReadOnly): number {
    this._scratchQuat.set(orientation.x, orientation.y, orientation.z, orientation.w);
    return this._scratchEuler.setFromQuaternion(this._scratchQuat, 'YXZ').y;
  }

  // ---- Public API for tests + UI external triggers ----

  trackingLost(): void {
    if (this._state !== 'interactive') return;
    // Drop any in-flight compose on the way into tracking-lost. The right hand
    // can still be tracked when only the anchor is lost, so without this a
    // pinch-end would commit the placement against the now-stale anchor pose
    // (#98 opened that path by letting right-hand input through in
    // tracking-lost). Matches the "don't commit what the user can't trust"
    // rationale in cancelGestureOnHandLoss.
    this.composer.cancel();
    this.setState('tracking-lost');
  }

  trackingRestored(): void {
    if (this._state === 'tracking-lost') this.setState('interactive');
  }

  moveReef(): void {
    if (this._state !== 'interactive' && this._state !== 'tracking-lost') return;
    // If we had a persisted handle for this location, it's no longer
    // valid — the user is explicitly re-locating the reef. Both the
    // localStorage entry AND the Quest's persistent-anchor record need
    // to go; XRAnchor.delete() handles the in-session anchor, not the
    // storage record, which lives at the session level.
    if (this.persist) {
      const oldHandle = loadAnchorHandle();
      clearAnchorHandle();
      if (oldHandle && this.session) {
        const deletePersistent = (this.session as XRSession & PersistentAnchorSession)
          .deletePersistentAnchor;
        deletePersistent?.call(this.session, oldHandle).catch(() => undefined);
      }
    }
    this.removeReef();
    this.placement.reset();
    this.setState('placement');
    this.ui.status.textContent = 'Pinch a new spot to move the reef.';
  }

  _setStateForTest(s: QuestAppState): void {
    this._state = s;
  }

  // ---- Private internals ----

  private handleSessionEnd(): void {
    this.removeReef();
    this.lastHeadPosition = null;
    this.lastHeadForward = null;
    this.pendingRestoreHandle = null;
    if (this.transientErrorTimer !== null) {
      clearTimeout(this.transientErrorTimer);
      this.transientErrorTimer = null;
    }
    this.session = null;
    this.referenceSpace = null;
    // PlacementMode takes one pinch until reset; without this the next
    // session would ignore every pinch.
    this.placement.reset();
    // After `session` is cleared, so whatever was waiting sees that it ended.
    this.releaseFrameWaiters();
    // Dispose the WebGLRenderer + remove its canvas from the DOM so
    // resources don't accumulate. WebGLRenderer.xr already unbinds the
    // session on its own 'end' listener, so we only handle GL state.
    if (this.renderer) {
      const canvas = this.renderer.domElement;
      this.renderer.dispose();
      canvas.remove();
      this.renderer = null;
    }
    this.setState('idle');
  }

  private setState(s: QuestAppState): void {
    this._state = s;
    this.syncOverlayToState();
  }

  private syncOverlayToState(): void {
    switch (this._state) {
      case 'placement':
        this.overlay.setText('Pinch the floor with your right hand to plant the reef.');
        this.overlay.show();
        break;
      case 'loading':
        this.overlay.setText('Loading the reef…');
        this.overlay.show();
        break;
      case 'tracking-lost':
        this.overlay.setText('Tracking lost. Look around to recover.');
        this.overlay.show();
        break;
      case 'error':
        this.overlay.setText('Something went wrong. Exit and try again.');
        this.overlay.show();
        break;
      case 'interactive':
      case 'idle':
      case 'xr-starting':
        this.overlay.setText('');
        this.overlay.hide();
        break;
      default:
        this.overlay.setText('');
        this.overlay.hide();
        break;
    }
  }
}
