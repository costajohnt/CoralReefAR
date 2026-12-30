import {
  dispatchTreeMessage,
  type PublicTreePolyp,
  type RoomInfo,
  type TreePolypInput,
  type TreeServerMessage,
} from '@reef/shared';
import { throwIfRoomError } from '../net/room.js';
import { ReconnectingSocket } from '../net/socket.js';
import { apiUrl, wsUrl } from '../net/urls.js';

export interface TreeFetchResult {
  polyps: PublicTreePolyp[];
  serverTime: number;
  /** See ReefState.version. */
  version?: string;
  /** True when reset/delete need the admin token (older servers omit it). */
  adminGated?: boolean;
  /** Set for every room except `main`. */
  room?: RoomInfo;
}

export async function fetchTree(): Promise<TreeFetchResult> {
  // Live changes wait for this, so a stalled request must end and be retried.
  const r = await fetch(apiUrl('/tree'), { signal: AbortSignal.timeout(30_000) });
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

/** A change to the tree. No answer in 30 s does not mean it was not made. */
async function write(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(apiUrl(path), { ...init, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    if ((err as Error).name !== 'TimeoutError') throw err;
    throw new Error('no answer from the server. Check the tree before you try again.');
  }
}

export async function submitTreePolyp(input: TreePolypInput): Promise<PublicTreePolyp> {
  const r = await write('/tree/polyp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(30_000),
  });
  await throwIfRoomError(r);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`submitTreePolyp ${r.status}${detail ? ` ${detail}` : ''}`);
  }
  return r.json() as Promise<PublicTreePolyp>;
}

export async function resetTree(): Promise<{ polyps: PublicTreePolyp[] }> {
  const r = await write('/tree/reset', { method: 'POST' });
  await throwIfRoomError(r);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`resetTree ${r.status}${detail ? ` ${detail}` : ''}`);
  }
  return r.json() as Promise<{ polyps: PublicTreePolyp[] }>;
}

export async function deleteTreePolyp(id: number): Promise<void> {
  const r = await write(`/tree/polyp/${id}`, { method: 'DELETE' });
  await throwIfRoomError(r);
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`deleteTreePolyp ${r.status}${detail ? ` ${detail}` : ''}`);
  }
}

/** The tree's live feed (`/ws/tree`). */
export class TreeSocket extends ReconnectingSocket<TreeServerMessage> {
  constructor(url: string) {
    super(url, 'tree_hello', (raw, handlers) => {
      dispatchTreeMessage(raw, handlers, {
        onParseError: (err) => console.warn('ws/tree: malformed frame', err),
        onInvalidMessage: (err, bad) =>
          console.error('ws/tree: rejected frame (protocol skew?)', bad, err),
        onHandlerError: (err, msg) =>
          console.error('ws/tree: handler threw on', msg.type, err),
      });
    });
  }
}

export function defaultTreeWsUrl(): string {
  return wsUrl('/ws/tree');
}
