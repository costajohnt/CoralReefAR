import { Raycaster, type Camera, type Vector2 } from 'three';
import type { PublicTreePolyp, TreeServerMessage, TreeVariant } from '@reef/shared';
import { Resync } from '../net/resync.js';
import { RoomError, roomLabel, showRoomBadge } from '../net/room.js';
import { installSway } from '../scene/currentSway.js';
import { ShapePicker, type Selection } from '../ui/shapePicker.js';
import { TreeSocket, defaultTreeWsUrl, fetchTree, hideAdminOnlyControls, type TreeFetchResult } from './api.js';
import { createEffects, type Effects } from './effects.js';
import { AttachIndicators } from './indicators.js';
import { TreePlacement } from './placement.js';
import { installTreePulse } from './pulse.js';
import { TreeReef } from './reef.js';
import { installSeaLife, type SeaLifeController } from './seaLife.js';
import { addedPolypsInvalidateUndo, initialState, reduce, type PickerSelection, type TreeAction, type TreeState } from './state.js';

export const TREE_VARIANTS: readonly TreeVariant[] = ['forked', 'trident', 'starburst', 'claw', 'wishbone'];

export interface TreeSessionOptions {
  pickerRoot: HTMLElement;
  hintEl: HTMLElement;
  /** How this page's visitors point at things. */
  verb: 'Click' | 'Tap';
  /** Cheaper materials, for phones. */
  simple?: boolean;
}

type TreeChange = Exclude<TreeServerMessage, { type: 'tree_hello' }>;

const randomSeed = (): number => Math.floor(Math.random() * 0xffffffff);
const toSelection = ({ shape, colorKey }: Selection<TreeVariant>): PickerSelection => ({ variant: shape, colorKey });

/**
 * The shared tree and everything a visitor does with it: loading, the live
 * feed, catching up after a dropped connection, picking a spot, planting, undo
 * and clear, and the sea life. The desktop page and the AR page each add their
 * own camera and show `reef.anchor`.
 */
export class TreeSession {
  readonly reef: TreeReef;
  readonly placement: TreePlacement;
  readonly picker: ShapePicker<TreeVariant>;
  private readonly clock = { value: 0 };
  private readonly indicators = new AttachIndicators();
  private readonly seaLife: SeaLifeController;
  private readonly socket = new TreeSocket(defaultTreeWsUrl());
  private readonly sync: Resync<TreeFetchResult, TreeChange>;
  private readonly effects: Effects;
  private readonly raycaster = new Raycaster();
  private readonly undoBtn = document.getElementById('undoBtn') as HTMLButtonElement | null;
  // Planted here since the last fetch began, so its answer may lack them.
  private readonly planted = new Set<number>();
  private current: TreeState;

  constructor(private readonly opts: TreeSessionOptions) {
    this.reef = new TreeReef((mesh, polyp) => {
      installSway(mesh, this.clock);
      installTreePulse(mesh, this.clock, polyp.seed);
    }, opts.simple);
    this.placement = new TreePlacement(this.reef);
    this.reef.anchor.add(this.indicators.group, this.placement.ghostAnchor);
    this.seaLife = installSeaLife(this.reef.anchor);
    this.picker = new ShapePicker(opts.pickerRoot, 'data-variant', TREE_VARIANTS);
    this.current = initialState(toSelection(this.picker.get()));
    this.effects = createEffects({
      placement: this.placement,
      picker: this.picker,
      hintEl: opts.hintEl,
      verb: opts.verb,
      current: () => this.current,
      dispatch: (action) => this.dispatch(action),
      add: (polyp) => {
        this.planted.add(polyp.id);
        this.add([polyp]);
      },
      remove: (id) => {
        this.remove(id);
        // A load in progress may still bring it back; then this removes it again.
        this.sync.receive({ type: 'tree_polyp_removed', id });
      },
      reset: (polyps) => this.reset(polyps),
    });
    this.sync = new Resync<TreeFetchResult, TreeChange>({
      fetch: () => {
        this.planted.clear();
        return fetchTree();
      },
      reconcile: (tree, first) => this.reconcile(tree, first),
      apply: (msg) => this.apply(msg),
      onHello: () => this.planted.clear(),
      canRetry: (err) => !(err instanceof RoomError),
      onFailed: (err, loaded) => this.onLoadFailed(err, loaded),
    });
    this.socket.on((msg) => {
      if (msg.type === 'tree_hello') this.sync.hello(msg.version);
      else this.sync.receive(msg);
    });
    this.wirePicker();
    document.getElementById('clearBtn')?.addEventListener('click', () => this.dispatch({ type: 'CLEAR_CLICKED' }));
    this.undoBtn?.addEventListener('click', () => this.dispatch({ type: 'UNDO_CLICKED' }));
  }

  get state(): TreeState { return this.current; }

  /** Load the tree and follow it. Failures show in the hint and are retried. */
  start(): void {
    this.sync.load().catch(() => undefined); // onLoadFailed has it
    this.socket.connect();
  }

  stop(): void {
    this.sync.stop();
    this.socket.close();
    this.seaLife.dispose();
  }

  update(timeSec: number): void {
    this.clock.value = timeSec;
    this.seaLife.update(timeSec);
  }

  /** A click or tap at `ndc`: start a piece if it hit a glowing dot. */
  pick(ndc: Vector2, camera: Camera): void {
    this.raycaster.setFromCamera(ndc, camera);
    const hit = this.raycaster.intersectObjects(this.indicators.group.children, false)[0];
    const slot = hit?.object.userData as { parentId?: number; attachIndex?: number } | undefined;
    if (slot?.parentId === undefined || slot.attachIndex === undefined) {
      if (this.current.kind === 'idle') this.opts.hintEl.textContent = this.attachHint();
      return;
    }
    this.dispatch({ type: 'ATTACH_CLICKED', parentId: slot.parentId, attachIndex: slot.attachIndex, seed: randomSeed() });
  }

  dispatch(action: TreeAction): void {
    const prev = this.current;
    this.current = reduce(prev, action);
    if (this.current === prev) return;
    this.effects.apply(prev, this.current, action);
    // The spot may have been taken while the answer was on its way.
    if (action.type === 'COMMIT_REJECTED') this.refresh();
    if (action.type === 'COMMIT_RESOLVED' || action.type === 'UNDO_REJECTED') this.dropImpossibleUndo();
    if (this.undoBtn) this.undoBtn.disabled = !(this.current.kind === 'idle' && this.current.lastCommittedId !== null);
  }

  /** The server only deletes a piece that is still there and has no children. */
  private dropImpossibleUndo(): void {
    if (this.current.kind === 'undoing' || this.current.lastCommittedId === null) return;
    const id = this.current.lastCommittedId;
    const hasChild = [...this.reef.allPieces()].some(({ polyp }) => polyp.parentId === id);
    if (hasChild || !this.reef.getPiece(id)) this.dispatch({ type: 'LAST_COMMITTED_INVALIDATED' });
  }

  private attachHint(): string { return `${this.opts.verb} a glowing dot to attach your piece.`; }

  private wirePicker(): void {
    this.picker.onChange((selection) => {
      const { variant, colorKey } = toSelection(selection);
      if (variant !== this.current.picker.variant) this.dispatch({ type: 'VARIANT_CHOSEN', variant, seed: randomSeed() });
      if (colorKey !== this.current.picker.colorKey) this.dispatch({ type: 'COLOR_CHOSEN', colorKey });
    });
    this.picker.onReroll(() => {
      if (this.current.kind !== 'placing') return;
      const options = TREE_VARIANTS.filter((v) => v !== this.current.picker.variant);
      const variant = options[Math.floor(Math.random() * options.length)]!;
      this.dispatch({ type: 'REROLL_CLICKED', variant, seed: randomSeed() });
      this.picker.setShape(variant); // the state has it already, so this only moves the highlight
    });
    this.picker.onCancel(() => this.dispatch({ type: 'CANCEL_CLICKED' }));
    this.picker.onCommit(() => this.dispatch({ type: 'GROW_CLICKED' }));
  }

  private apply(msg: TreeChange): void {
    if (msg.type === 'tree_polyp_added') this.add([msg.polyp]);
    else if (msg.type === 'tree_polyp_removed') this.remove(msg.id);
    else {
      this.reef.clear();
      this.dispatch({ type: 'TREE_RESET_EXTERNAL' });
      this.refresh();
    }
  }

  private reconcile(tree: TreeFetchResult, first: boolean): void {
    const live = new Set(tree.polyps.map((p) => p.id));
    for (const id of this.reef.ids()) {
      if (!live.has(id) && !this.planted.has(id)) this.remove(id);
    }
    this.add(tree.polyps);
    hideAdminOnlyControls(tree.adminGated);
    if (!first) return;
    if (tree.room) this.showBadge(roomLabel(tree.room));
    if (this.current.kind === 'idle') {
      this.opts.hintEl.textContent = tree.polyps.length ? this.attachHint() : `${this.opts.verb} Clear and grow something new.`;
    }
  }

  private onLoadFailed(err: unknown, loaded: boolean): void {
    if (loaded) {
      console.warn('could not refresh the tree; will retry', err);
      return;
    }
    console.error('Failed to load tree', err);
    this.opts.hintEl.textContent = err instanceof RoomError
      ? err.message
      : 'Could not load the tree. Check your connection. Trying again…';
  }

  private showBadge(label: string): void {
    const badge = document.getElementById('mode-badge');
    if (!badge) return;
    showRoomBadge(badge, label);
    badge.style.display = 'block'; // the AR page hides it for `main`
  }

  private add(polyps: readonly PublicTreePolyp[]): void {
    // Ids only grow, so parents come before their children.
    this.reef.addPieces([...polyps].sort((a, b) => a.id - b.id));
    // The server only deletes leaves, so a child on our last piece ends its undo.
    if (addedPolypsInvalidateUndo(this.current, polyps)) this.dispatch({ type: 'LAST_COMMITTED_INVALIDATED' });
    this.refresh();
  }

  private remove(id: number): void {
    this.reef.removePiece(id);
    this.dispatch({ type: 'TREE_POLYP_REMOVED_EXTERNAL', id });
    this.refresh();
  }

  /** The server cleared the tree and answered with what is left. */
  private reset(polyps: readonly PublicTreePolyp[]): void {
    // Anything newer was planted on the new tree already, unless it is another
    // root: then someone cleared again, and this answer is the old tree.
    const oldest = Math.min(...polyps.map((p) => p.id));
    for (const { polyp } of this.reef.allPieces()) if (polyp.parentId === null && polyp.id > oldest) return;
    for (const id of this.reef.ids()) if (id < oldest) this.reef.removePiece(id);
    this.add(polyps);
  }

  /** Show the free spots, and drop a preview whose spot is gone. */
  private refresh(): void {
    const free = this.reef.getAvailableAttachPoints();
    this.indicators.refresh(free);
    const s = this.current;
    if (s.kind !== 'placing' || free.some((p) => p.parentId === s.parentId && p.index === s.attachIndex)) return;
    this.dispatch({ type: 'CANCEL_CLICKED' });
    this.opts.hintEl.textContent = `That spot is gone. ${this.opts.verb} another glowing dot.`;
  }
}
