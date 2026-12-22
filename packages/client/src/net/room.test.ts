import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fetchMyPolypIds, fetchReef, submitPolyp, undoPolyp } from './api.js';
import { RoomError, roomApi, roomLabel, roomQuery, roomSlug, roomSuffix } from './room.js';
import { defaultWsUrl } from './ws.js';
import { defaultTreeWsUrl, deleteTreePolyp, fetchTree, resetTree, submitTreePolyp } from '../tree/api.js';
import { glbFilename } from '../export/exportReef.js';
import { videoFilename } from '../timelapse/videoExport.js';
import { readPlaygroundConfig } from '../playground/config.js';
import { loadAnchorHandle, saveAnchorHandle } from '../quest/anchor/anchorPersistence.js';

const polyp = {
  species: 'fan' as const, seed: 1, colorKey: 'teal',
  position: [0, 0, 0] as [number, number, number],
  orientation: [0, 0, 0, 1] as [number, number, number, number],
  scale: 1,
};
const piece = { variant: 'forked' as const, seed: 1, colorKey: 'neon-cyan', parentId: null, attachIndex: 0, attachYaw: 0 };

function openPage(search: string): void {
  window.history.replaceState(null, '', `/playground.html${search}`);
}

/** Every URL the page requests over HTTP and WS, without the origin. */
async function requestedUrls(): Promise<string[]> {
  const fetchMock = vi.fn(async (_url: string) => new Response('{"ids":[],"polyps":[]}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  await fetchReef();
  await fetchMyPolypIds();
  await submitPolyp(polyp);
  await undoPolyp(7);
  await fetchTree();
  await submitTreePolyp(piece);
  await resetTree();
  await deleteTreePolyp(9);
  return [...fetchMock.mock.calls.map((c) => c[0]), ...[defaultWsUrl(), defaultTreeWsUrl()].map((u) => u.replace(/^ws:\/\/[^/]+/, ''))];
}

beforeEach(() => { window.localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); openPage(''); });

describe('room URLs (#113)', () => {
  const legacy = [
    '/api/reef', '/api/reef/mine', '/api/reef/polyp', '/api/reef/polyp/7/undo',
    '/api/tree', '/api/tree/polyp', '/api/tree/reset', '/api/tree/polyp/9', '/ws', '/ws/tree',
  ];

  test.each(['', '?room=', '?room=main', '?mode=gallery'])('%s uses the original URLs', async (search) => {
    openPage(search);
    expect(await requestedUrls()).toEqual(legacy);
  });

  test('?room=demo reaches every HTTP and WS call', async () => {
    openPage('?room=demo');
    expect(await requestedUrls()).toEqual([
      ...legacy.slice(0, 8).map((u) => u.replace('/api/', '/api/rooms/demo/')),
      '/ws?room=demo', '/ws/tree?room=demo',
    ]);
  });

  test('a hostile slug stays inside one path segment', () => {
    const slug = roomSlug('?room=../admin%3Fx%26y');
    expect(roomApi('/reef', slug)).toBe('/api/rooms/..%2Fadmin%3Fx%26y/reef');
    expect(roomQuery(slug)).toBe('?room=..%2Fadmin%3Fx%26y');
    expect(roomSuffix(slug)).toBe('-___admin_x_y');
  });
});

describe('room names outside URLs', () => {
  const day = new Date('2026-12-22T12:00:00Z');

  test('filenames and the QR link carry the room; main keeps today\'s', () => {
    expect(glbFilename(day)).toBe('coral-reef-2026-12-22.glb');
    expect(videoFilename('video/webm', day)).toBe('reef-timelapse-2026-12-22.webm');
    const { origin } = window.location;
    expect(readPlaygroundConfig().plantUrl).toBe(`${origin}/`);
    openPage('?room=demo');
    expect(glbFilename(day)).toBe('coral-reef-demo-2026-12-22.glb');
    expect(videoFilename('video/webm', day)).toBe('reef-timelapse-demo-2026-12-22.webm');
    expect(readPlaygroundConfig().plantUrl).toBe(`${origin}/?room=demo`);
    openPage('?room=demo&plant=/quest.html');
    expect(readPlaygroundConfig().plantUrl).toBe(`${origin}/quest.html?room=demo`);
    openPage('?room=demo&plant=/%3Froom=other');
    expect(readPlaygroundConfig().plantUrl).toBe(`${origin}/?room=other`);
  });

  test('two rooms on one headset keep separate anchors', () => {
    saveAnchorHandle('main-spot');
    openPage('?room=demo');
    expect(loadAnchorHandle()).toBeNull();
    saveAnchorHandle('demo-spot');
    openPage('');
    expect(loadAnchorHandle()).toBe('main-spot');
    expect(window.localStorage.getItem('reef.questAnchorHandle')).toBe('main-spot');
  });

  test('roomLabel prefers the title and marks archived rooms', () => {
    expect(roomLabel({ slug: 'demo', title: null, archived: false })).toBe('demo');
    expect(roomLabel({ slug: 'demo', title: 'Tank', archived: true })).toBe('Tank (read-only)');
  });
});

describe('room refusals', () => {
  const reply = (status: number, error: string) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error }), { status })));

  test('unknown, archived and full rooms reject with a message for the visitor', async () => {
    reply(404, 'room_not_found');
    await expect(fetchReef()).rejects.toThrowError(/doesn’t exist/);
    await expect(fetchTree()).rejects.toBeInstanceOf(RoomError);
    reply(403, 'room_archived');
    await expect(submitPolyp(polyp)).rejects.toThrowError(/archived/);
    for (const call of [() => undoPolyp(1), () => resetTree(), () => deleteTreePolyp(1)]) {
      await expect(call()).rejects.toBeInstanceOf(RoomError);
    }
    reply(409, 'room_full');
    await expect(submitTreePolyp(piece)).rejects.toThrowError(/full/);
  });

  test('other errors on the same statuses keep their existing handling', async () => {
    reply(409, 'attach index 0 already claimed');
    const err = await submitTreePolyp(piece).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(RoomError);
    expect((err as Error).message).toContain('already claimed');
  });
});
