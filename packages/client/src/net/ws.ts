import { dispatchMessage, type ServerMessage } from '@reef/shared';
import { ReconnectingSocket } from './socket.js';
import { wsUrl } from './urls.js';

/** The reef's live feed (`/ws`). */
export class ReefSocket extends ReconnectingSocket<ServerMessage> {
  constructor(url: string) {
    super(url, 'hello', (raw, handlers) => {
      // Pure dispatcher lives in @reef/shared so its semantics (separate
      // parse vs. handler catches) are unit-tested without jsdom.
      dispatchMessage(raw, handlers, {
        onParseError: (err) => console.warn('ws: malformed frame', err),
        onInvalidMessage: (err, bad) =>
          console.error('ws: rejected frame (protocol skew?)', bad, err),
        onHandlerError: (err, msg) => {
          console.error('ws: handler threw on', (msg as { type?: string }).type, err);
        },
      });
    });
  }
}

export function defaultWsUrl(): string {
  return wsUrl('/ws');
}
