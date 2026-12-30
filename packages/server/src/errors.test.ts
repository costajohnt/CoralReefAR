import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import Fastify from 'fastify';
import { installErrorHandler } from './errors.js';
import { makeServer } from './index.js';

const polyp = {
  species: 'branching', seed: 42, colorKey: 'coral-pink',
  position: [0, 0, 0], orientation: [0, 0, 0, 1], scale: 1,
};

test('errors: an unexpected failure answers 500 without the error text (#235)', async () => {
  const { app, db, treeDb } = await makeServer({ dbPath: ':memory:', logger: false });
  try {
    const parentId = treeDb.listLive()[0]!.id;
    // Every write now throws "attempt to write a readonly database".
    db.db.pragma('query_only = 1');
    for (const [url, payload] of [
      ['/api/reef/polyp', polyp],
      ['/api/tree/polyp', { variant: 'forked', seed: 1, colorKey: 'neon-cyan', parentId, attachIndex: 0 }],
    ] as const) {
      const r = await app.inject({ method: 'POST', url, payload });
      assert.equal(r.statusCode, 500, url);
      assert.deepEqual(r.json(), { error: 'internal_error' }, url);
      assert.ok(r.headers['content-security-policy'], 'security headers still apply');
    }
  } finally {
    await app.close();
  }
});

test('errors: 4xx raised by Fastify keep their status and body', async () => {
  const { app } = await makeServer({ dbPath: ':memory:', logger: false });
  const post = (payload: string, type = 'application/json') =>
    app.inject({ method: 'POST', url: '/api/reef/polyp', payload, headers: { 'content-type': type } });
  try {
    for (const [r, status, code, error] of [
      [await post('x'.repeat(9000)), 413, 'FST_ERR_CTP_BODY_TOO_LARGE', 'Payload Too Large'],
      [await post('<a/>', 'application/xml'), 415, 'FST_ERR_CTP_INVALID_MEDIA_TYPE', 'Unsupported Media Type'],
    ] as const) {
      const body = r.json() as Record<string, unknown>;
      assert.equal(r.statusCode, status);
      assert.deepEqual({ ...body, message: '' }, { statusCode: status, code, error, message: '' });
      assert.ok(body.message, 'the reason is still explained');
    }
    const malformed = await post('{oops');
    assert.equal(malformed.statusCode, 400);
    assert.match((malformed.json() as { message: string }).message, /JSON/);
  } finally {
    await app.close();
  }
});

test('errors: a 5xx keeps its status and is logged in full', async () => {
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'error', stream: { write: (l: string) => { lines.push(l); } } } });
  installErrorHandler(app);
  app.get('/full', async () => { throw new Error('disk is full'); });
  app.get('/busy', async () => { throw Object.assign(new Error('db is busy'), { statusCode: 503 }); });
  try {
    for (const [url, status, text] of [['/full', 500, 'disk is full'], ['/busy', 503, 'db is busy']] as const) {
      lines.length = 0;
      const r = await app.inject({ method: 'GET', url });
      assert.equal(r.statusCode, status);
      assert.deepEqual(r.json(), { error: 'internal_error' });
      assert.equal(lines.length, 1);
      assert.ok(lines[0]!.includes(text), lines[0]);
    }
  } finally {
    await app.close();
  }
});
