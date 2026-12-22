import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import type { ReefDb } from '../db.js';
import { roomScoped } from '../rooms.js';
import { ttlCacheByRoom } from '../security.js';

export function registerStatsRoutes(app: FastifyInstance, db: ReefDb): void {
  const readStats = ttlCacheByRoom((roomId) => db.forRoom(roomId).stats(), config.readCacheTtlMs);

  // Read limiting is the shared GET /api/* hook (installReadRateLimit).
  roomScoped(app, db.storage.rooms, (r) => {
    r.get('/stats', async (req) => readStats(req.room.id));
  });
}
