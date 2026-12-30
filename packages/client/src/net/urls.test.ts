import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchReef, submitPolyp } from './api.js';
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
  vi.restoreAllMocks();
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

  test('a deployed site ignores ?api= unless it is this machine', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('DEV', false);
    for (const hostile of [
      'https://evil.example', 'http://localhost.evil.example', 'http://localhost@evil.example',
      '//evil.example', 'javascript:alert(1)', 'ws://localhost:1', 'not a url',
    ]) {
      open(`?api=${encodeURIComponent(hostile)}`);
      expect([apiUrl('/reef'), wsUrl('/ws')]).toEqual(['/api/reef', `ws://${window.location.host}/ws`]);
    }
    open('?api=http://127.0.0.1:8787/ignored');
    expect(apiUrl('/reef')).toBe('http://127.0.0.1:8787/api/reef');
  });
});
