import { PerspectiveCamera, Scene, Vector2, WebGLRenderer } from 'three';
import type { TrackingProvider } from '@reef/shared';
import { applyAnchorPose } from './tracking/anchor.js';
import { EightWallProvider } from './tracking/eightwall.js';
import { renderWithTracker } from './tracking/engineView.js';
import { readTrackerFromUrl, selectProvider } from './tracking/index.js';
import { installUnderwaterLighting } from './tree/scene.js';
import { TreeSession } from './tree/session.js';

export interface TreeAppOptions {
  canvas: HTMLCanvasElement;
  video: HTMLVideoElement;
  pickerRoot: HTMLElement;
  statusEl: HTMLElement;
}

const DEFAULT_SCALE = 5;

/** Read a positive-finite `?scale=N` override from the URL. Falls back
 *  to DEFAULT_SCALE if missing or malformed. Exists so field testing
 *  can tune room-filling size without a rebuild. */
function readScaleFromUrl(): number {
  const raw = new URLSearchParams(globalThis.location?.search ?? '').get('scale');
  if (!raw) return DEFAULT_SCALE;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SCALE;
}

export class TreeApp {
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly renderer: WebGLRenderer;
  private readonly session: TreeSession;
  private tracker!: TrackingProvider;
  private running = false;
  // True when the 8th Wall engine drives loop() and sets the projection.
  private engineLoop = false;
  // The tree is on a known anchor. Later found events only move it.
  private anchored = false;
  private readonly statusEl: HTMLElement;
  private readonly anchorScale: number;

  constructor(readonly opts: TreeAppOptions) {
    this.statusEl = opts.statusEl;

    this.anchorScale = readScaleFromUrl();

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

    this.session = new TreeSession({
      pickerRoot: opts.pickerRoot,
      hintEl: document.getElementById('hint') ?? opts.statusEl,
      verb: 'Tap',
      simple: true,
    });
    this.session.reef.anchor.visible = false;
    installUnderwaterLighting(this.scene);
    this.scene.add(this.session.reef.anchor);

    this.onResize();
    window.addEventListener('resize', () => this.onResize());
  }

  async start(): Promise<void> {
    // The markerless WebXR path (#116) is phone-reef only; tree keeps the marker path.
    const requested = readTrackerFromUrl();
    const preferred = requested === 'webxr' ? 'auto' : requested;
    if (preferred !== 'noop') this.setStatus('Starting camera…');
    if (preferred === 'auto' || preferred === 'eightwall') {
      await EightWallProvider.waitUntilReady();
    }
    this.tracker = selectProvider(preferred);
    // The engine opens the camera itself; iOS allows one stream at a time.
    // An explicit noop skips the camera, which makes desktop and headless
    // testing viable without real permissions or a real camera device.
    if (this.tracker.onRender) this.opts.video.hidden = true;
    else if (preferred !== 'noop') await this.startCamera();
    await this.tracker.init({
      markerImage: '',
      videoElement: this.opts.video,
      canvasElement: this.opts.canvas,
    });
    this.engineLoop = renderWithTracker(this.tracker, this, (t) => this.loop(t));

    this.tracker.onAnchorFound(({ pose }) => {
      applyAnchorPose(this.session.reef.anchor, pose.elements, this.anchorScale);
      if (this.anchored) return;
      this.anchored = true;
      this.session.reef.anchor.visible = true;
      this.setStatus('Tap a glowing dot to attach your branch.');
      this.session.picker.show();
    });

    this.tracker.onAnchorLost(() => {
      this.anchored = false;
      this.session.reef.anchor.visible = false;
      this.session.picker.hide();
      this.session.dispatch({ type: 'CANCEL_CLICKED' });
      this.setStatus('Looking for the marker…');
    });

    this.wireTap();

    // Before start(): an engine-driven loop can tick before it resolves.
    this.running = true;
    await this.tracker.start();
    if (!this.anchored) this.setStatus('Looking for the marker…');

    document.getElementById('toolbar')?.classList.add('visible');
    this.session.start();
    if (!this.engineLoop) requestAnimationFrame((t) => this.loop(t));
  }

  stop(): void {
    this.running = false;
    this.session.stop();
    if (this.tracker) void this.tracker.destroy();
  }

  private wireTap(): void {
    const canvas = this.opts.canvas;

    const handleTap = (clientX: number, clientY: number): void => {
      const rect = canvas.getBoundingClientRect();
      const ndc = new Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -(((clientY - rect.top) / rect.height) * 2 - 1),
      );
      this.session.pick(ndc, this.camera);
    };

    // One touch tap fires touchend and then a synthesized click.
    let lastTouchEnd = -Infinity;
    canvas.addEventListener('click', (e) => {
      if (e.timeStamp - lastTouchEnd > 500) handleTap(e.clientX, e.clientY);
    });
    canvas.addEventListener('touchend', (e) => {
      lastTouchEnd = e.timeStamp;
      if (e.touches.length > 0) return;
      const t = e.changedTouches[0];
      if (t) handleTap(t.clientX, t.clientY);
    }, { passive: true });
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

  private onResize(): void {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // The engine sends a new projection for the new canvas size.
    if (!this.engineLoop) this.camera.updateProjectionMatrix();
  }

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
    this.statusEl.classList.remove('hidden');
  }

  private loop(t: number): void {
    if (!this.running) return;
    const tSec = t / 1000;
    this.session.update(tSec);
    this.renderer.render(this.scene, this.camera);
    if (!this.engineLoop) requestAnimationFrame((tt) => this.loop(tt));
  }
}
