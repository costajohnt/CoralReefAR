import { roomApi, roomQuery } from './room.js';

const LOOPBACK = /^(localhost|.+\.localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * `?api=` points a page at another server during development. On a deployed
 * site only this machine's own servers are accepted: otherwise a shared link
 * could send a visitor's requests, owner token and presence to a stranger.
 */
function devOverride(search: string): string {
  const raw = new URLSearchParams(search).get('api');
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const http = u.protocol === 'http:' || u.protocol === 'https:';
    if (http && (import.meta.env.DEV || LOOPBACK.test(u.hostname))) return u.origin;
  } catch { /* not a URL */ }
  console.warn('ignoring ?api=: only local servers are allowed');
  return '';
}

/**
 * Where this page's API lives: `?api=`, then the build's VITE_API_BASE, then
 * this origin (empty string).
 */
export function apiBase(search = globalThis.location?.search ?? ''): string {
  const base = devOverride(search) || (import.meta.env.VITE_API_BASE as string | undefined) || '';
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
