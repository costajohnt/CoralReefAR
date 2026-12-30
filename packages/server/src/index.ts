import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { MAIN_ROOM_SLUG, WS_ROOM_NOT_FOUND } from '@reef/shared';
import { join, resolve as resolvePath } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { clientIp, clientKey } from './clientAddress.js';
import { installJsonCompression } from './compression.js';
import { config } from './config.js';
import { ReefDb } from './db.js';
import { installErrorHandler } from './errors.js';
import { Storage } from './storage.js';
import { Hub } from './hub.js';
import { registerReefRoutes } from './routes/reef.js';
import { registerSnapshotRoutes } from './routes/snapshot.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerStatsRoutes } from './routes/stats.js';
import { registerMetricsRoutes } from './routes/metrics.js';
import { SimWorker, SnapshotWorker } from './sim.js';
import { installReadRateLimit, installSecurityHeaders } from './security.js';
import { resolveCorsOrigin, wsOriginAllowed } from './cors.js';
import { makeTrustProxy } from './proxyTrust.js';
import { TreeDb } from './tree/db.js';
import { registerTreeRoutes } from './tree/routes.js';
import { seedRootIfEmpty } from './tree/seed.js';
import { Presence } from './presence.js';
import type { Room } from './rooms.js';

export interface MakeServerOptions {
  dbPath?: string;
  adminToken?: string;
  corsOrigins?: string[];
  clientDistDir?: string | undefined;
  logger?: boolean;
  trustProxyHops?: number;
  /** Quest co-presence (#114). Defaults to PRESENCE_ENABLED. */
  presence?: boolean;
}

export interface MakeServerResult {
  app: FastifyInstance;
  db: ReefDb;
  hub: Hub;
  treeDb: TreeDb;
  treeHub: Hub;
  /** null when presence is disabled. */
  presence: Presence | null;
}

/**
 * Build the Fastify app with all plugins + routes registered. Does NOT
 * start the sim/snapshot workers, the heartbeat, or listen on a port — main()
 * does that. This split lets tests exercise the real plugin load order
 * (where a Fastify-plugin-version mismatch would throw) without the noise
 * of workers + network binding.
 */
export async function makeServer(opts: MakeServerOptions = {}): Promise<MakeServerResult> {
  const dbPath = opts.dbPath ?? config.dbPath;
  const adminToken = opts.adminToken ?? config.adminToken;
  const corsOriginsList = opts.corsOrigins ?? config.corsOrigins;
  const clientDistDir = opts.clientDistDir ?? config.clientDistDir;
  const useLogger = opts.logger ?? true;
  const trustProxyHops = opts.trustProxyHops ?? config.trustProxyHops;

  const storage = new Storage(dbPath);
  const db = new ReefDb(storage);
  const hub = new Hub(config.wsMaxClients, config.wsMaxClientsPerRoom, config.wsMaxClientsPerIp);
  const treeDb = new TreeDb(storage);
  const treeHub = new Hub(config.wsMaxClients, config.wsMaxClientsPerRoom, config.wsMaxClientsPerIp);
  const presence = (opts.presence ?? config.presenceEnabled)
    ? new Presence({ maxVisitors: config.presenceMaxVisitors })
    : null;

  // 8 KB fits the largest valid polyp (schema-bounded). Fastify's 1 MB
  // default lets unauthenticated callers make Zod walk a megabyte before
  // rejecting. trustProxy trusts only the configured proxy hops, so a client
  // cannot pick its own req.ip (and dodge the rate limits) via X-Forwarded-For.
  const app = Fastify({
    logger: useLogger,
    trustProxy: makeTrustProxy(trustProxyHops),
    bodyLimit: 8192,
  });
  const corsOrigin = resolveCorsOrigin(corsOriginsList);
  await app.register(cors, { origin: corsOrigin });
  if (corsOrigin === true) {
    app.log.warn(
      'CORS is wide open (CORS_ORIGINS=*). Set explicit origins before exposing the server publicly.',
    );
  }
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  installErrorHandler(app);
  installSecurityHeaders(app);
  installReadRateLimit(app);
  installJsonCompression(app);

  if (!adminToken) {
    app.log.warn(
      'ADMIN_TOKEN is not set: /api/admin rejects every request, but anyone can reset the tree or delete its pieces',
    );
  }

  app.get('/healthz', async () => ({ ok: true, time: Date.now() }));

  registerReefRoutes(app, db, hub);
  registerSnapshotRoutes(app, db);
  registerAdminRoutes(app, db, hub);
  registerStatsRoutes(app, db);
  registerMetricsRoutes(app, db, hub);
  // Seed the first-boot root before the tree routes start serving. Log the
  // chosen seed/colorKey so a random root (TREE_ROOT_SEED unset) is still
  // reproducible after the fact.
  const rootSeed = seedRootIfEmpty(treeDb, { seed: config.treeRootSeed });
  if (rootSeed.seeded) {
    app.log.info(
      { seed: rootSeed.seed, colorKey: rootSeed.colorKey, fixed: config.treeRootSeed !== undefined },
      'seeded first-boot tree root',
    );
  }
  for (const room of storage.rooms.list()) {
    if (room.archivedAt === null) seedRootIfEmpty(treeDb.forRoom(room.id));
  }
  registerTreeRoutes(app, treeDb, treeHub);

  // Optional static hosting: serves the built Vite bundle out of the same
  // container so a single-host deploy doesn't need a separate nginx sidecar.
  // Unset in dev so the Vite dev server keeps handling the frontend.
  if (clientDistDir) {
    const root = resolvePath(clientDistDir);
    if (!existsSync(root)) {
      app.log.warn({ root }, 'CLIENT_DIST_DIR is set but does not exist — skipping static hosting');
    } else {
      await app.register(fastifyStatic, {
        root,
        wildcard: false,
        preCompressed: true, // the image build writes .br and .gz files
        setHeaders: (reply, path) => {
          // The build puts a hash of the contents in these names.
          if (path.startsWith(join(root, 'assets'))) {
            reply.header('cache-control', 'public, max-age=31536000, immutable');
          }
        },
      });
      app.log.info({ root }, 'serving client bundle');
    }
  }

  // `?room=<slug>` picks the channel; no param is `main` (#113). An unknown room
  // is refused with a code that tells the client not to retry.
  const wsRoom = (req: FastifyRequest, sock: { close(code: number, reason: string): void }): Room | null => {
    const slug = (req.query as { room?: string | string[] }).room || MAIN_ROOM_SLUG;
    const room = typeof slug === 'string' ? storage.rooms.get(slug) : null;
    if (!room) sock.close(WS_ROOM_NOT_FOUND, 'room_not_found');
    return room;
  };

  // Runs before the upgrade, so a refused site gets a plain 403 and no socket.
  const checkWsOrigin = async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    if (wsOriginAllowed(corsOrigin, req.headers.origin, req.headers.host)) return;
    return reply.status(403).send({ error: 'origin_not_allowed' });
  };

  // @fastify/websocket v10 hands the handler the ws.WebSocket directly — v7/v8
  // wrapped it in `{ socket }` but that indirection is gone.
  app.get('/ws', { websocket: true, onRequest: checkWsOrigin }, (sock, req) => {
    const room = wsRoom(req, sock);
    if (!room) return;
    const ws = sock as unknown as {
      readyState: number;
      bufferedAmount: number;
      send: (data: string) => void;
      on: (event: 'close' | 'pong', cb: () => void) => void;
      ping?(): void;
      terminate?(): void;
      close?(code?: number, reason?: string): void;
    };
    // add() closes the socket and returns false when the hub is at capacity.
    if (!hub.add(ws, room.id, clientKey(clientIp(req)))) return;
    // Inbound frames are ignored entirely unless presence is on.
    if (presence) {
      sock.on('message', (data: Buffer) => presence.handleFrame(ws, data, room.id));
      ws.on('close', () => presence.remove(ws));
    }
    ws.send(JSON.stringify({
      type: 'hello',
      polypCount: db.forRoom(room.id).countLivePolyps(),
      serverTime: Date.now(),
      version: hub.version(room.id),
      room: room.slug,
      ...(presence ? { presence: true } : {}),
    }));
  });

  app.get('/ws/tree', { websocket: true, onRequest: checkWsOrigin }, (sock, req) => {
    const room = wsRoom(req, sock);
    if (!room) return;
    const ws = sock as unknown as {
      readyState: number;
      bufferedAmount: number;
      send: (data: string) => void;
      on: (event: 'close' | 'pong', cb: () => void) => void;
      ping?(): void;
      terminate?(): void;
    };
    if (!treeHub.add(ws, room.id, clientKey(clientIp(req)))) return;
    ws.send(JSON.stringify({
      type: 'tree_hello',
      polypCount: treeDb.forRoom(room.id).countLive(),
      serverTime: Date.now(),
      version: treeHub.version(room.id),
      room: room.slug,
    }));
  });

  return { app, db, hub, treeDb, treeHub, presence };
}

async function main(): Promise<void> {
  const { app, db, hub, treeHub, presence } = await makeServer();

  // Sim first: if both are overdue, the snapshot then records the stepped reef.
  const sim = new SimWorker(db, hub, config.simIntervalMs, config.simRetentionMs);
  sim.onError = (err) => app.log.error({ err }, 'sim tick failed');
  sim.start();
  const snapshots = new SnapshotWorker(db, config.snapshotIntervalMs, config.snapshotRetentionCount);
  snapshots.onError = (err) => app.log.error({ err }, 'snapshot failed');
  snapshots.start();
  hub.startHeartbeat();
  treeHub.startHeartbeat();
  presence?.start();

  const shutdown = async (): Promise<void> => {
    sim.stop();
    snapshots.stop();
    hub.stopHeartbeat();
    treeHub.stopHeartbeat();
    presence?.stop();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.port, host: config.host });
  app.log.info({ port: config.port }, 'reef server listening');
}

// Only run main() when this module is the entrypoint — not when imported by
// a test file. Without this, importing `makeServer` from the smoke test would
// also boot the full server on the real port.
const isEntrypoint = process.argv[1] === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
