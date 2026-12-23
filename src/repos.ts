// ---------------------------------------------------------------------------
// Subfolder repository discovery.
//
// The panel's "Search subfolders…" card needs to answer "which git repositories
// live under this workspace?" without freezing the server or the panel on huge
// trees. The walker is a breadth-first pass with a wall-clock budget (a pass
// searches as deep as it can in ~1 second), so a monorepo with a fat
// node_modules never stalls anything: when the budget runs out mid-level the
// remaining frontier is kept in a short-lived session that a later call resumes
// ("search deeper"), and reopening the card within the TTL is served from that
// session instead of re-walking ("cached").
//
// Pure filesystem work — no git spawn per hit, no symlinks followed, junk
// directories pruned. A .git DIRECTORY or a .git FILE (worktree / submodule
// pointer) both count as a repository root.
// ---------------------------------------------------------------------------
import { existsSync, readdirSync } from "node:fs"
import { join, relative, sep } from "node:path"

export interface RepoHit {
  /** Absolute path of the repository root. */
  path: string
  /** Workspace-relative path, unix separators, for display. */
  rel: string
  /** Depth below the searched root (direct children = 1). */
  depth: number
}

export interface RepoSearchOut {
  repos: RepoHit[]
  /** True when the whole tree was searched (frontier exhausted). */
  done: boolean
  /** True when the result cap was hit before the frontier ran out. */
  capped: boolean
  /** Deepest level scanned so far. */
  depthReached: number
  /** Wall-clock ms spent scanning across all passes of this session. */
  elapsedMs: number
  /** True when this call resumed (or was served by) an existing session. */
  cached: boolean
  /** Age of the session in ms. */
  ageMs: number
}

/** Directories that never hold something worth finding and are always huge. */
const PRUNE = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "obj",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  ".next",
  ".nuxt",
  ".gradle",
  ".terraform",
  ".turbo",
])

/** Safety net: never search deeper than this even with budget to spare. */
export const MAX_DEPTH = 12
/** One pass searches for this long, then hands back an unpicked frontier.
 * Half a second: the walk yields between directories now, but a shorter pass
 * keeps every blocking segment further from the host's 250ms watchdog. */
export const SEARCH_BUDGET_MS = 500
/** A session stays resumable/cacheable for this long after its last touch. */
export const SEARCH_CACHE_TTL_MS = 60_000
const MAX_SESSIONS = 8
const MAX_HITS = 500

interface Session {
  root: string
  /** Directories still to scan, in breadth-first order. */
  frontier: { dir: string; depth: number }[]
  repos: RepoHit[]
  done: boolean
  capped: boolean
  depthReached: number
  elapsedMs: number
  startedAt: number
  lastTouched: number
}

const sessions = new Map<string, Session>()

function pruneSessions(now: number): void {
  for (const [key, s] of sessions) {
    if (now - s.lastTouched > SEARCH_CACHE_TTL_MS) sessions.delete(key)
  }
  while (sessions.size > MAX_SESSIONS) {
    let oldestKey: string | null = null
    let oldestAt = Infinity
    for (const [key, s] of sessions) {
      if (s.lastTouched < oldestAt) {
        oldestAt = s.lastTouched
        oldestKey = key
      }
    }
    if (oldestKey === null) break
    sessions.delete(oldestKey)
  }
}

const unixRel = (root: string, dir: string) => relative(root, dir).split(sep).join("/") || "."

/** A repository root on disk: a .git directory, or a .git file (worktree/submodule). */
export function looksLikeRepo(dir: string): boolean {
  try {
    return existsSync(join(dir, ".git"))
  } catch {
    return false
  }
}

/** Yield to the event loop: the host's draw watchdog stops any plugin code
 * that runs >250ms without awaiting, and a whole-tree walk can eat the entire
 * budget in one synchronous burst. setImmediate keeps every other RPC (and
 * the window's redraws) breathing mid-walk. */
function breathe(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Searches `root` for git repositories, breadth-first, for at most `budgetMs`
 * of wall clock. A fresh call (resume !== true) discards any session for the
 * root; a resuming call continues the previous pass from its saved frontier and
 * reports cached: true while that session is within the TTL.
 */
export async function searchRepos(
  root: string,
  opts: { resume?: boolean; budgetMs?: number; now?: () => number } = {},
): Promise<RepoSearchOut> {
  const now = opts.now ?? Date.now
  const budget = opts.budgetMs ?? SEARCH_BUDGET_MS
  pruneSessions(now())
  let s = sessions.get(root)
  let cached = false
  if (s && opts.resume) {
    cached = true
  } else {
    s = {
      root,
      frontier: [{ dir: root, depth: 0 }],
      repos: [],
      done: false,
      capped: false,
      depthReached: 0,
      elapsedMs: 0,
      startedAt: now(),
      lastTouched: now(),
    }
    sessions.set(root, s)
  }

  if (!s.done) {
    const passStart = now()
    const deadline = passStart + budget
    while (!s.done && !s.capped) {
      if (s.frontier.length === 0) {
        s.done = true
        break
      }
      if (now() >= deadline) break
      const level = s.frontier
      s.frontier = []
      let index = 0
      for (; index < level.length; index++) {
        if (now() >= deadline) break
        if (index % 8 === 0) await breathe()
        const entry = level[index]
        s.depthReached = Math.max(s.depthReached, entry.depth)
        let entries
        try {
          entries = readdirSync(entry.dir, { withFileTypes: true })
        } catch {
          continue
        }
        // A repository root is a leaf for the walk: its subtree is not searched
        // for more repositories (nested repos are one "search from here" away).
        const isRepoRoot = entries.some((e) => e.name === ".git" && (e.isDirectory() || e.isFile()))
        if (isRepoRoot && entry.depth > 0) {
          if (s.repos.length < MAX_HITS) {
            s.repos.push({ path: entry.dir, rel: unixRel(root, entry.dir), depth: entry.depth })
          }
          continue
        }
        for (const e of entries) {
          if (e.isDirectory() && !PRUNE.has(e.name) && entry.depth + 1 <= MAX_DEPTH) {
            s.frontier.push({ dir: join(entry.dir, e.name), depth: entry.depth + 1 })
          }
        }
      }
      // budget ran out mid-level: the unscanned remainder resumes next pass
      if (index < level.length) {
        for (; index < level.length; index++) s.frontier.push(level[index])
      }
      if (s.repos.length >= MAX_HITS) s.capped = true
    }
    s.elapsedMs += now() - passStart
    s.lastTouched = now()
  }

  return {
    repos: s.repos.slice(),
    done: s.done,
    capped: s.capped,
    depthReached: s.depthReached,
    elapsedMs: s.elapsedMs,
    cached,
    ageMs: now() - s.startedAt,
  }
}