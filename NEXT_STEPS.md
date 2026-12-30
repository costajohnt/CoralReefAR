# Next steps

What is open and what only the maintainer can do. Installing and running the
server is in [`INSTALL.md`](INSTALL.md) and [`docs/runbook.md`](docs/runbook.md),
past choices are in [`docs/DECISIONS.md`](docs/DECISIONS.md), and what changed
in each version is in [`CHANGELOG.md`](CHANGELOG.md).

## Current state

- **Released** as tags `vX.Y.Z`, which publish
  `ghcr.io/costajohnt/coralreefar:X.Y.Z` for amd64 and arm64.
- **Demo**: <https://jcosta.tech/CoralReefAR/> on GitHub Pages. It has no
  server, so it can't load or save a reef.
- **No server is deployed.** The first self-hosted install is retired.
- **Fly.io is paused.** The app and volume exist, but Fly needs a credit card
  before it starts a machine. After that, run the `Fly deploy` workflow with
  the released version.

## Needs a real device

CI can't check these. Nothing below has been confirmed on hardware.

1. **iPhone and Android with the printed marker.** Print the marker
   (`INSTALL.md`, step 6), then go through the
   [phone checklist](INSTALL.md#7-check-it-on-real-phones).
2. **Android Chrome without a marker (#116).** Open `/?tracker=webxr`, point at
   the floor, tap to place the reef, walk around it and plant a coral.
3. **Quest 3.** Open `/quest.html` and place the reef, plant, move the reef,
   leave and enter again. Tuning values are in
   [`docs/QUEST_3_DEV.md`](docs/QUEST_3_DEV.md).
4. **Two Quests together (#114).** Set `PRESENCE_ENABLED=1` on the server, open
   `/quest.html?presence=1` on both, and check that each visitor's fish is
   where the other person stands.

## Before a public installation

- **Marker artwork.** The current marker is a placeholder. What a good one needs
  and how to compile it is in
  [`assets/pedestal/README.md`](assets/pedestal/README.md).
- **NFC tags.** See `INSTALL.md`, step 5.

## Known limitations

- **The 8th Wall engine is no longer developed.** Its hosted platform closed on
  February 28, 2026, and existing projects keep working through
  February 28, 2027. A tracking bug after that will probably not be fixed
  upstream, so an installation meant to last longer needs another plan
  ([#28](https://github.com/costajohnt/CoralReefAR/issues/28)).
- **Counters are per process.** `reef_rate_limited_total` starts again from
  zero when the server restarts.
- **There are no visitor accounts.** Limits and the admin page are the only
  moderation.
- **`main` has no limit on the number of corals.** Other rooms stop at
  `ROOM_MAX_POLYPS`.
