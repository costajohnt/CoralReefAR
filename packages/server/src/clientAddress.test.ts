import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import Fastify from 'fastify';
import { clientIp, clientKey } from './clientAddress.js';
import { config } from './config.js';
import { makeServer } from './index.js';
import { makeTrustProxy } from './proxyTrust.js';

const saved = { ...config };
after(() => { Object.assign(config, saved); });

const FLY_PEER = '172.16.0.2';
const APP_IP = '66.241.124.10'; // Fly's rightmost X-Forwarded-For entry
const VISITOR = '203.0.113.9';

async function resolve(header: string, remoteAddress: string, headers: Record<string, string | string[]>): Promise<string> {
  config.trustedClientIpHeader = header;
  const app = Fastify({ logger: false, trustProxy: makeTrustProxy(1) });
  app.get('/ip', async (req) => clientIp(req));
  const r = await app.inject({ method: 'GET', url: '/ip', remoteAddress, headers });
  await app.close();
  return r.body;
}

test('clientIp: on Fly the header names the visitor where X-Forwarded-For ends in the app IP (#231)', async () => {
  const headers = { 'fly-client-ip': VISITOR, 'x-forwarded-for': `${VISITOR}, ${APP_IP}` };
  assert.equal(await resolve('fly-client-ip', FLY_PEER, headers), VISITOR);
  assert.equal(await resolve('fly-client-ip', 'fdaa:0:1::3', headers), VISITOR);
  assert.equal(await resolve('fly-client-ip', `::ffff:${FLY_PEER}`, headers), VISITOR);
  // The bug: counting hops alone yields one address for every visitor.
  assert.equal(await resolve('', FLY_PEER, headers), APP_IP);
});

test('clientIp: the header is ignored from a public peer, which is the client itself', async () => {
  assert.equal(await resolve('fly-client-ip', '198.51.100.7', { 'fly-client-ip': VISITOR }), '198.51.100.7');
});

test('clientIp: a missing, malformed or repeated header falls back to the hop count', async () => {
  const xff = { 'x-forwarded-for': `6.6.6.6, ${VISITOR}` };
  assert.equal(await resolve('fly-client-ip', FLY_PEER, xff), VISITOR);
  for (const bad of ['', 'not-an-ip', `${VISITOR}:443`, `7.7.7.7, 8.8.8.8`, ['7.7.7.7', '8.8.8.8']]) {
    assert.equal(await resolve('fly-client-ip', FLY_PEER, { ...xff, 'fly-client-ip': bad }), VISITOR, JSON.stringify(bad));
  }
});

test('clientKey: one key per IPv4 address and per IPv6 /64', () => {
  for (const [ip, key] of [
    ['203.0.113.9', '203.0.113.9'],
    ['::ffff:203.0.113.9', '203.0.113.9'],
    ['::FFFF:cb00:7109', '203.0.113.9'],
    ['0:0:0:0:0:ffff:cb00:7109', '203.0.113.9'],
    ['2001:db8:0:1::1', '2001:db8:0:1::/64'],
    ['2001:0DB8:0000:0001:ffff:ffff:ffff:ffff', '2001:db8:0:1::/64'],
    ['2001:db8:1:2:3:4:192.0.2.1', '2001:db8:1:2::/64'],
    ['2001:db8::', '2001:db8:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['unknown', 'unknown'],
  ] as const) {
    assert.equal(clientKey(ip), key, ip);
  }
});

test('every per-IP limit uses the resolved address: visitors on Fly do not share a bucket', async () => {
  Object.assign(config, {
    trustedClientIpHeader: 'fly-client-ip', readRateLimitPerMin: 1, undoRateLimitPerMin: 1,
    rateLimitMax: 0, rateLimitIpMax: 1,
  });
  const { app } = await makeServer({ dbPath: ':memory:', logger: false, trustProxyHops: 1 });
  const as = (visitor: string, method: 'GET' | 'POST', url: string, payload?: object) => app.inject({
    method, url, remoteAddress: FLY_PEER,
    headers: { 'fly-client-ip': visitor, 'x-forwarded-for': `${visitor}, ${APP_IP}` },
    ...(payload ? { payload } : {}),
  }).then((r) => r.statusCode);
  const polyp = {
    species: 'branching', seed: 42, colorKey: 'coral-pink',
    position: [0, 0, 0], orientation: [0, 0, 0, 1], scale: 1,
  };
  const { polyps } = (await app.inject({ method: 'GET', url: '/api/tree' })).json() as { polyps: Array<{ id: number }> };
  const piece = (attachIndex: number) => ({
    variant: 'forked', seed: 1, colorKey: 'neon-cyan', parentId: polyps[0]!.id, attachIndex,
  });
  const none = (): undefined => undefined;
  try {
    for (const [method, url, body, ok] of [
      ['GET', '/api/reef', none, 200],
      ['POST', '/api/reef/polyp/1/undo', none, 400], // past the limiter, no owner token
      ['POST', '/api/reef/polyp', () => polyp, 201],
      ['POST', '/api/tree/polyp', piece, 200],
    ] as Array<['GET' | 'POST', string, (attachIndex: number) => object | undefined, number]>) {
      assert.equal(await as('203.0.113.1', method, url, body(0)), ok, url);
      assert.equal(await as('203.0.113.2', method, url, body(1)), ok, `${url}: second visitor`);
      assert.equal(await as('203.0.113.1', method, url, body(2)), 429, `${url}: first visitor again`);
    }
  } finally {
    await app.close();
  }
});
