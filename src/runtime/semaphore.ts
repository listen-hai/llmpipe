/**
 * Async semaphore counting ONLY actively running (streaming) requests.
 * Transfers permits directly to queued waiters on release so newly arriving
 * callers cannot barge ahead and exceed `max`.
 */
export class RunningSemaphore {
  private readonly max: number;
  private current = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
    this.max = Math.max(1, max);
  }

  get active(): number {
    return this.current;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error('Aborted while waiting for concurrency slot');
    }
    if (this.current < this.max) {
      this.current++;
      return this.makeRelease();
    }
    await new Promise<void>((resolve, reject) => {
      const onWake = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(onWake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('Aborted while waiting for concurrency slot'));
      };
      this.waiters.push(onWake);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
    // Permit was transferred directly by release(); do NOT increment current again.
    return this.makeRelease();
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        // Keep `current` unchanged and transfer the permit directly to the queued waiter.
        next();
      } else {
        this.current = Math.max(0, this.current - 1);
      }
    };
  }
}
