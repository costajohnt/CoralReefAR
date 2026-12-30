import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { ReefDb } from '../db.js';
import { Hub } from '../hub.js';
import { registerReefRoutes } from './reef.js';
import { config } from '../config.js';
import { OWNER_HEADER } from '@reef/shared';

const QUEST_UA = 'Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 VR OculusBrowser/35.0';
const owner = (c: string) => ({ [OWNER_HEADER]: c.repeat(64) });

function buildApp(): { app: FastifyInstance; db: ReefDb; hub: Hub } {
  const dir = mkdtempSync(join(tmpdir(), 'reef-rt-'));
  const db = new ReefDb(join(dir, 'reef.db'));
  const hub = new Hub();
  const app = Fastify({ logger: false, trustProxy: true });
  registerReefRoutes(app, db, hub);
  return { app, db, hub };
}

const valid = {
  species: 'branching',
  seed: 42,
  colorKey: 'coral-pink',
  position: [0, 0, 0],
  orientation: [0, 0, 0, 1],
  scale: 1,
};

test('GET /api/reef returns empty initial state with no deviceHash', async () => {
  const { app } = buildApp();
  const r = await app.inject({ method: 'GET', url: '/api/reef' });
  assert.equal(r.statusCode, 200);
  const j = r.json() as { polyps: unknown[]; sim: unknown[]; serverTime: number };
  assert.equal(j.polyps.length, 0);
  assert.ok(typeof j.serverTime === 'number');
  await app.close();
});

test('POST /api/reef/polyp accepts valid input and strips deviceHash', async () => {
  const { app } = buildApp();
  const r = await app.inject({
    method: 'POST', url: '/api/reef/polyp', payload: valid,
  });
  assert.equal(r.statusCode, 201);
  const body = r.json() as Record<string, unknown>;
  assert.ok(!('deviceHash' in body));
  assert.equal(body.id, 1);
  await app.close();
});

test('POST /api/reef/polyp strips the surface field before persistence', async () => {
  // surface is transport-only metadata for rate-limit bucket selection.
  // Defense in depth: verify the response body never carries it AND the
  // listPublicPolyps row from the DB doesn't either.
  const { app, db } = buildApp();
  const r = await app.inject({
    method: 'POST', url: '/api/reef/polyp',
    payload: { ...valid, surface: 'quest' },
  });
  assert.equal(r.statusCode, 201);
  const body = r.json() as Record<string, unknown>;
  assert.ok(!('surface' in body), 'response should not echo surface');
  const persisted = db.listPublicPolyps()[0]!;
  assert.ok(!('surface' in (persisted as Record<string, unknown>)), 'DB row should not contain surface');
  await app.close();
});

test('POST /api/reef/polyp rejects invalid colorKey', async () => {
  const { app } = buildApp();
  const r = await app.inject({
    method: 'POST', url: '/api/reef/polyp',
    payload: { ...valid, colorKey: 'bogus' },
  });
  assert.equal(r.statusCode, 400);
  await app.close();
});

test('POST /api/reef/polyp rejects non-unit quaternion', async () => {
  const { app } = buildApp();
  const r = await app.inject({
    method: 'POST', url: '/api/reef/polyp',
    payload: { ...valid, orientation: [0, 0, 0, 0.5] },
  });
  assert.equal(r.statusCode, 400);
  await app.close();
});

test('POST /api/reef/polyp rejects out-of-bounds position', async () => {
  const { app } = buildApp();
  const r = await app.inject({
    method: 'POST', url: '/api/reef/polyp',
    payload: { ...valid, position: [10, 0, 0] },
  });
  assert.equal(r.statusCode, 400);
  await app.close();
});

test('POST /api/reef/polyp returns 429 with retryAfterMs when RATE_LIMIT_MAX enabled', async () => {
  // Rate limits are disabled by default; this test turns the write-side
  // limit on to exercise the 429 path, then restores.
  const savedMax = config.rateLimitMax;
  config.rateLimitMax = 1;
  try {
    const { app } = buildApp();
    await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: owner('a'), payload: valid });
    const r = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: owner('a'), payload: valid });
    assert.equal(r.statusCode, 429);
    const body = r.json() as { error: string; retryAfterMs: number };
    assert.equal(body.error, 'rate_limited');
    assert.ok(body.retryAfterMs > 0);
    assert.ok(body.retryAfterMs <= 3_600_000);
    assert.ok(r.headers['retry-after']);
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
  }
});

test('POST /api/reef/polyp: crossing a window boundary does not reset the count', async () => {
  // Regression for the salt-rotation double-dip: a device that plants in one
  // window must still be counted in the next, so it can't replant by waiting
  // for the boundary.
  // Only a plant without an owner token is counted by device, and only the
  // Quest limit lets one through while a limit is on.
  const savedMax = config.rateLimitMax;
  const savedQuestMax = config.questRateLimitMax;
  const savedWindow = config.rateLimitWindowMs;
  const realNow = Date.now;
  config.rateLimitMax = 0;
  config.questRateLimitMax = 1;
  config.rateLimitWindowMs = 1000;
  try {
    const { app } = buildApp();
    const device = { 'user-agent': QUEST_UA };
    const payload = { ...valid, surface: 'quest' };
    // Plant in bucket 10000.
    Date.now = () => 10_000_400;
    const first = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: device, payload });
    assert.equal(first.statusCode, 201);
    // One window later (bucket 10001): the salt rotated, but the device's prior
    // polyp is still within the sliding window and must still count → 429.
    Date.now = () => 10_001_400;
    const second = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: device, payload });
    assert.equal(second.statusCode, 429);
    await app.close();
  } finally {
    Date.now = realNow;
    config.rateLimitMax = savedMax;
    config.questRateLimitMax = savedQuestMax;
    config.rateLimitWindowMs = savedWindow;
  }
});

test('POST /api/reef/polyp accepts unlimited requests when rate limit is off (default)', async () => {
  // Use a CONSTANT user-agent so every request lands in the same
  // deviceHash bucket. The earlier version of this test rotated the UA
  // per iteration, producing distinct buckets — the test passed
  // tautologically even with rateLimitMax=1. Keeping the UA constant
  // actually exercises the "limit-off" code path.
  const savedMax = config.rateLimitMax;
  config.rateLimitMax = 0;
  try {
    const { app } = buildApp();
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({
        method: 'POST', url: '/api/reef/polyp',
        headers: { 'user-agent': 'constant-ua-for-rate-limit-test' },
        payload: { ...valid, seed: 100 + i },
      });
      assert.equal(r.statusCode, 201, `request ${i} should succeed, got ${r.statusCode}`);
    }
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
  }
});

test('quest surface uses questRateLimitMax bucket, not rateLimitMax', async () => {
  // Web bucket = 1 (tight), quest bucket = 3. Plant 3 quest-tagged polyps from
  // the same device — all succeed. The 4th hits the quest bucket ceiling.
  const savedMax = config.rateLimitMax;
  const savedQuestMax = config.questRateLimitMax;
  config.rateLimitMax = 1;
  config.questRateLimitMax = 3;
  try {
    const { app } = buildApp();
    for (let i = 0; i < 3; i++) {
      const r = await app.inject({
        method: 'POST', url: '/api/reef/polyp', headers: { 'user-agent': QUEST_UA, ...owner('e') },
        payload: { ...valid, seed: 200 + i, surface: 'quest' },
      });
      assert.equal(r.statusCode, 201, `quest #${i} should succeed: ${r.body}`);
    }
    const overflow = await app.inject({
      method: 'POST', url: '/api/reef/polyp', headers: { 'user-agent': QUEST_UA, ...owner('e') },
      payload: { ...valid, seed: 299, surface: 'quest' },
    });
    assert.equal(overflow.statusCode, 429);
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
    config.questRateLimitMax = savedQuestMax;
  }
});

test('web surface (or absent surface) uses the strict rateLimitMax bucket', async () => {
  // Even with quest bucket loose, a web/absent submission hits the tight web
  // bucket. This guards against accidentally always-loose behavior.
  const savedMax = config.rateLimitMax;
  const savedQuestMax = config.questRateLimitMax;
  config.rateLimitMax = 1;
  config.questRateLimitMax = 10;
  try {
    const { app } = buildApp();
    const first = await app.inject({
      method: 'POST', url: '/api/reef/polyp', headers: owner('d'),
      payload: { ...valid, seed: 301, surface: 'web' },
    });
    assert.equal(first.statusCode, 201);
    const second = await app.inject({
      method: 'POST', url: '/api/reef/polyp', headers: owner('d'),
      payload: { ...valid, seed: 302, surface: 'web' },
    });
    assert.equal(second.statusCode, 429);
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
    config.questRateLimitMax = savedQuestMax;
  }
});

test('surface: "quest" without a Quest browser UA stays on the strict web bucket (audit H2)', async () => {
  const savedMax = config.rateLimitMax;
  const savedQuestMax = config.questRateLimitMax;
  config.rateLimitMax = 1;
  config.questRateLimitMax = 20;
  try {
    const { app } = buildApp();
    const first = await app.inject({
      method: 'POST', url: '/api/reef/polyp', headers: { 'user-agent': 'curl/8.0', ...owner('c') },
      payload: { ...valid, seed: 401, surface: 'quest' },
    });
    assert.equal(first.statusCode, 201);
    const second = await app.inject({
      method: 'POST', url: '/api/reef/polyp', headers: { 'user-agent': 'curl/8.0', ...owner('c') },
      payload: { ...valid, seed: 402, surface: 'quest' },
    });
    assert.equal(second.statusCode, 429, 'client-supplied surface must not raise the cap');
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
    config.questRateLimitMax = savedQuestMax;
  }
});

test('write limit is keyed on the owner token, not UA|IP (audit H3)', async () => {
  // Two visitors on venue wifi with the same phone model share UA and IP but
  // have distinct owner tokens: each gets their own budget.
  const savedMax = config.rateLimitMax;
  config.rateLimitMax = 1;
  try {
    const { app } = buildApp();
    const ua = { 'user-agent': 'same-iphone-same-wifi' };
    const a = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: { ...ua, ...owner('a') }, payload: valid });
    assert.equal(a.statusCode, 201);
    const b = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: { ...ua, ...owner('b') }, payload: valid });
    assert.equal(b.statusCode, 201, `second visitor must not inherit the first one's count: ${b.body}`);
    // The same owner from a different UA/IP is still the same visitor.
    const a2 = await app.inject({
      method: 'POST', url: '/api/reef/polyp',
      headers: { 'user-agent': 'other-browser', 'x-forwarded-for': '203.0.113.9', ...owner('a') }, payload: valid,
    });
    assert.equal(a2.statusCode, 429);
    assert.ok((a2.json() as { retryAfterMs: number }).retryAfterMs > 0);
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
  }
});

test('RATE_LIMIT_IP_MAX backstops owner-token rotation from one device (audit H3)', async () => {
  const savedMax = config.rateLimitMax;
  const savedIpMax = config.rateLimitIpMax;
  config.rateLimitMax = 1;
  config.rateLimitIpMax = 2;
  try {
    const { app } = buildApp();
    const ua = { 'user-agent': 'token-rotator' };
    for (const c of ['c', 'd']) {
      const r = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: { ...ua, ...owner(c) }, payload: valid });
      assert.equal(r.statusCode, 201);
    }
    const third = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: { ...ua, ...owner('e') }, payload: valid });
    assert.equal(third.statusCode, 429, 'third fresh token from the same UA|IP must hit the backstop');
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
    config.rateLimitIpMax = savedIpMax;
  }
});

test('tokenless plants are rejected while RATE_LIMIT_MAX is on, allowed while off', async () => {
  const savedMax = config.rateLimitMax;
  try {
    const { app } = buildApp();
    config.rateLimitMax = 1;
    const r = await app.inject({ method: 'POST', url: '/api/reef/polyp', payload: valid });
    assert.equal(r.statusCode, 400);
    assert.equal((r.json() as { error: string }).error, 'owner_required');
    config.rateLimitMax = 0;
    assert.equal((await app.inject({ method: 'POST', url: '/api/reef/polyp', payload: valid })).statusCode, 201);
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
  }
});

test('a tokenless plant from UA|IP X never reduces a token holder\'s budget on the same UA|IP', async () => {
  const savedMax = config.rateLimitMax;
  try {
    const { app } = buildApp();
    const ua = { 'user-agent': 'venue-phone' };
    // Tokenless row lands while the limit is off (legacy client / curl).
    config.rateLimitMax = 0;
    assert.equal((await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: ua, payload: valid })).statusCode, 201);
    // Limit on: every token holder behind the same NAT with the same phone
    // model still has a full budget.
    config.rateLimitMax = 1;
    for (const c of ['a', 'b']) {
      const r = await app.inject({ method: 'POST', url: '/api/reef/polyp', headers: { ...ua, ...owner(c) }, payload: valid });
      assert.equal(r.statusCode, 201, `token holder ${c} was charged for the tokenless plant: ${r.body}`);
    }
    await app.close();
  } finally {
    config.rateLimitMax = savedMax;
  }
});

test('GET /api/reef includes the ecosystem: persisted state, or a computed one before the first tick', async () => {
  const { app, db } = buildApp();
  await app.inject({ method: 'POST', url: '/api/reef/polyp', payload: valid });
  const first = (await app.inject({ method: 'GET', url: '/api/reef' })).json() as { ecosystem: { polypCount: number; phase: string } };
  assert.equal(first.ecosystem.polypCount, 1);
  assert.equal(first.ecosystem.phase, 'thriving');
  db.saveEcosystem({
    version: 1, computedAt: 1, polypCount: 99, plantedLast7d: 0, daysSinceLastPlant: 20,
    bleaching: 0.5, fishCount: 20, phase: 'bleaching',
  });
  const second = (await app.inject({ method: 'GET', url: '/api/reef' })).json() as { ecosystem: { polypCount: number } };
  assert.equal(second.ecosystem.polypCount, 99);
  await app.close();
});
