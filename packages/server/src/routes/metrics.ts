import type { FastifyInstance } from 'fastify';
import type { ReefDb } from '../db.js';
import type { Hub } from '../hub.js';
import type { Room } from '../rooms.js';
import { counters } from '../metrics-registry.js';
import { config } from '../config.js';
import { enforceBearerIfConfigured } from '../auth.js';

// Minimal Prometheus text-format emitter. Any HELP/TYPE line whose value
// contains `\n` or `\\` would need escaping — we control these strings so no
// escaping is needed today.
function metric(name: string, help: string, type: 'gauge' | 'counter', value: number): string {
  return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${name} ${value}\n`;
}

/** One gauge with a line per room. Slugs are [a-z0-9-], so no label escaping. */
function roomMetric(name: string, help: string, rooms: Room[], value: (room: Room) => number): string {
  return `# HELP ${name} ${help}\n# TYPE ${name} gauge\n`
    + rooms.map((r) => `${name}{room="${r.slug}"} ${value(r)}\n`).join('');
}

export function registerMetricsRoutes(app: FastifyInstance, db: ReefDb, hub: Hub): void {
  app.get('/metrics', async (req, reply) => {
    // Gated when METRICS_TOKEN is set (open otherwise, for a network-isolated
    // scrape target). Returns 401 before doing any work on an unauthorized hit.
    if (!enforceBearerIfConfigured(req, reply, config.metricsToken)) return reply;
    // application/openmetrics-text would also be acceptable, but Prometheus
    // 2.x default scraping expects the classic text format.
    reply.type('text/plain; version=0.0.4; charset=utf-8');
    // Cheap aggregate count — no per-scrape row hydration / device_hash strip.
    const polyps = db.countAllLivePolyps();
    const clients = hub.size();
    const rooms = db.storage.rooms.list();
    return [
      metric('reef_polyps_total', 'Number of live (non-deleted) polyps.', 'gauge', polyps),
      metric('reef_ws_clients', 'Currently connected WebSocket clients.', 'gauge', clients),
      metric('reef_rate_limited_total',
        'Requests rejected by the rate limiter since process start.',
        'counter', counters.get('rate_limited')),
      metric('reef_rooms_total', 'Rooms, including main and archived ones.', 'gauge', rooms.length),
      metric('reef_rooms_active', 'Rooms that are not archived.', 'gauge',
        rooms.filter((r) => r.archivedAt === null).length),
      ...(config.metricsPerRoom ? [
        roomMetric('reef_room_polyps', 'Live polyps in the room.', rooms,
          (r) => db.forRoom(r.id).countLivePolyps()),
        roomMetric('reef_room_ws_clients', 'Connected reef WebSocket clients in the room.', rooms,
          (r) => hub.size(r.id)),
      ] : []),
    ].join('');
  });
}
