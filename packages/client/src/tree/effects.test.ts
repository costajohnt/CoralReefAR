import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PublicTreePolyp } from '@reef/shared';
import { createEffects, type EffectsDeps } from './effects.js';
import { initialState, reduce, type TreeAction, type TreeState } from './state.js';
import * as api from './api.js';

vi.mock('./api.js', () => ({
  resetTree: vi.fn(), submitTreePolyp: vi.fn(), deleteTreePolyp: vi.fn(),
}));

function setup() {
  let state: TreeState = initialState({ variant: 'forked', colorKey: 'neon-cyan' });
  const hintEl = document.createElement('p');
  const [add, remove, reset] = [vi.fn(), vi.fn(), vi.fn()];
  const dispatch = (action: TreeAction): void => {
    const prev = state;
    state = reduce(state, action);
    if (state !== prev) effects.apply(prev, state, action);
  };
  const effects = createEffects({
    placement: { showGhost: () => ({}), reset: vi.fn(), rotateGhost: vi.fn() },
    picker: { setCommittable: vi.fn(), setSubmitting: vi.fn() },
    current: () => state, hintEl, dispatch, add, remove, reset, verb: 'Tap',
  } as unknown as EffectsDeps);
  return { dispatch, hintEl, add, remove, reset, kind: () => state.kind };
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
    expect(t.add).toHaveBeenCalledWith(piece);
    expect(t.hintEl.textContent).toBe('Grown! Tap another dot to plant again.');
  });

  test('undo removes the piece without waiting for the socket', async () => {
    const t = setup();
    await plant(t);
    vi.mocked(api.deleteTreePolyp).mockResolvedValue();
    t.dispatch({ type: 'UNDO_CLICKED' });
    await settle();
    expect(t.remove).toHaveBeenCalledWith(5);
  });

  test('Clear shows what the server left', async () => {
    const t = setup();
    vi.mocked(api.resetTree).mockResolvedValue({ polyps: [piece] });
    t.dispatch({ type: 'CLEAR_CLICKED' });
    await settle();
    expect(t.reset).toHaveBeenCalledWith([piece]);
    expect(t.hintEl.textContent).toMatch(/^Cleared/);
    expect(t.kind()).toBe('idle');
  });

  test('a failed Clear says so and leaves the tree alone', async () => {
    const t = setup();
    vi.mocked(api.resetTree).mockRejectedValue(new Error('resetTree 503'));
    t.dispatch({ type: 'CLEAR_CLICKED' });
    await settle();
    expect(t.hintEl.textContent).toBe('Clear failed: resetTree 503');
    expect(t.reset).not.toHaveBeenCalled();
    expect(t.kind()).toBe('idle');
  });
});
