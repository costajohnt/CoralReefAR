import type { Mesh, Object3D } from 'three';
import type { PublicPolyp, ReefState, ServerMessage, SimDelta } from '@reef/shared';
import { fetchReef } from '../net/api.js';
import { Resync } from '../net/resync.js';
import { RoomError } from '../net/room.js';
import { ReefSocket, defaultWsUrl } from '../net/ws.js';
import { EcosystemView } from '../sim/ecosystemView.js';
import type { FishSchool } from '../sim/fish.js';
import { installSway } from './currentSway.js';
import { installPulse } from './pulse.js';
import { Reef } from './reef.js';

export interface LiveReefOptions {
  fish?: FishSchool;
  /** Optional role=status line describing the reef's health. */
  healthEl?: HTMLElement | null;
  /** Spread the building of corals: `size` at a time, waiting for `next()`. */
  batch?: { size: number; next(): Promise<void> };
  /** After every successful load; `first` only once. */
  onLoaded?(state: ReefState, first: boolean): void;
  /** The reef could not be loaded. Retried unless `err` is a RoomError. */
  onLoadFailed?(err: unknown): void;
  onAdded?(polyp: PublicPolyp, node: Object3D, arrived: boolean): void;
  onRemoved?(id: number): void;
}

type ReefChange = Extract<ServerMessage, { type: 'polyp_added' | 'polyp_removed' | 'sim_update' }>;

/**
 * The reef as the server has it: loads it, follows the live feed, catches up
 * after a dropped connection, and animates it. Every surface that shows the
 * shared reef (phone AR, playground and gallery, Quest) uses this, so they
 * cannot drift apart. Corals come out complete, with sway, pulse and
 * decorations installed.
 */
export class LiveReef {
  /** Seconds; drives the sway and pulse shaders. */
  readonly clock = { value: 0 };
  /** Reef-wide bleaching (#117), shared by every coral's shader. */
  readonly bleach = { value: 0 };
  readonly reef = new Reef((mesh, polyp) => this.installEffects(mesh, polyp));
  /** Open for other message types, such as presence. */
  readonly socket = new ReefSocket(defaultWsUrl());
  private readonly eco: EcosystemView;
  private readonly sync: Resync<ReefState, ReefChange>;
  // Planted here since the last fetch began, so its answer may lack them.
  private readonly planted = new Set<number>();
  private stopped = false;

  constructor(private readonly opts: LiveReefOptions = {}) {
    this.eco = new EcosystemView({
      bleach: this.bleach,
      statusEl: opts.healthEl ?? null,
      ...(opts.fish ? { fish: opts.fish } : {}),
    });
    this.sync = new Resync({
      fetch: () => {
        this.planted.clear();
        return fetchReef();
      },
      reconcile: (state, first, stale) => this.reconcile(state, first, stale),
      apply: (msg) => this.apply(msg),
      onHello: () => this.planted.clear(),
      canRetry: (err) => !(err instanceof RoomError),
      onFailed: (err, loaded) => {
        if (loaded) console.warn('could not refresh the reef; will retry', err);
        else opts.onLoadFailed?.(err);
      },
    });
    this.socket.on((msg) => {
      if (msg.type === 'hello') this.sync.hello(msg.version);
      else if (msg.type !== 'presence') this.sync.receive(msg);
    });
  }

  /** Connect and load. Rejects if the first attempt fails with nothing shown. */
  start(): Promise<void> {
    const loading = this.sync.load();
    this.socket.connect();
    return loading;
  }

  stop(): void {
    this.stopped = true;
    this.sync.stop();
    this.socket.close();
  }

  /** Show a coral this device planted, without waiting for the feed. */
  addPolyp(polyp: PublicPolyp): void {
    this.planted.add(polyp.id);
    this.show(polyp, [], true);
  }

  /** Take away a coral this device undid. */
  removePolyp(id: number): void {
    this.hide(id);
    // A load in progress may still bring it back; then this takes it away again.
    this.sync.receive({ type: 'polyp_removed', id });
  }

  markMine(id: number): void { this.reef.markMine(id); }
  unmarkMine(id: number): void { this.reef.unmarkMine(id); }
  mineCount(): number { return this.reef.mineCount(); }

  /** `timeMs` is the frame's timestamp. */
  update(timeMs: number, dtSec: number): void {
    this.clock.value = timeMs / 1000;
    this.opts.fish?.update(dtSec);
    this.eco.update(dtSec);
    this.reef.animateGrowth(timeMs);
  }

  private apply(msg: ReefChange): void {
    if (msg.type === 'polyp_added') this.show(msg.polyp, [], true);
    else if (msg.type === 'polyp_removed') this.hide(msg.id);
    else {
      for (const delta of msg.updates) this.reef.applySim(delta);
      if (msg.simSince !== undefined) this.reef.expireSim(msg.simSince);
      this.eco.apply(msg.ecosystem);
    }
  }

  private async reconcile(state: ReefState, first: boolean, stale: boolean): Promise<void> {
    const live = new Set(state.polyps.map((p) => p.id));
    // A stale answer may lack corals planted here; a newer one follows it.
    if (!stale) for (const id of this.reef.ids()) {
      if (!live.has(id) && !this.planted.has(id)) this.hide(id);
    }
    this.eco.apply(state.ecosystem, { immediate: first });

    const simByPolyp = new Map<number, SimDelta[]>();
    for (const delta of state.sim) {
      const deltas = simByPolyp.get(delta.polypId);
      if (deltas) deltas.push(delta);
      else simByPolyp.set(delta.polypId, [delta]);
    }
    const { size, next } = this.opts.batch ?? { size: Infinity, next: async () => undefined };
    let built = 0;
    for (const polyp of state.polyps) {
      const sim = simByPolyp.get(polyp.id) ?? [];
      if (this.reef.hasPolyp(polyp.id)) {
        this.reef.setSim(polyp.id, sim);
        continue;
      }
      if (built > 0 && built % size === 0) {
        await next();
        if (this.stopped) return;
      }
      this.show(polyp, sim, !first);
      built++;
    }
    this.opts.onLoaded?.(state, first);
  }

  private show(polyp: PublicPolyp, sim: SimDelta[], arrived: boolean): void {
    if (this.stopped || this.reef.hasPolyp(polyp.id)) return;
    try {
      this.reef.addPolyp(polyp, arrived);
    } catch (err) {
      // Such as a species newer than this page. The other corals still show.
      console.error(`could not build coral ${polyp.id}`, err);
      return;
    }
    this.reef.setSim(polyp.id, sim);
    const node = this.reef.node(polyp.id);
    if (node) this.opts.onAdded?.(polyp, node, arrived);
  }

  private hide(id: number): void {
    if (!this.reef.hasPolyp(id)) return;
    this.reef.removePolyp(id);
    this.opts.onRemoved?.(id);
  }

  private installEffects(mesh: Mesh, polyp: PublicPolyp): void {
    installSway(mesh, this.clock, this.bleach);
    installPulse(mesh, this.clock, polyp.seed);
  }
}
