// Load guard: makes double activation provably harmless.
//
// OpenCode activates a plugin either by auto-discovering ~/.config/opencode/plugins/
// or through a `plugins` entry in the global config, and re-activates per surface /
// reload. Two facts make a naive "first one wins, the rest skip" guard fatal:
//
//  1. A `plugins` entry pointing back into the discovered folder activates the
//     plugin twice in one process — the duplicate must add no second registration.
//  2. On reload the supervisor sets the NEW activation up BEFORE disposing the OLD
//     one. If the first activation owns the registration and the survivor is a
//     skipped second activation, disposing the old slot tears down the only
//     registration and the survivor holds nothing — the observed
//     "RPC is unavailable: git-control" failure after a Desktop reload.
//
// The guard is therefore a refcount keyed on the plugin id: the activation that
// takes the count 0 -> 1 is "primary" and does the one-time work; every other
// activation joins as secondary. Any activation's dispose() decrements, and only
// the one that drops the count to 0 runs the primary's adopted teardown and
// releases the key — so the registration outlives every intermediate slot swap,
// and a legitimate hot reload (full disposal, then a fresh setup) re-runs the work.
// A primary whose work throws calls fail() to roll its count back, so a rejected
// registration never poisons the next activation.
//
// The store lives under Symbol.for() on globalThis so it survives duplicate
// module instances (server part, TUI part, and the built GUI bundle each load
// their own copy of this file); the id namespace keeps them apart.
const STORE = Symbol.for("prudentdev.git-control.refcount-gate");

type Entry = {
  count: number;
  teardown: (() => void) | null;
};

function store(): Map<string, Entry> {
  const g = globalThis as unknown as Record<symbol, Map<string, Entry> | undefined>;
  if (!g[STORE]) g[STORE] = new Map();
  return g[STORE]!;
}

export type LoadGate = {
  /** True for the activation that took the count 0 -> 1: it does the one-time work. */
  readonly primary: boolean;
  /**
   * Primary only: register the teardown that runs when the LAST activation is
   * disposed (count -> 0). Secondary activations never adopt; calling this on a
   * secondary or after fail() is a safe no-op.
   */
  adopt(teardown: () => void): void;
  /**
   * Primary only: the one-time work threw — roll this activation's count back
   * and release the key if nothing is left, so the next activation retries
   * instead of joining a registration that never happened. Rethrow afterwards.
   */
  fail(): void;
  /** This activation's disposer: decrements the refcount; the adopted teardown runs at 0. */
  dispose(): void;
};

export function acquireLoad(id: string): LoadGate {
  const s = store();
  let entry = s.get(id);
  if (!entry) {
    entry = { count: 0, teardown: null };
    s.set(id, entry);
  }
  entry.count += 1;
  const primary = entry.count === 1;
  let done = false;
  const release = (): void => {
    if (done) return;
    done = true;
    if (s.get(id) !== entry) return; // already released (fail() ran, or count hit 0)
    entry.count -= 1;
    if (entry.count > 0) return; // other activations still live — keep the registration
    s.delete(id);
    const teardown = entry.teardown;
    entry.teardown = null;
    teardown?.();
  };
  return {
    primary,
    adopt(teardown) {
      if (!primary || done) return;
      if (s.get(id) === entry) entry.teardown = teardown;
    },
    fail() {
      // Same rollback as dispose() minus the teardown: the work threw, so there
      // is nothing to tear down — the key must go free for the next activation.
      release();
    },
    dispose() {
      // A primary that failed already rolled back through fail(); a dispose()
      // after a rejected setup() (if the supervisor still calls one) is a no-op.
      release();
    },
  };
}