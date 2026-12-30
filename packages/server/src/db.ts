import type Database from 'better-sqlite3';
import type { EcosystemState, Polyp, PublicPolyp, SimDelta, SimKind, Species } from '@reef/shared';
import type { EcosystemInputs } from './ecosystem.js';
import { MAIN_ROOM_ID } from './rooms.js';
import { Storage } from './storage.js';

export interface ReefStats {
  total: number;
  uniqueDevices: number;
  /**
   * Distinct browsers that planted with an owner token (#112). Unlike
   * uniqueDevices, which counts device hashes salted per rate-limit window
   * (so one visitor across several hours counts several times), this is
   * stable per browser. Unowned rows from older clients aren't counted.
   */
  contributors: number;
  /** Server time (ms) the counts were computed at; lets clients merge live deltas. */
  asOf: number;
  firstAt: number | null;
  lastAt: number | null;
  last24h: number;
  last7d: number;
  bySpecies: Record<string, number>;
}

export interface PolypRow {
  id: number;
  species: string;
  seed: number;
  color_key: string;
  pos_x: number; pos_y: number; pos_z: number;
  quat_x: number; quat_y: number; quat_z: number; quat_w: number;
  scale: number;
  created_at: number;
  device_hash: string;
  owner_hash: string | null;
  deleted: number;
}

// The deployment-wide plant budget: rooms with their own write_limit keep a
// separate count, so planting there neither uses nor escapes the global one.
const GLOBAL_BUDGET = 'room_id IN (SELECT id FROM rooms WHERE write_limit IS NULL)';

/**
 * Landscape reef storage, scoped to one room (#113). Every method reads and
 * writes only that room unless its comment says otherwise. A new ReefDb is
 * `main`; use forRoom() for the request's room.
 */
export class ReefDb {
  readonly storage: Storage;
  readonly db: Database.Database;
  readonly roomId: number = MAIN_ROOM_ID;
  private readonly stmt: {
    listPolyps: Database.Statement;
    countLivePolyps: Database.Statement;
    countAllLivePolyps: Database.Statement;
    statsOverview: Database.Statement;
    statsRecent: Database.Statement;
    statsBySpecies: Database.Statement;
    insertPolyp: Database.Statement;
    softDelete: Database.Statement;
    restore: Database.Statement;
    getPolypById: Database.Statement;
    listDeletedPolyps: Database.Statement;
    countByDevice: Database.Statement;
    countByDeviceInRoom: Database.Statement;
    listOwnedIds: Database.Statement;
    latestOwnedId: Database.Statement;
    undoDelete: Database.Statement;
    oldestByDevice: Database.Statement;
    oldestByDeviceInRoom: Database.Statement;
    countByOwner: Database.Statement;
    countByOwnerInRoom: Database.Statement;
    oldestByOwner: Database.Statement;
    oldestByOwnerInRoom: Database.Statement;
    listSim: Database.Statement;
    listSimSince: Database.Statement;
    pruneSim: Database.Statement;
    insertSim: Database.Statement;
    countSim: Database.Statement;
    capSim: Database.Statement;
    insertSnapshot: Database.Statement;
    listSnapshots: Database.Statement;
    lastSnapshotAt: Database.Statement;
    getSnapshot: Database.Statement;
    pruneSnapshots: Database.Statement;
    ecoInputs: Database.Statement;
    getEcosystem: Database.Statement;
    ecosystemUpdatedAt: Database.Statement;
    saveEcosystem: Database.Statement;
  };

  /** A path opens (and migrates) its own Storage; tests and seed scripts use that form. */
  constructor(storage: Storage | string) {
    this.storage = typeof storage === 'string' ? new Storage(storage) : storage;
    this.db = this.storage.db;

    this.stmt = {
      listPolyps: this.db.prepare(
        'SELECT * FROM polyps WHERE room_id = ? AND deleted = 0 ORDER BY created_at ASC',
      ),
      countLivePolyps: this.db.prepare('SELECT COUNT(*) AS n FROM polyps WHERE room_id = ? AND deleted = 0'),
      countAllLivePolyps: this.db.prepare('SELECT COUNT(*) AS n FROM polyps WHERE deleted = 0'),
      statsOverview: this.db.prepare(
        `SELECT COUNT(*) AS total,
                COUNT(DISTINCT device_hash) AS uniqueDevices,
                COUNT(DISTINCT owner_hash) AS contributors,
                MIN(created_at) AS firstAt,
                MAX(created_at) AS lastAt
         FROM polyps WHERE room_id = ? AND deleted = 0`,
      ),
      statsRecent: this.db.prepare(
        `SELECT COUNT(*) AS n FROM polyps
         WHERE room_id = ? AND deleted = 0 AND created_at >= ?`,
      ),
      statsBySpecies: this.db.prepare(
        `SELECT species, COUNT(*) AS n FROM polyps
         WHERE room_id = ? AND deleted = 0 GROUP BY species`,
      ),
      insertPolyp: this.db.prepare(`
        INSERT INTO polyps (species, seed, color_key, pos_x, pos_y, pos_z,
          quat_x, quat_y, quat_z, quat_w, scale, created_at, device_hash, owner_hash, room_id, deleted)
        VALUES (@species, @seed, @color_key, @pos_x, @pos_y, @pos_z,
          @quat_x, @quat_y, @quat_z, @quat_w, @scale, @created_at, @device_hash, @owner_hash, @room_id, 0)
      `),
      softDelete: this.db.prepare('UPDATE polyps SET deleted = 1 WHERE id = ? AND room_id = ?'),
      // Only restores a row that's currently soft-deleted. Rows that are
      // either absent or already live leave .changes === 0 so callers can
      // distinguish "restored" from "no-op".
      restore: this.db.prepare('UPDATE polyps SET deleted = 0 WHERE id = ? AND room_id = ? AND deleted = 1'),
      getPolypById: this.db.prepare('SELECT * FROM polyps WHERE id = ? AND room_id = ?'),
      listDeletedPolyps: this.db.prepare(
        'SELECT * FROM polyps WHERE room_id = ? AND deleted = 1 ORDER BY created_at DESC',
      ),
      countByDevice: this.db.prepare(
        `SELECT COUNT(*) as n FROM polyps WHERE device_hash = ? AND created_at >= ? AND deleted = 0 AND ${GLOBAL_BUDGET}`,
      ),
      countByDeviceInRoom: this.db.prepare(
        'SELECT COUNT(*) as n FROM polyps WHERE device_hash = ? AND created_at >= ? AND deleted = 0 AND room_id = ?',
      ),
      listOwnedIds: this.db.prepare(
        'SELECT id FROM polyps WHERE room_id = ? AND owner_hash = ? AND deleted = 0 ORDER BY id ASC',
      ),
      // Includes deleted rows on purpose: after undoing the latest polyp the
      // owner's "latest" is still that (now deleted) row, so undo can't walk
      // back through older polyps one at a time.
      latestOwnedId: this.db.prepare(
        'SELECT MAX(id) AS id FROM polyps WHERE room_id = ? AND owner_hash = ?',
      ),
      undoDelete: this.db.prepare('UPDATE polyps SET deleted = 1 WHERE id = ? AND room_id = ? AND deleted = 0'),
      oldestByDevice: this.db.prepare(
        `SELECT MIN(created_at) as t FROM polyps WHERE device_hash = ? AND created_at >= ? AND deleted = 0 AND ${GLOBAL_BUDGET}`,
      ),
      oldestByDeviceInRoom: this.db.prepare(
        'SELECT MIN(created_at) as t FROM polyps WHERE device_hash = ? AND created_at >= ? AND deleted = 0 AND room_id = ?',
      ),
      countByOwner: this.db.prepare(
        `SELECT COUNT(*) as n FROM polyps WHERE owner_hash = ? AND created_at >= ? AND deleted = 0 AND ${GLOBAL_BUDGET}`,
      ),
      countByOwnerInRoom: this.db.prepare(
        'SELECT COUNT(*) as n FROM polyps WHERE owner_hash = ? AND created_at >= ? AND deleted = 0 AND room_id = ?',
      ),
      oldestByOwner: this.db.prepare(
        `SELECT MIN(created_at) as t FROM polyps WHERE owner_hash = ? AND created_at >= ? AND deleted = 0 AND ${GLOBAL_BUDGET}`,
      ),
      oldestByOwnerInRoom: this.db.prepare(
        'SELECT MIN(created_at) as t FROM polyps WHERE owner_hash = ? AND created_at >= ? AND deleted = 0 AND room_id = ?',
      ),
      listSim: this.db.prepare('SELECT * FROM sim_state WHERE room_id = ? ORDER BY created_at ASC'),
      listSimSince: this.db.prepare(
        'SELECT * FROM sim_state WHERE room_id = ? AND created_at >= ? ORDER BY created_at ASC',
      ),
      pruneSim: this.db.prepare('DELETE FROM sim_state WHERE created_at < ?'),
      countSim: this.db.prepare(
        'SELECT polyp_id AS polypId, kind, COUNT(*) AS n FROM sim_state WHERE room_id = ? GROUP BY polyp_id, kind',
      ),
      capSim: this.db.prepare(
        `DELETE FROM sim_state WHERE rowid IN (
           SELECT rowid FROM (
             SELECT rowid, ROW_NUMBER() OVER (PARTITION BY polyp_id ORDER BY created_at DESC, rowid DESC) AS n
             FROM sim_state WHERE kind = ?
           ) WHERE n > ?
         )`,
      ),
      insertSim: this.db.prepare(
        'INSERT INTO sim_state (polyp_id, kind, params, created_at, room_id) VALUES (?, ?, ?, ?, ?)',
      ),
      insertSnapshot: this.db.prepare(
        'INSERT INTO snapshots (taken_at, polyp_count, state_json, room_id) VALUES (?, ?, ?, ?)',
      ),
      listSnapshots: this.db.prepare(
        'SELECT id, taken_at as takenAt, polyp_count as polypCount FROM snapshots WHERE room_id = ? ORDER BY taken_at ASC',
      ),
      lastSnapshotAt: this.db.prepare('SELECT MAX(taken_at) AS t FROM snapshots WHERE room_id = ?'),
      getSnapshot: this.db.prepare(
        'SELECT id, taken_at as takenAt, polyp_count as polypCount, state_json as stateJson FROM snapshots WHERE id = ? AND room_id = ?',
      ),
      // Keep the `?` most recent snapshots (by taken_at, id as tiebreak),
      // delete the rest.
      // One aggregate pass over live polyps (deleted = 0 rows only).
      ecoInputs: this.db.prepare(
        `SELECT COUNT(*) AS polypCount,
                MAX(created_at) AS lastPlantedAt,
                SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS plantedLast7d
         FROM polyps WHERE room_id = ? AND deleted = 0`,
      ),
      getEcosystem: this.db.prepare('SELECT state_json AS stateJson FROM ecosystem_state_v2 WHERE room_id = ?'),
      ecosystemUpdatedAt: this.db.prepare('SELECT updated_at AS t FROM ecosystem_state_v2 WHERE room_id = ?'),
      saveEcosystem: this.db.prepare(
        `INSERT INTO ecosystem_state_v2 (room_id, state_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      ),
      pruneSnapshots: this.db.prepare(
        `DELETE FROM snapshots WHERE room_id = @room AND id NOT IN (
           SELECT id FROM snapshots WHERE room_id = @room ORDER BY taken_at DESC, id DESC LIMIT @keep
         )`,
      ),
    };
  }

  /** The same storage scoped to another room; shares the prepared statements. */
  forRoom(roomId: number): ReefDb {
    return Object.assign(Object.create(ReefDb.prototype) as ReefDb, this, { roomId });
  }

  /** Polyps with device_hash stripped — safe for broadcasting. */
  listPublicPolyps(): PublicPolyp[] {
    return (this.stmt.listPolyps.all(this.roomId) as PolypRow[]).map(rowToPublicPolyp);
  }

  /** Count of live polyps via a single aggregate, with no row materialization. */
  countLivePolyps(): number {
    return (this.stmt.countLivePolyps.get(this.roomId) as { n: number }).n;
  }

  /** Live polyps across every room, for the deployment-wide /metrics gauge. */
  countAllLivePolyps(): number {
    return (this.stmt.countAllLivePolyps.get() as { n: number }).n;
  }

  insertPolyp(p: Omit<Polyp, 'id' | 'deleted'>, ownerHash: string | null = null): Polyp {
    const info = this.stmt.insertPolyp.run({
      species: p.species, seed: p.seed, color_key: p.colorKey,
      pos_x: p.position[0], pos_y: p.position[1], pos_z: p.position[2],
      quat_x: p.orientation[0], quat_y: p.orientation[1],
      quat_z: p.orientation[2], quat_w: p.orientation[3],
      scale: p.scale,
      created_at: p.createdAt,
      device_hash: p.deviceHash,
      owner_hash: ownerHash,
      room_id: this.roomId,
    });
    return { ...p, id: Number(info.lastInsertRowid), deleted: false };
  }

  softDeletePolyp(id: number): boolean {
    return this.stmt.softDelete.run(id, this.roomId).changes > 0;
  }

  // Admin-only: soft-deleted polyps, newest deletion first (well, newest
  // creation — we don't track deletion timestamps yet). For the mod queue UI.
  listDeletedPolyps(): PublicPolyp[] {
    return (this.stmt.listDeletedPolyps.all(this.roomId) as PolypRow[]).map(rowToPublicPolyp);
  }

  // Un-sets the deleted flag. Returns a discriminated union so callers can
  // distinguish "no such polyp" from "already live" — both map to 404 at the
  // HTTP layer today, but 409 Conflict for already_live is an option and
  // audit logs should record which case happened.
  restorePolyp(id: number): RestoreResult {
    // Atomic UPDATE+SELECT — prevents a concurrent softDeletePolyp(id) from
    // slipping between the two statements and causing us to broadcast a
    // polyp_added for a row that's actually still-deleted.
    let result: RestoreResult = { status: 'unknown' };
    this.db.transaction(() => {
      if (this.stmt.restore.run(id, this.roomId).changes === 0) {
        // Either the row doesn't exist or it's already live. Peek to find out.
        const row = this.stmt.getPolypById.get(id, this.roomId) as PolypRow | undefined;
        result = row ? { status: 'already_live' } : { status: 'unknown' };
        return;
      }
      const row = this.stmt.getPolypById.get(id, this.roomId) as PolypRow | undefined;
      if (row) result = { status: 'restored', polyp: rowToPublicPolyp(row) };
      // Extremely unlikely: UPDATE said 1 row changed but SELECT can't find it.
      // Leave result as the default 'unknown' so the caller sends a 404.
    })();
    return result;
  }

  /** Live polyp ids planted under `ownerHash`, oldest first. */
  listOwnedIds(ownerHash: string): number[] {
    return (this.stmt.listOwnedIds.all(this.roomId, ownerHash) as Array<{ id: number }>).map((r) => r.id);
  }

  /**
   * Owner undo of a just-planted polyp. Every check and the soft-delete run
   * in one SQLite transaction, so two concurrent undos, an admin delete, or a
   * sim/snapshot pass on the same handle can't interleave between "is this
   * still undoable?" and the UPDATE. better-sqlite3 is synchronous, so in
   * this process nothing else runs mid-transaction anyway; the transaction
   * also covers a second process writing the same file.
   *
   * Order matters: ownership, then "latest", then already-deleted (so a
   * repeat undo is idempotent even after the window), then the window.
   */
  undoPolyp(id: number, ownerHash: string, now: number, windowMs: number): UndoResult {
    return this.db.transaction((): UndoResult => {
      const row = this.stmt.getPolypById.get(id, this.roomId) as PolypRow | undefined;
      if (!row) return { status: 'not_found' };
      if (row.owner_hash === null || row.owner_hash !== ownerHash) return { status: 'not_owner' };
      const latest = (this.stmt.latestOwnedId.get(this.roomId, ownerHash) as { id: number | null }).id;
      if (latest !== id) return { status: 'not_latest' };
      if (row.deleted) return { status: 'already_undone' };
      if (now - row.created_at > windowMs) return { status: 'expired' };
      return this.stmt.undoDelete.run(id, this.roomId).changes > 0
        ? { status: 'undone' }
        : { status: 'already_undone' };
    })();
  }

  // Plant-limit counts. 'global' spans every room without its own write_limit;
  // 'room' is this room only, for a room that has one.
  countByDeviceSince(deviceHash: string, sinceMs: number, scope: BudgetScope = 'global'): number {
    return ((scope === 'room'
      ? this.stmt.countByDeviceInRoom.get(deviceHash, sinceMs, this.roomId)
      : this.stmt.countByDevice.get(deviceHash, sinceMs)) as { n: number }).n;
  }

  oldestPolypSince(deviceHash: string, sinceMs: number, scope: BudgetScope = 'global'): number | null {
    return ((scope === 'room'
      ? this.stmt.oldestByDeviceInRoom.get(deviceHash, sinceMs, this.roomId)
      : this.stmt.oldestByDevice.get(deviceHash, sinceMs)) as { t: number | null }).t;
  }

  countByOwnerSince(ownerHash: string, sinceMs: number, scope: BudgetScope = 'global'): number {
    return ((scope === 'room'
      ? this.stmt.countByOwnerInRoom.get(ownerHash, sinceMs, this.roomId)
      : this.stmt.countByOwner.get(ownerHash, sinceMs)) as { n: number }).n;
  }

  oldestOwnedSince(ownerHash: string, sinceMs: number, scope: BudgetScope = 'global'): number | null {
    return ((scope === 'room'
      ? this.stmt.oldestByOwnerInRoom.get(ownerHash, sinceMs, this.roomId)
      : this.stmt.oldestByOwner.get(ownerHash, sinceMs)) as { t: number | null }).t;
  }

  private mapSimRows(
    rows: Array<{ polyp_id: number; kind: string; params: string; created_at: number }>,
  ): SimDelta[] {
    return rows.map((r) => ({
      polypId: r.polyp_id,
      kind: r.kind as SimKind,
      params: JSON.parse(r.params) as Record<string, number | string>,
      createdAt: r.created_at,
    }));
  }

  listSim(): SimDelta[] {
    return this.mapSimRows(this.stmt.listSim.all(this.roomId) as Parameters<typeof this.mapSimRows>[0]);
  }

  /** Sim deltas created at or after `sinceMs`. Used to bound the GET payload. */
  listSimSince(sinceMs: number): SimDelta[] {
    return this.mapSimRows(
      this.stmt.listSimSince.all(this.roomId, sinceMs) as Parameters<typeof this.mapSimRows>[0],
    );
  }

  /** Delete sim deltas older than `cutoffMs`, in every room. Returns the number removed. */
  pruneSimBefore(cutoffMs: number): number {
    return this.stmt.pruneSim.run(cutoffMs).changes;
  }

  /**
   * Delete all but the newest `max` sim deltas of a kind on each coral, in every
   * room. Returns the number removed.
   */
  capSim(kind: SimKind, max: number): number {
    return this.stmt.capSim.run(kind, max).changes;
  }

  /** How many sim deltas each coral has, keyed `polypId:kind`. */
  countSim(): Map<string, number> {
    const rows = this.stmt.countSim.all(this.roomId) as Array<{ polypId: number; kind: string; n: number }>;
    return new Map(rows.map((r) => [`${r.polypId}:${r.kind}`, r.n]));
  }

  insertSim(delta: SimDelta): void {
    this.stmt.insertSim.run(
      delta.polypId, delta.kind, JSON.stringify(delta.params), delta.createdAt, this.roomId,
    );
  }

  transaction(fn: () => void): void {
    this.db.transaction(fn)();
  }

  stats(): ReefStats {
    // Taken before the counts: any polyp with created_at <= asOf was inserted
    // before this query ran, so it's included (clients rely on this).
    const now = Date.now();
    const overview = this.stmt.statsOverview.get(this.roomId) as {
      total: number; uniqueDevices: number; contributors: number;
      firstAt: number | null; lastAt: number | null;
    };
    const last24h = (this.stmt.statsRecent.get(this.roomId, now - 86_400_000) as { n: number }).n;
    const last7d = (this.stmt.statsRecent.get(this.roomId, now - 7 * 86_400_000) as { n: number }).n;
    const bySpecies = (this.stmt.statsBySpecies.all(this.roomId) as Array<{ species: string; n: number }>)
      .reduce<Record<string, number>>((acc, r) => { acc[r.species] = r.n; return acc; }, {});
    return {
      total: overview.total,
      uniqueDevices: overview.uniqueDevices,
      contributors: overview.contributors,
      asOf: now,
      firstAt: overview.firstAt,
      lastAt: overview.lastAt,
      last24h,
      last7d,
      bySpecies,
    };
  }

  /** Aggregate inputs for the ecosystem step (#117), over live polyps. */
  ecosystemInputs(now: number): EcosystemInputs {
    const r = this.stmt.ecoInputs.get(now - 7 * 86_400_000, this.roomId) as {
      polypCount: number; lastPlantedAt: number | null; plantedLast7d: number | null;
    };
    return { now, polypCount: r.polypCount, lastPlantedAt: r.lastPlantedAt, plantedLast7d: r.plantedLast7d ?? 0 };
  }

  getEcosystem(): EcosystemState | null {
    const row = this.stmt.getEcosystem.get(this.roomId) as { stateJson: string } | undefined;
    return row ? (JSON.parse(row.stateJson) as EcosystemState) : null;
  }

  /** When the ecosystem last stepped, or null before the first sim tick. */
  ecosystemUpdatedAt(): number | null {
    return (this.stmt.ecosystemUpdatedAt.get(this.roomId) as { t: number } | undefined)?.t ?? null;
  }

  saveEcosystem(state: EcosystemState): void {
    this.stmt.saveEcosystem.run(this.roomId, JSON.stringify(state), state.computedAt);
  }

  insertSnapshot(polypCount: number, stateJson: string): number {
    const info = this.stmt.insertSnapshot.run(Date.now(), polypCount, stateJson, this.roomId);
    return Number(info.lastInsertRowid);
  }

  listSnapshots(): Array<{ id: number; takenAt: number; polypCount: number }> {
    return this.stmt.listSnapshots.all(this.roomId) as Array<{ id: number; takenAt: number; polypCount: number }>;
  }

  /** When the newest snapshot was taken, or null if there is none. */
  lastSnapshotAt(): number | null {
    return (this.stmt.lastSnapshotAt.get(this.roomId) as { t: number | null }).t;
  }

  getSnapshot(id: number): { id: number; takenAt: number; polypCount: number; stateJson: string } | undefined {
    return this.stmt.getSnapshot.get(id, this.roomId) as { id: number; takenAt: number; polypCount: number; stateJson: string } | undefined;
  }

  /** Keep the `keep` most recent snapshots, delete older ones. Returns removed count. */
  pruneOldSnapshots(keep: number): number {
    return this.stmt.pruneSnapshots.run({ room: this.roomId, keep: Math.floor(keep) }).changes;
  }
}

export type BudgetScope = 'global' | 'room';

export type UndoResult = {
  status: 'undone' | 'already_undone' | 'not_found' | 'not_owner' | 'not_latest' | 'expired';
};

export type RestoreResult =
  | { status: 'restored'; polyp: PublicPolyp }
  | { status: 'already_live' }
  | { status: 'unknown' };

export function rowToPublicPolyp(r: PolypRow): PublicPolyp {
  return {
    id: r.id,
    species: r.species as Species,
    seed: r.seed,
    colorKey: r.color_key,
    position: [r.pos_x, r.pos_y, r.pos_z],
    orientation: [r.quat_x, r.quat_y, r.quat_z, r.quat_w],
    scale: r.scale,
    createdAt: r.created_at,
  };
}

export function toPublicPolyp(p: Polyp): PublicPolyp {
  return {
    id: p.id, species: p.species, seed: p.seed, colorKey: p.colorKey,
    position: p.position, orientation: p.orientation, scale: p.scale, createdAt: p.createdAt,
  };
}
