import { SIM_MAX_PER_KIND, type SimDelta, type SimKind } from '@reef/shared';
import { stepEcosystem } from './ecosystem.js';
import type { ReefDb } from './db.js';
import type { Hub } from './hub.js';
import { MAIN_ROOM_ID } from './rooms.js';
import { counters } from './metrics-registry.js';

/**
 * Hourly background growth tick. Applies probabilistic rules to aged polyps,
 * up to SIM_MAX_PER_KIND of each decoration:
 * - Polyps older than 30 days have a small chance per tick of gaining a barnacle
 * - Polyps older than 60 days have a smaller chance of gaining algae
 * Broadcasts sim updates to connected clients.
 */
// better-sqlite3 throws synchronously on SQLITE_FULL / BUSY / IOERR. Inside a
// timer callback that is an uncaughtException and the process dies, so both
// workers run their body through this boundary and report instead of crash.
function guarded(name: string, body: () => void, onError: (err: unknown) => void): void {
  try {
    body();
  } catch (err) {
    counters.inc(`${name}_errors`);
    onError(err);
  }
}

/**
 * Whether a job whose last run is stored as `last` should run at start. The
 * workers are plain timers that begin again at every boot, so on a host that
 * stops when idle a 24 h timer might never fire. A job that never ran is due.
 */
function isOverdue(last: number | null, now: number, intervalMs: number): boolean {
  return last === null || now - last >= intervalMs;
}

export class SimWorker {
  private timer: NodeJS.Timeout | undefined;
  /** Called when a scheduled tick throws. Default logs; index.ts wires app.log. */
  onError: (err: unknown) => void = (err) => console.error('sim tick failed', err);

  constructor(
    private readonly db: ReefDb,
    private readonly hub: Hub,
    private readonly intervalMs: number,
    // Sim deltas older than this are pruned each tick. 0 disables pruning.
    private readonly retentionMs = 0,
    // Source of randomness for the probabilistic growth rolls. Defaults to
    // Math.random in production; tests inject a deterministic stream so the
    // tick outcome is exact rather than "passes with very high probability".
    private readonly rng: () => number = Math.random,
    // Injectable clock so ecosystem steps are exact in tests.
    private readonly clock: () => number = Date.now,
  ) {}

  /** Ticks once if `main` is overdue, then on every interval. */
  start(): void {
    if (this.timer) return;
    guarded('sim_tick', () => {
      const last = this.db.forRoom(MAIN_ROOM_ID).ecosystemUpdatedAt();
      if (isOverdue(last, this.clock(), this.intervalMs)) this.tick();
    }, this.onError);
    this.timer = setInterval(() => this.safeTick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** tick() behind the error boundary; what the timer runs. */
  safeTick(): void {
    guarded('sim_tick', () => { this.tick(); }, this.onError);
  }

  /**
   * One pass per live room. `main` always steps, and first, as it did before
   * rooms (#113). Any other room is skipped while archived, or once it is
   * empty and its saved ecosystem says so; an error there stops only that room.
   */
  tick(): SimDelta[] {
    const now = this.clock();
    const updates: SimDelta[] = [];
    // Databases from before the cap (#226) can hold far more.
    for (const kind of Object.keys(SIM_MAX_PER_KIND) as SimKind[]) this.db.capSim(kind, SIM_MAX_PER_KIND[kind]);
    for (const room of this.db.storage.rooms.list()) {
      const db = this.db.forRoom(room.id);
      if (room.id === MAIN_ROOM_ID) {
        updates.push(...this.tickRoom(db, now));
      } else if (room.archivedAt === null) {
        guarded('sim_tick', () => {
          if (db.countLivePolyps() === 0 && !db.getEcosystem()?.polypCount) return;
          updates.push(...this.tickRoom(db, now));
        }, this.onError);
      }
    }

    // Prune aged deltas every tick (even when nothing grew) so sim_state stays
    // bounded by the retention window rather than growing forever.
    if (this.retentionMs > 0) {
      this.db.pruneSimBefore(now - this.retentionMs);
    }
    return updates;
  }

  private tickRoom(db: ReefDb, now: number): SimDelta[] {
    const updates: SimDelta[] = [];
    const counts = db.countSim();
    // A coral that has its fill gains nothing more until something expires.
    const grow = (polypId: number, kind: SimKind, chance: number, params: () => SimDelta['params']): void => {
      if ((counts.get(`${polypId}:${kind}`) ?? 0) >= SIM_MAX_PER_KIND[kind]) return;
      if (this.rng() < chance) updates.push({ polypId, kind, createdAt: now, params: params() });
    };

    for (const { id, createdAt } of db.listPublicPolyps()) {
      const ageDays = (now - createdAt) / 86_400_000;
      if (ageDays > 30) grow(id, 'barnacle', 0.02, () => ({ u: this.rng(), v: this.rng(), size: 0.3 + this.rng() * 0.7 }));
      if (ageDays > 60) grow(id, 'algae', 0.01, () => ({ u: this.rng(), v: this.rng(), coverage: 0.1 + this.rng() * 0.3 }));
      if (ageDays > 90) grow(id, 'weather', 0.005, () => ({ variance: 0.1 + this.rng() * 0.2 }));
    }

    // Ecosystem (#117): one indexed aggregate plus a single-row upsert, so it
    // adds O(1) work on top of the per-polyp decoration pass above. Saved in
    // the same transaction as the deltas.
    const ecosystem = stepEcosystem(db.getEcosystem(), db.ecosystemInputs(now));
    db.transaction(() => {
      for (const u of updates) db.insertSim(u);
      db.saveEcosystem(ecosystem);
    });
    // Broadcast every tick (not only when decorations grew) so clients pick
    // up fish/bleaching changes. Older clients ignore the extra field.
    // `simSince` lets a screen that stays open drop what the server has expired.
    this.hub.broadcast({
      type: 'sim_update', updates, ecosystem,
      ...(this.retentionMs > 0 ? { simSince: now - this.retentionMs } : {}),
    }, db.roomId);
    return updates;
  }
}

export class SnapshotWorker {
  private timer: NodeJS.Timeout | undefined;
  /** Called when a scheduled snapshot throws. Default logs; index.ts wires app.log. */
  onError: (err: unknown) => void = (err) => console.error('snapshot failed', err);

  constructor(
    private readonly db: ReefDb,
    private readonly intervalMs: number,
    // Keep at most this many recent snapshots; older ones are pruned after each
    // new one. 0 disables pruning (keep all).
    private readonly retentionCount = 0,
  ) {}

  /** Takes a snapshot if the newest of `main` is overdue, then one every interval. */
  start(): void {
    if (this.timer) return;
    guarded('snapshot', () => {
      const last = this.db.forRoom(MAIN_ROOM_ID).lastSnapshotAt();
      if (isOverdue(last, Date.now(), this.intervalMs)) this.take();
    }, this.onError);
    this.timer = setInterval(() => this.safeTake(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** take() behind the error boundary; what the timer runs. */
  safeTake(): void {
    guarded('snapshot', () => { this.take(); }, this.onError);
  }

  /**
   * Snapshots `main` every time, as it did before rooms (#113), and any other
   * live room whose polyps changed since its last snapshot. Returns the id of
   * main's snapshot.
   */
  take(): number {
    let mainId = 0;
    for (const room of this.db.storage.rooms.list()) {
      const db = this.db.forRoom(room.id);
      if (room.id === MAIN_ROOM_ID) mainId = this.takeRoom(db);
      else if (room.archivedAt === null) {
        guarded('snapshot', () => { if (polypsChanged(db)) this.takeRoom(db); }, this.onError);
      }
    }
    return mainId;
  }

  private takeRoom(db: ReefDb): number {
    const polyps = db.listPublicPolyps();
    const sim = db.listSim();
    const ecosystem = db.getEcosystem();
    const stateJson = JSON.stringify(ecosystem ? { polyps, sim, ecosystem } : { polyps, sim });
    const id = db.insertSnapshot(polyps.length, stateJson);
    if (this.retentionCount > 0) {
      db.pruneOldSnapshots(this.retentionCount);
    }
    return id;
  }
}

/** Compares content: deletes and restores leave no timestamp to go by. */
function polypsChanged(db: ReefDb): boolean {
  const last = db.listSnapshots().at(-1);
  const polyps = db.listPublicPolyps();
  if (!last) return polyps.length > 0;
  const { polyps: before } = JSON.parse(db.getSnapshot(last.id)!.stateJson) as { polyps: unknown };
  return JSON.stringify(before) !== JSON.stringify(polyps);
}
