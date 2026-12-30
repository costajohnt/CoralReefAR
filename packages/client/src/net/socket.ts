import { WS_ROOM_NOT_FOUND } from '@reef/shared';

/**
 * Reconnecting WebSocket with exponential backoff, capped at 30s between
 * tries. Fires every server message at each registered handler.
 *
 * The backoff resets on the server's hello, not on `open`: a full server
 * accepts the connection and then closes it (1013), and counting that as
 * success would make refused clients retry every second.
 */
export class ReconnectingSocket<M extends { type: string }> {
  private ws?: WebSocket;
  private readonly handlers: Array<(msg: M) => void>;
  private retries = 0;
  private closed = false;

  constructor(
    readonly url: string,
    helloType: M['type'],
    private readonly dispatch: (raw: string, handlers: ReadonlyArray<(msg: M) => void>) => void,
  ) {
    this.handlers = [(msg) => { if (msg.type === helloType) this.retries = 0; }];
  }

  on(handler: (msg: M) => void): void { this.handlers.push(handler); }

  connect(): void {
    if (this.closed) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.addEventListener('message', (ev) => this.dispatch(ev.data as string, this.handlers));
    ws.addEventListener('close', (ev) => {
      // The room doesn't exist, so retrying can't succeed.
      if (ev.code === WS_ROOM_NOT_FOUND) this.closed = true;
      this.scheduleReconnect();
    });
    ws.addEventListener('error', () => ws.close());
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
