import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Matrix4, Quaternion, Vector3, type PerspectiveCamera, type Points, type PointsMaterial, type Scene } from 'three';
import indexHtml from '../index.html?raw';

/** Stands in for WebGLRenderer, which needs a real GL context. */
const renderer = vi.hoisted(() => ({
  calls: [] as string[],
  setPixelRatio: vi.fn(),
  setClearColor: vi.fn(),
  setSize: vi.fn(),
  render: vi.fn((..._args: unknown[]) => { renderer.calls.push('render'); }),
  autoClear: true,
  resetState: vi.fn(() => { renderer.calls.push('reset'); }),
  clearDepth: vi.fn(() => { renderer.calls.push('clear depth'); }),
  setAnimationLoop: vi.fn((cb: unknown) => { renderer.calls.push(cb ? 'loop on' : 'loop off'); }),
  xr: {
    enabled: false,
    isPresenting: false,
    setReferenceSpaceType: vi.fn(),
    setSession: vi.fn(async () => { renderer.calls.push('setSession'); }),
  },
}));
vi.mock('three', async (original) => ({
  ...await original<typeof import('three')>(),
  WebGLRenderer: vi.fn(function () { return renderer; }),
}));

const tracking = vi.hoisted(() => ({ startWebXRIfRequested: vi.fn() }));
vi.mock('./tracking/index.js', async (original) => ({
  ...await original<typeof import('./tracking/index.js')>(),
  readTrackerFromUrl: () => 'webxr',
  startWebXRIfRequested: tracking.startWebXRIfRequested,
}));
vi.mock('./net/api.js', async (original) => ({
  ...await original<typeof import('./net/api.js')>(),
  fetchReef: vi.fn(() => new Promise(() => undefined)),
  submitPolyp: vi.fn(),
}));
vi.mock('./net/ws.js', () => ({
  defaultWsUrl: () => 'ws://test',
  ReefSocket: vi.fn(function () { return { on: vi.fn(), connect: vi.fn(), close: vi.fn() }; }),
}));

import { App } from './app.js';
import { RateLimitError, fetchReef, submitPolyp } from './net/api.js';
import { Placement } from './placement.js';
import { installFakeXr8, markerAt, removeFakeXr8 } from './tracking/fakeXr8.js';

function fakeTracker() {
  const session = new EventTarget();
  const found: Array<(ev: { id: string; pose: Matrix4 }) => void> = [];
  return {
    session,
    hasSurface: false,
    onAnchorFound: (cb: (typeof found)[number]) => { found.push(cb); },
    onAnchorLost: vi.fn(),
    onFrame: vi.fn(),
    start: vi.fn(async () => undefined),
    destroy: vi.fn(async () => undefined),
    place: () => { for (const cb of found) cb({ id: 'floor', pose: new Matrix4().makeTranslation(0, -1.4, -1.5) }); },
  };
}

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

async function startApp() {
  const tracker = fakeTracker();
  tracking.startWebXRIfRequested.mockResolvedValue(tracker);
  const app = new App({
    canvas: el<HTMLCanvasElement>('gl'), video: el<HTMLVideoElement>('cam'),
    pickerRoot: el('picker'), statusEl: el('status'),
  });
  await app.start();
  return tracker;
}

const tap = (type: 'touchend' | 'click'): void => {
  const at = { clientX: 100, clientY: 100 };
  const ev = Object.assign(new Event(type), at, { touches: [], changedTouches: [at] });
  el('gl').dispatchEvent(ev);
};

describe('App on the WebXR path (#116)', () => {
  let handleTap: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = /<body>([\s\S]*)<script/.exec(indexHtml)![1]!;
    renderer.calls.length = 0;
    renderer.setSize.mockClear();
    renderer.xr.isPresenting = false;
    handleTap = vi.spyOn(Placement.prototype, 'handleTap').mockReturnValue(null);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('taps reach polyp placement only once the reef is placed', async () => {
    const tracker = await startApp();
    tap('touchend');
    expect(handleTap).not.toHaveBeenCalled();
    tracker.place();
    // Late events of the tap that placed the reef.
    tap('touchend');
    expect(handleTap).not.toHaveBeenCalled();
    vi.advanceTimersByTime(600);
    tap('touchend');
    expect(handleTap).toHaveBeenCalledTimes(1);
  });

  test('a touch tap and its synthesized click count once', async () => {
    const tracker = await startApp();
    tracker.place();
    vi.advanceTimersByTime(600);
    tap('touchend');
    tap('click');
    expect(handleTap).toHaveBeenCalledTimes(1);
  });

  test('the render loop is set before the session, and stops with it', async () => {
    const tracker = await startApp();
    expect(renderer.calls).toEqual(['loop on', 'setSession']);
    tracker.session.dispatchEvent(new Event('end'));
    expect(renderer.calls.at(-1)).toBe('loop off');
    expect(el('status').textContent).toMatch(/AR ended/);
  });

  test('a failed session setup stops the XR loop before the marker path starts', async () => {
    renderer.xr.setSession.mockRejectedValueOnce(new Error('no XR layer'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    void startApp();
    await vi.advanceTimersByTimeAsync(10);
    expect(warn).toHaveBeenCalled();
    expect(renderer.calls).toEqual(['loop on', 'loop off']);
    expect(renderer.setSize).toHaveBeenLastCalledWith(window.innerWidth, window.innerHeight, false);
    expect(renderer.setSize).toHaveBeenCalledTimes(2); // construction, then the fallback
  });

  test('two fingers lifting one after the other end the gesture without a tap', async () => {
    const tracker = await startApp();
    tracker.place();
    vi.advanceTimersByTime(600);
    const touch = (type: string, touches: number): void => {
      const at = { clientX: 100, clientY: 100 };
      el('gl').dispatchEvent(Object.assign(new Event(type), { touches: Array(touches).fill(at), changedTouches: [at] }));
    };
    touch('touchstart', 2);
    touch('touchend', 1);
    touch('touchend', 0);
    expect(handleTap).not.toHaveBeenCalled();
    touch('touchend', 0);
    expect(handleTap).toHaveBeenCalledTimes(1);
  });

  test('a failed reef load is still on screen after the reef is placed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(fetchReef).mockRejectedValueOnce(new Error('500'));
    const tracker = await startApp();
    await vi.advanceTimersByTimeAsync(0);
    tracker.place();
    expect(el('status').textContent).toMatch(/Could not load the reef/);
  });

  test('a retry that works brings back the guidance the error covered', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(fetchReef).mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce({ polyps: [], sim: [], serverTime: 0 } as unknown as Awaited<ReturnType<typeof fetchReef>>);
    const tracker = await startApp();
    await vi.advanceTimersByTimeAsync(0);
    const guidance = 'Looking for a surface. Move your phone slowly over the floor.';
    expect(el('status').textContent).toMatch(/Could not load/);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(el('status').textContent).toBe(guidance);
    tracker.session.dispatchEvent(new Event('end'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(el('status').textContent).toMatch(/AR ended/);
  });

  test('no fog: it would hide a reef on the floor 2 m away', async () => {
    await startApp();
    const loop = renderer.setAnimationLoop.mock.lastCall![0] as (t: number) => void;
    loop(16);
    expect((renderer.render.mock.lastCall![0] as Scene).fog).toBeNull();
  });

  test('a window resize leaves the renderer alone while presenting', async () => {
    await startApp();
    renderer.setSize.mockClear();
    renderer.xr.isPresenting = true;
    window.dispatchEvent(new Event('resize'));
    expect(renderer.setSize).not.toHaveBeenCalled();
  });
});

describe('planting (#227)', () => {
  const spot = {
    position: new Vector3(0.1, 0, 0.1), normal: new Vector3(0, 1, 0),
    orientation: new Quaternion(), scale: 1,
  };
  const grow = (): HTMLButtonElement => el<HTMLButtonElement>('growBtn');

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = /<body>([\s\S]*)<script/.exec(indexHtml)![1]!;
    vi.spyOn(Placement.prototype, 'handleTap').mockReturnValue(spot);
    vi.spyOn(Placement.prototype, 'getLast').mockReturnValue(spot);
    vi.mocked(submitPolyp).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function readyToGrow() {
    const tracker = await startApp();
    tracker.place();
    vi.advanceTimersByTime(600);
    tap('touchend');
    expect(grow().disabled).toBe(false);
  }
  const saved = {
    id: 7, species: 'fan', seed: 1, colorKey: 'coral-pink', position: [0.1, 0, 0.1],
    orientation: [0, 0, 0, 1], scale: 1, createdAt: 1,
  } as unknown as Awaited<ReturnType<typeof submitPolyp>>;

  test('a tap while Grow is in flight does not re-enable Grow', async () => {
    let finish!: (p: typeof saved) => void;
    vi.mocked(submitPolyp).mockReturnValue(new Promise((r) => { finish = r; }));
    await readyToGrow();
    grow().click();
    tap('touchend');
    expect(grow().disabled).toBe(true);
    grow().click();
    expect(submitPolyp).toHaveBeenCalledTimes(1);
    finish(saved);
    await vi.advanceTimersByTimeAsync(0);
    expect(grow().disabled).toBe(true);
  });

  test('a failed Grow whose preview is gone asks for a new spot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail!: (e: Error) => void;
    vi.mocked(submitPolyp).mockReturnValue(new Promise((_r, reject) => { fail = reject; }));
    await readyToGrow();
    grow().click();
    vi.mocked(Placement.prototype.getLast).mockReturnValue(null);
    fail(new Error('500'));
    await vi.advanceTimersByTimeAsync(0);
    expect(grow().disabled).toBe(true);
    expect(el('hint').textContent).toMatch(/Tap a spot/);
  });

  test('a visitor over the limit is told when to come back', async () => {
    vi.mocked(submitPolyp).mockRejectedValue(new RateLimitError(90_000));
    await readyToGrow();
    grow().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(grow().disabled).toBe(true);
    expect(el('hint').textContent).toMatch(/Come back in 2 min/);
  });

  test('a failed Grow can be tried again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(submitPolyp).mockRejectedValueOnce(new Error('500')).mockResolvedValueOnce(saved);
    await readyToGrow();
    grow().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(grow().disabled).toBe(false);
    grow().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(submitPolyp).toHaveBeenCalledTimes(2);
    expect(el('hint').textContent).toMatch(/Grown/);
  });

  test('the server decides how soon the next polyp may be planted', async () => {
    vi.mocked(submitPolyp).mockResolvedValue(saved);
    await readyToGrow();
    grow().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(grow().disabled).toBe(true);
    tap('touchend');
    expect(grow().disabled).toBe(false);
  });
});

describe('App on the marker path (#219)', () => {
  beforeEach(() => {
    document.body.innerHTML = /<body>([\s\S]*)<script/.exec(indexHtml)![1]!;
    renderer.calls.length = 0;
    renderer.render.mockClear();
    tracking.startWebXRIfRequested.mockResolvedValue(null);
  });
  afterEach(() => {
    removeFakeXr8();
    vi.restoreAllMocks();
  });

  test('the engine drives the loop, moves the camera and keeps its feed', async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const fake = installFakeXr8();
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame');
    await new App({
      canvas: el<HTMLCanvasElement>('gl'), video: el<HTMLVideoElement>('cam'),
      pickerRoot: el('picker'), statusEl: el('status'),
    }).start();

    // The engine opens the camera; a second stream would stop the first on iOS.
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(el('status').textContent).toMatch(/Looking for the reef/);
    expect(raf).not.toHaveBeenCalled();

    const projection = new Matrix4().makePerspective(-1, 1, 1, -1, 1, 10).elements;
    fake.bridge().onUpdate({ processCpuResult: { reality: {
      position: { x: 0, y: 2, z: 0.5 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, intrinsics: projection,
    } } });
    fake.bridge().onRender();

    expect(renderer.autoClear).toBe(false);
    expect(renderer.calls).toEqual(['reset', 'clear depth', 'render']);
    expect(renderer.render).toHaveBeenCalledTimes(1);
    const camera = renderer.render.mock.lastCall![1] as PerspectiveCamera;
    expect(camera.position.toArray()).toEqual([0, 2, 0.5]);
    window.dispatchEvent(new Event('resize'));
    expect(camera.projectionMatrix.elements).toEqual(projection);

    fake.emit('reality.imagefound', markerAt(0, 0, 0, 0.35));
    const fish = (renderer.render.mock.lastCall![0] as Scene).getObjectByProperty('isPoints', true) as Points;
    expect((fish.material as PointsMaterial).size).toBeCloseTo(0.03, 5); // twice the 0.015 m fish
    expect(el('status').textContent).toMatch(/Tap a spot/);
    expect(el('picker').classList.contains('hidden')).toBe(false);
    fake.emit('reality.imagelost', { name: 'pedestal' });
    expect(el('status').textContent).toMatch(/Looking for the reef/);
  });
});
