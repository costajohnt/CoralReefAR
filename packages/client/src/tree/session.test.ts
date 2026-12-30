import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Mesh, PerspectiveCamera, type Material, Vector2, Vector3 } from 'three';
import type { PublicTreePolyp, TreeServerMessage } from '@reef/shared';
import treeHtml from '../../tree.html?raw';
import { TreeSession } from './session.js';

const piece = (id: number, parentId: number | null = null, attachIndex = 0): PublicTreePolyp => ({
  id, variant: 'starburst', seed: id, colorKey: 'neon-cyan', parentId, attachIndex, attachYaw: 0, createdAt: id,
});

let server: { polyps: PublicTreePolyp[]; version: string };
let replies: Record<string, () => unknown>;
let holdFetch: Promise<void> | null;
let sockets: Array<{ deliver(msg: TreeServerMessage): void }>;
let session: TreeSession;
const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const ids = (): number[] => session.reef.ids().sort((a, b) => a - b);
const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) await new Promise((r) => { setTimeout(r, 0); }); };

beforeEach(async () => {
  document.body.innerHTML = /<body>([\s\S]*)<script/.exec(treeHtml)![1]!;
  server = { polyps: [piece(1), piece(2, 1, 0)], version: 'v1' };
  replies = {};
  holdFetch = null;
  sockets = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const reply = replies[`${init?.method ?? 'GET'} ${new URL(url, 'http://x').pathname}`];
    const body = reply ? await reply() : { serverTime: 0, ...structuredClone(server) };
    if (!init?.method) await holdFetch;
    return { ok: true, status: 200, json: async () => body };
  }));
  vi.stubGlobal('WebSocket', class {
    constructor() { sockets.push(this); }
    private onMessage: (ev: { data: string }) => void = () => {};
    addEventListener(type: string, cb: (ev: { data: string }) => void): void {
      if (type === 'message') this.onMessage = cb;
    }
    deliver(msg: TreeServerMessage): void { this.onMessage({ data: JSON.stringify(msg) }); }
    close(): void {}
  });
  session = new TreeSession({ pickerRoot: el('picker'), hintEl: el('hint'), verb: 'Click' });
  session.start();
  await settle();
});
afterEach(() => {
  session.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Aim straight at a free attach point of piece `parentId` and click it. */
function clickDot(parentId: number): number {
  const slot = session.reef.getAvailableAttachPoints().find((p) => p.parentId === parentId)!;
  const camera = new PerspectiveCamera(50, 1, 0.0001, 20);
  // From outside the dot's 18 mm hit sphere, along the direction it faces.
  const { anchor } = session.reef;
  anchor.updateMatrixWorld(true);
  camera.position.copy(anchor.localToWorld(slot.worldPos.clone().addScaledVector(slot.worldNormal, 0.03)));
  camera.lookAt(anchor.localToWorld(slot.worldPos.clone()));
  camera.updateMatrixWorld(true);
  // Whether the pieces would touch depends on random shapes; not tested here.
  vi.spyOn(session.reef, 'allWorldBoxes').mockImplementation(function* () { /* none */ });
  session.pick(new Vector2(0, 0), camera);
  expect(session.state).toMatchObject({ kind: 'placing', blocked: false, parentId, attachIndex: slot.index });
  return slot.index;
}

describe('TreeSession', () => {
  test('loads the tree and says what to do', () => {
    expect(ids()).toEqual([1, 2]);
    expect(el('hint').textContent).toBe('Click a glowing dot to attach your piece.');
  });

  test('catches up after a reconnect', async () => {
    server = { polyps: [piece(1), piece(3, 1, 1)], version: 'v2' };
    sockets[0]!.deliver({ type: 'tree_hello', polypCount: 2, serverTime: 0, version: 'v2' });
    await settle();
    expect(ids()).toEqual([1, 3]);
  });

  test('plant and undo show at once and survive a reload that started earlier', async () => {
    const attachIndex = clickDot(1);
    let release!: () => void;
    holdFetch = new Promise((r) => { release = r; });
    sockets[0]!.deliver({ type: 'tree_hello', polypCount: 2, serverTime: 0, version: 'v2' });
    replies['POST /api/tree/polyp'] = () => piece(9, 1, attachIndex);
    el<HTMLButtonElement>('growBtn').click();
    await settle();
    expect(ids()).toEqual([1, 2, 9]);
    release();
    await settle();
    expect(ids()).toEqual([1, 2, 9]);

    server = { polyps: [piece(1), piece(2, 1, 0), piece(9, 1, attachIndex)], version: 'v3' };
    holdFetch = new Promise((r) => { release = r; });
    sockets[0]!.deliver({ type: 'tree_hello', polypCount: 3, serverTime: 0, version: 'v4' });
    replies['DELETE /api/tree/polyp/9'] = () => ({});
    expect(el<HTMLButtonElement>('undoBtn').disabled).toBe(false);
    el<HTMLButtonElement>('undoBtn').click();
    await settle();
    expect(ids()).toEqual([1, 2]);
    server = { polyps: [piece(1), piece(2, 1, 0), piece(9, 1, attachIndex)], version: 'v4' };
    release();
    await settle();
    expect(ids()).toEqual([1, 2]);
    expect(el<HTMLButtonElement>('undoBtn').disabled).toBe(true);
  });

  test('after a failed Grow the hint says why and Grow works again', async () => {
    const attachIndex = clickDot(1);
    replies['POST /api/tree/polyp'] = () => { throw new Error('offline'); };
    el<HTMLButtonElement>('growBtn').click();
    await settle();
    expect(el('hint').textContent).toMatch(/^Grow failed:/);
    expect(el<HTMLButtonElement>('growBtn').disabled).toBe(false);
    expect(el('growBtn').textContent).toBe('Grow it');
    replies['POST /api/tree/polyp'] = () => piece(9, 1, attachIndex);
    el<HTMLButtonElement>('growBtn').click();
    await settle();
    expect(ids()).toEqual([1, 2, 9]);
  });

  test('a failed Grow whose spot was taken meanwhile asks for another', async () => {
    const attachIndex = clickDot(1);
    replies['POST /api/tree/polyp'] = () => { throw new Error('taken'); };
    el<HTMLButtonElement>('growBtn').click();
    sockets[0]!.deliver({ type: 'tree_polyp_added', polyp: piece(5, 1, attachIndex) });
    await settle();
    expect(session.state.kind).toBe('idle');
    expect(el('hint').textContent).toMatch(/That spot is gone/);
  });

  test('Clear during a Grow leaves the buttons working', async () => {
    clickDot(1);
    replies['POST /api/tree/polyp'] = () => { throw new Error('gone'); };
    replies['POST /api/tree/reset'] = () => ({ polyps: [piece(10)] });
    el<HTMLButtonElement>('growBtn').click();
    el<HTMLButtonElement>('clearBtn').click();
    await settle();
    expect(ids()).toEqual([10]); // from the answer alone
    expect(el('hint').textContent).toMatch(/^Cleared/);
    clickDot(10);
    expect(el<HTMLButtonElement>('growBtn').disabled).toBe(false);
  });

  test('choosing another shape while a Grow is on its way does not lock the page', async () => {
    const attachIndex = clickDot(1);
    replies['POST /api/tree/polyp'] = () => piece(9, 1, attachIndex);
    el<HTMLButtonElement>('growBtn').click();
    document.querySelector<HTMLButtonElement>('[data-variant][aria-pressed="false"]')!.click();
    await settle();
    expect(session.state.kind).toBe('idle');
    expect(el('hint').textContent).toMatch(/^Grown!/);
    expect(el('growBtn').textContent).toBe('Grow it');
  });

  test('a late Grow answer does not settle the next Grow', async () => {
    let answerFirst: (body: object) => void = () => {};
    clickDot(1);
    replies['POST /api/tree/polyp'] = () => new Promise((r) => { answerFirst = r; });
    el<HTMLButtonElement>('growBtn').click();
    await settle();
    sockets[0]!.deliver({ type: 'tree_reset' });
    sockets[0]!.deliver({ type: 'tree_polyp_added', polyp: piece(12) });
    clickDot(12);
    replies['POST /api/tree/polyp'] = () => new Promise(() => {});
    el<HTMLButtonElement>('growBtn').click();
    await settle();
    answerFirst(piece(9, 1, 0));
    await settle();
    expect(session.state.kind).toBe('submitting');
  });

  test('a reset during an Undo says so, and the late answer changes nothing', async () => {
    const attachIndex = clickDot(1);
    replies['POST /api/tree/polyp'] = () => piece(9, 1, attachIndex);
    el<HTMLButtonElement>('growBtn').click();
    await settle();
    replies['DELETE /api/tree/polyp/9'] = () => { throw new Error('404'); };
    el<HTMLButtonElement>('undoBtn').click();
    sockets[0]!.deliver({ type: 'tree_reset' });
    await settle();
    expect(el('hint').textContent).toBe('Tree was reset by another user.');
  });

  test('phones get the plain material for pieces and preview', async () => {
    session.stop();
    session = new TreeSession({ pickerRoot: el('picker'), hintEl: el('hint'), verb: 'Tap', simple: true });
    session.start();
    await settle();
    clickDot(1);
    const materials = new Set<string>();
    for (const root of [session.reef.getPiece(1)!, session.placement.ghostAnchor]) {
      root.traverse((o) => { if (o instanceof Mesh) materials.add((o.material as Material).type); });
    }
    expect(materials.size).toBeGreaterThan(0);
    expect(materials).not.toContain('MeshPhysicalMaterial');
  });

  test('a late Clear answer does not bring back a tree that was cleared again', async () => {
    replies['POST /api/tree/reset'] = () => ({ polyps: [piece(10)] });
    el<HTMLButtonElement>('clearBtn').click();
    sockets[0]!.deliver({ type: 'tree_reset' });
    sockets[0]!.deliver({ type: 'tree_polyp_added', polyp: piece(12) });
    await settle();
    expect(ids()).toEqual([12]);
  });

  test('dots and preview move with the anchor, as on the AR page', () => {
    session.reef.anchor.position.set(1, 2, 3);
    session.reef.anchor.scale.setScalar(5);
    clickDot(1);
    const ghost = session.placement.ghostAnchor.children[0]!;
    const { parentId, attachIndex } = session.state as { parentId: number; attachIndex: number };
    const spot = session.reef.getAvailableAttachPoints().find((p) => p.parentId === parentId && p.index === attachIndex)!;
    const expected = session.reef.anchor.localToWorld(spot.worldPos.clone());
    expect(ghost.getWorldPosition(new Vector3()).distanceTo(expected)).toBeLessThan(1e-4);
  });

  test('a preview goes away when someone else takes its spot', () => {
    const attachIndex = clickDot(1);
    sockets[0]!.deliver({ type: 'tree_polyp_added', polyp: piece(5, 1, attachIndex) });
    expect(session.state.kind).toBe('idle');
    expect(el('hint').textContent).toMatch(/That spot is gone/);
  });

  test('Clear keeps a piece that was planted on the new tree before the answer came', async () => {
    replies['POST /api/tree/reset'] = () => ({ polyps: [piece(10)] });
    el<HTMLButtonElement>('clearBtn').click();
    sockets[0]!.deliver({ type: 'tree_reset' });
    sockets[0]!.deliver({ type: 'tree_polyp_added', polyp: piece(10) });
    sockets[0]!.deliver({ type: 'tree_polyp_added', polyp: piece(11, 10, 0) });
    await settle();
    expect(ids()).toEqual([10, 11]);
  });

  test('Reroll changes the shape and highlights it', () => {
    clickDot(1);
    el<HTMLButtonElement>('rerollBtn').click();
    const { variant } = session.state.picker;
    expect(variant).not.toBe('forked');
    expect(document.querySelector('[data-variant].active')!.getAttribute('data-variant')).toBe(variant);
    expect(session.state.kind).toBe('placing');
  });
});
