import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { EightWallProvider, MARKER_SIZE_M, startFailureText } from './eightwall.js';
import { installFakeXr8, markerAt, removeFakeXr8 } from './fakeXr8.js';

// XR8 is a runtime-only global set by the 8th Wall engine script. Tests
// stub/clear it on window directly.
type TestWindow = Window & { XR8?: unknown };

describe('EightWallProvider.waitUntilReady', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    delete (window as TestWindow).XR8;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as TestWindow).XR8;
  });

  test('resolves true immediately when XR8 is already present', async () => {
    (window as unknown as { XR8?: unknown }).XR8 = {};
    await expect(EightWallProvider.waitUntilReady(1000)).resolves.toBe(true);
  });

  test('resolves true once XR8 arrives before the deadline', async () => {
    const promise = EightWallProvider.waitUntilReady(1000, 50);
    // Let a few polls run while XR8 is still absent.
    await vi.advanceTimersByTimeAsync(200);
    (window as unknown as { XR8?: unknown }).XR8 = {};
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toBe(true);
  });

  test('resolves false if XR8 never arrives by the deadline', async () => {
    const promise = EightWallProvider.waitUntilReady(500, 50);
    await vi.advanceTimersByTimeAsync(600);
    await expect(promise).resolves.toBe(false);
  });
});

describe('EightWallProvider with the engine running (#219)', () => {
  afterEach(() => {
    removeFakeXr8();
    vi.restoreAllMocks();
  });

  async function started() {
    const fake = installFakeXr8();
    const provider = new EightWallProvider();
    await provider.init({ markerImage: '', videoElement: document.createElement('video') });
    return { fake, provider };
  }

  test('draws the feed before our module and never uses the engine three module', async () => {
    const { fake } = await started();
    expect(fake.order()).toEqual(['gltexturerenderer', 'xrcontroller', 'reef-bridge']);
  });

  test('imagefound and imageupdated both report the anchor pose', async () => {
    const { fake, provider } = await started();
    const at: number[] = [];
    provider.onAnchorFound(({ pose }) => { at.push(pose.elements[12]!); });
    fake.emit('reality.imagefound', markerAt(1, 0, 0));
    fake.emit('reality.imageupdated', markerAt(2, 0, 0));
    expect(at).toEqual([1, 2]);
  });

  test('the reef stands out of the marker, sized in metres', async () => {
    const { fake, provider } = await started();
    let pose = new Matrix4();
    provider.onAnchorFound((e) => { pose = new Matrix4().fromArray(Array.from(e.pose.elements)); });
    fake.emit('reality.imagefound', markerAt(0, 0, 0, MARKER_SIZE_M * 2));
    const [pos, rot, scale] = [new Vector3(), new Quaternion(), new Vector3()];
    pose.decompose(pos, rot, scale);
    expect(scale.x).toBeCloseTo(2, 5);
    // The marker faces +Z, so the reef's up axis must too.
    const up = new Vector3(0, 1, 0).applyQuaternion(rot);
    expect(up.z).toBeCloseTo(1, 5);
  });

  test('imagelost reports the marker name', async () => {
    const { fake, provider } = await started();
    const lost = vi.fn();
    provider.onAnchorLost(lost);
    fake.emit('reality.imagelost', { name: 'pedestal' });
    expect(lost).toHaveBeenCalledWith('pedestal');
  });

  test('each frame reports the phone pose and projection, once tracking has one', async () => {
    const { fake, provider } = await started();
    const frame = vi.fn();
    provider.onFrame(frame);
    fake.bridge().onUpdate({ processCpuResult: {} });
    expect(frame).not.toHaveBeenCalled();
    const intrinsics = new Matrix4().makeScale(3, 3, 3).elements;
    fake.bridge().onUpdate({ processCpuResult: { reality: {
      position: { x: 0.1, y: 2, z: 0.3 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, intrinsics,
    } } });
    const [pose, , projection] = frame.mock.lastCall!;
    expect(Array.from(pose.elements).slice(12, 15)).toEqual([0.1, 2, 0.3]);
    expect(projection).toBe(intrinsics);
  });

  test('start tells the engine the canvas size, and so does a resize', async () => {
    const { fake, provider } = await started();
    await provider.start();
    const cam = () => fake.xr8.XrController.updateCameraProjectionMatrix.mock.lastCall![0].cam;
    expect(cam()).toMatchObject({ pixelRectWidth: 390, pixelRectHeight: 844 });
    fake.bridge().onCanvasSizeChange({ canvasWidth: 844, canvasHeight: 390 });
    expect(cam()).toMatchObject({ pixelRectWidth: 844, pixelRectHeight: 390 });
  });

  test('a failure after the camera opened still rejects start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fake, provider } = await started();
    fake.xr8.run.mockImplementation(() => {
      fake.bridge().onCameraStatusChange({ status: 'hasVideo' });
      fake.bridge().onException(new Error('no runtime'));
    });
    await expect(provider.start()).rejects.toThrow('no runtime');
  });

  test('refused motion access is not reported as a camera problem', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fake, provider } = await started();
    fake.xr8.run.mockImplementation(() => {
      fake.bridge().onException({ type: 'permission', permission: 'devicemotion', status: 'denied' });
    });
    const error = await provider.start().catch((e: unknown) => e);
    expect(startFailureText(error)).toMatch(/motion access/);
    expect(startFailureText(new Error('other'))).toMatch(/camera/);
  });

  test('start rejects when the camera is refused', async () => {
    installFakeXr8('failed');
    const provider = new EightWallProvider();
    await provider.init({ markerImage: '', videoElement: document.createElement('video') });
    await expect(provider.start()).rejects.toThrow('camera unavailable');
  });

  test('start rejects instead of hanging where the engine refuses to run', async () => {
    const { fake, provider } = await started();
    fake.xr8.XrDevice.isDeviceBrowserCompatible.mockReturnValue(false);
    await expect(provider.start()).rejects.toThrow('cannot run');
    expect(fake.xr8.run).not.toHaveBeenCalled();
  });

  test('destroy removes our modules, so a restart does not add them twice', async () => {
    const { fake, provider } = await started();
    await provider.destroy();
    expect(fake.xr8.stop).toHaveBeenCalled();
    expect(fake.xr8.clearCameraPipelineModules).toHaveBeenCalled();
  });

  test('isSupported is false where the engine refuses to run', () => {
    const fake = installFakeXr8();
    expect(EightWallProvider.isSupported()).toBe(true);
    expect(fake.xr8.XrDevice.isDeviceBrowserCompatible).toHaveBeenCalledWith({ allowedDevices: 'mobile' });
    fake.xr8.XrDevice.isDeviceBrowserCompatible.mockReturnValue(false);
    expect(EightWallProvider.isSupported()).toBe(false);
  });
});
