import {
  WS_ROOM_NOT_FOUND,
  dispatchTreeMessage,
  type PublicTreePolyp,
  type RoomInfo,
  type TreePolypInput,
  type TreeServerMessage,
} from '@reef/shared';
import { throwIfRoomError } from '../net/room.js';
import { apiUrl, wsUrl } from '../net/urls.js';

export interface TreeFetchResult {
  polyps: PublicTreePolyp[];
  serverTime: number;
  /** True when reset/delete need the admin token (older servers omit it). */
  adminGated?: boolean;
  /** Set for every room except `main`. */
  room?: RoomInfo;
}

export async function fetchTree(): Promise<TreeFetchResult> {
  const r = await fetch(apiUrl('/tree'));
  await throwIfRoomError(r);
  if (!r.ok) throw new Error(`fetchTree ${r.status}`);
  return r.json() as Promise<TreeFetchResult>;
}

/** Hide the Clear/Undo buttons when the server would 401 them (ADMIN_TOKEN set). */
export function hideAdminOnlyControls(adminGated: boolean | undefined): void {
  if (!adminGated) return;
  for (const id of ['clearBtn', 'undoBtn']) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }
}

export async function submitTreePolyp(input: TreePolypInput): Promise<PublicTreePolyp> {
  const r = await fetch(apiUrl('/tree/polyp'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  await throwIfRoomError(r);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`submitTreePolyp ${r.status}${detail ? ` ${detail}` : ''}`);
  }
  return r.json() as Promise<PublicTreePolyp>;
}

export async function resetTree(): Promise<{ polyps: PublicTreePolyp[] }> {
  const r = await fetch(apiUrl('/tree/reset'), { method: 'POST' });
  await throwIfRoomError(r);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`resetTree ${r.status}${detail ? ` ${detail}` : ''}`);
  }
  return r.json() as Promise<{ polyps: PublicTreePolyp[] }>;
}

export async function deleteTreePolyp(id: number): Promise<void> {
  const r = await fetch(apiUrl(`/tree/polyp/${id}`), { method: 'DELETE' });
  await throwIfRoomError(r);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`deleteTreePolyp ${r.status}${detail ? ` ${detail}` : ''}`);
  }
}

/**
 * Reconnecting WebSocket with exponential backoff. Capped at 30s between
 * tries. Fires every server message to each registered handler.
 */
export class TreeSocket {
  private ws?: WebSocket;
  private listeners: Array<(msg: TreeServerMessage) => void> = [];
  private retries = 0;
  private closed = false;

  constructor(readonly url: string) {}

  on(cb: (msg: TreeServerMessage) => void): void {
    this.listeners.push(cb);
  }

  connect(): void {
    if (this.closed) return;
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('open', () => { this.retries = 0; });
    this.ws.addEventListener('message', (ev) => {
      dispatchTreeMessage(ev.data as string, this.listeners, {
        onParseError: (err) => console.warn('ws/tree: malformed frame', err),
        onInvalidMessage: (err, raw) =>
          console.error('ws/tree: rejected frame (protocol skew?)', raw, err),
        onHandlerError: (err, msg) =>
          console.error('ws/tree: handler threw on', msg.type, err),
      });
    });
    this.ws.addEventListener('close', (ev) => {
      // The room doesn't exist, so retrying can't succeed.
      if (ev.code === WS_ROOM_NOT_FOUND) this.closed = true;
      this.scheduleReconnect();
    });
    this.ws.addEventListener('error', () => this.ws?.close());
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    const delay = Math.min(30_000, 1000 * Math.pow(1.8, this.retries++));
    setTimeout(() => this.connect(), delay);
  }

  close(): void {
    this.closed = true;
    this.ws?.close();
  }
}

export function defaultTreeWsUrl(): string {
  return wsUrl('/ws/tree');
}
