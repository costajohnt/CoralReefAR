# Security Policy

## Reporting

If you find a vulnerability, please **do not open a public issue**. Email
the maintainer at `costajohnt@gmail.com` with:

- A description of the issue
- Reproduction steps or a proof-of-concept
- Your assessment of impact (who can do what as a result)

I'll acknowledge within a few days and keep you in the loop on the fix
and any coordinated disclosure.

## Scope

Relevant threats for this project:

- **Unauthenticated writes**: reef admin routes are unconditionally
  bearer-token gated. Destructive tree routes (`POST /api/tree/reset`,
  `DELETE /api/tree/polyp/:id`) are gated behind the same admin token
  whenever `ADMIN_TOKEN` is configured. With `NODE_ENV=production` the
  server refuses to start without a real one (empty, placeholder and
  under-32-character tokens are rejected). In development an empty token
  leaves those tree routes open so the in-app Clear/Undo buttons work.
  Polyp creation is open by design and bounded by the rate limits below.
- **Rate-limit bypass**: the limits are off by default in code, for
  development, and on in `docker-compose.yml` and `fly.toml`:
  `RATE_LIMIT_MAX` per visitor (owner token), `RATE_LIMIT_IP_MAX` per
  address across all tokens, and `READ_RATE_LIMIT_PER_MIN` for reads. A
  deploy that uses neither file must set them itself.
- **Resource exhaustion**: WebSocket frames have a 64 KB payload cap;
  the server soft-hearbeats and evicts silent clients. Connections are
  capped in total and per client address, and a client that stops reading
  is disconnected instead of queueing data in memory. Per-address limits
  count an IPv6 /64 as one client.
- **Cross-site leaks**: CORS pins the origin via `CORS_ORIGINS`, and
  WebSocket upgrades from other sites are refused by the same list; no
  secrets are ever rendered into HTML responses.

Out of scope:

- Issues in third-party dependencies (report upstream)
- Social engineering of the operator's Cloudflare / domain
- Physical access to the server (self-hosted — assume a trusted LAN)

## Hardening recommendations for operators

- Set `ADMIN_TOKEN` to a long random string (`openssl rand -hex 32`).
  Production refuses to start with a weak one.
- Keep `CORS_ORIGINS` restricted to your production hostname. `*` is
  the dev default; change it in `.env`.
- Put the service behind Cloudflare Tunnel (recommended) or another
  reverse proxy. Don't expose `:8787` directly to the internet.
- Turn on the built-in Litestream backups (see `docs/runbook.md`,
  "Backups"). Without a bucket, run the SQLite `.backup` command on a
  schedule; it is safe while the server is writing.
