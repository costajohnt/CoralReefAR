/**
 * Session lifecycle and reef loading for QuestApp: exits and failures at each
 * await point (#225), and the batched initial load (#237). Every exit test
 * ends by entering MR again and loading a reef, because an app that reports
 * `idle` but cannot plant a second time is still broken.
 *
 * happy-dom has no WebGL2, so a stub renderer is installed after start() and
 * the tests call onXRFrame themselves.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { InstancedMesh, Light, Scene } from 'three';
import type { PublicPolyp, ServerMessage, SimDelta } from '@reef/shared';
import { generatePolyp } from '@reef/generator';
import type { ComposeController } from './composeController.js';
import { QuestApp } from './questApp.js';
import { HotspotLayer } from './hotspotLayer.js';
import type { PlacedReef } from './placedReef.js';
import { BARNACLES_NAME } from '../scene/simDecor.js';

vi.mock('@reef/generator', async (importOriginal) => {
  const real = await importOriginal<typeof import('@reef/generator')>();
  return { ...real, generatePolyp: vi.fn(real.generatePolyp) };
});

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const HANDLE_KEY = 'reef.questAnchorHandle';

interface Internal {
  scene: Scene;
  renderer: unknown;
  session: unknown;
  placed: PlacedReef | null;
  onXRFrame(f: XRFrame): void;
}
const peek = (app: QuestApp): Internal => app as unknown as Internal;

/** Bulbous has exactly one tip, so hotspots map one to one onto corals. */
const coral = (id: number): PublicPolyp => ({
  id, species: 'bulbous', seed: id, colorKey: 'coral-pink',
  position: [0, 0, 0], orientation: [0, 0, 0, 1], scale: 1, createdAt: 0,
});
const barnacle = (polypId: number, createdAt = 0): SimDelta => ({ polypId, kind: 'barnacle', params: { size: 1, u: 0, v: 0 }, createdAt });
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

const reefResponse = (polyps: PublicPolyp[], sim: SimDelta[] = []) => ({
  ok: true, status: 200, json: async () => ({ polyps, sim, serverTime: 0 }),
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settle = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });
const makeAnchor = (over: object = {}) => ({ anchorSpace: {}, delete: vi.fn(), ...over });

function makeSession(over: object = {}) {
  const handlers = new Map<string, (ev: unknown) => void>();
  const session = {
    addEventListener: (name: string, cb: (ev: unknown) => void): void => { handlers.set(name, cb); },
    requestReferenceSpace: vi.fn().mockResolvedValue({}),
    end: vi.fn().mockResolvedValue(undefined),
    inputSources: [],
    ...over,
  };
  return {
    session,
    exit: (): void => handlers.get('end')!(undefined),
    pinch: (): void => handlers.get('selectstart')!({
      frame: { getPose: () => ({ transform: { matrix: IDENTITY } }) },
      inputSource: { handedness: 'right', targetRaySpace: {} },
    }),
  };
}
type FakeSession = ReturnType<typeof makeSession>;

const requestSession = vi.fn();
const fetchMock = vi.fn();
let sockets: Array<{ closed: boolean; deliver(msg: ServerMessage): void }> = [];
const openSockets = (): number => sockets.filter((s) => !s.closed).length;

function makeApp() {
  const ui = { button: document.createElement('button'), status: document.createElement('div') };
  return { app: new QuestApp(ui), ui };
}

/** start() plus the renderer happy-dom cannot provide. */
async function enter(app: QuestApp, s: FakeSession): Promise<void> {
  requestSession.mockResolvedValueOnce(s.session);
  await app.start();
  peek(app).renderer = { render: vi.fn(), dispose: vi.fn(), domElement: document.createElement('canvas') };
}

function frame(app: QuestApp, createAnchor?: () => Promise<unknown>): void {
  peek(app).onXRFrame({
    predictedDisplayTime: 16,
    getViewerPose: () => null,
    getPose: () => ({ transform: { matrix: IDENTITY } }),
    createAnchor,
  } as unknown as XRFrame);
}

const coralIds = (app: QuestApp): number[] =>
  [...(peek(app).placed?.live.reef.all() ?? [])].map((o) => (o.userData.polyp as PublicPolyp).id).sort((a, b) => a - b);
const hotspotIds = (app: QuestApp): number[] => (peek(app).placed?.hotspots.hotspots() ?? [])
  .map((h) => HotspotLayer.decodeHotspotId(h.userData.hotspotId as number).polypId).sort((a, b) => a - b);

/** Run frames until the initial load is over. Returns the coral count after each frame. */
async function finishLoading(app: QuestApp): Promise<number[]> {
  const counts = [coralIds(app).length];
  for (let i = 0; i < 100 && app.state === 'loading'; i++) {
    frame(app);
    await settle();
    counts.push(coralIds(app).length);
  }
  return counts;
}

async function expectFreshEntryWorks(app: QuestApp): Promise<void> {
  fetchMock.mockImplementation(async () => reefResponse(range(3).map(coral)));
  const s = makeSession();
  await enter(app, s);
  expect(app.state).toBe('placement');
  s.pinch();
  expect(app.state).toBe('loading');
  frame(app, async () => makeAnchor());
  await settle();
  await finishLoading(app);
  expect(app.state).toBe('interactive');
  expect(coralIds(app)).toEqual([1, 2, 3]);
}

beforeEach(() => {
  requestSession.mockReset();
  fetchMock.mockReset().mockImplementation(async () => reefResponse(range(3).map(coral)));
  vi.mocked(generatePolyp).mockClear();
  sockets = [];
  (navigator as Navigator & { xr?: XRSystem }).xr = { requestSession } as unknown as XRSystem;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('WebSocket', class {
    static OPEN = 1;
    readyState = 1;
    closed = false;
    constructor() { sockets.push(this); }
    private onMessage: (ev: { data: string }) => void = () => {};
    addEventListener(type: string, cb: (ev: { data: string }) => void): void {
      if (type === 'message') this.onMessage = cb;
    }
    deliver(msg: ServerMessage): void { this.onMessage({ data: JSON.stringify(msg) }); }
    send(): void {}
    close(): void { this.closed = true; }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.removeItem(HANDLE_KEY);
  window.history.replaceState({}, '', '/');
});

describe('QuestApp scene (#221)', () => {
  it('has lights and no fog', () => {
    const { scene } = peek(makeApp().app);
    expect(scene.children.filter((c) => (c as Light).isLight).length).toBeGreaterThan(0);
    expect(scene.fog).toBeNull();
  });
});

describe('QuestApp failed and interrupted starts (#225)', () => {
  it('starts again after the permission prompt was dismissed', async () => {
    const { app, ui } = makeApp();
    requestSession.mockRejectedValueOnce(new Error('dismissed'));
    await app.start();
    expect(app.state).toBe('error');
    expect(ui.status.textContent).toMatch(/dismissed/);
    await expectFreshEntryWorks(app);
  });

  it('starts again after setup failed, even if the failed session reports its end late', async () => {
    const { app } = makeApp();
    const broken = makeSession({ requestReferenceSpace: vi.fn().mockRejectedValue(new Error('no space')) });
    requestSession.mockResolvedValueOnce(broken.session);
    await app.start();
    expect(app.state).toBe('error');
    expect(broken.session.end).toHaveBeenCalledTimes(1);
    await expectFreshEntryWorks(app);
    broken.exit();
    expect(app.state).toBe('interactive');
  });

  it.each(['resolves', 'rejects'] as const)('exit while the reference space is pending, which then %s', async (outcome) => {
    const { app } = makeApp();
    const space = deferred<object>();
    const s = makeSession({ requestReferenceSpace: vi.fn(() => space.promise) });
    requestSession.mockResolvedValueOnce(s.session);
    const started = app.start();
    await settle();
    s.exit();
    if (outcome === 'resolves') space.resolve({}); else space.reject(new Error('session ended'));
    await started;
    expect(app.state).toBe('idle');
    await expectFreshEntryWorks(app);
  });

  it.each(['resolves', 'rejects'] as const)('exit during fetchReef, which then %s', async (outcome) => {
    const { app, ui } = makeApp();
    const reef = deferred<unknown>();
    fetchMock.mockImplementation(() => reef.promise);
    const s = makeSession();
    await enter(app, s);
    s.pinch();
    frame(app, async () => makeAnchor());
    await settle();
    expect(app.state).toBe('loading');
    s.exit();
    if (outcome === 'resolves') reef.resolve(reefResponse([coral(1)])); else reef.reject(new Error('offline'));
    await settle();
    expect(app.state).toBe('idle');
    expect(ui.status.textContent).not.toMatch(/Could not load/);
    expect(openSockets()).toBe(0);
    await expectFreshEntryWorks(app);
  });

  it('a fetch from an ended session leaves the next session alone', async () => {
    const { app } = makeApp();
    const stale = deferred<unknown>();
    fetchMock.mockImplementation(() => stale.promise);
    const first = makeSession();
    await enter(app, first);
    first.pinch();
    frame(app, async () => makeAnchor());
    await settle();
    first.exit();
    await expectFreshEntryWorks(app);
    stale.reject(new Error('offline'));
    await settle();
    expect(app.state).toBe('interactive');
    expect(coralIds(app)).toEqual([1, 2, 3]);
    expect(openSockets()).toBe(1);
  });

  it.each(['resolves', 'rejects'] as const)('exit during createAnchor, which then %s', async (outcome) => {
    const { app, ui } = makeApp();
    const pending = deferred<unknown>();
    const anchor = makeAnchor();
    const s = makeSession();
    await enter(app, s);
    s.pinch();
    frame(app, () => pending.promise);
    s.exit();
    if (outcome === 'resolves') pending.resolve(anchor); else pending.reject(new Error('session ended'));
    await settle();
    expect(app.state).toBe('idle');
    expect(ui.status.textContent).not.toMatch(/Anchor failed/);
    expect(anchor.delete).toHaveBeenCalledTimes(outcome === 'resolves' ? 1 : 0);
    expect(fetchMock).not.toHaveBeenCalled();
    await expectFreshEntryWorks(app);
  });

  it('exit while the anchor is being saved', async () => {
    window.history.replaceState({}, '', '/?persist=1');
    const { app } = makeApp();
    const handle = deferred<string>();
    const s = makeSession();
    await enter(app, s);
    s.pinch();
    frame(app, async () => makeAnchor({ requestPersistentHandle: () => handle.promise }));
    await settle();
    s.exit();
    handle.resolve('late');
    await settle();
    expect(app.state).toBe('idle');
    expect(fetchMock).not.toHaveBeenCalled();
    await expectFreshEntryWorks(app);
  });

  // The WebXR spec rejects a session's outstanding promises before it queues
  // the `end` event, so both orders have to keep the handle.
  it.each(['before', 'after'] as const)('keeps the saved anchor when restore rejects %s the end event', async (order) => {
    window.history.replaceState({}, '', '/?persist=1');
    window.localStorage.setItem(HANDLE_KEY, 'saved');
    const { app, ui } = makeApp();
    const restore = deferred<unknown>();
    const s = makeSession({ restorePersistentAnchor: () => restore.promise });
    await enter(app, s);
    frame(app);
    expect(app.state).toBe('loading');
    if (order === 'after') s.exit();
    restore.reject(new Error('session ended'));
    await settle();
    if (order === 'before') s.exit();
    await settle();
    expect(window.localStorage.getItem(HANDLE_KEY)).toBe('saved');
    expect(app.state).toBe('idle');
    expect(ui.status.textContent).not.toMatch(/Could not restore/);
    await expectFreshEntryWorks(app);
  });

  it('exit during restore releases the anchor that arrives late and keeps the handle', async () => {
    window.history.replaceState({}, '', '/?persist=1');
    window.localStorage.setItem(HANDLE_KEY, 'saved');
    const { app } = makeApp();
    const restore = deferred<unknown>();
    const anchor = makeAnchor();
    const s = makeSession({ restorePersistentAnchor: () => restore.promise });
    await enter(app, s);
    frame(app);
    s.exit();
    restore.resolve(anchor);
    await settle();
    expect(anchor.delete).toHaveBeenCalledTimes(1);
    expect(app.state).toBe('idle');
    expect(window.localStorage.getItem(HANDLE_KEY)).toBe('saved');
    await expectFreshEntryWorks(app);
  });

  it.each(['anchor', 'reef'] as const)('a live %s failure can be left by exiting and entering again', async (what) => {
    const { app } = makeApp();
    if (what === 'reef') fetchMock.mockRejectedValueOnce(new Error('offline'));
    const s = makeSession();
    await enter(app, s);
    s.pinch();
    frame(app, async () => {
      if (what === 'anchor') throw new Error('no anchors');
      return makeAnchor();
    });
    await settle();
    expect(app.state).toBe('error');
    s.exit();
    expect(app.state).toBe('idle');
    await expectFreshEntryWorks(app);
  });

  it('a plant that fails after exit does not reopen the overlay', async () => {
    const { app } = makeApp();
    await expectFreshEntryWorks(app);
    const internal = app as unknown as {
      composer: ComposeController;
      commitCompose(): void;
      overlay: { visible: boolean };
      handleSessionEnd(): void;
    };
    const { Vector3 } = await import('three');
    fetchMock.mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    internal.composer.begin(peek(app).placed!, new Vector3(0.1, 0.1, 0.1), 0);
    internal.commitCompose();
    internal.handleSessionEnd();
    await settle();
    await settle();
    expect(internal.overlay.visible).toBe(false);
  });
});

describe('QuestApp initial load (#237)', () => {
  /** Enter, plant, and stop after the first batch. */
  async function startLoading(polyps: PublicPolyp[], sim: SimDelta[] = []) {
    fetchMock.mockImplementation(async () => reefResponse(polyps, sim));
    const { app } = makeApp();
    const s = makeSession();
    await enter(app, s);
    s.pinch();
    frame(app, async () => makeAnchor());
    await settle();
    return { app, s };
  }

  it('generates each coral once and gives every coral its hotspots', async () => {
    const { app } = await startLoading(range(9).map(coral));
    await finishLoading(app);
    expect(app.state).toBe('interactive');
    expect(coralIds(app)).toEqual(range(9));
    expect(hotspotIds(app)).toEqual(range(9));
    expect(generatePolyp).toHaveBeenCalledTimes(9);
  });

  it('spreads a large reef over many frames', async () => {
    const { app } = await startLoading(range(20).map(coral));
    expect(app.state).toBe('loading');
    const counts = await finishLoading(app);
    expect(counts.at(-1)).toBe(20);
    counts.forEach((n, i) => expect(n - (counts[i - 1] ?? 0)).toBeLessThanOrEqual(2));
  });

  it('applies live messages that arrive mid-load after the snapshot, in order', async () => {
    const { app } = await startLoading(range(12).map(coral), [barnacle(9, 1), barnacle(9, 2)]);
    expect(app.state).toBe('loading');
    const live = sockets[0]!;
    live.deliver({ type: 'polyp_removed', id: 1 }); // already built
    live.deliver({ type: 'polyp_removed', id: 12 }); // still waiting
    live.deliver({ type: 'polyp_added', polyp: coral(13) });
    live.deliver({ type: 'polyp_removed', id: 11 });
    live.deliver({ type: 'polyp_added', polyp: coral(11) }); // undone, then restored
    live.deliver({ type: 'sim_update', updates: [barnacle(9, 3), barnacle(13, 3)] });
    await finishLoading(app);
    expect(app.state).toBe('interactive');
    const expected = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13];
    expect(coralIds(app)).toEqual(expected);
    expect(hotspotIds(app)).toEqual(expected);
    const barnacles = (id: number): number =>
      (peek(app).placed!.live.reef.node(id)!.getObjectByName(BARNACLES_NAME) as InstancedMesh).count;
    expect(barnacles(9)).toBe(3);
    expect(barnacles(13)).toBe(1);
    // After the load, messages apply at once again.
    live.deliver({ type: 'polyp_removed', id: 2 });
    expect(coralIds(app)).not.toContain(2);
    expect(hotspotIds(app)).not.toContain(2);
  });

  it('exit between batches stops the load', async () => {
    const { app, s } = await startLoading(range(20).map(coral));
    expect(app.state).toBe('loading');
    s.exit();
    await settle();
    expect(app.state).toBe('idle');
    expect(hotspotIds(app)).toEqual([]);
    expect(vi.mocked(generatePolyp).mock.calls.length).toBeLessThan(20);
    await expectFreshEntryWorks(app);
  });

  it('a coral that fails to build mid-load is left out, and the rest of the reef still loads', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app, s } = await startLoading(range(20).map(coral));
    expect(app.state).toBe('loading');
    vi.mocked(generatePolyp).mockImplementationOnce(() => { throw new Error('bad coral'); });
    for (let i = 0; i < 20; i++) {
      frame(app);
      await settle();
    }
    expect(app.state).toBe('interactive');
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/could not build coral/), expect.any(Error));
    s.exit();
    await expectFreshEntryWorks(app);
  });
});
