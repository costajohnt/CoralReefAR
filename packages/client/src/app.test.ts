import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Matrix4, type Scene } from 'three';
import indexHtml from '../index.html?raw';

/** Stands in for WebGLRenderer, which needs a real GL context. */
const renderer = vi.hoisted(() => ({
  calls: [] as string[],
  setPixelRatio: vi.fn(),
  setClearColor: vi.fn(),
  setSize: vi.fn(),
  render: vi.fn(),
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
}));
vi.mock('./net/ws.js', () => ({
  defaultWsUrl: () => 'ws://test',
  ReefSocket: vi.fn(function () { return { on: vi.fn(), connect: vi.fn(), close: vi.fn() }; }),
}));

import { App } from './app.js';
import { fetchReef } from './net/api.js';
import { Placement } from './placement.js';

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
