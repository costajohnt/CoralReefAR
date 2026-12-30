import type { FastifyInstance } from 'fastify';
import { TreePolypInputSchema } from '@reef/shared';
import type { Hub } from '../hub.js';
import type { TreeDb } from './db.js';
import { seedRootIfEmpty } from './seed.js';
import { enforceAdminIfConfigured } from '../auth.js';
import { clientIp } from '../clientAddress.js';
import { deviceHash } from '../deviceHash.js';
import { MAIN_ROOM_ID, roomField, roomScoped } from '../rooms.js';
import { writeIpBackstop } from '../security.js';
import { config } from '../config.js';
import { counters } from '../metrics-registry.js';

const NUMERIC_ID_RE = /^\d+$/;

export function registerTreeRoutes(app: FastifyInstance, allRooms: TreeDb, hub: Hub): void {
  const ipBackstop = writeIpBackstop();

  roomScoped(app, allRooms.storage.rooms, (r) => {
    // adminGated tells the client whether reset/delete need the admin token
    // (every production config sets one), so it can hide Clear and Undo
    // instead of showing buttons that always 401.
    r.get('/tree', async (req) => ({
      polyps: allRooms.forRoom(req.room.id).listLive(),
      serverTime: Date.now(),
      version: hub.version(req.room.id),
      adminGated: config.adminToken !== '',
      ...roomField(req.room),
    }));

    // Reset: soft-delete every live polyp, then seed a fresh Starburst root so
    // the tree never boots into a "no attach point" state. Clients re-fetch
    // after the call (see packages/client/src/tree/api.ts).
    // Destructive (wipes the whole shared tree): gated behind the admin token
    // whenever one is configured, so a public deploy can't be wiped by anyone.
    r.post('/tree/reset', async (req, reply) => {
      if (!enforceAdminIfConfigured(req, reply)) return reply;
      const tree = allRooms.forRoom(req.room.id);
      tree.deleteAll();
      seedRootIfEmpty(tree, { seed: config.treeRootSeed });
      const polyps = tree.listLive();
      hub.broadcast({ type: 'tree_reset' }, req.room.id);
      if (polyps[0]) {
        hub.broadcast({ type: 'tree_polyp_added', polyp: polyps[0] }, req.room.id);
      }
      return { polyps };
    });

    r.post('/tree/polyp', async (req, reply) => {
      const tree = allRooms.forRoom(req.room.id);
      const parsed = TreePolypInputSchema.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400);
        return { error: 'invalid payload', issues: parsed.error.issues };
      }

      if (req.room.id !== MAIN_ROOM_ID && config.roomMaxPolyps > 0 && tree.countLive() >= config.roomMaxPolyps) {
        reply.code(409);
        return { error: 'room_full' };
      }

      // Every root is drawn at the centre, so a second one would overlap the
      // tree and only an admin could remove it. Refused before the IP backstop
      // so it doesn't cost the visitor a plant. Reset seeds its own root.
      if (parsed.data.parentId === null && tree.hasLiveRoot()) {
        reply.code(409);
        return { error: 'root_exists' };
      }

      // Tree plants carry no owner token, so a per-visitor limit would collide
      // for visitors sharing venue wifi and a phone model (audit H3). The only
      // write limit here is the per-IP backstop (RATE_LIMIT_IP_MAX); the UA|IP
      // device hash is still stored for stats.
      const ua = req.headers['user-agent'] ?? 'unknown';
      const ip = clientIp(req);
      const dh = deviceHash(String(ua), ip, config.rateLimitWindowMs);
      const backstop = ipBackstop?.(ip);
      if (backstop && !backstop.ok) {
        counters.inc('rate_limited');
        const retryAfterMs = Math.ceil(backstop.retryAfterMs);
        reply.header('Retry-After', Math.ceil(retryAfterMs / 1000));
        reply.code(429);
        return { error: 'rate_limited', retryAfterMs };
      }

      const input = parsed.data;
      let polyp;
      try {
        polyp = input.parentId === null
          ? tree.insertRoot({ variant: input.variant, seed: input.seed, colorKey: input.colorKey, deviceHash: dh })
          : tree.insertChild({
              variant: input.variant,
              seed: input.seed,
              colorKey: input.colorKey,
              parentId: input.parentId,
              attachIndex: input.attachIndex,
              attachYaw: input.attachYaw,
              deviceHash: dh,
            });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/parent not found/i.test(msg)) { reply.code(404); return { error: msg }; }
        if (/already claim/i.test(msg))    { reply.code(409); return { error: msg }; }
        if (/out of range/i.test(msg))     { reply.code(400); return { error: msg }; }
        throw e; // installErrorHandler logs it and answers 500 without the text
      }
      // Best-effort notification: a broadcast failure must not turn a
      // successfully persisted polyp into a 500 the client would retry — a retry
      // would re-insert and inflate the device's rate-limit count. Mirrors reef.
      try {
        hub.broadcast({ type: 'tree_polyp_added', polyp }, req.room.id);
      } catch (err) {
        req.log.warn({ err, polypId: polyp.id }, 'tree hub broadcast failed after insert');
      }
      return polyp;
    });

    r.delete('/tree/polyp/:id', async (req, reply) => {
      // Deleting a leaf is also gated once an admin token is configured: in a
      // public deploy, removing shared pieces is an operator action, not a
      // visitor one. Without a token (single-install / testing) Undo stays open.
      if (!enforceAdminIfConfigured(req, reply)) return reply;
      const { id: rawId } = req.params as { id: string };
      if (!NUMERIC_ID_RE.test(rawId)) {
        reply.code(400);
        return { error: 'id must be a positive integer' };
      }
      const id = Number(rawId);
      const result = allRooms.forRoom(req.room.id).softDelete(id);
      if (!result.ok) {
        if (result.reason === 'not_found') {
          reply.code(404);
          return { error: 'polyp not found' };
        }
        reply.code(409);
        return { error: result.reason ?? 'cannot delete' };
      }
      hub.broadcast({ type: 'tree_polyp_removed', id }, req.room.id);
      return { ok: true };
    });
  });
}
