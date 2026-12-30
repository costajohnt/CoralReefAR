import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchReef, submitPolyp } from './api.js';
import { OWNER_HEADER } from '@reef/shared';
import { __resetOwnerForTests } from './owner.js';
import { apiUrl, wsUrl } from './urls.js';
import { defaultWsUrl } from './ws.js';
import { defaultTreeWsUrl, fetchTree } from '../tree/api.js';

const open = (search: string): void => window.history.replaceState(null, '', `/playground.html${search}`);
const polyp = {
  species: 'fan' as const, seed: 1, colorKey: 'teal',
  position: [0, 0, 0] as [number, number, number],
  orientation: [0, 0, 0, 1] as [number, number, number, number],
  scale: 1,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  __resetOwnerForTests();
  open('');
});

describe('API and WebSocket URLs (#230)', () => {
  test('?api= moves loading, planting, the tree and both sockets together', async () => {
    open('?api=http://localhost:8787&room=demo');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"polyps":[]}'));
    vi.stubGlobal('fetch', fetchMock);
    await fetchReef();
    await submitPolyp(polyp);
    await fetchTree();
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'http://localhost:8787/api/rooms/demo/reef',
      'http://localhost:8787/api/rooms/demo/reef/polyp',
      'http://localhost:8787/api/rooms/demo/tree',
    ]);
    expect(defaultWsUrl()).toBe('ws://localhost:8787/ws?room=demo');
    expect(defaultTreeWsUrl()).toBe('ws://localhost:8787/ws/tree?room=demo');
  });

  test('https becomes wss and a trailing slash is not doubled', () => {
    open('?api=https://reef.example/');
    expect(wsUrl('/ws')).toBe('wss://reef.example/ws');
    expect(apiUrl('/reef')).toBe('https://reef.example/api/reef');
  });

  test('VITE_API_BASE applies to HTTP and WebSocket, and ?api= beats it', () => {
    vi.stubEnv('VITE_API_BASE', 'https://build.example');
    expect([apiUrl('/reef'), wsUrl('/ws')]).toEqual(['https://build.example/api/reef', 'wss://build.example/ws']);
    open('?api=http://localhost:1');
    expect(apiUrl('/reef')).toBe('http://localhost:1/api/reef');
  });

  test('a server named by ?api= never receives the token the real server knows', async () => {
    const sent: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get(OWNER_HEADER));
      return new Response('{}');
    }));
    await submitPolyp(polyp);
    __resetOwnerForTests({ keepMemoryId: true });
    open('?api=https://other.example');
    await submitPolyp(polyp);
    expect(sent[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(sent[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(sent[1]).not.toBe(sent[0]);
  });
});
