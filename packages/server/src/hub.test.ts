import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Hub } from './hub.js';

interface FakeWebSocket {
  readyState: number;
  send(data: string): void;
  on(event: 'close' | 'pong', cb: () => void): void;
  ping(): void;
  terminate(): void;
  close(code?: number): void;
  sent: string[];
  pings: number;
  terminated: boolean;
  /** Bytes queued for a client that is not reading. */
  bufferedAmount: number;
  // Callers drive these to simulate a pong response or graceful close.
  replyPong(): void;
  closeCb?: () => void;
  pongCb?: () => void;
}

function fakeSocket(readyState = 1): FakeWebSocket {
  const sock: FakeWebSocket = {
    readyState,
    sent: [],
    pings: 0,
    terminated: false,
    bufferedAmount: 0,
    send(data) { this.sent.push(data); },
    on(event, cb) {
      if (event === 'close') this.closeCb = cb;
      else if (event === 'pong') this.pongCb = cb;
    },
    ping() { this.pings++; },
    terminate() { this.terminated = true; this.readyState = 3; this.closeCb?.(); },
    close() { this.readyState = 3; this.closeCb?.(); },
    replyPong() { this.pongCb?.(); },
  };
  return sock;
}

test('hub: caps concurrent clients and refuses over the limit', () => {
  const hub = new Hub(2);
  const a = fakeSocket();
  const b = fakeSocket();
  const c = fakeSocket();
  assert.equal(hub.add(a), true);
  assert.equal(hub.add(b), true);
  // Third connection over the cap is refused and closed.
  assert.equal(hub.add(c), false);
  assert.equal(hub.size(), 2);
  assert.equal(c.readyState, 3); // close() set it to CLOSED
  // The refused socket gets no broadcasts.
  hub.broadcast({ type: 'polyp_removed', id: 1 }, 1);
  assert.equal(c.sent.length, 0);
  assert.equal(a.sent.length, 1);
});

test('hub: a refused socket whose close() throws still gets terminated', () => {
  const hub = new Hub(1);
  hub.add(fakeSocket());
  const bad = fakeSocket();
  bad.close = () => { throw new Error('close failed'); };
  assert.equal(hub.add(bad), false);
  // Fallback teardown ran so the refused socket can't linger as an orphan FD.
  assert.equal(bad.terminated, true);
});

test('hub: a freed slot can be reused after a client disconnects', () => {
  const hub = new Hub(1);
  const a = fakeSocket();
  const b = fakeSocket();
  assert.equal(hub.add(a), true);
  assert.equal(hub.add(b), false);
  a.close(); // a disconnects, freeing the slot
  assert.equal(hub.size(), 0);
  assert.equal(hub.add(b), true);
  assert.equal(hub.size(), 1);
});

test('hub: caps sockets per client across rooms, and a disconnect frees the slot (#233)', () => {
  const hub = new Hub(0, 0, 2);
  const first = fakeSocket();
  assert.equal(hub.add(first, 1, 'a'), true);
  assert.equal(hub.add(fakeSocket(), 2, 'a'), true);
  const third = fakeSocket();
  let code: number | undefined;
  third.close = (c?: number) => { code = c; };
  assert.equal(hub.add(third, 3, 'a'), false);
  assert.equal(code, 1013);
  assert.equal(hub.add(fakeSocket(), 1, 'b'), true, 'other clients are unaffected');
  first.close();
  assert.equal(hub.add(fakeSocket(), 1, 'a'), true);
});

test('hub: a per-client cap of 0 is off', () => {
  const hub = new Hub(0, 0, 0);
  for (let i = 0; i < 60; i++) assert.equal(hub.add(fakeSocket(), 1, 'a'), true);
});

test('hub: default (no cap) admits many clients', () => {
  const hub = new Hub();
  for (let i = 0; i < 50; i++) assert.equal(hub.add(fakeSocket()), true);
  assert.equal(hub.size(), 50);
});

test('hub: broadcast reaches all open clients', () => {
  const hub = new Hub();
  const a = fakeSocket();
  const b = fakeSocket();
  hub.add(a);
  hub.add(b);

  hub.broadcast({ type: 'polyp_removed', id: 42 }, 1);

  assert.equal(a.sent.length, 1);
  assert.equal(b.sent.length, 1);
  const parsed = JSON.parse(a.sent[0]!);
  assert.equal(parsed.type, 'polyp_removed');
  assert.equal(parsed.id, 42);
});

test('hub: broadcast skips clients that are not OPEN', () => {
  const hub = new Hub();
  const open = fakeSocket(1);
  const connecting = fakeSocket(0);
  const closing = fakeSocket(2);
  hub.add(open);
  hub.add(connecting);
  hub.add(closing);

  hub.broadcast({ type: 'polyp_removed', id: 1 }, 1);

  assert.equal(open.sent.length, 1);
  assert.equal(connecting.sent.length, 0);
  assert.equal(closing.sent.length, 0);
});

test('hub: close callback removes client from set', () => {
  const hub = new Hub();
  const a = fakeSocket();
  hub.add(a);
  assert.equal(hub.size(), 1);

  a.close();
  assert.equal(hub.size(), 0);
});

test('hub: size reports current client count', () => {
  const hub = new Hub();
  assert.equal(hub.size(), 0);
  const a = fakeSocket();
  const b = fakeSocket();
  hub.add(a);
  hub.add(b);
  assert.equal(hub.size(), 2);
  a.close();
  assert.equal(hub.size(), 1);
});

test('hub: a send failure on one client does not abort broadcast to others and evicts the bad client', () => {
  const hub = new Hub();
  const throwing = fakeSocket();
  throwing.send = () => { throw new Error('boom'); };
  const healthy = fakeSocket();
  hub.add(throwing);
  hub.add(healthy);
  assert.equal(hub.size(), 2);

  hub.broadcast({ type: 'polyp_removed', id: 1 }, 1);

  assert.equal(healthy.sent.length, 1, 'healthy client still receives');
  assert.equal(hub.size(), 1, 'throwing client was evicted');
  assert.equal(throwing.terminated, true, 'and its socket was closed, not only forgotten');
});

test('hub: a client that stops reading is disconnected, never silently skipped', () => {
  const hub = new Hub();
  const stalled = fakeSocket();
  const slow = fakeSocket();
  hub.add(stalled);
  hub.add(slow);
  stalled.bufferedAmount = 10_000_000;
  slow.bufferedAmount = 20_000; // a phone on bad wifi still gets its updates

  hub.broadcast({ type: 'polyp_removed', id: 1 }, 1);

  assert.equal(stalled.terminated, true, 'dropped so it reconnects and refetches');
  assert.equal(stalled.sent.length, 0);
  assert.equal(slow.terminated, false);
  assert.equal(slow.sent.length, 1);
  assert.equal(hub.size(), 1);
});

test('hub: heartbeat pings live clients and terminates silent ones', () => {
  const hub = new Hub();
  const responsive = fakeSocket();
  const silent = fakeSocket();
  hub.add(responsive);
  hub.add(silent);

  // First tick: both get pinged, both flipped to "awaiting pong".
  hub.heartbeatTick();
  assert.equal(responsive.pings, 1);
  assert.equal(silent.pings, 1);
  assert.equal(responsive.terminated, false);
  assert.equal(silent.terminated, false);

  // Responsive replies with a pong; silent stays silent.
  responsive.replyPong();

  // Second tick: responsive gets pinged again, silent gets terminated.
  hub.heartbeatTick();
  assert.equal(responsive.pings, 2);
  assert.equal(silent.pings, 1, 'silent not pinged further after termination');
  assert.equal(silent.terminated, true);
  assert.equal(hub.size(), 1);
});

test('hub: a ping that throws terminates the socket and evicts the client', () => {
  const hub = new Hub();
  const healthy = fakeSocket();
  const flaky = fakeSocket();
  // Simulate a socket whose ping() synchronously throws (e.g. underlying
  // stream already torn down). Replaces the default no-throw increment.
  flaky.ping = (): never => { throw new Error('socket closed during ping'); };
  hub.add(healthy);
  hub.add(flaky);
  assert.equal(hub.size(), 2);

  // First tick: healthy is pinged and stays; flaky throws on ping, which
  // must terminate the socket and drop it from the hub.
  hub.heartbeatTick();
  assert.equal(healthy.pings, 1);
  assert.equal(flaky.terminated, true, 'terminate called on ping-throw');
  assert.equal(hub.size(), 1, 'flaky client removed from hub');
});

test('hub: the version changes with each broadcast to that room, and differs after a restart', () => {
  const hub = new Hub();
  const [one, two] = [hub.version(1), hub.version(2)];
  hub.broadcast({ type: 'tree_reset' }, 1);
  assert.notEqual(hub.version(1), one);
  assert.equal(hub.version(2), two);
  assert.notEqual(new Hub().version(1), one);
});
