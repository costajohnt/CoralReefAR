import { WS_ROOM_NOT_FOUND, dispatchMessage, type MessageHandler, type ServerMessage } from '@reef/shared';
import { roomQuery } from './room.js';

/**
 * Reconnecting WebSocket with exponential backoff. Capped at 30s between
 * tries. Fires every server message to each registered handler.
 */
export class ReefSocket {
  private ws?: WebSocket;
  private handlers: MessageHandler[] = [];
  private retries = 0;
  private closed = false;

  constructor(readonly url: string) {}

  on(h: MessageHandler): void { this.handlers.push(h); }

  connect(): void {
    if (this.closed) return;
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('open', () => { this.retries = 0; });
    this.ws.addEventListener('message', (ev) => {
      // Pure dispatcher lives in @reef/shared so its semantics (separate
      // parse vs. handler catches) are unit-tested without jsdom.
      dispatchMessage(ev.data as string, this.handlers, {
        onParseError: (err) => console.warn('ws: malformed frame', err),
        onInvalidMessage: (err, raw) =>
          console.error('ws: rejected frame (protocol skew?)', raw, err),
        onHandlerError: (err, msg: ServerMessage) => {
          console.error('ws: handler threw on', (msg as { type?: string }).type, err);
        },
      });
    });
    this.ws.addEventListener('close', (ev) => {
      // The room doesn't exist, so retrying can't succeed.
      if (ev.code === WS_ROOM_NOT_FOUND) this.closed = true;
      this.scheduleReconnect();
    });
    this.ws.addEventListener('error', () => this.ws?.close());
  }

  /** Send a frame if the socket is open; returns false (dropped) otherwise. */
  send(data: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(data);
    return true;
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

export function defaultWsUrl(): string {
  const l = window.location;
  const proto = l.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${l.host}/ws${roomQuery()}`;
}
