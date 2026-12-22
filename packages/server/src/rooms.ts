import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { MAIN_ROOM_SLUG, type RoomInfo } from '@reef/shared';

export const MAIN_ROOM_ID = 1;

/** Slugs an admin can't create: `main` exists, the rest look like server paths. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  MAIN_ROOM_SLUG, 'admin', 'api', 'ws', 'static', 'assets', 'new',
]);

export interface Room {
  id: number;
  slug: string;
  title: string | null;
  createdAt: number;
  /** Set = read-only: viewable, but no plants, sim or snapshots. */
  archivedAt: number | null;
  /** Overrides RATE_LIMIT_MAX in this room (0 = no limit); null = the global budget. */
  writeLimit: number | null;
}

const COLUMNS = `id, slug, title, created_at AS createdAt, archived_at AS archivedAt, write_limit AS writeLimit`;

export class RoomRepo {
  private readonly stmt: Record<'get' | 'list' | 'insert' | 'update' | 'counts' | 'contributors', Database.Statement>;

  constructor(private readonly db: Database.Database) {
    this.stmt = {
      get: db.prepare(`SELECT ${COLUMNS} FROM rooms WHERE slug = ?`),
      list: db.prepare(`SELECT ${COLUMNS} FROM rooms ORDER BY id ASC`),
      insert: db.prepare(
        `INSERT INTO rooms (slug, title, created_at, write_limit, created_by) VALUES (?, ?, ?, ?, 'admin')`,
      ),
      update: db.prepare('UPDATE rooms SET title = ?, archived_at = ?, write_limit = ? WHERE id = ?'),
      counts: db.prepare(
        `SELECT (SELECT COUNT(*) FROM polyps WHERE room_id = @id AND deleted = 0) AS polyps,
                (SELECT COUNT(*) FROM tree_polyps WHERE room_id = @id AND deleted = 0) AS treePolyps`,
      ),
      contributors: db.prepare('SELECT COUNT(DISTINCT owner_hash) AS n FROM polyps WHERE deleted = 0'),
    };
  }

  get(slug: string): Room | null {
    return (this.stmt.get.get(slug) as Room | undefined) ?? null;
  }

  /** Every room, `main` first. */
  list(): Room[] {
    return this.stmt.list.all() as Room[];
  }

  /**
   * Creates a room and runs `setup` in the same transaction. The caller
   * validates the slug's shape; a duplicate or a full table is reported here.
   */
  create(
    input: { slug: string; title: string | null; writeLimit: number | null },
    maxRooms: number,
    setup: (room: Room) => void,
  ): Room | 'exists' | 'too_many_rooms' {
    return this.db.transaction(() => {
      if (this.get(input.slug)) return 'exists' as const;
      if (this.list().length >= maxRooms) return 'too_many_rooms' as const;
      this.stmt.insert.run(input.slug, input.title, Date.now(), input.writeLimit);
      const room = this.get(input.slug)!;
      setup(room);
      return room;
    })();
  }

  update(room: Room): void {
    this.stmt.update.run(room.title, room.archivedAt, room.writeLimit, room.id);
  }

  counts(roomId: number): { polyps: number; treePolyps: number } {
    return this.stmt.counts.get({ id: roomId }) as { polyps: number; treePolyps: number };
  }

  /** Distinct owner tokens across every room. */
  totalContributors(): number {
    return (this.stmt.contributors.get() as { n: number }).n;
  }
}

/** The `room` field of a room-scoped read; empty for `main`, whose payloads are unchanged. */
export function roomField(room: Room): { room?: RoomInfo } {
  if (room.id === MAIN_ROOM_ID) return {};
  return { room: { slug: room.slug, title: room.title, archived: room.archivedAt !== null } };
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Resolved by roomScoped() before any handler registered through it runs. */
    room: Room;
  }
}

/**
 * Registers `routes` twice: under /api/rooms/:slug, and under /api as the
 * permanent alias for `main`. Resolves req.room, answers 404 for an unknown
 * room, and rejects writes to an archived one (moderation stays possible).
 */
export function roomScoped(
  app: FastifyInstance,
  rooms: RoomRepo,
  routes: (scope: FastifyInstance) => void,
): void {
  for (const prefix of ['/api', '/api/rooms/:slug']) {
    void app.register(async (scope) => {
      scope.addHook('preHandler', async (req, reply) => {
        const room = rooms.get((req.params as { slug?: string }).slug ?? MAIN_ROOM_SLUG);
        if (!room) return reply.status(404).send({ error: 'room_not_found' });
        const read = req.method === 'GET' || req.method === 'HEAD';
        const admin = req.routeOptions.url?.startsWith(`${prefix}/admin/`);
        if (room.archivedAt !== null && !read && !admin) {
          return reply.status(403).send({ error: 'room_archived' });
        }
        req.room = room;
      });
      routes(scope);
    }, { prefix });
  }
}
