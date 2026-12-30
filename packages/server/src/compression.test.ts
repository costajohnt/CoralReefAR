import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { installJsonCompression } from './compression.js';
import { makeServer } from './index.js';

test('large JSON is gzipped only for clients that accept it', async () => {
  const app = Fastify();
  installJsonCompression(app);
  const big = { items: Array.from({ length: 200 }, (_, i) => ({ i, name: 'coral' })) };
  app.get('/big', async (_req, reply) => { reply.header('vary', 'Origin'); return big; });
  app.get('/small', async () => ({ ok: true }));
  const get = (url: string, encoding?: string) =>
    app.inject({ url, headers: encoding === undefined ? {} : { 'accept-encoding': encoding } });

  for (const encoding of ['gzip, deflate, br', 'br;q=1, gzip;q=0.5', '*', '*;q=0, gzip']) {
    const r = await get('/big', encoding);
    assert.equal(r.headers['content-encoding'], 'gzip', encoding);
    assert.equal(r.headers['vary'], 'Origin, Accept-Encoding');
    assert.equal(Number(r.headers['content-length']), r.rawPayload.length);
    assert.deepEqual(JSON.parse(gunzipSync(r.rawPayload).toString()), big);
  }
  for (const encoding of [undefined, 'identity', 'gzip;q=0', 'gzip; q=0.0, br', 'gzip;q=0, *', '*;q=0']) {
    const r = await get('/big', encoding);
    assert.equal(r.headers['content-encoding'], undefined, encoding);
    assert.deepEqual(r.json(), big);
  }
  assert.equal((await get('/small', 'gzip')).headers['content-encoding'], undefined);
  await app.close();
});

test('the client bundle is sent compressed, and hashed files may be kept for a year', async () => {
  const dist = mkdtempSync(join(tmpdir(), 'reef-dist-'));
  mkdirSync(join(dist, 'assets'));
  const js = 'console.log("reef");'.repeat(100);
  writeFileSync(join(dist, 'assets/app-abc123.js'), js);
  writeFileSync(join(dist, 'assets/app-abc123.js.br'), brotliCompressSync(js));
  writeFileSync(join(dist, 'index.html'), '<title>reef</title>');
  const { app } = await makeServer({ dbPath: ':memory:', corsOrigins: ['*'], clientDistDir: dist, logger: false });

  const packed = await app.inject({ url: '/assets/app-abc123.js', headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(packed.headers['content-encoding'], 'br');
  assert.match(String(packed.headers['content-type']), /javascript/);
  assert.equal(brotliDecompressSync(packed.rawPayload).toString(), js);
  assert.equal(packed.headers['cache-control'], 'public, max-age=31536000, immutable');

  const plain = await app.inject({ url: '/assets/app-abc123.js' });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body, js);

  // A new release must reach visitors, so pages are checked every time.
  const page = await app.inject({ url: '/' });
  assert.equal(page.headers['cache-control'], 'public, max-age=0');
  await app.close();
});
