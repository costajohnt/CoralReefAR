import { roomApi, roomQuery } from './room.js';

/**
 * Where this page's API lives: `?api=` (a developer pointing a page at another
 * server), then the build's VITE_API_BASE, then this origin (empty string).
 */
export function apiBase(search = globalThis.location?.search ?? ''): string {
  const override = new URLSearchParams(search).get('api');
  const base = override || (import.meta.env.VITE_API_BASE as string | undefined) || '';
  return base.replace(/\/+$/, '');
}

/** HTTP URL for `path` in this page's room, e.g. `/reef`. */
export function apiUrl(path: string): string {
  return `${apiBase()}${roomApi(path)}`;
}

/** WebSocket URL for `path` in this page's room, e.g. `/ws`. */
export function wsUrl(path: string): string {
  const { protocol, host } = window.location;
  const base = apiBase() || `${protocol}//${host}`;
  return `${base.replace(/^http/, 'ws')}${path}${roomQuery()}`;
}
