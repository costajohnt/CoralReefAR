# Contributing

## Setup

```sh
pnpm install
pnpm -r typecheck   # one round to prime tsc caches
```

Run the app locally:

```sh
pnpm --filter @reef/server dev   # http://localhost:8787
pnpm --filter @reef/client dev   # http://localhost:5173
```

For desktop dev without a camera / pedestal, open
`http://localhost:5173/?tracker=noop` — the reef anchors a fixed
distance in front of the virtual camera.

Or use the playground:
`http://localhost:5173/playground.html?api=http://localhost:8787`.
Orbit-camera view, click-to-place, full picker UI — no AR
code-paths involved. Add `?mode=screen` (or `?mode=gallery`) for the
wall-display variant: auto-orbit, arrival glow, counter, and QR code.

Or use tree mode:
`http://localhost:5173/tree.html?api=http://localhost:8787`. A
different reef — fractal branching-coral web with Avatar-bioluminescent
styling. Click attach-point orbs on existing pieces to build outward. See
[`docs/superpowers/plans/2026-04-22-tree-mode.md`](./docs/superpowers/plans/2026-04-22-tree-mode.md) for the spec.

## Testing

Each package has its own suite. Run them all:

```sh
pnpm -r test
```

Or target a package:

```sh
pnpm --filter @reef/shared test
pnpm --filter @reef/generator test
pnpm --filter @reef/server test
pnpm --filter @reef/client test     # vitest + happy-dom
```

Server has both route tests (Fastify inject) and integration tests
against a real `ws` client (see `packages/server/src/ws.integration.test.ts`).

## Test-first, please

New behaviour lands with a test that was written first and seen fail.
The generator has hash goldens + structural invariants; any intended
change to mesh output needs the hash rolled in the same commit.

## Lint / typecheck before pushing

```sh
pnpm lint
pnpm -r typecheck
```

CI runs both; the PR can't merge if either fails.

## Commit style

Plain English, present tense, no prefixes like `[feat]`. Leading
sentence is a summary; wrap body at ~72 chars. Example:

```
Compact WS broadcast to drop closed clients atomically

Broadcast used to iterate `clients` and call `ws.send` without
checking `readyState`; a closed socket threw, aborting the loop
mid-way. Switch to `readyState === WS_OPEN` with a per-client
try/catch that evicts on throw.
```

## Opening a PR

- One PR per logical change. Small PRs merge faster.
- Include a test plan in the description (CI covers typecheck/build/tests;
  manual verification for UX-affecting changes).
- CI must be green. `main` is protected and requires the **Build and test**
  check to pass.

## Releasing

Tagging a commit on `main` with `vX.Y.Z` triggers
`.github/workflows/release.yml`. It runs every CI check on the tagged commit
and looks up the version's `CHANGELOG.md` section. Only if both succeed does it
build the server image for linux/amd64 + linux/arm64, publish it, and create
the GitHub Release with that section as its notes. The run summary shows the
image digest. The image goes to `ghcr.io/costajohnt/coralreefar` with three
tags:

- `X.Y.Z` (no leading `v`)
- `X.Y` (minor)
- `latest`

```sh
# after the CHANGELOG section for 0.2.0 is on main:
git tag -a v0.2.0 -m "v0.2.0: brief release note"
git push origin v0.2.0
```

Operators who pin to a version get reproducibility; the rest follow
`:latest`.

### Versioning: the git tag is the source of truth

There is exactly one authoritative version: the **git tag** (`vX.Y.Z`).
`release.yml` derives the published image tags straight from it
(`docker/metadata-action` with `type=semver`), so nothing else needs to be
edited to cut a release.

The `version` field in every `package.json` is **not** the release version. All
packages are `private` and never published to a registry, so that field has no
consumer; it stays at `0.1.0` deliberately. Do not bump it per release, and
don't treat a mismatch between it and the latest tag as a bug.

Before tagging, merge one PR that:

- moves the `[Unreleased]` notes in `CHANGELOG.md` under a new `[X.Y.Z]`
  heading dated the same day as the tag (the release stops without it)
- sets the new version in `docker-compose.yml`, `fly.toml` and the commands in
  `docs/runbook.md`

To put a released version on Fly, run the `Fly deploy` workflow and enter the
version. It never deploys `latest`.

After a release, you can verify the published image end-to-end by
running the `Docker smoke` workflow (Actions → Docker smoke → Run
workflow). It pulls `:latest`, waits for `/healthz`, and exercises
`/`, `/api/reef`, `/api/stats`, `/metrics`. A weekly cron also fires
it every Monday so image rot shows up without someone remembering to
check.

## Questions

Open a discussion or draft PR and tag me. Rough ideas welcome; nothing
is load-bearing yet.
