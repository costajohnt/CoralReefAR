import { assertProductionAdminTokenSafe } from './adminToken.js';
import { assertProductionCorsSafe } from './cors.js';
import { assertNumericSettings } from './numericSettings.js';

export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '0.0.0.0',
  dbPath: process.env.DB_PATH ?? './data/reef.db',
  adminToken: process.env.ADMIN_TOKEN ?? '',
  // When set, GET /metrics requires `Authorization: Bearer <METRICS_TOKEN>`
  // (Prometheus-style scrape auth). Unset = open, for a network-isolated
  // scrape target.
  metricsToken: process.env.METRICS_TOKEN ?? '',
  // Optional HMAC key for hashing "my polyps" owner tokens (see ownerHash.ts).
  // Unset = salted SHA-256. Changing it later orphans existing ownership.
  ownerHashSecret: process.env.OWNER_HASH_SECRET ?? '',
  rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 3_600_000),
  // 0 = disabled. Default off while the project is in testing; before
  // productionalizing set RATE_LIMIT_MAX to something like 1. Follow-up
  // tracked in the repo issue list.
  rateLimitMax: Number(process.env.RATE_LIMIT_MAX ?? 0),
  // Coarse backstop behind the owner-token write limit: successful plants per
  // IP per window, across all owner tokens and UAs (reef and tree each keep
  // their own bucket). Stops one address from dodging RATE_LIMIT_MAX by
  // minting fresh owner tokens, while staying wide enough that a venue full
  // of phones behind one NAT is not throttled as a single visitor. It is the
  // only write limit on tree plants, which carry no owner token. 0 = off.
  rateLimitIpMax: Number(process.env.RATE_LIMIT_IP_MAX ?? 0),
  // Looser bucket for Quest sessions where users plant many polyps quickly.
  // Opt-in: the `surface: "quest"` tag and the Quest Browser UA it is gated on
  // are both client-supplied, so this stays 0 (same as rateLimitMax) until a
  // deploy explicitly wants it.
  questRateLimitMax: Number(process.env.QUEST_RATE_LIMIT_MAX ?? 0),
  // 0 = disabled. Default off; set READ_RATE_LIMIT_PER_MIN=60 (or similar)
  // to re-enable the per-IP read-side token bucket on /api/reef and /api/stats.
  readRateLimitPerMin: Number(process.env.READ_RATE_LIMIT_PER_MIN ?? 0),
  // Per-IP token bucket on POST /api/reef/polyp/:id/undo. On by default
  // (unlike the testing-era read/write limits): a real visitor undoes at most
  // once per plant, so 10/min never bites, while it caps token-probing and
  // hammering of a write path. 0 = off.
  undoRateLimitPerMin: Number(process.env.UNDO_RATE_LIMIT_PER_MIN ?? 10),
  // Short-TTL read cache (ms) for /api/reef and /api/stats so a burst of reads
  // coalesces into one DB scan. 0 = disabled (default, matching the testing
  // posture). Set e.g. 1000 in production. Staleness is bounded by this value;
  // WS keeps connected clients live regardless.
  readCacheTtlMs: Number(process.env.READ_CACHE_TTL_MS ?? 0),
  // How often the sim ticks and a snapshot is taken. Each also runs at boot if
  // its last run is older than this (see sim.ts).
  simIntervalMs: Number(process.env.SIM_INTERVAL_MS ?? 3_600_000),
  snapshotIntervalMs: Number(process.env.SNAPSHOT_INTERVAL_MS ?? 86_400_000),
  // Sim deltas (barnacle/algae/weather decorations) older than this are pruned
  // after each tick, and GET /api/reef only returns deltas inside this window,
  // so sim_state and the reef payload stay bounded instead of growing forever.
  // The reef shows a rolling window of decorations (an aging-reef look); set
  // higher to keep them longer, or 0 to disable pruning and keep everything.
  simRetentionMs: Number(process.env.SIM_RETENTION_MS ?? 30 * 86_400_000),
  // Keep at most this many of the most recent snapshots; older ones are pruned
  // after each new snapshot so the snapshots table (full-state JSON blobs)
  // doesn't grow forever. 0 = keep all (pruning disabled).
  snapshotRetentionCount: Number(process.env.SNAPSHOT_RETENTION_COUNT ?? 90),
  // Max concurrent WebSocket connections per hub (reef and tree count
  // separately). 0 = unlimited. Bounds a connection flood from exhausting
  // memory / file descriptors before the heartbeat reaps idle sockets.
  wsMaxClients: Number(process.env.WS_MAX_CLIENTS ?? 1000),
  // Most of those connections any one room other than `main` may hold, so a
  // busy room can't starve the rest (#113). 0 = no per-room cap.
  wsMaxClientsPerRoom: Number(
    process.env.WS_MAX_CLIENTS_PER_ROOM ?? Math.ceil(Number(process.env.WS_MAX_CLIENTS ?? 1000) / 4),
  ),
  // Most of those connections one client address may hold (an IPv4 address or
  // an IPv6 /64), in any room, so one machine can't lock everyone else out.
  // 0 = off. A venue whose visitors all share one public address needs this
  // above its busiest moment.
  wsMaxClientsPerIp: Number(process.env.WS_MAX_CLIENTS_PER_IP ?? 50),
  // Rooms (#113). MAX_ROOMS counts every room, archived ones and `main`
  // included. ROOM_MAX_POLYPS caps live reef polyps and, separately, live tree
  // pieces in each room except `main`, which stays uncapped. 0 = no cap.
  maxRooms: Number(process.env.MAX_ROOMS ?? 50),
  roomMaxPolyps: Number(process.env.ROOM_MAX_POLYPS ?? 5000),
  // Adds reef_room_* gauges labelled by slug to /metrics. Off by default to
  // keep label cardinality down. Needs METRICS_TOKEN (checked below).
  metricsPerRoom: process.env.METRICS_PER_ROOM === '1',
  // Quest co-presence (#114): relay anonymous head poses between headsets over
  // /ws. Off unless PRESENCE_ENABLED=1 (awaiting headset validation). Memory
  // only; never touches the DB.
  presenceEnabled: process.env.PRESENCE_ENABLED === '1',
  // Most other visitors any one client is sent per presence frame.
  presenceMaxVisitors: Number(process.env.PRESENCE_MAX_VISITORS ?? 16),
  // Fixed seed for the first-boot Starburst root. Unset (or blank) = random per
  // fresh volume (the chosen seed is logged, so the root is reproducible after
  // the fact). Set an integer in [0, 2^32) to make the root identical across
  // boots — handy for golden-style testing or a branded default reef.
  treeRootSeed:
    (process.env.TREE_ROOT_SEED ?? '').trim() === ''
      ? undefined
      : Number(process.env.TREE_ROOT_SEED),
  // Number of reverse proxies in front of the server whose X-Forwarded-For
  // entry is trusted for req.ip (the visitor's address unless
  // trustedClientIpHeader supplies one; rate limits key on it). 0 = use the socket
  // address and ignore the header (local dev). 1 = behind Fly's proxy or a
  // cloudflared tunnel. See proxyTrust.ts for why this is not `trustProxy: true`.
  trustProxyHops: Number(process.env.TRUST_PROXY_HOPS ?? 0),
  // Header in which the proxy reports the visitor's address, for a proxy whose
  // X-Forwarded-For can't be counted by hops: `fly-client-ip` on Fly. Believed
  // only from a private peer. Empty = off. See clientAddress.ts.
  trustedClientIpHeader: (process.env.TRUSTED_CLIENT_IP_HEADER ?? '').trim().toLowerCase(),
  corsOrigins: (process.env.CORS_ORIGINS ?? '*').split(',').map((s) => s.trim()),
  // Absolute path to the built Vite client bundle. When set, the server
  // serves the static files and SPA index fallbacks. Leave unset in dev so
  // the Vite dev server keeps handling the frontend.
  clientDistDir: process.env.CLIENT_DIST_DIR,
};

// Every number above, against the ranges in numericSettings.ts.
assertNumericSettings(config, process.env);

// A name no request can carry would silently leave every visitor on the
// fallback address, which on Fly means one shared rate-limit bucket.
if (!/^[a-z0-9-]*$/.test(config.trustedClientIpHeader)) {
  throw new Error(
    `TRUSTED_CLIENT_IP_HEADER must be a single header name such as fly-client-ip (empty = off), ` +
      `got ${JSON.stringify(process.env.TRUSTED_CLIENT_IP_HEADER)}`,
  );
}

// Rooms are unlisted, and an open /metrics with per-room gauges would list every
// one of their slugs.
if (config.metricsPerRoom && !config.metricsToken) {
  throw new Error('METRICS_PER_ROOM=1 needs METRICS_TOKEN: it puts every unlisted room name on /metrics.');
}

assertProductionAdminTokenSafe(config.adminToken, process.env.NODE_ENV);

// Fail closed on CORS in production: refuse to start if origins are wide-open
// or unset. Testing keeps the convenient `*` default.
assertProductionCorsSafe(config.corsOrigins, process.env.NODE_ENV);

