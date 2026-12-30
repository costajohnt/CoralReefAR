# Coral Reef AR — Install Runbook

Step-by-step deployment for a self-hosted Beelink (or any x86-64 Linux
host running Docker). Targets a single-venue install with one reef, one
pedestal, one public hostname.

## Prerequisites

- A Linux host with Docker + Docker Compose v2. An 8 GB / 4-core Beelink
  with an SSD is overkill for this workload but gives you headroom.
- A Cloudflare account. Free tier is sufficient.
- A domain or subdomain you control (`reef.example.com`).
- 5–10 NTAG215 NFC tags (or whatever the venue wants — anything with
  NDEF URL support works).
- A printed image-target for the pedestal. See "Pedestal marker" below.

## 1. Clone and configure

```sh
git clone https://github.com/costajohnt/CoralReefAR.git
cd CoralReefAR
cp .env.example .env
```

Edit `.env`:

```
ADMIN_TOKEN=<paste `openssl rand -hex 32`>
CLOUDFLARE_TUNNEL_TOKEN=<paste from Cloudflare Zero Trust UI>
CORS_ORIGINS=https://reef.example.com
```

The `ADMIN_TOKEN` gates the admin moderation routes: `DELETE
/api/admin/polyp/:id`, `GET /api/admin/deleted` (the soft-deleted list),
and `POST /api/admin/polyp/:id/restore`. It also gates the destructive
tree routes (`POST /api/tree/reset`, `DELETE /api/tree/polyp/:id`). In
production, which is what compose runs, the server refuses to start if the
token is empty, still the `.env.example` placeholder, or shorter than 32
characters. (Outside production an empty token is allowed and leaves the
tree routes open, so the in-app Clear/Undo buttons work.)

`CLOUDFLARE_TUNNEL_TOKEN` comes from the Cloudflare Zero Trust
dashboard (see step 4).

## 2. Client hosting

The server container builds and serves the client out of the same
Docker image. The Dockerfile runs `pnpm --filter @reef/client build`
and bakes `CLIENT_DIST_DIR=/app/packages/client/dist` into the
environment. `@fastify/static` picks that up and serves `/` and all
static assets alongside `/api/*` and `/ws`. No sidecar needed.

Alternatives if you want the client on a CDN edge:

- **Cloudflare Pages.** Push `packages/client/dist` to a Pages project.
  Route `reef.example.com/*` to Pages, `reef.example.com/api/*` and
  `/ws` to the tunnel. Unset `CLIENT_DIST_DIR` so the server stops
  serving static files.
- **nginx / Caddy sidecar.** Same idea, but on-prem. Also requires
  unsetting `CLIENT_DIST_DIR`.

## 3. Bring the stack up

Two options — pick one:

**Pre-built image (recommended for production):**

```sh
docker compose pull
docker compose up -d
docker compose logs -f server
```

`docker-compose.yml` names one released version. To move to another, change
the tag to `:X.Y.Z` (no leading `v`). Released versions appear at
<https://github.com/costajohnt/CoralReefAR/pkgs/container/coralreefar>.

**Build from source (local dev or un-released changes):**

```sh
docker compose up -d --build
docker compose logs -f server
```

You should see `reef server listening` within a few seconds. If the
container restarts with an `ADMIN_TOKEN must be` error instead, step 1
wasn't applied.

Sanity check:

```sh
curl -s http://127.0.0.1:8787/healthz
# → {"ok":true,"time":<epoch_ms>}
```

## 4. Cloudflare Tunnel

In **Cloudflare dashboard → Zero Trust → Networks → Tunnels**:

1. Create a tunnel named `reef`.
2. Copy the tunnel token into `.env` as `CLOUDFLARE_TUNNEL_TOKEN`.
   Restart the stack: `docker compose up -d`.
3. Add a public hostname:
   - Subdomain: `reef`, domain: `example.com`.
   - Service: `http://server:8787` (the compose network name).
4. If you serve the client from an nginx or Caddy sidecar (step 2), add a
   second hostname or path rule routing `/` → `http://web:80` and everything
   else → `http://server:8787`. Cloudflare Tunnel path-based routing works
   but WebSockets need `/ws` pinned to the server service.

## 5. NFC tags

Write a single NDEF URL record per tag:

```
https://reef.example.com/
```

iOS Safari and Android Chrome both auto-open the URL on tap (iOS
requires the tag to be active against the top of the device). Test
with a single tag before programming the batch.

Tips:

- Use NTAG215 — larger memory than 213 and works fine in a pedestal
  without line-of-sight constraints.
- Seal tags behind a thin non-metallic plate; metal kills the field.
- Lock a tag only when the address is final. A locked tag can't be changed.

## 6. Pedestal marker + AR tracker

The tracking layer needs a printed image as the origin anchor. 8th
Wall SLAM extends tracking beyond the marker, so visitors only need
the marker to be in-frame briefly.

The client loads `@8thwall/engine-binary@1.0.0` from the jsDelivr CDN, with
its hash pinned, so phones need internet access. It needs no 8th Wall account.
The engine is no longer developed; see [`NEXT_STEPS.md`](NEXT_STEPS.md#known-limitations).

A placeholder marker lives at `assets/pedestal/marker.svg` — good
enough for local smoke testing but not for production. See
`assets/pedestal/README.md` for the characteristics a production
marker needs and how to swap yours in.

To print it, for example at `/tmp/marker.png`:

```sh
rsvg-convert -w 2048 -h 2048 assets/pedestal/marker.svg > /tmp/marker.png
```

- **Size:** 180 mm square, with "scale to fit" off.
- **Paper:** matte and heavy (120 gsm or more). Gloss reflects the lights into
  the lens.
- **Quality:** photo inkjet or laser. Banding from a draft print looks like
  detail to the tracker.
- **Mounting:** flat and rigid, on foamboard or the pedestal top. A curved
  marker gives a wrong position.

Commit the final marker image to the repo (or a private asset bin) so
reinstalls are reproducible.

## 7. Check it on real phones

Use an iPhone with Safari and an Android phone with Chrome. Good diffuse light
helps the tracker more than anything else.

| # | Do this | Expect |
|---|---|---|
| 1 | Tap an NFC tag, or open `https://reef.example.com/` | The landing page with a Start button |
| 2 | Tap **Start** and allow the camera | The camera view and "Looking for the reef…" |
| 3 | Point at the marker from about 60 cm | Within a few seconds the reef appears on the marker and the controls slide up |
| 4 | Walk around the pedestal, then look away and back | The reef stays on the marker without drifting |
| 5 | Tap a free spot, choose a shape and a colour, tap **Grow** | The preview follows your choices, then the coral grows in |
| 6 | Watch a second phone while you do that | The new coral appears there within a second |
| 7 | Turn the phone's screen off for a minute while someone else plants, then come back | The missing coral appears |
| 8 | Open `/admin`, paste the admin token, delete the coral, then restore it | It disappears from both phones and comes back |

Let the stack run overnight and look for the daily `snapshot` entry with
`docker compose logs --tail 50 server`.

If something is off:

| Problem | Likely cause |
|---|---|
| No camera prompt | The page isn't on `https` |
| "Looking for the reef…" never ends | The marker is too dark, too far away, glossy or at a steep angle |
| The reef drifts | The marker isn't flat, or the light is uneven |
| Grow fails | `CORS_ORIGINS` doesn't match the page's address, or a limit was reached. The hint and the server log say which |

## Operations

**Data.** The SQLite database lives at `./data/reef.db`. For continuous
off-machine backups, set `BUCKET_NAME`, `AWS_ENDPOINT_URL_S3`,
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (any S3-compatible bucket;
add `AWS_REGION` for non-Tigris providers) in the server's environment: the
image's bundled Litestream then replicates every write and restores the DB on
boot if `./data/reef.db` is missing. Setup, verification and restore steps are
in [docs/runbook.md](./docs/runbook.md#backups-litestream). Without those
variables, back it up on a cron: `sqlite3 reef.db ".backup /tmp/backup.db"`
is safe against a live writer; scp the result anywhere.

**Log level.** Pino JSON to stdout. Docker's json-file driver keeps
logs until you rotate them — set `"log-opts": { "max-size": "10m" }`
in `/etc/docker/daemon.json`.

**Admin workflow.** Open `https://reef.example.com/admin`, paste the
token, click delete on anything unwelcome. Deletions are soft: the
same page lists deleted corals, each with a Restore button.

**Rate limits.** `docker-compose.yml` sets the same limits as `fly.toml`:
1 coral per visitor per hour (`RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`),
50 plants per IP address per hour as a backstop and the only limit on tree
pieces (`RATE_LIMIT_IP_MAX`), 300 reads per IP address per minute
(`READ_RATE_LIMIT_PER_MIN`), and 50 live connections per IP address
(`WS_MAX_CLIENTS_PER_IP`). Visitors on venue wifi usually share one
address, so raise the per-address ones for a busy venue. Override any of
them in `.env`, then `docker compose up -d`; `0` turns a limit off. If you
run the server without compose, everything except the connection cap is off
until you set it. The full list is in
[docs/runbook.md](./docs/runbook.md#production-environment).

**Upgrades.** Back up `./data/reef.db`, then `git pull && docker compose pull
&& docker compose up -d`. Read the new version's section in `CHANGELOG.md`
first: a release can add a required setting. The DB schema migrations in
`packages/server/migrations/` run automatically on startup; don't edit
applied migrations, add new ones.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| All requests return 401 to `/api/admin/polyp/:id` | The pasted token doesn't match `ADMIN_TOKEN` in `.env`, or the container wasn't recreated after changing it (`docker compose up -d`) |
| WebSocket connects then disconnects every ~60 s | Cloudflare idle timeout; heartbeat is enabled server-side but verify `ws` upgrade headers pass through any proxy |
| `polyp_added` arrives on some tabs but not others | Hub evicted the stale client; check `docker compose logs server` for `hub broadcast failed` lines |
| Client shows "Looking for the reef…" and never advances | Pedestal marker is out of frame, too dim, or at a glancing angle. Good light is non-optional. |
| Container restarts repeatedly | The server refused its configuration; `docker compose logs server` names the variable. Usually `ADMIN_TOKEN` is the placeholder or under 32 characters, or `CORS_ORIGINS` is `*` (it must be explicit origins). If either is missing from `.env`, compose itself stops with an error. |
