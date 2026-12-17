// Load guard: makes double registration provably harmless.
//
// OpenCode activates a plugin either by auto-discovery of ~/.config/opencode/plugins/
// or through a `plugins` entry in the global config. Pointing an entry back at a
// folder inside the auto-discovered directory activates it TWICE (two
// "loading plugin" lines, two setup() calls). This guard keys on the plugin id and
// lets only the first setup() in a process perform its registration; a second
// concurrent setup() is a no-op, and dispose() releases the claim so legitimate
// hot-reloads still re-register.
//
// The claim lives under Symbol.for() on globalThis so it survives even if the
// module graph is instantiated twice (e.g. entry and discovery resolve to
// different module instances).
const CLAIMS = Symbol.for("prudentdev.git-control.load-guard");

type Claims = Map<string, true>;

function claims(): Claims {
  const g = globalThis as unknown as Record<symbol, Claims | undefined>;
  if (!g[CLAIMS]) g[CLAIMS] = new Map();
  return g[CLAIMS]!;
}

/** Returns true if this caller is the first claimant of `id`, false if already claimed. */
export function claimLoad(id: string): boolean {
  const c = claims();
  if (c.has(id)) return false;
  c.set(id, true);
  return true;
}

/** Releases the claim so a later setup() (hot reload) can register again. */
export function releaseLoad(id: string): void {
  claims().delete(id);
}