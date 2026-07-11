// Sweeper wiring. The plan defines "sweep" as ONE operation:
// expire the batch of `expires_at < now` artifacts (git rm + one commit) THEN
// purge staging — both under their own mutexes (store.sweep runs inside the
// gitops mutex, D13; staging.purge is standalone). This module composes the two
// into a single `runSweep()`, records `last_sweep_at` for healthz, and
// owns the `setInterval(sweep, 600_000).unref()` timer. The interval is
// injectable so tests can drive it fast; the default is 600_000 (10 min).

import type { Store } from './store.js';
import type { Staging } from './staging.js';

/** Default sweep interval: 10 minutes. */
export const SWEEP_INTERVAL_MS = 600_000;

export interface SweeperDeps {
  store: Store;
  staging: Staging;
  /** Injectable clock — the ISO stamp recorded per sweep uses it. */
  now: () => number;
}

/**
 * Runs the sweep and tracks `last_sweep_at`. `runSweep()` is what both the
 * boot sweep (step 4) and the interval fire; `start()` installs the timer.
 */
export class Sweeper {
  private readonly store: Store;
  private readonly staging: Staging;
  private readonly now: () => number;
  /** ISO string of the last completed sweep, or null before the first. */
  private lastSweepAtIso: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Guards the interval callback against overlapping fires (see start()). */
  private sweeping = false;

  constructor(deps: SweeperDeps) {
    this.store = deps.store;
    this.staging = deps.staging;
    this.now = deps.now;
  }

  /** ISO stamp of the last completed sweep, or null before the first. */
  get lastSweepAt(): string | null {
    return this.lastSweepAtIso;
  }

  /**
   * One full sweep: expire the batch (store.sweep — git rm + one commit +
   * cache delete, inside the gitops mutex) THEN purge staging (records + orphan
   * `.bin`/`.claimed` past the claim window). `last_sweep_at` is stamped after
   * both complete. Never rejects to the caller of a fired interval — the timer
   * callback swallows; direct callers (boot, tests) get the promise.
   */
  async runSweep(): Promise<void> {
    await this.store.sweep();
    await this.staging.purge();
    this.lastSweepAtIso = new Date(this.now()).toISOString();
  }

  /**
   * Install the recurring sweep timer: `setInterval(sweep,
   * intervalMs).unref()`. Idempotent — a second call is a no-op while a timer is
   * already installed. Does NOT run an immediate sweep (the boot sweep, step
   * 4, is a separate explicit `runSweep()` before the server starts).
   *
   * Re-entrancy guard: the callback skips a fire while a prior sweep is still in
   * flight. Without it, a wedged git (store.sweep blocked on the mutex) would let
   * ticks queue unbounded runSweep()s that then interleave their staging.purge.
   * The guard lives ONLY here — runSweep() stays guard-free so boot (step 4)
   * and tests always get a real promise that resolves on the actual sweep.
   */
  start(intervalMs: number = SWEEP_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.sweeping) return; // a prior fire is still sweeping — skip this tick.
      this.sweeping = true;
      // A fired interval must never surface an unhandled rejection.
      void this.runSweep()
        .catch((err: unknown) => {
          console.error(`sweep failed: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          this.sweeping = false;
        });
    }, intervalMs);
    // unref so the timer never keeps the process alive.
    this.timer.unref();
  }

  /** Stop the recurring timer (tests + shutdown). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
