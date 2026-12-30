# Changelog

All notable changes to this project are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) loosely;
versions are SemVer. The canonical version is the **git tag** (`vX.Y.Z`); the
`version` field in each `package.json` is unused (all packages are private and
never published) and stays at `0.1.0` on purpose. See CONTRIBUTING for why.

## [Unreleased]

## [0.7.0] — 2026-12-30

The first release since April. The phone AR, tree and Quest pages have not been
checked on real devices yet; `NEXT_STEPS.md` lists what to try.

### Before you upgrade

- In production the server refuses to start unless `ADMIN_TOKEN` is at least 32 characters and `CORS_ORIGINS` names your site. Generate a token with `openssl rand -hex 32`.
- `docker-compose.yml` now turns on limits: 1 coral per visitor per hour, 50 plants per IP address per hour, 300 reads per address per minute and 50 live connections per address. Raise them in `.env` for a venue where everyone shares one address.
- Behind a proxy, set `TRUST_PROXY_HOPS` or `TRUSTED_CLIENT_IP_HEADER`. Otherwise all visitors count as one address.
- The server now runs as an unprivileged user on Node 22. It takes ownership of the data volume at start.
- A numeric setting that isn't a whole number in its range stops the server at start with an error that names it.
- Back up `reef.db` first. New migrations run at the first start.

### Fixed in this release's audit

- **Phone AR works with the current 8th Wall engine (#219).** It used to stop at start. The reef now follows the camera and the marker, is sized from the printed marker, and draws over the engine's own camera feed.
- **Corals show their outer faces (#220).** Encrusting coral was invisible from above, and three other shapes showed only their inside.
- **Quest corals have light (#221)**, so they show their colours and bleaching instead of flat grey. "Enter MR" works again after a dismissed prompt, a failed start or an early exit, and the reef can be placed again in a second session (#225). A large reef loads over several frames instead of freezing the view (#237).
- **Pages catch up after a lost connection (#224).** Corals and tree pieces planted or removed while a phone slept or the server restarted now appear without a reload, a failed first load is tried again, and a full server is no longer asked again every second.
- **Barnacles and algae stop piling up (#226).** Each coral carries a limited number, on the server and on screen.
- **Planting on the phone (#227).** Taps out of range show a hint, taps while a coral is being saved are ignored, and only the server decides when you may plant again.
- **Tree (#228).** One tap no longer counts twice, a failed reload after Clear is reported, sea creatures swim head first, and your own piece and undo show at once. A preview goes away when someone else takes its spot. The phone AR tree page shows its Clear, Undo and Sea life buttons, which were there but never visible.
- **Timelapse and gallery (#229, #230).** Playback waits for each snapshot, Pause then Play no longer speeds it up, resizing can't break a recording, and the ring around a new coral stays visible.
- **Workers catch up (#236).** The hourly growth step and the daily snapshot run at start when they are overdue, so a machine that sleeps still records its timelapse.

### Security and limits

- Per-address limits use each visitor's own address on Fly instead of one shared bucket (#231), count an IPv6 /64 as one visitor, and drop the oldest entry when full instead of forgetting everyone (#232).
- WebSockets are limited per address (`WS_MAX_CLIENTS_PER_IP`), refused from sites outside `CORS_ORIGINS`, and closed when a client stops reading (#233).
- Per-room metrics need `METRICS_TOKEN` (#234). Unexpected errors no longer send internal text to visitors, and a second tree root gets a `409` (#235).
- `?api=` accepts only local servers on a deployed site, so a shared link can't send a visitor's requests elsewhere (#230).

### Faster

- The server sends the pages and scripts compressed, and the browser keeps hashed files for a year (#238). The scripts for the phone page went from 807 KB to 173 KB, with Brotli.
- Larger API answers, such as a full reef, are sent with gzip (#238).
- Phones no longer draw the tree scene a second time every frame for a subtle see-through effect, and they skip the bloom and orbit code they don't use (#238).

### Changed

- The phone, playground and Quest pages share one live reef (#239), both tree pages share one session and all pages share one picker (#240), and the Quest page is split into smaller parts (#241).
- Nothing is published unless every check passes on that exact commit: pull requests, Pages and releases run the same checks (#223), and Fly deploys take one released version (#244).
- `docker-compose.yml` and `fly.toml` name a released version instead of `latest` (#222).
- The runtime image no longer contains pnpm or build tools. pnpm is 10.34, named once in `package.json` (#246).
- The install guide and runbook match the code, and the notes about the retired first server are gone (#245).

### Added

- **Markerless phone AR on Android Chrome, behind a flag (#116).** `?tracker=webxr` starts a WebXR `immersive-ar` session with hit-test instead of the 8th Wall marker path: a ring marks the detected surface, a tap places the reef there, and the reef then follows an `XRAnchor` for drift correction (or keeps the tap-time pose where anchors are unsupported). Status text says when no surface has been found yet. Devices without WebXR or hit-test fall back to the marker path, and without the param `navigator.xr` is never read. Pending a check on a real Android phone.
- **Multi-reef rooms (#113).** One deployment can now hold several independent reefs. `?room=<slug>` on any page opens a room; without it you get `main`, which is the existing reef with its existing URLs, limits and data (the schema and the move to `main` shipped earlier as migration `006`). Each room has its own corals, tree, stats, snapshots, timelapse, ecosystem, WebSocket channel and presence, at `/api/rooms/:slug/...` and `/ws?room=`. Rooms are created, renamed and archived from `/admin` (or `/api/admin/rooms`); they're unlisted, not private. The plant limit is shared across rooms unless a room sets its own `writeLimit`. New settings: `MAX_ROOMS` (50), `ROOM_MAX_POLYPS` (5000, not applied to `main`), `WS_MAX_CLIENTS_PER_ROOM` (a quarter of `WS_MAX_CLIENTS`, not applied to `main`) and `METRICS_PER_ROOM`. See the runbook's "Rooms".
- **Web pages can watch headset visitors (#114).** `playground.html?presence=1`, including gallery mode, shows the room's headset visitors as clownfish around the tabletop reef. Watching sends no position, so watchers are never shown. The server now also erases a pose 2 s after its last update instead of only no longer sending it. Off by default, with the same `PRESENCE_ENABLED=1` server flag; pages send nothing until the server says it relays presence.
- **Quest reefs stand upright (#114).** Placing the reef used to copy the tilt of the pinching hand, which leaned the reef over and put other visitors' fish in the wrong place. It now keeps only the heading, also for spots saved earlier with `?persist=1`.
- **Quest co-presence, behind a flag (#114).** With `PRESENCE_ENABLED=1` on the server and `quest.html?presence=1` on each headset, every headset sends its head pose (relative to the reef origin, at most 5 Hz) over `/ws`, and other visitors appear as clownfish at their head position, facing where they look, interpolated with a 400 ms render delay and removed after 2 s without updates. The server keeps poses in memory only (no DB, nothing reaches Litestream), ids are random per connection, each client gets at most `PRESENCE_MAX_VISITORS` (16) others, frames faster than the interval are dropped and a connection sending more than 20 frames a second is closed. Off by default on both ends; with either flag off nothing is sent or drawn. Pending headset validation.
- **Reef ecosystem dynamics (#117).** Each sim tick derives a reef-wide ecosystem state from polyp counts and ages: fish numbers scale with reef size, and if nothing is planted for more than 3 days the reef slowly bleaches (a reversible colour grade, capped so corals keep their colour). Any new planting starts recovery, 3x faster than the decline. It's deterministic, stored in one row of the new `ecosystem_state` table (migration `005`), broadcast on `sim_update`, returned by `GET /api/reef` and recorded in snapshots. Polyps are never removed, hidden or modified. The AR app, playground and Quest show it, with a status line explaining non-thriving states.
- **Gallery screen mode (#110).** `playground.html?mode=screen` (alias `?mode=gallery`) becomes a wall display: a cinematic orbit with slow idle drift (half-speed and drift-free under `prefers-reduced-motion`), newly planted polyps glow with a pulsing ring for 8 s as they arrive over the WebSocket, a live "N corals planted by M visitors" counter with an arrival announcement, and a QR code to the planting app (`?plant=` can point it elsewhere on the same origin; cross-origin values are ignored). `/api/stats` gains `contributors` and `asOf`, the count of distinct owner tokens; `uniqueDevices` counts device hashes that rotate every rate-limit window, so it overcounts people. New client dependency: `qrcode-generator` (MIT, no dependencies).
- **Timelapse video export (#111).** `timelapse.html` gets a "Record video" control (length 10/20/30 s, 24/30 fps) that replays the daily snapshots with a slow orbit and a date/coral-count caption and saves `reef-timelapse-YYYY-MM-DD.mp4` (H.264 where the browser can record it, otherwise WebM) via MediaRecorder. Output is capped at 1280×720 (854×480 on touch devices). Snapshots are now applied as a diff by polyp id, so stepping forward only generates new polyps.
- **GLB export of the reef (#115).** A "Download 3D model" button in the AR app and the playground saves the live landscape reef as a binary glTF (`coral-reef-YYYY-MM-DD.glb`), one `polyp-<id>` node per polyp with vertex colours, sim tints and barnacles. Built in a module worker with three's GLTFExporter (falls back to the main thread when workers are unavailable). App-only effects (emissive pulse, translucency, sway, the "mine" ring) are left out so it looks right in standard viewers.
- **My polyps + landscape undo (#112).** Each browser keeps a random owner ID in localStorage and sends only its SHA-256 (`X-Reef-Owner`) when planting; the server stores a further hash (`polyps.owner_hash`, migration `004_polyp_owner.sql`). The AR app and playground ring your own polyps in aqua and show an Undo button for 60s after planting. `POST /api/reef/polyp/:id/undo` only lets the same owner undo their most recent polyp inside that window; repeat undo is a no-op. Clients without the header keep working (unowned polyps). Optional `OWNER_HASH_SECRET` keys the stored hash; undo is throttled per IP by `UNDO_RATE_LIMIT_PER_MIN` (default 10, `0` = off).
- Off-machine SQLite backups via Litestream, bundled in the server image. Inert unless `BUCKET_NAME`, `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are set (what `fly storage create` sets); then every write streams to the bucket and an empty volume restores from it on boot. An existing DB is never overwritten, and a DB is only replicated once it's bound to the configured replica (restored from it, or first into an empty one), so an existing DB binds on first enable. A binding is never switched to another replica automatically, and a zero-byte DB is never replicated. When a boot can't prove replication is safe (restore failed, replica can't be listed, or an unbound DB meets a non-empty replica) it starts the server anyway but writes a sticky `reef.db.replication-hold` marker, and replication stays off on every boot until an operator clears it. If a marker can't be written the container exits instead. See docs/runbook.md, "Backups".

### Fixed

- On Quest, keeping the placement pinch closed until the reef has loaded no longer plants a coral.
- One touch tap in the phone AR app no longer places the polyp preview twice (once for `touchend`, again for the synthesized `click`), which swapped its shape right after it appeared.
- Pinching or twisting a polyp preview in the phone AR app now keeps the result when the two fingers lift one after the other. It used to reset the preview.

### Security

- `req.ip` no longer trusts every `X-Forwarded-For` hop. A new `TRUST_PROXY_HOPS` (default `0`, `1` in `fly.toml` and `docker-compose.yml`) trusts only that many private/loopback proxy hops, so a client can no longer pick its own IP to bypass the per-device write limit and per-IP read limit.

### Added — Quest 3 MR surface (2026-05-25)

A new client surface at `quest.html` runs the shared global reef in the
Meta Quest Browser via WebXR `immersive-ar`. Passthrough MR, hand
tracking only (no controllers), session-scoped spatial anchor.

- **`quest.html`** — seventh client entry alongside index / preview /
  timelapse / playground / tree / treeAr. Reuses `@reef/generator`,
  `@reef/shared`, the existing scene / mesh adapters, and the WebSocket
  client. No new backend endpoints.
- **WebXR session lifecycle** — `QuestApp` owns the 7-state machine
  (idle / xr-starting / placement / loading / interactive /
  tracking-lost / error) and the WebGL renderer driven by
  `XRSession.requestAnimationFrame`. Deliberately does NOT extend the
  `Tracker` interface used by the phone-AR path — WebXR owns its own
  reference space and render loop.
- **Anchor placement** — right-hand pinch on the floor captures an
  `XRAnchor` on the next frame; the shared reef materializes life-size
  around it. Move-reef button re-enters placement (closes the WS, drops
  the old reef, releases the anchor, all cleanly).
- **Hand-tracking interaction** — pinch detection with hysteresis
  (`PINCH_THRESHOLD_METERS=0.025` start, `0.04` release) prevents
  micro-tremor flicker. Pinch-hold-twist-release places a polyp with
  rotation: capture wrist yaw at pinch start, update preview rotation
  on each frame from the wrist yaw delta (wrapped to (-π, π]), commit
  on pinch release.
- **Wrist palette** — two rows pinned to the user's left wrist: shape
  cycle (5 species) + color picker (5 swatches), plus a Move-reef
  button. Right-hand poke selects.
- **In-XR instruction overlay** — canvas-textured 3D panel billboarded
  in front of the head pose, since the 2D status div is invisible once
  immersive starts. Text updates per state transition.
- **`surface: "quest"` on the polyp schema** — optional transport-only
  field selects a looser server rate-limit bucket
  (`questRateLimitMax`, default 20/hour) for active demoing. Stripped
  before persistence so it doesn't leak into the DB.
- **HTTPS dev** — `vite-plugin-mkcert` gated behind
  `VITE_ENABLE_MKCERT=1` so Quest browsers on the LAN can hit the dev
  server. Doesn't run during tests or production builds.

### Added — Quest 3 v1.1 (still on the same branch)

- **Tip-node hotspots.** Each species generator exposes a `tips:
  TipNode[]` field (up to 3 for branching, 1 for bulbous/fan/tube, 0
  for encrusting). The Quest `HotspotLayer` mirrors the reef and
  attaches visible glowing-sphere markers at every tip in world space.
  Right-hand pinches that ray-hit a hotspot snap the compose preview
  to the hotspot's world position; misses fall through to free-space.
- **Cross-session anchor persistence behind `?persist=1`.** Opt-in via
  URL flag. On restore success, the reef materializes in the same
  physical spot without the user re-pinching. Storage is per-device
  (localStorage); the spec says room geometry must remain
  recognizable to Quest, so stale handles are caught + cleared
  silently. Move-Reef clears the saved handle.
- **Ambient life on Quest.** `installSway` and `installPulse` (the
  same shaders the phone-AR path uses) are now installed on every
  Quest reef polyp via an idempotent per-mesh symbol guard. The
  shared clock ticks from `XRFrame.predictedDisplayTime` so the
  motion stays in sync with Quest's reprojection.

### Audit fixes (caught on second-pass review)

- **Broken palette poke.** `handlePinchStart` was calling `pickHotspot`
  against palette buttons, but palette buttons aren't tagged with
  `hotspotId` — so the raycast always returned `null` and every pinch
  fell through to placing a polyp. Replaced with `pickPokedButton`, a
  distance-based picker that recognizes any palette `userData` tag
  (right semantic for direct-touch poke anyway).
- **Permanent "Loading…" on backend failure.** `loadReef` now lets the
  `fetchReef` rejection bubble up; the caller distinguishes anchor
  failure from reef-load failure and surfaces the right error message.
- Palette face-toward target was the world Y axis at wrist height
  (palette stared at the world origin's vertical column regardless of
  user position); now faces the captured head pose.
- Compose preview meshes leaked geometry + material; now disposed via
  `disposeTree`.
- Move-Reef during an in-progress compose left a dangling preview
  parented to the about-to-be-deleted anchor; now disposed first.
- `handleSessionEnd` didn't reset compose state, head-pose cache,
  pending anchor pose, or reef contents; now fully resets.
- Head forward direction was hardcoded to world `(0,0,-1)` after a
  refactor; restored to actual viewer orientation.

### Docs

- **`docs/superpowers/specs/2026-05-25-quest3-mr-surface-design.md`** —
  design with goals, non-goals, architecture, anchor flow, state
  machine, server changes, dev workflow, error handling, testing,
  risks.
- **`docs/superpowers/plans/2026-05-25-quest3-mr-surface.md`** —
  13-task TDD plan with file paths, full code, expected commands and
  outputs.

## [0.6.1] — 2026-04-24

### Fixed

- **`treeAr.html` missing from the production build.** The AR tree surface
  shipped in 0.6.0 but was never registered as a Vite build entry, so it was
  absent from `dist/`. Added it to the client's Vite build inputs
  (`packages/client/vite.config.ts`).

## [0.6.0] — 2026-04-24

AR Phase 2 — a new `treeAr.html` surface runs the branching-coral tree
reef through 8th Wall SLAM tracking. All the tree-mode polish from
v0.5.x is now reachable through the AR client.

### Added

- **`treeAr.html`** — fourth client surface. `TreeApp` composes the
  same state machine, effects runner, `TreeReef`, `TreePlacement`,
  `TreePicker`, and socket as the desktop `tree.html`. On anchor-found
  the entire reef hierarchy (pieces, indicators, ghost, creatures)
  aligns to the SLAM pose. `?scale=N` URL override tunes the anchor
  multiplier (default 5, ~2.5m reef from ~50cm pedestal units) for
  tabletop vs room-scale deployments. `?tracker=noop` skips camera
  init for desktop smoke testing.
- **Persisted drag yaw.** Committed polyps retain the ghost rotation
  the user applied at placement. `attach_yaw` column added to the
  tree DB via pragma-guarded ALTER; plumbed through the shared
  schema, server routes, state-machine `GHOST_ROTATED` action, and
  `TreeReef.addPiece` (applies yaw around the parent attach-point
  normal). `TreePlacement` no longer bakes the world matrix into
  vertex positions, so `rotateGhost` can pivot on the correct axis
  via `rotateOnWorldAxis`.
- **Collision loosening.** `wouldCollide` now shrinks both AABBs to
  85% around their center before the intersection test, compensating
  for coral-nodule envelope inflation. User-reported "spot is
  blocked" rejections drop dramatically without permitting true
  skeleton overlap.
- **Drag-gate fix.** Pointer drags fall through to `OrbitControls`
  when `placing` is blocked — the camera can orbit again on slots
  that rejected a piece.
- **Shared `applyAnchorPose` helper** at
  `packages/client/src/tracking/anchor.ts`, with a `scaleMultiplier`
  parameter used by `TreeApp`. Lifted from the static method on
  landscape `Reef` so both surfaces share the decomposition.
- **Sea-life creatures (from v0.5.x window) now parent under
  `treeReef.anchor`.** In AR they track the SLAM pose and inherit the
  anchor scale instead of orbiting the world origin.

### Changed

- Placement hint when a slot is blocked now explains the cause
  ("Adding this piece here would touch another spot. Try a different
  piece.") rather than the generic "that spot is blocked" which read
  as a bug.

### Docs

- `docs/superpowers/specs/2026-04-24-ar-phase-2-migration.md` — Phase
  2 design rationale.
- `docs/superpowers/plans/2026-04-24-ar-phase-2-migration.md` — 7-task
  TDD plan executed against that spec.
- Three new `docs/DECISIONS.md` entries covering the yaw persistence
  approach, the new-surface Phase 2 pattern, and the collision shrink.

### Deployment notes

- Server migration is run on startup (`ensureColumn` in
  `ReefDb.migrate`). Rolling back the image without rolling back the
  DB leaves the `attach_yaw` column in place — old code ignores it,
  no data loss. Rolling the DB back without the image loses yaw
  values but nothing else.

## [0.5.0] — 2026-04-22

Tree mode — a third client surface for a fractal branching-coral web,
plus all the overnight polish that came after the initial landing.
Full scope includes PRs #73-#77 which were merged to main between
2026-04-22 and 2026-04-24 before the v0.6.0 cut.

### Added

- **Tree mode (`tree.html`)** — third client surface. Visitors attach
  small composable pieces to each other's exposed tips, growing a
  structure over time. Avatar-bioluminescent styling: bloom
  post-processing, vivid palette (magenta / cyan / violet / lime /
  orange), no translucency. Five variants (forked / trident /
  starburst / claw / wishbone) with 1-4 attach slots each. Separate
  reef in the DB (`tree_polyps` table, `/api/tree/*`, `/ws/tree`),
  seeded with a random Starburst at install so visitors always have
  something to branch off.
- **Coral realism pass** — surface nodules scattered along each
  branch segment, multi-octave vertex displacement biased outward,
  per-vertex color tint variation along the segment axis. Per-piece
  vertex counts jumped from 60–240 to 2000–3700 (under the 4000
  ceiling); branches now read as coral rather than smooth glowing
  tubes.
- **Sea-life spawners** — Shark, Clownfish, Jellyfish, Sea Turtle
  classes with orbit-param constructors. Randomised orbits so
  multiple creatures of the same type don't stack.
- **Undo last branch** — new `undoing` state kind, server
  `DELETE /api/tree/polyp/:id` route with leaf-only guard,
  client-tracked `lastCommittedId` invalidated when another user
  builds on top of the last-placed piece.
- **Mobile-first sea-life panel** — collapsible `Sea life` toolbar
  entry with per-creature counts and `−`/`+` controls. Bottom drawer
  on narrow viewports, dropdown from the trigger on wide screens.
  44×44px minimum touch targets.
- **Attach-indicator hit proxy** — invisible 2.5× sphere around each
  visible orb makes clicking the dots comfortable without growing the
  rendered marker. Visible orbs brightened too.
- **State machine refactor** — tree-mode placement logic split into a
  pure reducer (`packages/client/src/tree/state.ts`) and a
  dep-injected effect runner (`effects.ts`). 93 Vitest tests on the
  reducer including an exhaustive 56-cell no-op matrix (4 states ×
  14 actions). `tree.ts` drops from ~482 lines to a thin orchestrator
  around `dispatch(action)`.

## [0.4.0] — 2026-04-22

Playground — AR-free interactive reef view + museum screen mode.
Full release notes:
<https://github.com/costajohnt/CoralReefAR/releases/tag/v0.4.0>.

### Added

- **Playground (`playground.html`)** — AR-free interactive reef view:
  orbit camera, click-to-place on a virtual pedestal, full picker +
  commit flow, WebSocket live updates. `?mode=screen` drives an
  auto-orbit camera for the eventual museum-screen display;
  `?readonly=1` is a browse-only mode. `?api=URL` points at any
  backend. Reuses `Reef`, `Placement`, `Picker`, `ReefSocket` and
  the existing scene effects (sway, pulse, fish). Four new pure
  modules under `packages/client/src/playground/` — `scene.ts`,
  `config.ts`, `autoOrbit.ts`, `interaction.ts` — plus
  `playground.ts` + `playground.html`.

### Changed

- `Placement.showGhost()` now accepts an optional `positionOverride`
  parameter, letting callers that have already raycast their own
  placement point (e.g. the playground) seed the ghost without
  going through `handleTap()`. AR client behavior unchanged.
- **Test count** across four packages: 161 → 180 (shared 12 /
  generator 22 / server 70 / client 76).

## [0.3.0] — 2026-04-21

Fastify 5 migration + dep hygiene sweep + boot smoke test.
Full release notes:
<https://github.com/costajohnt/CoralReefAR/releases/tag/v0.3.0>.

### Added

- **Full-app boot smoke test.** `packages/server/src/index.ts` now
  exports a `makeServer()` factory; `boot.smoke.test.ts` exercises
  the real plugin load order with an in-memory DB. Catches
  Fastify-plugin-version mismatches (the exact class of bug that
  bit v0.2.0's first two release-build attempts). (#55)
- **Test coverage on previously-untested scene files.** 11 new tests
  across `simDecor` (all three decoration branches + non-Mesh
  no-op documentation) and `currentSway` (shader-anchor injection
  assertions so Three.js include renames don't silently drop sway
  in the next major). Partial close of #47. (#56)
- **Operator runbook for the deployed LXC.** `NEXT_STEPS.md` now
  documents what's running on the Beelink and how to manage it
  (status, logs, admin-token retrieval, image updates, DB backup,
  teardown). (#57)

### Changed

- **Fastify 4 → 5 migration** (closes #54). `fastify` `^4.27.0` →
  `^5.8.5`; `@fastify/cors` unpinned from `^9.0.1` → `^11.2.0`;
  `@fastify/static` `^7.0.4` → `^8.0.0`; `@fastify/websocket`
  `^10.0.1` → `^11.2.0`. Zero code changes — the boot smoke test
  validated the full plugin stack.
- **Dep bumps**: `oxlint` 0.15 → 1.61 (codebase already clean against
  new ruleset), `happy-dom` 19 → 20, `@types/node` 20 → 25, plus 4
  GH Actions bumps.
- **Test count** across four packages: 146 → 161 (shared 12 /
  generator 22 / server 70 / client 57).

## [0.2.0] — 2026-04-19

First release after the self-hosted AR migration + a session-long
audit + hardening cycle. See the full release notes on GitHub:
<https://github.com/costajohnt/CoralReefAR/releases/tag/v0.2.0>.

### Changed

- **AR tracker migrated to the self-hosted 8th Wall engine binary.**
  `packages/client/index.html` now loads
  `@8thwall/engine-binary` from jsDelivr with
  `data-preload-chunks="slam"` and `async`. The retired
  `apps.8thwall.com/xrweb?appKey=…` path is gone.
  `EightWallProvider.waitUntilReady()` absorbs the async-script race
  before the first provider selection so the user doesn't fall
  through to Noop on a fast tap. (#28)

### Removed

- **MindAR fallback** — the stub `MindARProvider`,
  `?tracker=mindar`, and `mindar` from the `TrackingProvider.name`
  union. 8th Wall is the only active tracker; `NoopProvider` is the
  desktop/dev fallback.

### Added

- **Live hosting**:
  - GitHub Pages static demo at <https://jcosta.tech/CoralReefAR/>,
    HTTPS enforced. `/` is a landing page; `/preview.html` is the
    procedurally-rendered species grid; `/ar.html` is the AR entry
    (expects a backend).
  - Fly.io deploy workflow (`fly.toml` + `.github/workflows/fly-deploy.yml`)
    is armed. App is provisioned; deploy deferred per operator
    decision in favor of self-host on Beelink.
- Admin restore UI: the `/admin` page now shows both live and soft-deleted
  polyps with a per-row Restore button next to Delete.
- `GET /api/admin/deleted` — bearer-token-gated moderation queue of
  soft-deleted polyps.
- `POST /api/admin/polyp/:id/restore` returns a three-way result:
  `200` with the public polyp on restore, `409 Conflict` for
  `already_live`, `404` for `not_found`. Lets the UI tell "no such
  polyp" apart from "nothing to restore."
- Prometheus `reef_rate_limited_total` counter wired to both 429 paths.
- Two-finger pinch + twist gestures on the placement ghost.
- Three.js vendor chunk (client bundle — one shared `three-*.js` across
  all HTML entries).
- Full happy-dom + Vitest harness on the client (`pnpm --filter
  @reef/client test`), 26 tests across picker / net-api / tracker
  selection / placement.
- Mesh-invariant tests per species (catches NaN / Inf / index-OOB /
  non-unit normals that the hash goldens couldn't).
- Live hosting:
  - GitHub Pages static demo at https://jcosta.tech/CoralReefAR/
  - Fly.io deploy workflow (`fly.toml` + `.github/workflows/fly-deploy.yml`)
    using the published GHCR image.
- Dependabot configured for weekly Actions / npm / Docker updates.

### Changed

- TypeScript 5.9 → 6.0, Vite 5.3 → 7.1, Vitest 2.1 → 4.1, happy-dom
  15 → 19, better-sqlite3 11 → 12, @fastify/cors 9 → 11, base Docker
  image node:20-alpine → node:25-alpine,
  `actions/deploy-pages@v4 → @v5`.
- **Rate limits are opt-in**: default `RATE_LIMIT_MAX=0` (off). Tests
  that exercise the 429 path explicitly re-enable. New
  `READ_RATE_LIMIT_PER_MIN` env var for the per-IP read-side bucket.
  Tracked for production re-enable in #25.
- Docker + compose: server container also serves the client bundle via
  `@fastify/static` (`CLIENT_DIST_DIR` env); no more separate web host
  needed.
- README: rewritten for pitch, not spec. Leads with the visitor
  experience (NFC tap → AR → shared persistent reef).

### Fixed

- Non-unit normals in the `branching` species (Gram-Schmidt was missing
  from the near-vertical-axis `else` branch). Visible as subtle shading
  artefacts; the new mesh-invariant tests caught it.
- Quaternion drift during sustained two-finger twists — `.normalize()`
  after every `multiply()` in `Placement.applyGesture`.
- `restorePolyp` UPDATE+SELECT race: wrapped in a better-sqlite3
  transaction so a concurrent soft-delete can't slip between the two
  statements.
- `ws.ts` dispatch: JSON parse and handler invocation split into
  separate try/catches so a handler throw doesn't get classified as a
  "malformed frame" and vanish.
- `loadInitial` failure surfaced via always-visible `#status` (with
  `aria-live`), not the still-hidden `#hint`.

## [0.1.0] — 2026-04-18

First tagged release after splitting CoralReefAR into its own repo.

### Added

- pnpm monorepo: `packages/{shared,generator,server,client}`.
- Server: Fastify + better-sqlite3 + WebSocket hub + hourly sim + daily
  snapshot; rate limit; admin soft-delete; `/healthz`.
- Client: Vite + Three.js AR app; 8th Wall / MindAR / noop tracking;
  placement raycast; ghost preview; species/color picker; reroll /
  cancel / submit-in-flight UX.
- Generator: deterministic procedural polyps across five species.
- CI: typecheck / build / tests; minimum-scope `GITHUB_TOKEN`;
  15-min timeout.
- Release workflow: builds and publishes multi-arch Docker image to
  GHCR on `vX.Y.Z` tag push.
- 97 tests at release (12 shared + 22 generator + 56 server + 7
  client); server integration tests against a real `ws` client.
