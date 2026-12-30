import { strict as assert } from 'node:assert';

/**
 * Waits for a condition another process or socket will make true. The deadline
 * is generous because a passing test never waits for it: a loaded machine only
 * makes the test slower, not flaky. `detail` is shown when it runs out.
 */
export async function until(ok: () => boolean, detail: () => string = () => '', deadlineMs = 5000): Promise<void> {
  const deadline = performance.now() + deadlineMs;
  while (!ok()) {
    if (performance.now() > deadline) assert.fail(`timed out after ${deadlineMs} ms ${detail()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
