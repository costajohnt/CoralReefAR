import type Database from 'better-sqlite3';
import { MAIN_ROOM_ID } from '../rooms.js';
import type { Storage } from '../storage.js';
import { TREE_VARIANT_ATTACH_COUNTS, type PublicTreePolyp, type TreeVariant } from '@reef/shared';

export interface InsertRootInput {
  variant: TreeVariant;
  seed: number;
  colorKey: string;
  deviceHash?: string;
}

export interface InsertChildInput extends InsertRootInput {
  parentId: number;
  attachIndex: number;
  /** Radians around the parent attach-point normal. 0 = canonical orientation. */
  attachYaw?: number;
}

export interface SoftDeleteResult {
  ok: boolean;
  reason?: string;
}

/**
 * Tree storage, scoped to one room (#113). A new TreeDb is `main`; use
 * forRoom() for the request's room.
 */
export class TreeDb {
  readonly storage: Storage;
  readonly roomId: number = MAIN_ROOM_ID;
  private readonly db: Database.Database;
  private readonly stmt: {
    insert: Database.Statement;
    findParent: Database.Statement;
    findAttachClaimed: Database.Statement;
    listLive: Database.Statement;
    countLive: Database.Statement;
    findById: Database.Statement;
    countLiveChildren: Database.Statement;
    softDelete: Database.Statement;
    hasAny: Database.Statement;
    hasRoot: Database.Statement;
    softDeleteAll: Database.Statement;
    countByDevice: Database.Statement;
    oldestByDevice: Database.Statement;
  };

  // Storage owns the sqlite handle and migrations; tree and landscape data
  // share the same file.
  constructor(storage: Storage) {
    this.storage = storage;
    this.db = storage.db;

    this.stmt = {
      insert: this.db.prepare(
        `INSERT INTO tree_polyps (variant, seed, color_key, parent_id, attach_index, attach_yaw, created_at, device_hash, room_id)
         VALUES (@variant, @seed, @colorKey, @parentId, @attachIndex, @attachYaw, @createdAt, @deviceHash, @roomId)`,
      ),
      findParent: this.db.prepare(
        'SELECT id, variant FROM tree_polyps WHERE id = ? AND room_id = ? AND deleted = 0',
      ),
      findAttachClaimed: this.db.prepare(
        'SELECT id FROM tree_polyps WHERE parent_id = ? AND attach_index = ? AND deleted = 0',
      ),
      listLive: this.db.prepare(
        'SELECT * FROM tree_polyps WHERE room_id = ? AND deleted = 0 ORDER BY created_at ASC',
      ),
      countLive: this.db.prepare('SELECT COUNT(*) AS n FROM tree_polyps WHERE room_id = ? AND deleted = 0'),
      findById: this.db.prepare(
        'SELECT * FROM tree_polyps WHERE id = ? AND room_id = ? AND deleted = 0',
      ),
      countLiveChildren: this.db.prepare(
        'SELECT COUNT(*) AS n FROM tree_polyps WHERE parent_id = ? AND deleted = 0',
      ),
      softDelete: this.db.prepare(
        'UPDATE tree_polyps SET deleted = 1 WHERE id = ? AND room_id = ? AND deleted = 0',
      ),
      hasAny: this.db.prepare(
        'SELECT 1 FROM tree_polyps WHERE room_id = ? AND deleted = 0 LIMIT 1',
      ),
      hasRoot: this.db.prepare(
        'SELECT 1 FROM tree_polyps WHERE room_id = ? AND parent_id IS NULL AND deleted = 0 LIMIT 1',
      ),
      softDeleteAll: this.db.prepare(
        'UPDATE tree_polyps SET deleted = 1 WHERE room_id = ? AND deleted = 0',
      ),
      // Mirrors ReefDb's per-device counting (live rows only) so the tree
      // write path can rate-limit by device hash the same way the reef does.
      // Counting deleted=0 only means an undo-then-replant can stay under the
      // cap; that's intentional parity with reef (a coarse abuse throttle, not
      // an accounting control). Tighten both together if it ever matters.
      countByDevice: this.db.prepare(
        'SELECT COUNT(*) AS n FROM tree_polyps WHERE device_hash = ? AND created_at >= ? AND deleted = 0',
      ),
      oldestByDevice: this.db.prepare(
        'SELECT MIN(created_at) AS t FROM tree_polyps WHERE device_hash = ? AND created_at >= ? AND deleted = 0',
      ),
    };
  }

  /** The same storage scoped to another room; shares the prepared statements. */
  forRoom(roomId: number): TreeDb {
    return Object.assign(Object.create(TreeDb.prototype) as TreeDb, this, { roomId });
  }

  /** Spans every room. */
  countByDeviceSince(deviceHash: string, sinceMs: number): number {
    return (this.stmt.countByDevice.get(deviceHash, sinceMs) as { n: number }).n;
  }

  oldestByDeviceSince(deviceHash: string, sinceMs: number): number | null {
    return (this.stmt.oldestByDevice.get(deviceHash, sinceMs) as { t: number | null }).t;
  }

  /**
   * Soft-delete every live polyp in this room. Used by the reset endpoint so visitors can
   * wipe the tree and start over. Soft-delete (rather than hard DELETE) keeps
   * history in the DB; the partial unique index on (parent_id, attach_index)
   * frees the slots so a fresh root can be inserted immediately after.
   */
  deleteAll(): void {
    this.stmt.softDeleteAll.run(this.roomId);
  }

  insertRoot(input: InsertRootInput): PublicTreePolyp {
    const createdAt = Date.now();
    const row = this.stmt.insert.run({
      variant: input.variant,
      seed: input.seed,
      colorKey: input.colorKey,
      parentId: null,
      attachIndex: 0,
      attachYaw: 0,
      createdAt,
      deviceHash: input.deviceHash ?? null,
      roomId: this.roomId,
    });
    return this.toPublic(this.stmt.findById.get(Number(row.lastInsertRowid), this.roomId) as DbRow);
  }

  insertChild(input: InsertChildInput): PublicTreePolyp {
    const parent = this.stmt.findParent.get(input.parentId, this.roomId) as { variant: TreeVariant } | undefined;
    if (!parent) throw new Error(`parent not found (id=${input.parentId})`);
    // The schema bounds attachIndex by the largest variant only; a slot the
    // parent's variant lacks would make every client's addPiece throw.
    const slots = TREE_VARIANT_ATTACH_COUNTS[parent.variant] ?? 0;
    if (input.attachIndex >= slots) {
      throw new Error(`attach index ${input.attachIndex} out of range for ${parent.variant} parent ${input.parentId}`);
    }
    const claimed = this.stmt.findAttachClaimed.get(input.parentId, input.attachIndex);
    if (claimed) {
      throw new Error(`attach index ${input.attachIndex} already claimed on parent ${input.parentId}`);
    }
    const createdAt = Date.now();
    const row = this.stmt.insert.run({
      variant: input.variant,
      seed: input.seed,
      colorKey: input.colorKey,
      parentId: input.parentId,
      attachIndex: input.attachIndex,
      attachYaw: input.attachYaw ?? 0,
      createdAt,
      deviceHash: input.deviceHash ?? null,
      roomId: this.roomId,
    });
    return this.toPublic(this.stmt.findById.get(Number(row.lastInsertRowid), this.roomId) as DbRow);
  }

  listLive(): PublicTreePolyp[] {
    const rows = this.stmt.listLive.all(this.roomId) as DbRow[];
    return rows.map((r) => this.toPublic(r));
  }

  countLive(): number {
    return (this.stmt.countLive.get(this.roomId) as { n: number }).n;
  }

  getById(id: number): PublicTreePolyp | null {
    const row = this.stmt.findById.get(id, this.roomId) as DbRow | undefined;
    return row ? this.toPublic(row) : null;
  }

  softDelete(id: number): SoftDeleteResult {
    const row = this.stmt.findById.get(id, this.roomId);
    if (!row) return { ok: false, reason: 'not_found' };
    const children = this.stmt.countLiveChildren.get(id) as { n: number };
    if (children.n > 0) return { ok: false, reason: 'has children' };
    this.stmt.softDelete.run(id, this.roomId);
    return { ok: true };
  }

  hasAnyLive(): boolean {
    return !!this.stmt.hasAny.get(this.roomId);
  }

  hasLiveRoot(): boolean {
    return !!this.stmt.hasRoot.get(this.roomId);
  }

  private toPublic(row: DbRow): PublicTreePolyp {
    return {
      id: row.id,
      variant: row.variant as TreeVariant,
      seed: row.seed,
      colorKey: row.color_key,
      parentId: row.parent_id,
      attachIndex: row.attach_index,
      attachYaw: row.attach_yaw ?? 0,
      createdAt: row.created_at,
    };
  }
}

interface DbRow {
  id: number;
  variant: string;
  seed: number;
  color_key: string;
  parent_id: number | null;
  attach_index: number;
  attach_yaw: number | null;
  created_at: number;
  device_hash: string | null;
  deleted: number;
}
