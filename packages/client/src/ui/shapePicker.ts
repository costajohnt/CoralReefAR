import { REEF_PALETTE } from '@reef/shared';

export interface Selection<Shape extends string> {
  shape: Shape;
  colorKey: string;
}

/**
 * The planting controls every page shares: shape buttons, colour swatches and
 * the Grow, Reroll and Cancel buttons. Shape buttons carry their value in
 * `attr`: `data-species` for the reef, `data-variant` for the tree.
 */
export class ShapePicker<Shape extends string> {
  private state: Selection<Shape>;
  private committable = false;
  private inFlight = false;
  private readonly listeners: Array<(s: Selection<Shape>) => void> = [];
  private readonly growBtn: HTMLButtonElement;
  private readonly rerollBtn: HTMLButtonElement;
  private readonly cancelBtn: HTMLButtonElement;

  constructor(
    private readonly root: HTMLElement,
    private readonly attr: 'data-species' | 'data-variant',
    private readonly shapes: readonly Shape[],
  ) {
    this.growBtn = root.querySelector<HTMLButtonElement>('#growBtn')!;
    this.rerollBtn = root.querySelector<HTMLButtonElement>('#rerollBtn')!;
    this.cancelBtn = root.querySelector<HTMLButtonElement>('#cancelBtn')!;
    this.state = { shape: shapes[0]!, colorKey: REEF_PALETTE[0]!.key };
    for (const btn of this.buttons(`[${attr}]`)) {
      btn.addEventListener('click', () => this.setShape(btn.getAttribute(attr) as Shape));
    }
    this.renderColors();
    this.highlight();
  }

  get(): Selection<Shape> { return this.state; }

  onChange(cb: (s: Selection<Shape>) => void): void { this.listeners.push(cb); }
  onCommit(cb: () => void): void { this.growBtn.addEventListener('click', cb); }
  onReroll(cb: () => void): void { this.rerollBtn.addEventListener('click', cb); }
  onCancel(cb: () => void): void { this.cancelBtn.addEventListener('click', cb); }

  setShape(shape: Shape): void {
    if (this.shapes.includes(shape)) this.select({ ...this.state, shape });
  }

  setCommittable(ok: boolean): void {
    this.committable = ok;
    this.renderActions();
  }

  setSubmitting(inFlight: boolean): void {
    this.inFlight = inFlight;
    this.renderActions();
  }

  private renderActions(): void {
    const disabled = this.inFlight || !this.committable;
    this.growBtn.textContent = this.inFlight ? 'Growing…' : 'Grow it';
    for (const btn of [this.growBtn, this.rerollBtn, this.cancelBtn]) btn.disabled = disabled;
  }

  show(): void { this.root.classList.remove('hidden'); }
  hide(): void { this.root.classList.add('hidden'); }

  setHint(text: string): void {
    const hint = this.root.querySelector('#hint');
    if (hint) hint.textContent = text;
  }

  private select(next: Selection<Shape>): void {
    if (next.shape === this.state.shape && next.colorKey === this.state.colorKey) return;
    this.state = next;
    this.highlight();
    for (const l of this.listeners) l(next);
  }

  private renderColors(): void {
    const colors = this.root.querySelector('#colors');
    if (!colors) return;
    for (const { key, hex, name } of REEF_PALETTE) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch';
      b.dataset.color = key;
      b.style.backgroundColor = hex;
      b.title = name;
      b.setAttribute('aria-label', name);
      b.addEventListener('click', () => this.select({ ...this.state, colorKey: key }));
      colors.appendChild(b);
    }
  }

  private highlight(): void {
    const mark = (btn: HTMLButtonElement, active: boolean): void => {
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    };
    for (const b of this.buttons(`[${this.attr}]`)) mark(b, b.getAttribute(this.attr) === this.state.shape);
    for (const b of this.buttons('.swatch')) mark(b, b.dataset.color === this.state.colorKey);
  }

  private buttons(selector: string): NodeListOf<HTMLButtonElement> {
    return this.root.querySelectorAll<HTMLButtonElement>(selector);
  }
}
