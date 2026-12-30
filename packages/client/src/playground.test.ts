import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import type { PublicPolyp, ServerMessage } from '@reef/shared';
import playgroundHtml from '../playground.html?raw';

vi.mock('three', async (original) => ({
  ...await original<typeof import('three')>(),
  // Stands in for WebGLRenderer, which needs a real GL context.
  WebGLRenderer: vi.fn(function () {
    return { setPixelRatio: vi.fn(), setClearColor: vi.fn(), setSize: vi.fn(), render: vi.fn() };
  }),
}));
vi.mock('./playground/interaction.js', () => ({
  computePlacementFromClick: () => ({
    position: new Vector3(0.1, 0, 0.1), normal: new Vector3(0, 1, 0), orientation: new Quaternion(), scale: 1,
  }),
}));
const net = vi.hoisted(() => ({
  fetchReef: vi.fn(),
  submitPolyp: vi.fn(),
  handlers: [] as Array<(msg: unknown) => void>,
}));
vi.mock('./net/api.js', async (original) => ({
  ...await original<typeof import('./net/api.js')>(),
  fetchReef: net.fetchReef,
  submitPolyp: net.submitPolyp,
  fetchMyPolypIds: vi.fn(async () => []),
}));
vi.mock('./net/ws.js', () => ({
  defaultWsUrl: () => 'ws://test',
  ReefSocket: vi.fn(function () {
    return {
      on: (h: (msg: unknown) => void) => { net.handlers.push(h); },
      connect: vi.fn(), close: vi.fn(), send: vi.fn(),
    };
  }),
}));

const polyp = (id: number): PublicPolyp => ({
  id, species: 'fan', seed: id, colorKey: 'coral-pink', position: [0.1, 0, 0.1],
  orientation: [0, 0, 0, 1], scale: 1, createdAt: id,
} as PublicPolyp);
const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const settle = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });
const deliver = (msg: ServerMessage): void => { for (const h of net.handlers) h(msg); };

describe('playground planting (#243)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    net.handlers.length = 0;
    net.submitPolyp.mockReset();
    net.fetchReef.mockResolvedValue({ polyps: [polyp(1)], sim: [], serverTime: 0, version: 'v1' });
    document.body.innerHTML = /<body>([\s\S]*)<script/.exec(playgroundHtml)![1]!;
    await import('./playground.js');
    await settle();
    el('gl').dispatchEvent(new MouseEvent('click', { clientX: 10, clientY: 10 }));
    expect(el<HTMLButtonElement>('growBtn').disabled).toBe(false);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const grow = async (): Promise<void> => {
    el<HTMLButtonElement>('growBtn').click();
    await settle();
  };

  test('Grow plants the coral, and a live copy of it changes nothing', async () => {
    net.submitPolyp.mockResolvedValue(polyp(2));
    await grow();
    expect(net.submitPolyp.mock.lastCall![0]).toMatchObject({ species: 'branching', position: [0.1, 0, 0.1] });
    expect(el('hint').textContent).toMatch(/Grown/);
    deliver({ type: 'polyp_added', polyp: polyp(2) });
    expect(el('hint').textContent).toMatch(/Grown/);
    expect(el<HTMLButtonElement>('growBtn').disabled).toBe(true);
  });

  test('over the limit, the hint says when to try again and Grow stays usable', async () => {
    const { RateLimitError } = await import('./net/api.js');
    net.submitPolyp.mockRejectedValue(new RateLimitError(90_000));
    await grow();
    expect(el('hint').textContent).toBe('Rate limit — try again in 90s.');
    expect(el<HTMLButtonElement>('growBtn').disabled).toBe(false);
  });

  test('a failed Grow can be tried again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    net.submitPolyp.mockRejectedValueOnce(new Error('500')).mockResolvedValueOnce(polyp(2));
    await grow();
    expect(el('hint').textContent).toMatch(/Server rejected/);
    await grow();
    expect(el('hint').textContent).toMatch(/Grown/);
  });
});
