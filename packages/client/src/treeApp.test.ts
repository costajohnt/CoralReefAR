import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Matrix4, type PerspectiveCamera } from 'three';
import treeArHtml from '../treeAr.html?raw';

/** Stands in for WebGLRenderer, which needs a real GL context. */
const renderer = vi.hoisted(() => ({
  calls: [] as string[],
  autoClear: true,
  setPixelRatio: vi.fn(),
  setClearColor: vi.fn(),
  setSize: vi.fn(),
  resetState: vi.fn(() => { renderer.calls.push('reset'); }),
  clearDepth: vi.fn(() => { renderer.calls.push('clear depth'); }),
  render: vi.fn((..._args: unknown[]) => { renderer.calls.push('render'); }),
}));
vi.mock('three', async (original) => ({
  ...await original<typeof import('three')>(),
  WebGLRenderer: vi.fn(function () { return renderer; }),
}));
vi.mock('./tree/api.js', async (original) => ({
  ...await original<typeof import('./tree/api.js')>(),
  fetchTree: vi.fn(() => new Promise(() => undefined)),
  TreeSocket: vi.fn(function () { return { on: vi.fn(), connect: vi.fn(), close: vi.fn() }; }),
}));

import { TreeApp } from './treeApp.js';
import { installFakeXr8, markerAt, removeFakeXr8 } from './tracking/fakeXr8.js';

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

describe('TreeApp on the marker path (#219)', () => {
  beforeEach(() => {
    document.body.innerHTML = /<body>([\s\S]*)<script/.exec(treeArHtml)![1]!;
    renderer.calls.length = 0;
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
    await new TreeApp({
      canvas: el<HTMLCanvasElement>('gl'), video: el<HTMLVideoElement>('cam'),
      pickerRoot: el('picker'), statusEl: el('status'),
    }).start();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(raf).not.toHaveBeenCalled();
    expect(el('status').textContent).toMatch(/Looking for the marker/);
    expect(el('toolbar').classList.contains('visible')).toBe(true);

    const projection = new Matrix4().makePerspective(-1, 1, 1, -1, 1, 10).elements;
    fake.bridge().onUpdate({ processCpuResult: { reality: {
      position: { x: 0, y: 2, z: 0.5 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, intrinsics: projection,
    } } });
    fake.bridge().onRender();
    expect(renderer.calls).toEqual(['reset', 'clear depth', 'render']);
    expect(renderer.autoClear).toBe(false);
    const camera = renderer.render.mock.lastCall![1] as PerspectiveCamera;
    expect(camera.position.toArray()).toEqual([0, 2, 0.5]);
    window.dispatchEvent(new Event('resize'));
    expect(camera.projectionMatrix.elements).toEqual(projection);

    fake.emit('reality.imagefound', markerAt(0, 0, 0));
    expect(el('status').textContent).toMatch(/Tap a glowing dot/);
    el('status').textContent = 'later message';
    fake.emit('reality.imageupdated', markerAt(0.1, 0, 0));
    expect(el('status').textContent).toBe('later message');
  });
});
