/**
 * Keeps a local copy of server state right across WebSocket gaps (#224).
 *
 * Every connection opens with a hello. Anything broadcast before it, while this
 * client was away, is lost, so the whole state is fetched again and reconciled,
 * unless the hello carries the version of the state already loaded. Messages
 * that arrive while a fetch or a reconcile is running are held, then applied in
 * order on top of the result. A hello empties that list: the state this ends up
 * with is at least as new as the hello, so older messages could only undo it.
 */
export interface ResyncDeps<S extends { version?: string }, M> {
  fetch(): Promise<S>;
  /**
   * Make the local copy match `state`. `first` is true until one succeeds.
   * `stale` means a newer state follows right away; only ever with `first`.
   */
  reconcile(state: S, first: boolean, stale: boolean): void | Promise<void>;
  apply(msg: M): void;
  /** A new connection greeted us during a load. Forget local changes too. */
  onHello?(): void;
  /** False for errors a retry cannot fix, such as a room that doesn't exist. */
  canRetry?(err: unknown): boolean;
  /** Every failed attempt. `loaded` is false while there is nothing to show. */
  onFailed(err: unknown, loaded: boolean): void;
}

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

export class Resync<S extends { version?: string }, M> {
  private held: M[] | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private loaded = false;
  private stopped = false;
  private version: string | undefined;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: ResyncDeps<S, M>) {}

  /**
   * Load the state. Rejects if this attempt fails with nothing loaded yet.
   * Failures are retried in the background. Calls during a load join it.
   */
  load(): Promise<void> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  /** The server greeted a new connection. */
  hello(version: string | undefined): void {
    if (this.stopped) return;
    if (this.running) {
      // The fetch may have been answered before this connection opened.
      this.again = true;
      this.version = version;
      this.held = [];
      this.deps.onHello?.();
      return;
    }
    if (this.loaded && version !== undefined && version === this.version) return;
    this.load().catch(() => undefined); // onFailed has it
  }

  /** A change to the state, from the socket or made by this client. */
  receive(msg: M): void {
    if (this.stopped) return;
    if (this.held) this.held.push(msg);
    else this.deps.apply(msg);
  }

  stop(): void {
    this.stopped = true;
    this.held = null;
    clearTimeout(this.retry);
  }

  private async run(): Promise<void> {
    clearTimeout(this.retry);
    this.held = [];
    try {
      do {
        this.again = false;
        const state = await this.deps.fetch();
        if (this.stopped) return;
        // Out of date already. Don't build it, unless there is nothing to show.
        const stale = this.again && !this.matches(state);
        if (this.loaded && stale) continue;
        await this.deps.reconcile(state, !this.loaded, stale);
        if (this.stopped) return;
        this.loaded = true;
        // `again` was set by a hello that came in meanwhile. If it carried the
        // version we just loaded, nothing happened in between.
        if (this.again && this.matches(state)) this.again = false;
        if (!this.again) this.version = state.version;
      } while (this.again);
      this.failures = 0;
    } catch (err) {
      if (this.stopped) return;
      if (this.deps.canRetry?.(err) ?? true) {
        const delay = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** this.failures++);
        this.retry = setTimeout(() => { this.load().catch(() => undefined); }, delay);
      }
      this.deps.onFailed(err, this.loaded);
      if (!this.loaded) throw err;
    } finally {
      const held: M[] = this.held ?? [];
      this.held = null;
      for (const msg of held) {
        if (this.stopped) break;
        try {
          this.deps.apply(msg);
        } catch (err) {
          console.error('could not apply a live change', msg, err);
        }
      }
    }
  }

  /** `state` is what the server had when it sent the latest hello. */
  private matches(state: S): boolean {
    return state.version !== undefined && state.version === this.version;
  }
}
