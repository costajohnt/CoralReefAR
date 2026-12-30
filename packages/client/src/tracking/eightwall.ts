import { Matrix4, Quaternion, Vector3 } from 'three';
import type {
  AnchorFoundHandler, AnchorLostHandler, FrameHandler, RenderHandler,
  TrackingInitOptions, TrackingProvider,
} from '@reef/shared';

interface Xyz { x: number; y: number; z: number }
interface Rotation extends Xyz { w: number }

/** `processCpuResult.reality`: where the engine thinks the phone is. */
interface Reality {
  position: Xyz;
  rotation: Rotation;
  /** Column-major projection matrix matching the drawn camera feed. */
  intrinsics: ArrayLike<number>;
}

interface ImageEvent {
  detail: { name: string; position: Xyz; rotation: Rotation; scale: number };
}

interface CanvasSize { canvasWidth: number; canvasHeight: number }

/**
 * 8th Wall XR engine wrapper. The engine exposes a global `XR8` once the
 * self-hosted binary script (see `index.html`) has loaded. This wrapper
 * treats it as opaque and translates between its callback shapes and our
 * TrackingProvider contract. NoopProvider is the fallback when XR8 isn't
 * loaded (e.g. desktop/dev).
 *
 * The engine opens the camera, draws its feed on the app's canvas and runs the
 * frame loop. Its own three.js module is not used: that one needs a global
 * THREE and renders a scene of its own.
 */
interface XR8Global {
  XrController: {
    configure: (opts: unknown) => void;
    pipelineModule: () => unknown;
    updateCameraProjectionMatrix: (opts: unknown) => void;
  };
  XrDevice: { isDeviceBrowserCompatible: (config: { allowedDevices: string }) => boolean };
  GlTextureRenderer: { pipelineModule: () => unknown };
  addCameraPipelineModules: (mods: unknown[]) => void;
  clearCameraPipelineModules: () => void;
  run: (opts: { canvas: HTMLCanvasElement; allowedDevices: string }) => void;
  stop: () => void;
}

declare global {
  interface Window { XR8?: XR8Global }
}

// XR8.XrConfig.device().MOBILE. The engine's default also lets headsets in, but
// it cannot open their cameras; those visitors belong on quest.html.
const ALLOWED_DEVICES = 'mobile';

/**
 * Printed size of the marker (assets/pedestal/README.md asks for 150 to 200 mm
 * square). The engine reports the marker's size in its own units, and this
 * turns that into metres so coral is drawn at its real size.
 */
export const MARKER_SIZE_M = 0.175;

// The engine's image targets lie in their local XY plane facing +Z. The reef
// grows along +Y, so tip it onto the marker's normal.
const MARKER_TO_REEF = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2);

/** The marker event's pose as a reef anchor: metres, +Y out of the marker. */
export function anchorPoseFromImage({ position: p, rotation: r, scale }: ImageEvent['detail']): Matrix4 {
  return new Matrix4().compose(
    new Vector3(p.x, p.y, p.z),
    new Quaternion(r.x, r.y, r.z, r.w).multiply(MARKER_TO_REEF),
    new Vector3().setScalar(scale / MARKER_SIZE_M),
  );
}

/** The visitor refused something the engine needs. `message` is for them. */
export class PermissionError extends Error {
  constructor(permission: string) {
    super(`This needs ${permission} access. Close this tab, open it again and allow it.`);
    this.name = 'PermissionError';
  }
}

/** The engine throws plain objects for refused permissions. */
function engineError(e: unknown): Error {
  const { type, permission } = (e ?? {}) as { type?: string; permission?: string };
  if (type === 'permission') return new PermissionError(permission === 'camera' ? 'camera' : 'motion');
  return e instanceof Error ? e : new Error(String(e));
}

/** What to tell the visitor when starting AR failed. */
export function startFailureText(e: unknown): string {
  return e instanceof PermissionError ? e.message : 'Could not start. Check camera permissions.';
}

export class EightWallProvider implements TrackingProvider {
  readonly name = 'eightwall' as const;
  private anchorFound: AnchorFoundHandler[] = [];
  private anchorLost: AnchorLostHandler[] = [];
  private frameCbs: FrameHandler[] = [];
  private renderCbs: RenderHandler[] = [];
  private canvas?: HTMLCanvasElement;
  // Settles start(): the engine is running, or it gave up.
  private onStarted: ((error?: Error) => void) | null = null;

  static isAvailable(): boolean {
    return typeof window !== 'undefined' && !!window.XR8;
  }

  /** False on desktops and headsets, where the engine loads but refuses to open a camera. */
  static isSupported(): boolean {
    return EightWallProvider.isAvailable() && window.XR8!.XrDevice.isDeviceBrowserCompatible({ allowedDevices: ALLOWED_DEVICES });
  }

  // The engine <script> tag is `async`, so XR8 may not have attached to window
  // by the time the user taps Start. Poll briefly before giving up to Noop.
  static async waitUntilReady(timeoutMs = 8000, intervalMs = 50): Promise<boolean> {
    if (typeof window === 'undefined') return false;
    if (EightWallProvider.isAvailable()) return true;
    const deadline = Date.now() + timeoutMs;
    return new Promise<boolean>((resolve) => {
      const tick = (): void => {
        if (EightWallProvider.isAvailable()) return resolve(true);
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tick, intervalMs);
      };
      tick();
    });
  }

  async init(opts: TrackingInitOptions): Promise<void> {
    if (!EightWallProvider.isAvailable()) {
      throw new Error('8th Wall engine not loaded (xr.js script missing or blocked?)');
    }
    this.canvas = (opts.canvasElement as HTMLCanvasElement | undefined) ?? document.createElement('canvas');

    // Fetch the compiled image-target. The self-hosted engine wants the full
    // JSON blob via imageTargetData — the retired hosted platform's
    // cloud-named-target API (imageTargets: ['pedestal']) doesn't exist in
    // the self-hosted binary. Path is relative so it works at both / (server
    // deploy) and /CoralReefAR/ (Pages deploy).
    const targetUrl = new URL('image-targets/pedestal.json', document.baseURI).toString();
    const targetRes = await fetch(targetUrl);
    if (!targetRes.ok) {
      throw new Error(`failed to load pedestal image-target (${targetRes.status} at ${targetUrl})`);
    }
    const pedestalTarget = await targetRes.json() as unknown;

    const XR8 = window.XR8!;
    XR8.XrController.configure({ imageTargetData: [pedestalTarget] });
    XR8.addCameraPipelineModules([
      XR8.GlTextureRenderer.pipelineModule(),
      XR8.XrController.pipelineModule(),
      {
        // After GlTextureRenderer, so onRender runs once the feed is drawn.
        name: 'reef-bridge',
        listeners: [
          { event: 'reality.imagefound', process: (e: ImageEvent) => this.moveAnchor(e) },
          { event: 'reality.imageupdated', process: (e: ImageEvent) => this.moveAnchor(e) },
          {
            event: 'reality.imagelost',
            process: (e: ImageEvent) => {
              for (const cb of this.anchorLost) cb(e.detail.name);
            },
          },
        ],
        onStart: (size: CanvasSize) => this.fitCanvas(size),
        onCanvasSizeChange: (size: CanvasSize) => this.fitCanvas(size),
        onCameraStatusChange: ({ status }: { status: string }) => {
          if (status === 'failed') this.onStarted?.(new Error('camera unavailable'));
        },
        onException: (error: unknown) => {
          console.error('8th Wall engine error', error);
          this.onStarted?.(engineError(error));
        },
        onUpdate: ({ processCpuResult }: { processCpuResult: { reality?: Reality | null } }) => {
          this.onStarted?.();
          const reality = processCpuResult.reality;
          if (!reality) return;
          const { position: p, rotation: r, intrinsics } = reality;
          const pose = new Matrix4().compose(
            new Vector3(p.x, p.y, p.z), new Quaternion(r.x, r.y, r.z, r.w), new Vector3(1, 1, 1),
          );
          const now = performance.now();
          for (const cb of this.frameCbs) cb(pose, now, intrinsics);
        },
        onRender: () => {
          const now = performance.now();
          for (const cb of this.renderCbs) cb(now);
        },
      },
    ]);
  }

  private moveAnchor(e: ImageEvent): void {
    const pose = anchorPoseFromImage(e.detail);
    for (const cb of this.anchorFound) cb({ id: e.detail.name, pose });
  }

  /** Match the engine's projection to the canvas, or the reef would slide. */
  private fitCanvas({ canvasWidth, canvasHeight }: CanvasSize): void {
    window.XR8!.XrController.updateCameraProjectionMatrix({
      cam: {
        pixelRectWidth: canvasWidth, pixelRectHeight: canvasHeight,
        nearClipPlane: 0.01, farClipPlane: 1000,
      },
    });
  }

  onAnchorFound(cb: AnchorFoundHandler): void { this.anchorFound.push(cb); }
  onAnchorLost(cb: AnchorLostHandler): void { this.anchorLost.push(cb); }
  onFrame(cb: FrameHandler): void { this.frameCbs.push(cb); }
  onRender(cb: RenderHandler): void { this.renderCbs.push(cb); }

  async start(): Promise<void> {
    const canvas = this.canvas;
    if (!canvas) throw new Error('not initialized');
    // run() would neither open a camera nor report a failure.
    if (!EightWallProvider.isSupported()) throw new Error('8th Wall cannot run on this device');
    // Resolve on the first frame: the engine can still fail after it has the
    // camera, and a refused permission must reach the app.
    await new Promise<void>((resolve, reject) => {
      this.onStarted = (error) => {
        this.onStarted = null;
        if (error) reject(error);
        else resolve();
      };
      window.XR8!.run({ canvas, allowedDevices: ALLOWED_DEVICES });
    });
  }

  async stop(): Promise<void> {
    window.XR8?.stop();
  }

  async destroy(): Promise<void> {
    await this.stop();
    window.XR8?.clearCameraPipelineModules();
    this.renderCbs = [];
    this.anchorFound = [];
    this.anchorLost = [];
    this.frameCbs = [];
  }
}
