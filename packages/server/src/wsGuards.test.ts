// Who may open a WebSocket, driven through the real server (#233).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { config } from './config.js';
import { makeServer } from './index.js';

async function listen(corsOrigins: string[]) {
  const srv = await makeServer({ dbPath: ':memory:', logger: false, corsOrigins });
  await srv.app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = srv.app.server.address() as AddressInfo;
  return { ...srv, host: `127.0.0.1:${port}` };
}

/** Opens a socket; resolves to 'open' or the HTTP status that refused the upgrade. */
function upgrade(url: string, origin?: string): Promise<'open' | number> {
  const ws = new WebSocket(url, origin === undefined ? {} : { origin });
  return new Promise((resolve) => {
    ws.on('error', () => { /* terminate() during the handshake reports one */ });
    ws.on('open', () => { resolve('open'); ws.terminate(); });
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
  });
}

test('ws origin: with explicit CORS origins, other sites cannot open a socket', async () => {
  const srv = await listen(['https://reef.example']);
  try {
    for (const path of ['/ws', '/ws/tree']) {
      const url = `ws://${srv.host}${path}`;
      assert.equal(await upgrade(url, 'https://evil.example'), 403, path);
      assert.equal(await upgrade(url, 'null'), 403, 'sandboxed frames send Origin: null');
      assert.equal(await upgrade(url, 'http://127.0.0.1:1'), 403, 'another port is another origin');
      assert.equal(await upgrade(url, 'https://reef.example'), 'open');
      assert.equal(await upgrade(url, `http://${srv.host}`), 'open', 'same origin');
      assert.equal(await upgrade(url, `https://${srv.host}`), 'open', 'same host behind a TLS proxy');
      assert.equal(await upgrade(url), 'open', 'non-browser clients send no Origin');
    }
  } finally {
    await srv.app.close();
  }
});

test('ws origin: CORS_ORIGINS=* leaves sockets open to any site', async () => {
  const srv = await listen(['*']);
  try {
    assert.equal(await upgrade(`ws://${srv.host}/ws`, 'https://anywhere.example'), 'open');
  } finally {
    await srv.app.close();
  }
});

test('ws cap: one client cannot hold more than WS_MAX_CLIENTS_PER_IP sockets on a hub', async () => {
  const saved = { ...config };
  Object.assign(config, { wsMaxClientsPerIp: 2, trustedClientIpHeader: 'fly-client-ip' });
  const srv = await listen(['*']);
  const sockets: WebSocket[] = [];
  /** 'hello' once admitted, or the close code. */
  const connect = (path: string, ip: string) => new Promise<string | number>((resolve) => {
    const ws = new WebSocket(`ws://${srv.host}${path}`, { headers: { 'fly-client-ip': ip } });
    sockets.push(ws);
    ws.on('message', () => resolve('hello'));
    ws.on('close', (code) => resolve(code));
  });
  try {
    // Two addresses in one IPv6 /64 are one client.
    for (const path of ['/ws', '/ws/tree']) {
      assert.equal(await connect(path, '2001:db8::1'), 'hello');
      assert.equal(await connect(path, '2001:db8::2'), 'hello');
      assert.equal(await connect(path, '2001:db8::3'), 1013, path);
      assert.equal(await connect(path, '2001:db8:0:1::1'), 'hello', 'another client still gets in');
    }
  } finally {
    Object.assign(config, saved);
    for (const ws of sockets) ws.terminate();
    await srv.app.close();
  }
});
