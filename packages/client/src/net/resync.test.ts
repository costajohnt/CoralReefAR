import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Resync } from './resync.js';

interface State { version?: string; items: string[] }

const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };
let replies: Array<{ resolve(s: State): void; reject(e: Error): void }>;
let log: string[];
const make = (over: object = {}): Resync<State, string> => new Resync<State, string>({
  fetch: () => new Promise((resolve, reject) => { replies.push({ resolve, reject }); }),
  reconcile: (s, first) => { log.push(`${first ? 'first' : 'again'}:${s.items.join()}`); },
  apply: (m) => { log.push(m); },
  onFailed: (_e, loaded) => { log.push(`failed:${loaded}`); },
  ...over,
});

beforeEach(() => { vi.useFakeTimers(); replies = []; log = []; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Resync', () => {
  test('holds messages during a load and applies them on top, in order', async () => {
    const r = make();
    const done = r.load();
    r.receive('m1');
    r.receive('m2');
    expect(log).toEqual([]);
    replies[0]!.resolve({ items: ['a'] });
    await done;
    r.receive('m3');
    expect(log).toEqual(['first:a', 'm1', 'm2', 'm3']);
  });

  test('every new connection reloads, unless nothing changed', async () => {
    const r = make();
    const done = r.load();
    replies[0]!.resolve({ version: 'v1', items: ['a'] });
    await done;
    r.hello('v1');
    expect(replies).toHaveLength(1);
    r.hello('v2');
    expect(replies).toHaveLength(2);
    replies[1]!.resolve({ version: 'v2', items: ['a', 'b'] });
    await settle();
    r.hello(undefined); // an older server cannot say
    expect(replies).toHaveLength(3);
    expect(log).toEqual(['first:a', 'again:a,b']);
  });

  test('a hello during a load reloads only if the load is out of date', async () => {
    const fresh = make();
    const a = fresh.load();
    fresh.hello('v1');
    replies[0]!.resolve({ version: 'v1', items: ['a'] });
    await a;
    expect(replies).toHaveLength(1);

    const stale = make();
    const b = stale.load();
    stale.hello('v2');
    replies[1]!.resolve({ version: 'v1', items: ['a'] });
    await settle();
    expect(replies).toHaveLength(3);
    replies[2]!.resolve({ version: 'v2', items: ['a', 'b'] });
    await b;
    expect(log.at(-1)).toBe('again:a,b');
  });

  test('messages from before a reconnect cannot undo the newer state', async () => {
    const onHello = vi.fn();
    const r = make({ onHello });
    const done = r.load();
    r.receive('5 added');
    r.hello('v2'); // 5 was removed while the socket was down
    r.receive('6 added');
    replies[0]!.resolve({ version: 'v2', items: ['a'] });
    await done;
    expect(log).toEqual(['first:a', '6 added']);
    expect(onHello).toHaveBeenCalledTimes(1);
  });

  test('once something is shown, an out-of-date answer is not built and a failure does not reject', async () => {
    const r = make();
    const first = r.load();
    replies[0]!.resolve({ version: 'v1', items: ['a'] });
    await first;
    const next = r.load();
    r.hello('v3');
    replies[1]!.resolve({ version: 'v2', items: ['b'] });
    await settle();
    replies[2]!.reject(new Error('offline'));
    await next;
    expect(log).toEqual(['first:a', 'failed:true']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(replies).toHaveLength(4);
  });

  test('one held message that fails does not take the others with it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = make({ apply: (m: string) => { if (m === 'bad') throw new Error('bad'); log.push(m); } });
    const done = r.load();
    r.receive('bad');
    r.receive('good');
    replies[0]!.resolve({ items: ['a'] });
    await done;
    expect(log).toEqual(['first:a', 'good']);
  });

  test('a failed load rejects, loses no messages, and retries with a growing delay', async () => {
    const r = make();
    const done = r.load();
    r.receive('m1');
    replies[0]!.reject(new Error('offline'));
    await expect(done).rejects.toThrow('offline');
    expect(log).toEqual(['failed:false', 'm1']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(replies).toHaveLength(2);
    replies[1]!.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(replies).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    replies[2]!.resolve({ items: ['a'] });
    await settle();
    expect(log.at(-1)).toBe('first:a');
  });

  test('an error that a retry cannot fix is not retried', async () => {
    const r = make({ canRetry: () => false });
    const done = r.load();
    replies[0]!.reject(new Error('no such room'));
    await expect(done).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(replies).toHaveLength(1);
  });

  test('after stop nothing is applied or retried', async () => {
    const r = make();
    const done = r.load();
    r.receive('m1');
    r.stop();
    replies[0]!.resolve({ items: ['a'] });
    await done;
    r.receive('m2');
    r.hello('v2');
    expect(log).toEqual([]);
    expect(replies).toHaveLength(1);
  });
});
