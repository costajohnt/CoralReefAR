import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PublicTreePolyp } from '@reef/shared';
import { createEffects, type EffectsDeps } from './effects.js';
import { initialState, reduce, type TreeAction, type TreeState } from './state.js';
import * as api from './api.js';

vi.mock('./api.js', () => ({
  fetchTree: vi.fn(), resetTree: vi.fn(), submitTreePolyp: vi.fn(), deleteTreePolyp: vi.fn(),
}));

function setup() {
  let state: TreeState = initialState({ variant: 'forked', colorKey: 'neon-cyan' });
  const hintEl = document.createElement('p');
  const treeReef = { clear: vi.fn(), removePiece: vi.fn(), getAvailableAttachPoints: () => [] };
  const addPiecesAndRefresh = vi.fn();
  const dispatch = (action: TreeAction): void => {
    const prev = state;
    state = reduce(state, action);
    if (state !== prev) effects.apply(prev, state, action);
  };
  const effects = createEffects({
    placement: { showGhost: () => ({}), reset: vi.fn(), rotateGhost: vi.fn() },
    treeReef,
    indicators: { refresh: vi.fn() },
    picker: { setCommittable: vi.fn(), setSubmitting: vi.fn() },
    hintEl, dispatch, addPiecesAndRefresh,
  } as unknown as EffectsDeps);
  return { dispatch, hintEl, treeReef, addPiecesAndRefresh, kind: () => state.kind };
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const piece = { id: 5, parentId: 1, attachIndex: 0 } as PublicTreePolyp;

async function plant(t: ReturnType<typeof setup>): Promise<void> {
  vi.mocked(api.submitTreePolyp).mockResolvedValue(piece);
  t.dispatch({ type: 'ATTACH_CLICKED', parentId: 1, attachIndex: 0, seed: 1 });
  t.dispatch({ type: 'GROW_CLICKED' });
  await settle();
}

afterEach(() => vi.clearAllMocks());

describe('tree effects (#228)', () => {
  test('your own piece appears without waiting for the socket', async () => {
    const t = setup();
    await plant(t);
    expect(t.addPiecesAndRefresh).toHaveBeenCalledWith([piece]);
    expect(t.hintEl.textContent).toMatch(/Grown/);
  });

  test('undo removes the piece without waiting for the socket', async () => {
    const t = setup();
    await plant(t);
    vi.mocked(api.deleteTreePolyp).mockResolvedValue();
    t.dispatch({ type: 'UNDO_CLICKED' });
    await settle();
    expect(t.treeReef.removePiece).toHaveBeenCalledWith(5);
  });

  test('a failed reload after Clear is not reported as success', async () => {
    const t = setup();
    vi.mocked(api.resetTree).mockResolvedValue({ polyps: [] });
    vi.mocked(api.fetchTree).mockRejectedValue(new Error('fetchTree 503'));
    t.dispatch({ type: 'CLEAR_CLICKED' });
    await settle();
    expect(t.hintEl.textContent).toMatch(/failed: fetchTree 503/);
    expect(t.kind()).toBe('idle');
  });
});
