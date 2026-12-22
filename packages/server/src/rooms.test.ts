import { strict as assert } from 'node:assert';
import { after, describe, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import {
  OWNER_HEADER, PublicPolypSchema, ServerMessageSchema, WS_ROOM_NOT_FOUND,
  type EcosystemState, type PublicPolyp, type PublicTreePolyp, type ReefState,
} from '@reef/shared';
import { config } from './config.js';
import { Hub } from './hub.js';
import { makeServer } from './index.js';
import { Presence, type PresenceSocket } from './presence.js';
import { MAIN_ROOM_ID } from './rooms.js';
import { SimWorker, SnapshotWorker } from './sim.js';

// Multi-reef rooms (#113), driven through the real server.

const ADMIN = { authorization: 'Bearer test-admin' };
const owner = (c: string) => ({ [OWNER_HEADER]: c.repeat(64) });
const polyp = {
  species: 'branching', seed: 42, colorKey: 'coral-pink',
  position: [0, 0, 0], orientation: [0, 0, 0, 1], scale: 1,
};
const DAY = 86_400_000;

/** Sets config fields until the test file ends; config is read at request or boot time. */
function withConfig(over: Partial<typeof config>): () => void {
  const saved = { ...config };
  Object.assign(config, over);
  return () => { Object.assign(config, saved); };
}
after(withConfig({ adminToken: 'test-admin' }));

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

async function boot(rooms: Array<Record<string, unknown>> = [{ slug: 'demo' }, { slug: 'other' }]) {
  const srv = await makeServer({ dbPath: ':memory:', logger: false, presence: true });
  const call = async (method: Method, url: string, payload?: object, headers: Record<string, string> = {}) => {
    const r = await srv.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
    return { status: r.statusCode, body: r.json() as Record<string, unknown> };
  };
  for (const r of rooms) assert.equal((await call('POST', '/api/admin/rooms', r, ADMIN)).status, 201);
  const reef = async (base: string) => (await call('GET', `${base}/reef`)).body as unknown as ReefState;
  const plant = (base: string, headers = owner('a')) => call('POST', `${base}/reef/polyp`, polyp, headers);
  const tree = async (base: string) => (await call('GET', `${base}/tree`)).body as { polyps: PublicTreePolyp[]; room?: unknown };
  const roomId = (slug: string) => srv.db.storage.rooms.get(slug)!.id;
  return { ...srv, call, reef, plant, tree, roomId };
}

const DEMO = '/api/rooms/demo';
const OTHER = '/api/rooms/other';

describe('room isolation over HTTP', () => {
  test('a plant in one room is invisible in every other room', async () => {
    const s = await boot();
    const saved = await s.plant(DEMO);
    assert.equal(saved.status, 201);
    PublicPolypSchema.parse(saved.body);
    assert.deepEqual((await s.reef(DEMO)).polyps.map((p) => p.id), [saved.body.id]);
    assert.deepEqual((await s.reef('/api')).polyps, []);
    assert.deepEqual((await s.reef(OTHER)).polyps, []);
    assert.equal((await s.call('GET', `${DEMO}/stats`)).body.total, 1);
    assert.equal((await s.call('GET', '/api/stats')).body.total, 0);
    await s.app.close();
  });

  test('/api/rooms/main is the same reef as the legacy paths, with the same payload', async () => {
    const s = await boot();
    await s.plant('/api');
    await s.plant('/api/rooms/main');
    const strip = ({ serverTime: _t, ecosystem: _e, ...rest }: ReefState) => rest;
    const legacy = await s.reef('/api');
    assert.equal(legacy.polyps.length, 2);
    assert.deepEqual(strip(legacy), strip(await s.reef('/api/rooms/main')));
    assert.ok(!('room' in legacy), 'main payload carries no new field');
    assert.ok(!('room' in (await s.tree('/api'))));
    await s.app.close();
  });

  test('other rooms describe themselves; unknown rooms are 404, never main', async () => {
    const s = await boot([{ slug: 'demo', title: 'Demo tank' }]);
    assert.deepEqual((await s.reef(DEMO)).room, { slug: 'demo', title: 'Demo tank', archived: false });
    assert.deepEqual((await s.tree(DEMO)).room, { slug: 'demo', title: 'Demo tank', archived: false });
    for (const slug of ['nope', 'Demo', '%20', "x'--"]) {
      for (const path of ['reef', 'tree', 'stats', 'snapshots']) {
        const r = await s.call('GET', `/api/rooms/${slug}/${path}`);
        assert.equal(r.status, 404, `${slug}/${path}`);
        assert.equal(r.body.error, 'room_not_found');
      }
      assert.equal((await s.plant(`/api/rooms/${slug}`)).status, 404);
    }
    assert.equal((await s.reef('/api')).polyps.length, 0);
    await s.app.close();
  });

  test('"mine" and undo are per room: planting elsewhere keeps the undo window', async () => {
    const s = await boot();
    const inMain = (await s.plant('/api')).body.id as number;
    const inDemo = (await s.plant(DEMO)).body.id as number;
    assert.deepEqual((await s.call('GET', '/api/reef/mine', undefined, owner('a'))).body.ids, [inMain]);
    assert.deepEqual((await s.call('GET', `${DEMO}/reef/mine`, undefined, owner('a'))).body.ids, [inDemo]);
    // A polyp can't be undone through another room's path.
    assert.equal((await s.call('POST', `/api/reef/polyp/${inDemo}/undo`, undefined, owner('a'))).status, 404);
    assert.equal((await s.reef(DEMO)).polyps.length, 1);
    assert.equal((await s.call('POST', `/api/reef/polyp/${inMain}/undo`, undefined, owner('a'))).status, 200);
    await s.app.close();
  });

  test('admin delete, deleted list and restore only touch their own room', async () => {
    const s = await boot();
    const id = (await s.plant(DEMO)).body.id as number;
    assert.equal((await s.call('DELETE', `/api/admin/polyp/${id}`, undefined, ADMIN)).status, 404);
    assert.equal((await s.call('DELETE', `${DEMO}/admin/polyp/${id}`)).status, 401);
    assert.equal((await s.call('DELETE', `${DEMO}/admin/polyp/${id}`, undefined, ADMIN)).status, 200);
    const deleted = async (base: string) => (await s.call('GET', `${base}/admin/deleted`, undefined, ADMIN)).body.polyps as PublicPolyp[];
    assert.deepEqual((await deleted('/api')), []);
    assert.deepEqual((await deleted(DEMO)).map((p) => p.id), [id]);
    assert.equal((await s.call('POST', `/api/admin/polyp/${id}/restore`, undefined, ADMIN)).status, 404);
    assert.equal((await s.call('POST', `${DEMO}/admin/polyp/${id}/restore`, undefined, ADMIN)).status, 200);
    await s.app.close();
  });

  test('trees are separate: own root, no cross-room attach, reset and delete stay in the room', async () => {
    const s = await boot();
    const mainRoot = (await s.tree('/api')).polyps[0]!;
    const demoRoot = (await s.tree(DEMO)).polyps[0]!;
    assert.notEqual(mainRoot.id, demoRoot.id);
    const child = { variant: 'forked', seed: 1, colorKey: 'neon-cyan', parentId: demoRoot.id, attachIndex: 0, attachYaw: 0 };
    assert.equal((await s.call('POST', '/api/tree/polyp', child)).status, 404, 'attach across rooms');
    const added = await s.call('POST', `${DEMO}/tree/polyp`, child);
    assert.equal(added.status, 200);
    assert.equal((await s.call('DELETE', `/api/tree/polyp/${added.body.id}`, undefined, ADMIN)).status, 404);
    assert.equal((await s.call('POST', `${DEMO}/tree/reset`, undefined, ADMIN)).status, 200);
    assert.deepEqual((await s.tree('/api')).polyps, [mainRoot]);
    assert.equal((await s.tree(DEMO)).polyps.length, 1);
    await s.app.close();
  });
});

describe('room limits', () => {
  test('the plant budget is shared across rooms, except in a room with its own write_limit', async () => {
    const restore = withConfig({ rateLimitMax: 1 });
    try {
      const s = await boot([{ slug: 'demo' }, { slug: 'classroom', writeLimit: 2 }, { slug: 'kiosk', writeLimit: 0 }]);
      assert.equal((await s.plant(DEMO)).status, 201);
      assert.equal((await s.plant('/api')).status, 429, 'room hopping does not multiply the budget');
      assert.equal((await s.plant('/api', owner('b'))).status, 201);
      // Own budget: not charged for the plant above, and not charged to main.
      for (const expected of [201, 201, 429]) {
        assert.equal((await s.plant('/api/rooms/classroom', owner('c'))).status, expected);
      }
      for (let i = 0; i < 4; i++) assert.equal((await s.plant('/api/rooms/kiosk', owner('c'))).status, 201);
      assert.equal((await s.plant('/api', owner('c'))).status, 201, 'classroom and kiosk plants left the global budget alone');
      await s.app.close();
    } finally { restore(); }
  });

  test('ROOM_MAX_POLYPS caps other rooms with room_full and never main', async () => {
    const restore = withConfig({ roomMaxPolyps: 2 });
    try {
      const s = await boot();
      for (const expected of [201, 201, 409]) assert.equal((await s.plant(DEMO)).status, expected);
      assert.equal((await s.plant(DEMO)).body.error, 'room_full');
      for (let i = 0; i < 4; i++) assert.equal((await s.plant('/api')).status, 201);
      const root = (await s.tree(DEMO)).polyps[0]!;
      const piece = (attachIndex: number) => ({ variant: 'forked', seed: 1, colorKey: 'neon-cyan', parentId: root.id, attachIndex, attachYaw: 0 });
      assert.equal((await s.call('POST', `${DEMO}/tree/polyp`, piece(0))).status, 200);
      assert.equal((await s.call('POST', `${DEMO}/tree/polyp`, piece(1))).body.error, 'room_full');
      await s.app.close();
    } finally { restore(); }
  });

  test('the read cache is per room', async () => {
    const restore = withConfig({ readCacheTtlMs: 60_000 });
    try {
      const s = await boot();
      await s.plant(DEMO);
      assert.equal((await s.reef(DEMO)).polyps.length, 1);
      assert.equal((await s.reef('/api')).polyps.length, 0);
      assert.equal((await s.call('GET', `${DEMO}/stats`)).body.total, 1);
      assert.equal((await s.call('GET', '/api/stats')).body.total, 0);
      await s.app.close();
    } finally { restore(); }
  });

  test('one room cannot use up the shared connection cap; main can', () => {
    const sock = () => ({ readyState: 1, send() {}, on() {}, close() {} });
    const hub = new Hub(10, 2);
    assert.deepEqual([1, 2, 3].map(() => hub.add(sock(), 2)), [true, true, false]);
    assert.equal(hub.add(sock(), 3), true);
    for (let i = 0; i < 7; i++) assert.equal(hub.add(sock(), MAIN_ROOM_ID), true);
    assert.equal(hub.add(sock(), MAIN_ROOM_ID), false, 'the shared cap still holds');
    assert.deepEqual([hub.size(), hub.size(2), hub.size(MAIN_ROOM_ID)], [10, 2, 7]);
  });
});

describe('room admin', () => {
  test('create validates the slug, refuses reserved and duplicate ones, and needs the token', async () => {
    const s = await boot([{ slug: 'demo', title: '  Demo  ' }]);
    const create = (slug: unknown, headers: Record<string, string> = ADMIN) => s.call('POST', '/api/admin/rooms', { slug }, headers);
    for (const bad of ['ab', 'a'.repeat(33), '-abc', 'abc-', 'Abc', 'a b', 'a/b', '', 7]) {
      assert.equal((await create(bad)).status, 400, String(bad));
    }
    assert.equal((await create('a'.repeat(32))).status, 201);
    assert.equal((await create('main')).body.error, 'reserved_slug');
    assert.equal((await create('demo')).body.error, 'exists');
    assert.equal((await create('demo-2', {})).status, 401);
    assert.equal((await s.call('GET', '/api/admin/rooms')).status, 401);
    assert.equal((await s.call('PATCH', '/api/admin/rooms/demo', { archived: true })).status, 401);
    assert.equal((await s.call('GET', '/api/rooms')).status, 404, 'no public index');
    const list = (await s.call('GET', '/api/admin/rooms', undefined, ADMIN)).body.rooms as Array<{ slug: string; title: string | null }>;
    assert.deepEqual(list.slice(0, 2).map((r) => [r.slug, r.title]), [['main', null], ['demo', 'Demo']]);
    await s.app.close();
  });

  test('MAX_ROOMS bounds creation', async () => {
    const restore = withConfig({ maxRooms: 2 });
    try {
      const s = await boot([{ slug: 'demo' }]);
      assert.equal((await s.call('POST', '/api/admin/rooms', { slug: 'extra' }, ADMIN)).body.error, 'too_many_rooms');
      await s.app.close();
    } finally { restore(); }
  });

  test('an archived room can be read and moderated but not written; main cannot be archived', async () => {
    const s = await boot();
    const id = (await s.plant(DEMO)).body.id as number;
    const patch = (slug: string, body: object) => s.call('PATCH', `/api/admin/rooms/${slug}`, body, ADMIN);
    assert.equal((await patch('main', { archived: true })).body.error, 'main_room');
    assert.equal((await patch('demo', { archived: true })).status, 200);
    assert.equal((await s.reef(DEMO)).room?.archived, true);
    assert.equal((await s.plant(DEMO)).body.error, 'room_archived');
    assert.equal((await s.call('POST', `${DEMO}/reef/polyp/${id}/undo`, undefined, owner('a'))).status, 403);
    assert.equal((await s.call('POST', `${DEMO}/tree/reset`, undefined, ADMIN)).status, 403);
    assert.equal((await s.call('DELETE', `${DEMO}/admin/polyp/${id}`, undefined, ADMIN)).status, 200);
    assert.equal((await patch('demo', { archived: false, title: 'Back' })).body.title, 'Back');
    assert.equal((await s.plant(DEMO)).status, 201);
    await s.app.close();
  });

  test('metrics count every room, with per-room lines only when opted in', async () => {
    const s = await boot();
    await s.plant('/api');
    await s.plant(DEMO);
    const scrape = async () => (await s.app.inject({ method: 'GET', url: '/metrics' })).payload;
    const plain = await scrape();
    assert.match(plain, /^reef_polyps_total 2$/m);
    assert.match(plain, /^reef_rooms_total 3$/m);
    assert.ok(!plain.includes('room="'));
    const restore = withConfig({ metricsPerRoom: true });
    try { assert.match(await scrape(), /^reef_room_polyps\{room="demo"\} 1$/m); } finally { restore(); }
    await s.app.close();
  });
});

describe('sim and snapshots per room', () => {
  const add = (s: Awaited<ReturnType<typeof boot>>, slug: string, ageDays: number) =>
    s.db.forRoom(s.roomId(slug)).insertPolyp({
      species: 'fan', seed: 1, colorKey: 'teal', position: [0, 0, 0], orientation: [0, 0, 0, 1],
      scale: 1, createdAt: Date.now() - ageDays * DAY, deviceHash: 'd',
    });

  test('each room gets its own deltas, ecosystem and sim_update; empty and archived ones are skipped', async () => {
    const s = await boot([{ slug: 'demo' }, { slug: 'empty' }, { slug: 'archived' }]);
    add(s, 'main', 0);
    add(s, 'demo', 100);
    add(s, 'archived', 100);
    await s.call('PATCH', '/api/admin/rooms/archived', { archived: true }, ADMIN);
    const sent: Array<{ room: number; updates: number }> = [];
    s.hub.broadcast = (m, room) => { if (m.type === 'sim_update') sent.push({ room, updates: m.updates.length }); };
    new SimWorker(s.db, s.hub, 1000, 0, () => 0).tick();
    assert.deepEqual(sent, [{ room: MAIN_ROOM_ID, updates: 0 }, { room: s.roomId('demo'), updates: 3 }]);
    assert.equal((await s.reef('/api')).sim.length, 0);
    assert.equal((await s.reef(DEMO)).sim.length, 3);
    const eco = (slug: string): EcosystemState | null => s.db.forRoom(s.roomId(slug)).getEcosystem();
    assert.equal(eco('main')?.daysSinceLastPlant, 0);
    assert.equal(eco('demo')?.daysSinceLastPlant, 100);
    assert.equal(eco('empty'), null);
    assert.equal(eco('archived'), null);
    await s.app.close();
  });

  test('a room emptied by moderation gets one more step, so its ecosystem matches', async () => {
    const s = await boot();
    const p = add(s, 'demo', 0);
    const worker = new SimWorker(s.db, s.hub, 1000);
    const demo = s.db.forRoom(s.roomId('demo'));
    worker.tick();
    assert.equal(demo.getEcosystem()?.polypCount, 1);
    demo.softDeletePolyp(p.id);
    worker.tick();
    assert.equal(demo.getEcosystem()?.polypCount, 0);
    await s.app.close();
  });

  test('a broken room does not stop later rooms, pruning or snapshots', async () => {
    const s = await boot();
    add(s, 'demo', 0);
    add(s, 'other', 0);
    const main = add(s, 'main', 0);
    s.db.insertSim({ polypId: main.id, kind: 'algae', params: {}, createdAt: 1 });
    s.db.db.prepare("INSERT INTO ecosystem_state_v2 VALUES (?, 'not json', 1)").run(s.roomId('demo'));
    const errors: unknown[] = [];
    const sim = new SimWorker(s.db, s.hub, 1000, 1000);
    sim.onError = (e) => errors.push(e);
    sim.safeTick();
    const snaps = new SnapshotWorker(s.db, 1000);
    snaps.onError = (e) => errors.push(e);
    snaps.safeTake();
    assert.equal(errors.length, 2);
    const other = s.db.forRoom(s.roomId('other'));
    assert.equal(other.getEcosystem()?.polypCount, 1);
    assert.equal(other.listSnapshots().length, 1);
    assert.equal(s.db.listSim().length, 0, 'expired deltas were pruned');
    await s.app.close();
  });

  test('main snapshots every time; other rooms only after a change, with retention per room', async () => {
    const s = await boot();
    const worker = new SnapshotWorker(s.db, 1000, 2);
    const count = (slug: string) => s.db.forRoom(s.roomId(slug)).listSnapshots().length;
    const p = add(s, 'demo', 0);
    worker.take();
    worker.take();
    assert.deepEqual([count('main'), count('demo'), count('other')], [2, 1, 0]);
    s.db.forRoom(s.roomId('demo')).softDeletePolyp(p.id);
    for (let i = 0; i < 3; i++) worker.take();
    assert.deepEqual([count('main'), count('demo')], [2, 2], 'a delete counts as a change');
    const demoSnap = s.db.forRoom(s.roomId('demo')).listSnapshots()[0]!.id;
    assert.equal((await s.call('GET', `${DEMO}/snapshots/${demoSnap}`)).status, 200);
    assert.equal((await s.call('GET', `/api/snapshots/${demoSnap}`)).status, 404);
    await s.app.close();
  });
});

describe('room WebSocket channels', () => {
  async function connect(base: string, path: string) {
    const ws = new WebSocket(`${base}${path}`);
    const frames: Array<Record<string, unknown>> = [];
    let closed: number | undefined;
    ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as Record<string, unknown>));
    ws.on('close', (code) => { closed = code; });
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(ok(), `timed out; frames: ${JSON.stringify(frames)}`);
    };
    return { ws, frames, until, closedWith: () => closed };
  }

  test('hello names the room, broadcasts stay in it, and an unknown room is closed', async () => {
    const s = await boot();
    await s.app.listen({ host: '127.0.0.1', port: 0 });
    const base = `ws://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`;
    try {
      const main = await connect(base, '/ws');
      const demo = await connect(base, '/ws?room=demo');
      const demoTree = await connect(base, '/ws/tree?room=demo');
      const mainTree = await connect(base, '/ws/tree');
      for (const [c, room] of [[main, 'main'], [demo, 'demo'], [demoTree, 'demo'], [mainTree, 'main']] as const) {
        await c.until(() => c.frames.length === 1);
        assert.equal(c.frames[0]!.room, room);
      }
      ServerMessageSchema.parse(demo.frames[0]);

      await s.plant(DEMO);
      await demo.until(() => demo.frames.length === 2);
      await s.plant('/api');
      await main.until(() => main.frames.length === 2);
      await s.call('POST', `${DEMO}/tree/reset`, undefined, ADMIN);
      await demoTree.until(() => demoTree.frames.length === 3);
      assert.equal(demo.frames.length, 2);
      assert.equal(main.frames.length, 2);
      assert.equal(mainTree.frames.length, 1);

      for (const path of ['/ws?room=nope', '/ws/tree?room=nope', '/ws?room=demo&room=main']) {
        const lost = await connect(base, path);
        await lost.until(() => lost.closedWith() !== undefined);
        assert.equal(lost.closedWith(), WS_ROOM_NOT_FOUND);
        assert.deepEqual(lost.frames, []);
      }
      for (const c of [main, demo, demoTree, mainTree]) c.ws.terminate();
    } finally {
      await s.app.close();
    }
  });

  test('presence never crosses rooms', () => {
    const presence = new Presence({ maxVisitors: 16 });
    const sock = () => {
      const got: number[] = [];
      const ws: PresenceSocket = { readyState: 1, send: (d) => { got.push((JSON.parse(d) as { visitors: unknown[] }).visitors.length); } };
      return { ws, got };
    };
    const [a, b, c] = [sock(), sock(), sock()];
    const pose = JSON.stringify({ type: 'presence', p: [0, 1, 0], q: [0, 0, 0, 1] });
    presence.handleFrame(a.ws, pose, 1);
    presence.handleFrame(b.ws, pose, 2);
    presence.handleFrame(c.ws, pose, 2);
    presence.tick();
    assert.deepEqual([a.got, b.got, c.got], [[], [1], [1]]);
  });
});
