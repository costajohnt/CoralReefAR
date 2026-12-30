import { PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { SPECIES, computeGestureFrame, type ReefState, type Species, type TouchPair } from '@reef/shared';
import { LiveReef } from './scene/liveReef.js';
import { installLighting } from './scene/lighting.js';
import { FishSchool } from './sim/fish.js';
import { Placement } from './placement.js';
import { ShapePicker } from './ui/shapePicker.js';
import { MyPolyps } from './ui/mine.js';
import { wireExportButton } from './ui/exportButton.js';
import { submitPolyp, RateLimitError } from './net/api.js';
import { RoomError, roomLabel } from './net/room.js';
import { readTrackerFromUrl, selectProvider, startWebXRIfRequested } from './tracking/index.js';
import type { WebXRHitTestProvider } from './tracking/webxrHitTest.js';
import { EightWallProvider } from './tracking/eightwall.js';
import { applyAnchorPose } from './tracking/anchor.js';
import { renderWithTracker } from './tracking/engineView.js';
import { guidePlacement } from './tracking/placementGuide.js';
import type { TrackingProvider } from '@reef/shared';

export interface AppOptions {
  canvas: HTMLCanvasElement;
  video: HTMLVideoElement;
  pickerRoot: HTMLElement;
  statusEl: HTMLElement;
}

const LOOKING = 'Looking for the reef…';
const TAP_TO_PLACE = 'Tap a spot to place your polyp.';
const LOAD_FAILED = 'Could not load the reef. Check your connection. Trying again…';

export class App {
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly renderer: WebGLRenderer;
  private readonly live: LiveReef;
  private readonly placement: Placement;
  private readonly picker: ShapePicker<Species>;
  // Null when the page has no #undoBtn (the feature is optional UI).
  private readonly mine: MyPolyps | null;
  private readonly fish = new FishSchool();
  // Selected in start() after we've given the 8th Wall engine script a chance
  // to load; picking here would always lose the race.
  private tracker!: TrackingProvider;
  private readonly statusEl: HTMLElement;
  private statusText = '';
  // Names the room ahead of every status when it isn't `main` (#113).
  private statusPrefix = '';
  private lastFrameT = 0;
  private currentSeed = Math.floor(Math.random() * 0xffffffff);
  private placementLockedUntil = 0;
  private running = false;
  // True on the WebXR path, where three's session loop drives loop().
  private xrLoop = false;
  // True when the 8th Wall engine drives loop() and sets the projection.
  private engineLoop = false;
  // The reef is on a known anchor. Later found events only move it.
  private anchored = false;
  private submitting = false;
  private loadFailed = false;
  // Previous frame of a two-finger gesture, or null when we aren't tracking one.
  private gesturePrev: TouchPair | null = null;

  constructor(readonly opts: AppOptions) {
    this.statusEl = opts.statusEl;

    this.renderer = new WebGLRenderer({
      canvas: opts.canvas,
      antialias: true,
      alpha: true,
      // The 8th Wall engine shares this context and expects it.
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.renderer.setClearColor(0x000000, 0);

    this.camera = new PerspectiveCamera(60, 1, 0.01, 30);
    this.camera.position.set(0, 0, 0);

    this.live = new LiveReef({
      fish: this.fish,
      healthEl: opts.pickerRoot.querySelector<HTMLElement>('#reefHealth'),
      onLoaded: (state, first) => this.onLoaded(state, first),
      onLoadFailed: (e) => this.onLoadFailed(e),
      onRemoved: (id) => this.mine?.removed(id),
    });

    installLighting(this.scene);
    this.scene.add(this.live.reef.anchor);
    this.live.reef.anchor.add(this.fish.points);

    this.placement = new Placement(this.live.reef, this.camera, this.live.reef.anchor);
    this.picker = new ShapePicker(opts.pickerRoot, 'data-species', SPECIES);
    const undoBtn = opts.pickerRoot.querySelector<HTMLButtonElement>('#undoBtn');
    this.mine = undoBtn
      ? new MyPolyps({
          reef: this.live,
          undoBtn,
          noteEl: opts.pickerRoot.querySelector<HTMLElement>('#mineNote'),
          setHint: (t) => this.picker.setHint(t),
          // The server's plant limit counts live polyps only, so an undone
          // polyp frees the slot; lift the client-side cooldown to match.
          onUndone: () => { this.placementLockedUntil = 0; },
        })
      : null;

    const exportBtn = opts.pickerRoot.querySelector<HTMLButtonElement>('#exportBtn');
    if (exportBtn) wireExportButton(exportBtn, this.live.reef, (t) => this.picker.setHint(t));

    this.wireInteractions();
    this.onResize();
    window.addEventListener('resize', () => this.onResize());
  }

  async start(): Promise<void> {
    const requested = readTrackerFromUrl();
    // Opt-in markerless path (#116). Requested first: requestSession needs the
    // Start tap's transient activation. Null = flag off or unsupported.
    let xrTracker = await startWebXRIfRequested(
      requested,
      navigator,
      document.body,
    );
    if (xrTracker) {
      try {
        await this.enterWebXR(xrTracker);
        this.tracker = xrTracker;
      } catch (e) {
        console.warn('WebXR rendering setup failed; using the marker path', e);
        await xrTracker.destroy();
        this.renderer.setAnimationLoop(null);
        this.renderer.xr.enabled = false;
        // three may have "restored" a canvas size it never saved (0x0).
        this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
        this.onResize();
        xrTracker = null;
      }
    }
    if (!xrTracker) {
      this.setStatus('Starting camera…');
      const preferred = requested === 'webxr' ? 'auto' : requested;
      if (preferred === 'auto' || preferred === 'eightwall') {
        await EightWallProvider.waitUntilReady();
      }
      this.tracker = selectProvider(preferred);
      // The engine opens the camera itself; iOS allows one stream at a time.
      if (this.tracker.onRender) this.opts.video.hidden = true;
      else await this.startCamera();
      await this.tracker.init({
        markerImage: '',
        videoElement: this.opts.video,
        canvasElement: this.opts.canvas,
      });
      // Until the marker is found, the reef would sit at the engine's origin.
      this.live.reef.anchor.visible = false;
      this.engineLoop = renderWithTracker(this.tracker, this, (t) => this.loop(t));
    }
    this.tracker.onAnchorFound(({ pose }) => {
      applyAnchorPose(this.live.reef.anchor, pose.elements);
      this.fish.setWorldScale(this.live.reef.anchor.scale.x);
      if (this.anchored) return;
      this.anchored = true;
      this.live.reef.anchor.visible = true;
      // The tap that placed the reef can still deliver its touchend and click.
      if (this.xrLoop) this.placementLockedUntil = Date.now() + 500;
      // Placement statuses overwrite a load error, so say it again here.
      this.setStatus(TAP_TO_PLACE, this.loadFailed ? LOAD_FAILED : TAP_TO_PLACE);
      this.picker.show();
    });
    this.tracker.onAnchorLost(() => {
      // Hide the reef entirely while the anchor is unknown so visitors don't
      // see the scene pinned to a stale pose. The picker hides too — they
      // can't place against a lost anchor.
      this.anchored = false;
      this.live.reef.anchor.visible = false;
      this.picker.hide();
      this.placement.reset();
      this.picker.setCommittable(false);
      // Drop any in-flight two-finger state; otherwise the next touchend
      // after the anchor returns would suppress a legitimate tap.
      this.gesturePrev = null;
      this.setStatus(LOOKING);
    });
    // Before start(): an engine-driven loop can tick before it resolves.
    this.running = true;
    await this.tracker.start();
    if (!this.anchored && !this.xrLoop) this.setStatus(LOOKING);

    this.live.start().catch(() => undefined); // onLoadFailed has it
    if (!this.xrLoop && !this.engineLoop) requestAnimationFrame((t) => this.loop(t));
  }

  /**
   * Hand the WebXR session to three: it then renders through the session's
   * camera passthrough and drives this.camera from the device pose, so the
   * existing tap raycasts keep working. Both sides use the 'local' space, so
   * the hit pose and the camera share an origin.
   */
  private async enterWebXR(tracker: WebXRHitTestProvider): Promise<void> {
    const session = tracker.session;
    if (!session) throw new Error('WebXR session missing');
    this.renderer.xr.enabled = true;
    this.renderer.xr.setReferenceSpaceType('local');
    // Before setSession, which stops three's window loop. Set afterwards, that
    // loop would restart and render outside XR frames as well.
    this.renderer.setAnimationLoop((t) => this.loop(t));
    await this.renderer.xr.setSession(session);
    // The page's black backgrounds would cover the camera passthrough once
    // body becomes the DOM overlay.
    this.opts.video.hidden = true;
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    // The fog is tuned for a pedestal at arm's length; it would hide most of a
    // reef's colour on the floor, 2 m or more from a standing visitor.
    this.scene.fog = null;
    this.xrLoop = true;
    session.addEventListener('end', () => {
      this.renderer.setAnimationLoop(null);
      this.running = false;
      this.live.stop();
      this.setStatus('AR ended. Refresh to start again.');
    });
    guidePlacement(tracker, this.scene, this.live.reef.anchor, (t) => this.setStatus(t));
  }

  stop(): void {
    this.running = false;
    this.live.stop();
    // tracker is only assigned in start(); guard so stop() pre-start is safe.
    if (this.tracker) void this.tracker.destroy();
  }

  private async startCamera(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    this.opts.video.srcObject = stream;
    await this.opts.video.play().catch(() => {});
  }

  private onLoaded(state: ReefState, first: boolean): void {
    if (!first) return;
    this.statusPrefix = state.room ? `${roomLabel(state.room)}: ` : '';
    this.loadFailed = false;
    this.setStatus(this.statusText);
    const count = state.polyps.length;
    if (count > 0) {
      this.picker.setHint(`${count} ${count === 1 ? 'coral' : 'corals'} already here. Tap a spot to plant yours.`);
    }
    void this.mine?.load();
  }

  private onLoadFailed(e: unknown): void {
    // Without this, a failed fetch looks identical to an empty reef: new
    // visitors think nobody has planted and may plant a duplicate, or an
    // operator never sees that they've misconfigured CORS/DNS.
    // Must surface via #status (visible on start) rather than #hint, which
    // lives inside the still-hidden picker until the anchor is found.
    this.loadFailed = true;
    console.error('Failed to load reef', e);
    if (e instanceof RoomError) {
      // Kept in front of later statuses ("Tap a spot…"), which would hide it.
      this.statusPrefix = `${e.message} `;
      this.setStatus('');
    } else {
      this.setStatus(this.statusText, LOAD_FAILED);
    }
  }

  private wireInteractions(): void {
    // One touch tap fires touchend and then a synthesized click.
    let lastTouchEnd = -Infinity;
    this.opts.canvas.addEventListener('click', (e) => {
      if (e.timeStamp - lastTouchEnd > 500) this.handleTap(e.clientX, e.clientY);
    });
    this.opts.canvas.addEventListener('touchend', (e) => {
      lastTouchEnd = e.timeStamp;
      // Skip taps that were part of a two-finger gesture.
      // Fingers rarely lift together: the gesture ends with the last one.
      if (e.touches.length > 0) return;
      if (this.gesturePrev !== null) {
        this.gesturePrev = null;
        return;
      }
      const t = e.changedTouches[0];
      if (t) this.handleTap(t.clientX, t.clientY);
    }, { passive: true });

    this.wireGestures();

    this.picker.onChange(({ shape, colorKey }) => {
      if (this.placement.getLast()) {
        this.placement.updateGhost(shape, this.currentSeed, colorKey);
      }
    });

    this.picker.onCommit(() => void this.commit());
    this.picker.onReroll(() => this.reroll());
    this.picker.onCancel(() => this.cancelPlacement());
  }

  private wireGestures(): void {
    const canvas = this.opts.canvas;
    const toPair = (a: Touch, b: Touch): TouchPair => ({
      a: { x: a.clientX, y: a.clientY },
      b: { x: b.clientX, y: b.clientY },
    });
    canvas.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        this.gesturePrev = toPair(e.touches[0]!, e.touches[1]!);
      }
    }, { passive: true });
    canvas.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 2 || !this.gesturePrev) return;
      const curr = toPair(e.touches[0]!, e.touches[1]!);
      const frame = computeGestureFrame(this.gesturePrev, curr);
      this.placement.applyGesture(frame);
      this.gesturePrev = curr;
    }, { passive: true });
    canvas.addEventListener('touchcancel', () => { this.gesturePrev = null; }, { passive: true });
  }

  private reroll(): void {
    if (!this.placement.getLast()) return;
    this.currentSeed = Math.floor(Math.random() * 0xffffffff);
    const s = this.picker.get();
    this.placement.updateGhost(s.shape, this.currentSeed, s.colorKey);
    this.picker.setHint('New shape. Tap Grow or reroll again.');
  }

  private cancelPlacement(): void {
    this.placement.reset();
    this.picker.setCommittable(false);
    this.picker.setHint('Tap a spot to try again.');
  }

  private handleTap(x: number, y: number): void {
    // Hidden means not placed yet, or the anchor is lost.
    if (!this.live.reef.anchor.visible) return;
    // A new preview would re-enable Grow, then be wiped by the reply.
    if (this.submitting) return;
    if (Date.now() < this.placementLockedUntil) return;
    const r = this.placement.handleTap(x, y, window.innerWidth, window.innerHeight);
    if (!r) {
      this.picker.setHint('Tap nearer the pedestal to place your polyp.');
      return;
    }
    this.currentSeed = Math.floor(Math.random() * 0xffffffff);
    const s = this.picker.get();
    this.placement.showGhost(s.shape, this.currentSeed, s.colorKey);
    this.picker.setCommittable(true);
    this.picker.setHint('Happy with it? Tap Grow.');
  }

  private async commit(): Promise<void> {
    const r = this.placement.getLast();
    if (!r) return;
    const s = this.picker.get();
    this.submitting = true;
    this.picker.setSubmitting(true);
    try {
      const saved = await submitPolyp({
        species: s.shape,
        seed: this.currentSeed,
        colorKey: s.colorKey,
        position: [r.position.x, r.position.y, r.position.z],
        orientation: [r.orientation.x, r.orientation.y, r.orientation.z, r.orientation.w],
        scale: r.scale,
      });
      this.placement.reset();
      this.live.addPolyp(saved);
      this.mine?.planted(saved.id);
      this.picker.setSubmitting(false);
      this.picker.setCommittable(false);
      this.picker.setHint('Grown. Tap another spot to plant again.');
    } catch (e) {
      this.picker.setSubmitting(false);
      if (e instanceof RateLimitError) {
        this.placement.reset();
        this.placementLockedUntil = Date.now() + e.retryAfterMs;
        const mins = Math.ceil(e.retryAfterMs / 60_000);
        this.picker.setCommittable(false);
        this.picker.setHint(`You already planted recently. Come back in ${mins} min.`);
      } else if (e instanceof RoomError) {
        this.placement.reset();
        this.picker.setCommittable(false);
        this.picker.setHint(e.message);
      } else {
        // The anchor can be lost, and the preview with it, while we wait.
        const canRetry = this.placement.getLast() !== null;
        this.picker.setCommittable(canRetry);
        const next = canRetry ? 'Tap Grow to retry.' : 'Tap a spot to try again.';
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        this.picker.setHint(offline
          ? `You appear to be offline. Reconnect first. ${next}`
          : `The reef didn\u2019t save your polyp. ${next}`);
        console.error(e);
      }
    } finally {
      this.submitting = false;
    }
  }

  private onResize(): void {
    // The session owns the framebuffer size and the camera projection.
    if (this.renderer.xr.isPresenting) return;
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // The engine sends a new projection for the new canvas size.
    if (!this.engineLoop) this.camera.updateProjectionMatrix();
  }

  /** `shown` covers `text` for now, such as with a load error. */
  private setStatus(text: string, shown = text): void {
    this.statusText = text;
    this.statusEl.textContent = this.statusPrefix + shown;
    this.statusEl.classList.remove('hidden');
  }

  private loop(t: number): void {
    if (!this.running) return;
    const dt = Math.min(0.05, (t - this.lastFrameT) / 1000 || 0.016);
    this.lastFrameT = t;
    this.live.update(t, dt);
    this.renderer.render(this.scene, this.camera);
    if (!this.xrLoop && !this.engineLoop) requestAnimationFrame((tt) => this.loop(tt));
  }
}
