# Coral Reef AR

Tap an NFC tag in a gallery, open a web-based AR view, and add your own coral
polyp to a shared reef that every future visitor sees. The reef is
procedurally generated — L-systems for branching corals, reaction-diffusion
for bulbous ones, no hand-modeled GLTFs — so every contribution is unique
and nothing is ever deleted. It grows indefinitely.

No app install. No auth. No paid services. Runs on a single small Linux
box behind Cloudflare Tunnel, or a $5/mo Fly.io VM, or anything in between.

- **Live static preview**: <https://jcosta.tech/CoralReefAR/preview.html> —
  orbit-camera grid of all five procedurally-generated species. No server,
  no AR, no setup.
- **Docker image**: `ghcr.io/costajohnt/coralreefar:latest` — multi-arch,
  auto-published on version tags. `docker compose up -d` deploys the whole
  thing.
- **Source of truth**: this repo. See [`PLAN.md`](./PLAN.md) for the
  installation concept, [`INSTALL.md`](./INSTALL.md) for the operator
  runbook, [`NEXT_STEPS.md`](./NEXT_STEPS.md) for what's still ahead.

## What it does

- Procedural coral generator with five species (branching, bulbous, fan,
  tube, encrusting). Determinstic — same seed + color → identical mesh.
- Real-time WebSocket hub — when one visitor plants a polyp, every other
  connected visitor sees it appear within a frame.
- Ambient life: slow current drift, fish boids, server-side "growth" tick
  that adds barnacles / algae to polyps over months.
- Fastify + SQLite backend. Prometheus `/metrics`. `/healthz`. Optional
  static serving of the bundled client out of the same container.
- Admin `/admin` page: soft-delete any polyp, restore any soft-deleted
  polyp, see the live + deleted queues. Moderation loop is done.

## Stack

- **pnpm monorepo**: `shared / generator / server / client`.
- **Server**: TypeScript · Fastify · better-sqlite3 · `ws` via
  `@fastify/websocket`. Zero external services.
- **Client**: TypeScript · Vite · Three.js. Multiple surfaces share
  one backend:
  - **AR** (`index.html`) — 8th Wall engine from jsDelivr (version + SRI pinned), pedestal
    marker tracking, two-finger pinch + twist placement on phone.
    Renders the landscape reef.
  - **Playground** (`playground.html`) — AR-free orbit-camera view
    with click-to-place, for iterating without marker/phone. Renders
    the landscape reef. `?mode=screen` (alias `?mode=gallery`) turns it
    into a wall display: drifting cinematic orbit, a glow on polyps as
    they're planted, a live coral/visitor counter, and a QR code to the
    planting app (`?plant=<path or same-origin url>` overrides the QR target).
  - **Tree** (`tree.html`) — a different reef. Fractal branching-coral
    web built by attaching small composable pieces to each other's
    tips. Avatar-bioluminescent styling (bloom post-processing, vivid
    palette). Implemented per
    [`docs/superpowers/plans/2026-04-22-tree-mode.md`](docs/superpowers/plans/2026-04-22-tree-mode.md).
  - **Quest 3** (`quest.html`) — WebXR `immersive-ar` surface for the
    Meta Quest Browser. Passthrough MR, hand tracking only, spatial
    anchor (session-scoped by default, persistent via `?persist=1`).
    Pinch a spot on your floor to plant the reef life-size,
    use the left-wrist palette to pick shape + color, pinch-hold-twist-release
    to place + rotate a polyp. Same shared global reef and backend as the
    other surfaces — polyps planted in MR appear on web in real time and
    vice versa. Implemented per
    [`docs/superpowers/specs/2026-05-25-quest3-mr-surface-design.md`](docs/superpowers/specs/2026-05-25-quest3-mr-surface-design.md)
    and [`docs/superpowers/plans/2026-05-25-quest3-mr-surface.md`](docs/superpowers/plans/2026-05-25-quest3-mr-surface.md).
- **CI**: lint (Oxlint) · typecheck · build · 900+ tests across four
  packages · multi-arch Docker image on tag · Pages deploy on push.

## Layout

```
packages/
  shared/      # types, zod schema, palette, tracking interface
  generator/   # procedural polyp generator (L-systems, reaction-diffusion)
  server/      # Fastify + SQLite + WebSocket hub + sim worker
  client/      # Vite + Three.js AR app
infra/
  Dockerfile.server
docker-compose.yml
```

## Dev

```bash
pnpm install
pnpm --filter @reef/server dev          # http://localhost:8787
pnpm --filter @reef/client dev          # http://localhost:5173
```

### Quest 3 dev workflow

WebXR requires a secure context off-localhost, and Quest can't see the Mac's
`localhost`. Two options:

```bash
# 1. LAN dev — fast iteration, requires mkcert installed once on the Mac.
brew install mkcert
VITE_ENABLE_MKCERT=1 pnpm --filter @reef/client dev
# Then on Quest: open https://<your-mac-lan-ip>:5173/quest.html in the
# Meta Quest Browser. Trust the cert prompt once.

# 2. Deploy-to-test — push the branch, open the deployed URL on Quest.
```

Without `VITE_ENABLE_MKCERT=1`, Vite serves plain HTTP and the Quest browser
will refuse to grant WebXR permission.

Full Quest developer guide: [`docs/QUEST_3_DEV.md`](docs/QUEST_3_DEV.md) —
state machine diagram, architecture map, tunables table, debugging tips.

The client proxies `/api` and `/ws` to the server in dev.

Every page takes `?room=<slug>` to open another reef on the same server; without it you get the default one, `main`. Rooms are created from `/admin` (see the runbook's "Rooms").

For desktop testing (no camera or tracker), use `?tracker=noop` — the reef anchors a fixed distance in front of the camera.

## Production

See `INSTALL.md` for the full runbook. Three paths:

- **Self-hosted Beelink + Cloudflare Tunnel** (the original deploy target). Free ongoing cost, requires hardware.
- **Fly.io** — `fly.toml` is checked in. One-time: `fly apps create coralreefar`, create a `reef_data` volume, set `ADMIN_TOKEN` + `CORS_ORIGINS` secrets, add a `FLY_API_TOKEN` repo secret. Fly is paused on billing, so `.github/workflows/fly-deploy.yml` is manual-only (`workflow_dispatch`); restore its `push` trigger to auto-deploy main once billing is resolved (see `NEXT_STEPS.md`). ~$5/mo for a shared-1x VM.
- **GitHub Pages** (static-only) — `.github/workflows/pages.yml` builds the client and publishes the preview. No backend → no placement persistence, just the generator demo.

## Seeding the reef

```bash
pnpm --filter @reef/server build
node packages/server/dist/seed.js
```

## Developer pages

Vite serves additional entry points alongside the main AR app:

- `/` — visitor-facing AR app (uses camera + tracker)
- `/preview.html` — grid of all 5 species rendered non-AR with orbit cameras, for visually tuning the generator
- `/timelapse.html` — scrub through daily snapshots (reads `/api/snapshots`)
- `/playground.html` — AR-free interactive reef (mouse / keyboard)
- `/tree.html` and `/treeAr.html` — fractal-branching tree mode
- `/quest.html` — Meta Quest 3 MR surface (WebXR, hand tracking, passthrough)

## Server routes

- `GET  /healthz` — liveness
- `GET  /api/reef` — full public reef state (no `deviceHash` ever leaves)
- `POST /api/reef/polyp` — submit a polyp (rate-limited to one per device
  per window when `RATE_LIMIT_MAX` is set; open by default while testing).
  Optional `X-Reef-Owner` header: the device's owner token (SHA-256 of a
  random ID kept in localStorage); stored only as a further server-side hash
- `GET  /api/reef/mine` — ids of the caller's live polyps (`X-Reef-Owner` required)
- `POST /api/reef/polyp/:id/undo` — the owner undoes their most recent polyp
  within 60s of planting it (`X-Reef-Owner` required; repeat undo is a no-op)
- `GET  /api/stats` — polyp count, unique devices, contributors (distinct
  owner tokens), per-species, last 24h/7d
- `GET  /api/snapshots` / `GET /api/snapshots/:id` — timelapse data
- `GET  /admin` — admin shell (no auth on the page; API calls require a Bearer token)
- `DELETE /api/admin/polyp/:id` — soft-delete (Bearer token required)
- `*    /api/rooms/:slug/...` — the same reef, tree, stats, snapshot and admin
  routes for another room (#113); the paths above are the `main` room
- `WS   /ws` — `hello` / `polyp_added` / `polyp_removed` / `sim_update`
  (every sim tick; carries the reef-wide `ecosystem` state, which
  `GET /api/reef` also returns)

All responses carry CSP + `X-Frame-Options: DENY` + other standard hardening headers.

## Tests

```bash
pnpm --filter @reef/generator test   # RNG determinism, mesh invariants per species
pnpm --filter @reef/server test      # DB, routes, rate limit, admin auth, sim
```

## Tracker

Default is 8th Wall if `window.XR8` is present, otherwise noop (useful on desktop/dev — fixed anchor in front of the camera). Force a specific one with `?tracker=eightwall|noop`, or `?tracker=auto` to make the default feature-detection explicit (it's what you get with no param). An unknown value also falls back to `auto`.

`?tracker=webxr` (experimental, off by default, #116) tries markerless placement on Android Chrome: a WebXR `immersive-ar` session with hit-test, where you point at the floor and tap to place the reef. A ring shows where it will land, and the status line says when no surface has been found yet. Where the browser supports `anchors`, the reef follows an `XRAnchor` so the phone can correct drift; otherwise it stays at the pose from the tap. A device without WebXR `immersive-ar` (iOS Safari, desktop) or one that refuses hit-test falls back to the marker path, as if the param were `auto`. The tree reef ignores it.

The client loads the self-hosted `@8thwall/engine-binary` from jsDelivr — no account, no appKey, no phone-home, and the hosted `apps.8thwall.com` path is gone (retired Feb 28, 2026). See [`NEXT_STEPS.md`](./NEXT_STEPS.md) for the binary-EOL notes.
