import { randomBytes } from 'node:crypto';
import type { ServerMessage, TreeServerMessage } from '@reef/shared';
import { MAIN_ROOM_ID } from './rooms.js';

// ws library readyState values — see https://developer.mozilla.org/docs/Web/API/WebSocket/readyState
const WS_OPEN = 1;

// Heartbeat cadence: each tick pings every client and flips them to
// pending-pong; any client still pending-pong on the next tick is
// terminated. A responsive client therefore has one full interval to
// reply. Keeps Cloudflare Tunnel / reverse proxies from silently
// garbage-collecting idle connections without the app noticing.
const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Bytes that may wait in memory for one client that isn't reading. Past this
 * the socket is closed: the client reconnects and refetches, where a skipped
 * broadcast would leave it showing a wrong reef. With WS_MAX_CLIENTS_PER_IP at
 * its default of 50, one address can pin about 13 MB per hub.
 */
export const MAX_BUFFERED_BYTES = 256 * 1024;

/** Destroy a socket without a close handshake. Never throws. */
export function terminateSocket(ws: { terminate?(): void }): void {
  try { ws.terminate?.(); } catch { /* already torn down */ }
}

type WebSocket = {
  readyState: number;
  bufferedAmount?: number;
  send(data: string): void;
  on(event: 'close' | 'pong', cb: () => void): void;
  ping?(): void;
  terminate?(): void;
  close?(code?: number, reason?: string): void;
};

interface ClientState {
  alive: boolean;
  roomId: number;
  /** clientKey() of the visitor's address; undefined is never capped. */
  client: string | undefined;
}

export class Hub {
  private readonly boot = randomBytes(4).toString('hex');
  private readonly revisions = new Map<number, number>();
  private clients = new Map<WebSocket, ClientState>();
  private heartbeat: NodeJS.Timeout | undefined;

  // 0 = unlimited. Bounds concurrent connections so a connection flood can't
  // exhaust memory / file descriptors before the heartbeat reaps idle sockets.
  // maxPerRoom keeps one busy room from using up the shared cap. `main` is
  // exempt, so it is limited only by maxClients, as before rooms (#113).
  // maxPerClient keeps one address from taking every slot, in any room.
  constructor(
    private readonly maxClients = 0,
    private readonly maxPerRoom = 0,
    private readonly maxPerClient = 0,
  ) {}

  /**
   * Register a socket in a room. Returns false (and closes the socket) when the
   * hub, the room or the client (a clientKey) is at capacity, so the caller must
   * skip its hello/setup on a false result.
   */
  add(ws: WebSocket, roomId = MAIN_ROOM_ID, client?: string): boolean {
    const full = this.maxClients > 0 && this.clients.size >= this.maxClients;
    const roomFull = roomId !== MAIN_ROOM_ID && this.maxPerRoom > 0 && this.size(roomId) >= this.maxPerRoom;
    const clientFull = client !== undefined && this.maxPerClient > 0 && this.countClient(client) >= this.maxPerClient;
    if (full || roomFull || clientFull) {
      // At capacity: refuse with 1013 "Try Again Later" so clients can back off.
      // A refused socket is never added to the map, so the heartbeat won't reap
      // it — fall back to an abrupt terminate if close() is missing OR throws,
      // so it can't linger as an orphaned FD (the leak the cap exists to stop).
      try {
        if (ws.close) ws.close(1013, 'server at capacity');
        else ws.terminate?.();
      } catch {
        terminateSocket(ws);
      }
      return false;
    }
    const state: ClientState = { alive: true, roomId, client };
    // The pong listener must be wired before join so we never miss the
    // first keepalive response. 'close' wired here for the same reason.
    ws.on('pong', () => { state.alive = true; });
    ws.on('close', () => {
      this.clients.delete(ws);
    });
    this.clients.set(ws, state);
    return true;
  }

  /**
   * Changes with every broadcast to the room, and never repeats across
   * restarts. Clients compare it to tell whether they missed anything while
   * disconnected.
   */
  version(roomId: number): string {
    return `${this.boot}-${this.revisions.get(roomId) ?? 0}`;
  }

  /** Send to every client in one room. The room has no default, so no caller can forget it. */
  broadcast(msg: ServerMessage | TreeServerMessage, roomId: number): void {
    this.revisions.set(roomId, (this.revisions.get(roomId) ?? 0) + 1);
    const data = JSON.stringify(msg);
    for (const [ws, state] of this.clients) {
      if (state.roomId !== roomId) continue;
      if (ws.readyState !== WS_OPEN) continue;
      if ((ws.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) {
        this.evict(ws);
        continue;
      }
      // A single client's send failure (network hiccup, socket already torn
      // down between the readyState check and the send) must not abort the
      // whole broadcast. Disconnect the bad client and move on.
      try {
        ws.send(data);
      } catch {
        this.evict(ws);
      }
    }
  }

  /** Close the socket before forgetting it, or its file descriptor leaks. */
  private evict(ws: WebSocket): void {
    terminateSocket(ws);
    this.clients.delete(ws);
  }

  private countClient(client: string): number {
    let n = 0;
    for (const state of this.clients.values()) if (state.client === client) n++;
    return n;
  }

  /** Connected clients, in one room or (no argument) all of them. */
  size(roomId?: number): number {
    if (roomId === undefined) return this.clients.size;
    let n = 0;
    for (const state of this.clients.values()) if (state.roomId === roomId) n++;
    return n;
  }

  startHeartbeat(intervalMs: number = HEARTBEAT_INTERVAL_MS): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => this.heartbeatTick(), intervalMs);
    this.heartbeat.unref?.();
  }

  stopHeartbeat(): void {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  // Exposed for tests. Each tick: terminate anyone who didn't reply to the
  // previous ping, then send a fresh ping to survivors and flip them to
  // `alive: false` until the matching pong flips them back.
  heartbeatTick(): void {
    for (const [ws, state] of this.clients) {
      if (!state.alive) {
        this.evict(ws);
        continue;
      }
      state.alive = false;
      try {
        ws.ping?.();
      } catch {
        // Same pattern as the dead-client eviction above: terminate the socket
        // before forgetting it, otherwise the underlying TCP half-open linger.
        this.evict(ws);
      }
    }
  }
}
