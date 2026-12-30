import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ENGINE_CDN_PATH, perIpRateLimit, ttlCache, ttlCacheByRoom, cspWithScriptNonce } from './security.js';

test('cspWithScriptNonce: script-src allows the nonce, not unsafe-inline', () => {
  const csp = cspWithScriptNonce('abc123');
  assert.match(csp, /script-src 'self' 'nonce-abc123'/);
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), 'no unsafe-inline on script-src');
  // style-src still permits inline for now.
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
});

test('ttlCache: reuses the cached value within the TTL (one production)', () => {
  let calls = 0;
  const cached = ttlCache(() => ++calls, 10_000);
  assert.equal(cached(), 1);
  assert.equal(cached(), 1);
  assert.equal(cached(), 1);
  assert.equal(calls, 1);
});

test('ttlCache: a zero TTL recomputes every call', () => {
  let calls = 0;
  const cached = ttlCache(() => ++calls, 0);
  assert.equal(cached(), 1);
  assert.equal(cached(), 2);
  assert.equal(calls, 2);
});

test('perIpRateLimit admits tokens up to budget', () => {
  const limit = perIpRateLimit({ tokensPerInterval: 3, intervalMs: 10_000 });
  assert.equal(limit('a').ok, true);
  assert.equal(limit('a').ok, true);
  assert.equal(limit('a').ok, true);
  const denied = limit('a');
  assert.equal(denied.ok, false);
  assert.ok(denied.retryAfterMs > 0);
});

test('perIpRateLimit isolates IPs', () => {
  const limit = perIpRateLimit({ tokensPerInterval: 1, intervalMs: 10_000 });
  assert.equal(limit('a').ok, true);
  assert.equal(limit('b').ok, true);
  assert.equal(limit('a').ok, false);
  assert.equal(limit('b').ok, false);
});

test('ttlCache: recomputes once the TTL has passed', () => {
  let now = 1000;
  let calls = 0;
  const cached = ttlCache(() => ++calls, 500, () => now);
  assert.equal(cached(), 1);
  now += 499;
  assert.equal(cached(), 1);
  now += 1;
  assert.equal(cached(), 2);
});

test('perIpRateLimit: tokens refill with time, up to the budget', () => {
  let now = 0;
  const limit = perIpRateLimit({ tokensPerInterval: 2, intervalMs: 1000, now: () => now });
  const calls = (n: number) => Array.from({ length: n }, () => limit('a').ok);
  assert.deepEqual(calls(3), [true, true, false]);
  assert.equal(limit('a').retryAfterMs, 500, 'one token takes half the interval');
  now += 499;
  assert.equal(limit('a').ok, false);
  now += 1;
  assert.deepEqual(calls(2), [true, false]);
  now += 60_000;
  assert.deepEqual(calls(3), [true, true, false], 'a long wait does not bank extra tokens');
});

test('perIpRateLimit: every address in one IPv6 /64 shares a budget (#232)', () => {
  const limit = perIpRateLimit({ tokensPerInterval: 1, intervalMs: 10_000 });
  assert.equal(limit('2001:db8:0:1::1').ok, true);
  assert.equal(limit('2001:db8:0:1:ffff::2').ok, false);
  assert.equal(limit('2001:db8:0:2::1').ok, true, 'the next /64 is another client');
});

test('perIpRateLimit: an IPv4-mapped address is the same client as the plain one', () => {
  const limit = perIpRateLimit({ tokensPerInterval: 1, intervalMs: 10_000 });
  assert.equal(limit('::ffff:203.0.113.9').ok, true);
  assert.equal(limit('203.0.113.9').ok, false);
});

test('perIpRateLimit: overflow evicts the least recently seen client, not everyone (#232)', () => {
  const limit = perIpRateLimit({ tokensPerInterval: 1, intervalMs: 3_600_000 });
  // 5000 is the tracked-client cap. Each client spends its only token.
  for (let i = 0; i < 5000; i++) assert.equal(limit(`client-${i}`).ok, true);
  // Seen again (and refused), so client-0 is no longer the oldest.
  assert.equal(limit('client-0').ok, false);
  assert.equal(limit('newcomer').ok, true);
  assert.equal(limit('client-0').ok, false, 'a busy client keeps its record');
  assert.equal(limit('client-4999').ok, false, 'overflow does not reset everyone');
  assert.equal(limit('client-1').ok, true, 'the oldest record made room');
});

test('cspWithScriptNonce: admin policy has no CDN, wasm or blob-worker allowances', () => {
  const csp = cspWithScriptNonce('abc123');
  assert.ok(!csp.includes('cdn.jsdelivr.net'), csp);
  assert.ok(!csp.includes('wasm-unsafe-eval'), csp);
  assert.ok(!/worker-src[^;]*blob:/.test(csp), csp);
});

test('ENGINE_CDN_PATH is a versioned package path, not a bare CDN origin', () => {
  assert.match(ENGINE_CDN_PATH, /^https:\/\/[^/]+\/npm\/@8thwall\/engine-binary@\d+\.\d+\.\d+\/$/);
});

test('ttlCacheByRoom: a new version drops that room at once, inside the TTL', () => {
  let version = 'v1';
  let reads = 0;
  const read = ttlCacheByRoom(() => ++reads, 60_000, () => version);
  assert.equal(read(1), 1);
  assert.equal(read(1), 1);
  version = 'v2';
  assert.equal(read(1), 2);
  assert.equal(read(1), 2);
});
