import { beforeEach, describe, expect, test, vi } from 'vitest';
import { REEF_PALETTE, SPECIES } from '@reef/shared';
import { ShapePicker } from './shapePicker.js';

function makeButton(attrs: Record<string, string>, text?: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'id') b.id = v;
    else if (k === 'class') b.className = v;
    else if (k === 'disabled') b.disabled = true;
    else b.setAttribute(k, v);
  }
  if (text !== undefined) b.textContent = text;
  return b;
}

function mountPickerDom(): HTMLElement {
  document.body.replaceChildren();
  const picker = document.createElement('div');
  picker.id = 'picker';

  const speciesRow = document.createElement('div');
  speciesRow.className = 'picker-row';
  speciesRow.setAttribute('role', 'group');
  speciesRow.setAttribute('aria-label', 'Species');
  speciesRow.appendChild(makeButton({ 'data-species': 'branching' }, 'Branching'));
  speciesRow.appendChild(makeButton({ 'data-species': 'fan' }, 'Fan'));
  picker.appendChild(speciesRow);

  const colors = document.createElement('div');
  colors.id = 'colors';
  colors.className = 'picker-row';
  picker.appendChild(colors);

  const actions = document.createElement('div');
  actions.className = 'picker-actions';
  actions.appendChild(makeButton({ id: 'rerollBtn', disabled: 'true' }, 'Reroll'));
  actions.appendChild(makeButton({ id: 'cancelBtn', disabled: 'true' }, 'Cancel'));
  picker.appendChild(actions);

  picker.appendChild(makeButton({ id: 'growBtn', disabled: 'true' }, 'Grow it'));

  const hint = document.createElement('p');
  hint.id = 'hint';
  hint.textContent = 'initial';
  picker.appendChild(hint);

  document.body.appendChild(picker);
  return picker;
}

describe('ShapePicker', () => {
  beforeEach(() => { document.body.replaceChildren(); });

  test('sets aria-pressed=true on the active species after construction', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    const branching = document.querySelector<HTMLButtonElement>('[data-species="branching"]')!;
    const fan = document.querySelector<HTMLButtonElement>('[data-species="fan"]')!;
    expect(branching.getAttribute('aria-pressed')).toBe('true');
    expect(fan.getAttribute('aria-pressed')).toBe('false');
    expect(p.get().shape).toBe('branching');
  });

  test('clicking a species button updates state and aria-pressed', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    const fan = document.querySelector<HTMLButtonElement>('[data-species="fan"]')!;
    fan.click();
    expect(p.get().shape).toBe('fan');
    expect(fan.getAttribute('aria-pressed')).toBe('true');
    const branching = document.querySelector<HTMLButtonElement>('[data-species="branching"]')!;
    expect(branching.getAttribute('aria-pressed')).toBe('false');
  });

  test('onChange fires for every species click', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    const seen: string[] = [];
    p.onChange((s) => seen.push(s.shape));
    document.querySelector<HTMLButtonElement>('[data-species="fan"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-species="branching"]')!.click();
    expect(seen).toEqual(['fan', 'branching']);
  });

  test('setCommittable toggles grow/reroll/cancel together', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    const grow = document.getElementById('growBtn') as HTMLButtonElement;
    const reroll = document.getElementById('rerollBtn') as HTMLButtonElement;
    const cancel = document.getElementById('cancelBtn') as HTMLButtonElement;
    p.setCommittable(true);
    expect(grow.disabled).toBe(false);
    expect(reroll.disabled).toBe(false);
    expect(cancel.disabled).toBe(false);
    p.setCommittable(false);
    expect(grow.disabled).toBe(true);
    expect(reroll.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
  });

  test('setSubmitting(true) renames Grow to Growing… and disables side actions', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    p.setCommittable(true);
    p.setSubmitting(true);
    const grow = document.getElementById('growBtn') as HTMLButtonElement;
    const reroll = document.getElementById('rerollBtn') as HTMLButtonElement;
    expect(grow.textContent).toBe('Growing…');
    expect(grow.disabled).toBe(true);
    expect(reroll.disabled).toBe(true);
    p.setSubmitting(false);
    expect(grow.textContent).toBe('Grow it');
  });

  test('setSubmitting(false) re-enables actions when committable (rejected-commit path)', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    const grow = document.getElementById('growBtn') as HTMLButtonElement;
    const reroll = document.getElementById('rerollBtn') as HTMLButtonElement;
    const cancel = document.getElementById('cancelBtn') as HTMLButtonElement;
    // Placing a ghost makes the picker committable, then a commit is attempted.
    p.setCommittable(true);
    p.setSubmitting(true);
    expect(grow.disabled).toBe(true);
    // The commit is rejected: it unwinds via setSubmitting(false) alone, with no
    // following setCommittable. The Grow button must become usable again.
    p.setSubmitting(false);
    expect(grow.disabled).toBe(false);
    expect(reroll.disabled).toBe(false);
    expect(cancel.disabled).toBe(false);
  });

  test('setSubmitting(false) keeps actions disabled when not committable', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    const grow = document.getElementById('growBtn') as HTMLButtonElement;
    p.setCommittable(false);
    p.setSubmitting(true);
    p.setSubmitting(false);
    expect(grow.disabled).toBe(true);
  });

  test('setHint updates the #hint text', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    p.setHint('now with a longer message');
    expect(document.getElementById('hint')!.textContent).toBe('now with a longer message');
  });

  test('show/hide toggles the .hidden class on the root', () => {
    const root = mountPickerDom();
    const p = new ShapePicker(root, 'data-species', SPECIES);
    p.hide();
    expect(root.classList.contains('hidden')).toBe(true);
    p.show();
    expect(root.classList.contains('hidden')).toBe(false);
  });

  test('clicking a swatch updates the colour and tells listeners', () => {
    const root = mountPickerDom();
    const p = new ShapePicker(root, 'data-species', SPECIES);
    const listener = vi.fn();
    p.onChange(listener);
    expect(root.querySelectorAll('.swatch')).toHaveLength(REEF_PALETTE.length);
    const colorKey = REEF_PALETTE[2]!.key;
    root.querySelector<HTMLButtonElement>(`.swatch[data-color="${colorKey}"]`)!.click();
    expect(listener).toHaveBeenCalledWith({ shape: 'branching', colorKey });
  });

  test('setShape ignores unknown and unchanged shapes, and reports a real change', () => {
    const p = new ShapePicker(mountPickerDom(), 'data-species', SPECIES);
    const listener = vi.fn();
    p.onChange(listener);
    p.setShape('branching');
    p.setShape('not-a-shape' as never);
    expect(listener).not.toHaveBeenCalled();
    p.setShape('fan');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('nothing re-enables the buttons while a plant is being saved', () => {
    const root = mountPickerDom();
    const p = new ShapePicker(root, 'data-species', SPECIES);
    p.setSubmitting(true);
    p.setCommittable(true);
    const grow = root.querySelector<HTMLButtonElement>('#growBtn')!;
    expect(grow.disabled).toBe(true);
    p.setSubmitting(false);
    expect(grow.disabled).toBe(false);
  });
});
