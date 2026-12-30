import { vi, type Mock } from 'vitest';

export interface BridgeModule {
  name?: string;
  listeners: Array<{ event: string; process: (e: unknown) => void }>;
  onStart(size: unknown): void;
  onCanvasSizeChange(size: unknown): void;
  onCameraStatusChange(e: { status: string }): void;
  onException(e: unknown): void;
  onUpdate(e: unknown): void;
  onRender(): void;
}

export interface FakeXr8 {
  xr8: {
    XrController: { configure: Mock; pipelineModule: () => string; updateCameraProjectionMatrix: Mock };
    XrDevice: { isDeviceBrowserCompatible: Mock };
    GlTextureRenderer: { pipelineModule: () => string };
    addCameraPipelineModules: Mock;
    clearCameraPipelineModules: Mock;
    run: Mock;
    stop: Mock;
  };
  bridge: () => BridgeModule;
  order: () => Array<string | undefined>;
  emit: (event: string, detail: unknown) => void;
}

/**
 * Test stand-in for the 8th Wall global. It has no Threejs entry on purpose:
 * the real one throws because this app has no global THREE.
 */
export function installFakeXr8(cameraStatus = 'hasVideo'): FakeXr8 {
  let modules: Array<BridgeModule | string> = [];
  const bridge = (): BridgeModule => modules.find(
    (m): m is BridgeModule => typeof m !== 'string' && m.name === 'reef-bridge',
  )!;
  const xr8 = {
    XrController: {
      configure: vi.fn(),
      pipelineModule: () => 'xrcontroller',
      updateCameraProjectionMatrix: vi.fn(),
    },
    XrDevice: { isDeviceBrowserCompatible: vi.fn(() => true) },
    GlTextureRenderer: { pipelineModule: () => 'gltexturerenderer' },
    addCameraPipelineModules: vi.fn((m: typeof modules) => { modules = m; }),
    clearCameraPipelineModules: vi.fn(() => { modules = []; }),
    run: vi.fn(() => {
      bridge().onCameraStatusChange({ status: cameraStatus });
      if (cameraStatus !== 'hasVideo') return;
      bridge().onStart({ canvasWidth: 390, canvasHeight: 844 });
      bridge().onUpdate({ processCpuResult: {} });
    }),
    stop: vi.fn(),
  };
  (window as unknown as { XR8?: unknown }).XR8 = xr8;
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"name":"pedestal"}')));
  return {
    xr8,
    bridge,
    order: () => modules.map((m) => (typeof m === 'string' ? m : m.name)),
    emit: (event: string, detail: unknown) => {
      for (const l of bridge().listeners) if (l.event === event) l.process({ detail });
    },
  };
}

export function removeFakeXr8(): void {
  delete (window as unknown as { XR8?: unknown }).XR8;
  vi.unstubAllGlobals();
}

export const markerAt = (x: number, y: number, z: number, scale = 0.175) => ({
  name: 'pedestal', position: { x, y, z }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale,
});
