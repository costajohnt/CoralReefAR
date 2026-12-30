import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { InstancedMesh, Mesh } from 'three';
import type { PublicPolyp, ReefState, ServerMessage, SimDelta } from '@reef/shared';
import { LiveReef, type LiveReefOptions } from './liveReef.js';
import { BARNACLES_NAME } from './simDecor.js';

const coral = (id: number): PublicPolyp => ({
  id, species: 'bulbous', seed: id, colorKey: 'coral-pink',
  position: [0, 0, 0], orientation: [0, 0, 0, 1], scale: 1, createdAt: 0,
});
const barnacle = (polypId: number, createdAt: number): SimDelta =>
  ({ polypId, kind: 'barnacle', params: { size: 1, u: 0, v: 0 }, createdAt });

let server: Partial<ReefState> & { polyps: PublicPolyp[] };
let sockets: Array<{ deliver(msg: ServerMessage): void }>;
let holdFetch: Promise<void> | null;
const live: LiveReef[] = [];

beforeEach(() => {
  server = { polyps: [coral(1), coral(2)], sim: [], version: 'v1' };
  sockets = [];
  holdFetch = null;
  vi.stubGlobal('fetch', vi.fn(async () => {
    const body = JSON.stringify({ sim: [], serverTime: 0, ...server });
    await holdFetch;
    return { ok: true, status: 200, json: async () => JSON.parse(body) as unknown };
  }));
  vi.stubGlobal('WebSocket', class {
    constructor() { sockets.push(this); }
    private onMessage: (ev: { data: string }) => void = () => {};
    addEventListener(type: string, cb: (ev: { data: string }) => void): void {
      if (type === 'message') this.onMessage = cb;
    }
    deliver(msg: ServerMessage): void { this.onMessage({ data: JSON.stringify(msg) }); }
    close(): void {}
  });
});
afterEach(() => {
  live.splice(0).forEach((l) => l.stop());
  vi.unstubAllGlobals();
});

async function start(opts: LiveReefOptions = {}): Promise<LiveReef> {
  const l = new LiveReef(opts);
  live.push(l);
  await l.start();
  return l;
}
const ids = (l: LiveReef): number[] => l.reef.ids().sort((a, b) => a - b);
const barnacles = (l: LiveReef, id: number): number =>
  (l.reef.node(id)!.getObjectByName(BARNACLES_NAME) as InstancedMesh | undefined)?.count ?? 0;
const hello = (version?: string): ServerMessage =>
  ({ type: 'hello', polypCount: 0, serverTime: 0, ...(version ? { version } : {}) });

describe('LiveReef', () => {
  test('corals come out finished, whether loaded, planted here or sent by the feed', async () => {
    const l = await start();
    l.addPolyp(coral(3));
    sockets[0]!.deliver({ type: 'polyp_added', polyp: coral(4) });
    expect(ids(l)).toEqual([1, 2, 3, 4]);
    const plain = Object.prototype.hasOwnProperty;
    for (const node of l.reef.all()) {
      expect(plain.call((node as Mesh).material, 'onBeforeCompile')).toBe(true);
    }
  });

  test('catches up after a reconnect: what was planted, removed and grown meanwhile', async () => {
    const onAdded = vi.fn();
    const onRemoved = vi.fn();
    const l = await start({ onAdded, onRemoved });
    onAdded.mockClear();
    server = { polyps: [coral(2), coral(3)], sim: [barnacle(2, 5)], version: 'v2' };
    sockets[0]!.deliver(hello('v2'));
    await vi.waitFor(() => expect(ids(l)).toEqual([2, 3]));
    expect(barnacles(l, 2)).toBe(1);
    expect(onAdded.mock.calls.map(([p, , arrived]) => [(p as PublicPolyp).id, arrived])).toEqual([[3, true]]);
    expect(onRemoved.mock.calls).toEqual([[1]]);
  });

  test('a coral this page cannot build does not hide the others', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    server.polyps = [coral(1), { ...coral(2), species: 'future' as PublicPolyp['species'] }, coral(3)];
    const onLoaded = vi.fn();
    const l = await start({ onLoaded });
    expect(ids(l)).toEqual([1, 3]);
    expect(onLoaded).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  test('loading the same decorations again changes nothing', async () => {
    server.sim = [barnacle(1, 5), { ...barnacle(1, 6), kind: 'algae' }];
    const l = await start();
    const tint = ((l.reef.node(1) as Mesh).material as unknown as { color: { getHex(): number } }).color;
    const before = tint.getHex();
    sockets[0]!.deliver(hello());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await new Promise((r) => { setTimeout(r, 0); });
    sockets[0]!.deliver({ type: 'sim_update', updates: [barnacle(1, 5)] });
    expect(barnacles(l, 1)).toBe(1);
    expect(tint.getHex()).toBe(before);
  });

  test('a decoration that expired on the server leaves a screen that stays open', async () => {
    server.sim = [barnacle(1, 5), barnacle(1, 50)];
    const l = await start();
    sockets[0]!.deliver({ type: 'sim_update', updates: [], simSince: 10 });
    expect(barnacles(l, 1)).toBe(1);
  });

  test('a coral planted or undone here during a reload keeps that state', async () => {
    const l = await start();
    let release!: () => void;
    holdFetch = new Promise((r) => { release = r; });
    sockets[0]!.deliver(hello('v2')); // the answer will still have 2 and lack 3
    l.addPolyp(coral(3));
    l.removePolyp(2);
    expect(ids(l)).toEqual([1, 3]);
    release();
    await vi.waitFor(() => expect(l.reef.hasPolyp(2)).toBe(false));
    await new Promise((r) => { setTimeout(r, 0); });
    expect(ids(l)).toEqual([1, 3]);
  });

  test('an old first answer does not take away a coral planted meanwhile', async () => {
    const onRemoved = vi.fn();
    const l = new LiveReef({ onRemoved });
    live.push(l);
    let release!: () => void;
    holdFetch = new Promise((r) => { release = r; });
    const loading = l.start(); // this answer will lack 3
    l.addPolyp(coral(3));
    sockets[0]!.deliver(hello('v2'));
    server = { polyps: [coral(1), coral(2), coral(3)], version: 'v2' };
    release();
    await loading;
    expect(ids(l)).toEqual([1, 2, 3]);
    expect(onRemoved).not.toHaveBeenCalled();
  });

  test('stopping between batches ends the load', async () => {
    server.polyps = [1, 2, 3, 4, 5].map(coral);
    const onLoaded = vi.fn();
    const l: LiveReef = new LiveReef({ onLoaded, batch: { size: 2, next: async () => { l.stop(); } } });
    await l.start();
    expect(ids(l)).toEqual([1, 2]);
    expect(onLoaded).not.toHaveBeenCalled();
  });
});
