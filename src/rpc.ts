import { Rpc } from "@opencode/plugin/rpc"

// ---------------------------------------------------------------------------
// Shared TypeScript views of the JSON Schema payloads below.
// ---------------------------------------------------------------------------

export interface FileStatus {
  path: string
  /** Porcelain XY index status, e.g. "M", "A", "R", "?" */
  index: string
  /** Porcelain XY worktree status, e.g. "M", "D", "?" */
  worktree: string
}

export interface StatusOut {
  isRepo: boolean
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  remotes: { name: string; url: string | null }[]
  files: FileStatus[]
  staged: number
  unstaged: number
  untracked: number
  merging: boolean
}

export interface BranchInfo {
  name: string
  current: boolean
  ahead: number
  behind: number
  remote: boolean
}

export interface BranchesOut {
  current: string | null
  local: BranchInfo[]
  remote: BranchInfo[]
}

export interface OperateOut {
  ok: boolean
  output: string
}

export interface CommitOut extends OperateOut {
  hash: string | null
}

export interface LogOut {
  commits: { hash: string; subject: string; author: string; when: string }[]
}

export interface DiffOut {
  ok: boolean
  path: string
  output: string
}

export interface CommitFile {
  path: string
  /** Name-status letter: A, M, D, R, T… */
  status: string
  /** Lines added; -1 = binary (git reports no line counts). */
  additions: number
  /** Lines removed; -1 = binary. */
  deletions: number
}

export interface ShowOut {
  /** Full 40-char hash. */
  hash: string
  subject: string
  author: string
  when: string
  files: CommitFile[]
}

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

export interface RepoSelectOut {
  ok: boolean
  path: string
  branch: string | null
  message: string | null
}

// ---------------------------------------------------------------------------
// JSON Schema helpers
// ---------------------------------------------------------------------------

const str = { type: "string" }
const strOrNull = { type: ["string", "null"] }
const int = { type: "integer" }
const bool = { type: "boolean" }
const arr = (items: object) => ({ type: "array", items })
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

const FILE_STATUS = obj({ path: str, index: str, worktree: str }, ["path", "index", "worktree"])
const REMOTE = obj({ name: str, url: strOrNull }, ["name"])
const BRANCH = obj(
  { name: str, current: bool, ahead: int, behind: int, remote: bool },
  ["name", "current", "ahead", "behind", "remote"],
)
const OPERATE = obj({ ok: bool, output: str }, ["ok", "output"])
const PR_LINK = obj({ ok: bool, output: str, url: strOrNull, title: strOrNull }, ["ok", "output"])
const COMMIT = obj({ ok: bool, output: str, hash: strOrNull }, ["ok", "output"])
const LOG_ENTRY = obj({ hash: str, subject: str, author: str, when: str }, ["hash", "subject"])
const COMMIT_FILE = obj({ path: str, status: str, additions: int, deletions: int }, ["path", "status", "additions", "deletions"])
const REPO_HIT = obj({ path: str, rel: str, depth: int }, ["path", "rel", "depth"])

const ERRORS = {
  not_repo: obj({}),
  failed: obj({ message: str }, ["message"]),
}

// ---------------------------------------------------------------------------
// Contract: implemented by the server part, called by the TUI part (or any
// client via client.rpc(GitControl)).
//
// Every method accepts an optional `directory` so desktop GUIs (one window,
// many project locations) can pick the repository to act on. When omitted,
// the server resolves the caller's location.
// ---------------------------------------------------------------------------

const input = (properties: Record<string, unknown> = {}, required: string[] = []) =>
  obj({ directory: str, ...properties }, required)

export const GitControl = Rpc.define({
  id: "git-control",
  methods: {
    status: {
      input: input(),
      output: obj(
        {
          isRepo: bool,
          branch: strOrNull,
          upstream: strOrNull,
          ahead: int,
          behind: int,
          remotes: arr(REMOTE),
          files: arr(FILE_STATUS),
          staged: int,
          unstaged: int,
          untracked: int,
          merging: bool,
        },
        ["isRepo", "ahead", "behind", "remotes", "files", "staged", "unstaged", "untracked", "merging"],
      ),
    },
    branches: {
      input: input(),
      output: obj({ current: strOrNull, local: arr(BRANCH), remote: arr(BRANCH) }, ["local", "remote"]),
      errors: ERRORS,
    },
    init: {
      input: input(),
      output: OPERATE,
      errors: ERRORS,
    },
    setRemote: {
      input: input({ url: str }, ["url"]),
      output: OPERATE,
      errors: ERRORS,
    },
    fetch: {
      input: input(),
      output: OPERATE,
      errors: ERRORS,
    },
    pull: {
      input: input({ strategy: { type: "string", enum: ["ff", "rebase", "merge"] } }, ["strategy"]),
      output: OPERATE,
      errors: ERRORS,
    },
    push: {
      input: input({ setUpstream: bool }, ["setUpstream"]),
      output: OPERATE,
      errors: ERRORS,
    },
    prLink: {
      input: input(),
      output: PR_LINK,
      errors: ERRORS,
    },
    stage: {
      input: input({ paths: arr(str) }, ["paths"]),
      output: OPERATE,
      errors: ERRORS,
    },
    unstage: {
      input: input({ paths: arr(str) }, ["paths"]),
      output: OPERATE,
      errors: ERRORS,
    },
    commit: {
      input: input({ message: str, stageAll: bool }, ["message", "stageAll"]),
      output: COMMIT,
      errors: ERRORS,
    },
    checkout: {
      input: input({ name: str, create: bool, force: bool }, ["name", "create", "force"]),
      output: OPERATE,
      errors: ERRORS,
    },
    merge: {
      input: input({ branch: str }, ["branch"]),
      output: OPERATE,
      errors: ERRORS,
    },
    abort: {
      input: input(),
      output: OPERATE,
      errors: ERRORS,
    },
    log: {
      input: input({ limit: int }),
      output: obj({ commits: arr(LOG_ENTRY) }, ["commits"]),
      errors: ERRORS,
    },
    diff: {
      input: input({ path: str, hash: str }, ["path"]),
      output: obj({ ok: bool, path: str, output: str }, ["ok", "path", "output"]),
      errors: ERRORS,
    },
    show: {
      input: input({ hash: str }, ["hash"]),
      output: obj(
        { hash: str, subject: str, author: str, when: str, files: arr(COMMIT_FILE) },
        ["hash", "subject", "author", "when", "files"],
      ),
      errors: ERRORS,
    },
    revertCommit: {
      input: input({ hash: str }, ["hash"]),
      output: OPERATE,
      errors: ERRORS,
    },
    applyCommit: {
      input: input({ hash: str }, ["hash"]),
      output: OPERATE,
      errors: ERRORS,
    },
    checkoutFile: {
      input: input({ hash: str, path: str }, ["hash", "path"]),
      output: OPERATE,
      errors: ERRORS,
    },
    // Per-file undo: restores one tracked file from HEAD, discarding its
    // uncommitted changes (see discardFile in git.ts).
    discard: {
      input: input({ path: str }, ["path"]),
      output: OPERATE,
      errors: ERRORS,
    },
    // Surface liveness beacon: the GUI part calls this when it registers in the
    // Desktop host, the TUI part when it registers in a terminal. The server
    // persists the ledger to the data dir so `doctor` can answer "is /git
    // actually registered in a live host?" instead of guessing from logs.
    ping: {
      input: input({ surface: { type: "string", enum: ["gui", "tui"] } }, ["surface"]),
      output: obj({ ok: bool }),
    },
    // Flight recorder: the GUI half reports its own slow phases (tree builds,
    // RPC round-trips, repo scans) so a host watchdog occurrence leaves a
    // readable trace next to the ping ledger. Never fails the caller.
    diag: {
      input: input({ event: str, ms: int, detail: str }, ["event"]),
      output: obj({ ok: bool }),
    },
    // Subfolder repository discovery (the "Search subfolders…" card). The
    // server walks breadth-first under a ~1s wall-clock budget and keeps a
    // short-lived session per root, so "search deeper" resumes the saved
    // frontier and reopening the card within the TTL is cached, not re-walked.
    repoSearch: {
      input: input({ root: str, resume: bool }),
      output: obj(
        {
          repos: arr(REPO_HIT),
          done: bool,
          capped: bool,
          depthReached: int,
          elapsedMs: int,
          cached: bool,
          ageMs: int,
        },
        ["repos", "done", "capped", "depthReached", "elapsedMs", "cached", "ageMs"],
      ),
    },
    // Makes a discovered folder the panel's root AND, when the GUI supplies the
    // routed session id, an instruction entry on that session so the model sees
    // the selected repository in its context.
    repoSelect: {
      input: input({ path: str, sessionID: str }),
      output: obj({ ok: bool, path: str, branch: strOrNull, message: strOrNull }, ["ok", "path"]),
    },
    repoClear: {
      input: input({ sessionID: str }),
      output: obj({ ok: bool }),
    },
    // The server is the single source of truth for "which repository is this
    // panel rooted at" (the session instruction entry repoSelect writes). Every
    // panel instance adopts it on mount and on every "updated" event, so the
    // choice survives reloads, remounts and closed-then-reopened panels.
    repoSelected: {
      input: input({ sessionID: str }),
      output: obj({ ok: bool, path: strOrNull, branch: strOrNull }, ["ok"]),
    },
    // Opens the rooted folder in the OS file manager (File Explorer on Windows,
    // Finder on macOS, xdg-open elsewhere). The GUI part runs in a browser
    // context and cannot spawn processes, so it asks the server; the server
    // only ever opens an EXISTING directory, via spawn with an argv array (no
    // shell, no string interpolation).
    openFolder: {
      input: input(),
      output: obj({ ok: bool }),
    },
    // Opens a terminal AT the rooted folder. No single cross-platform command
    // exists for this, so the server walks a per-OS chain (Windows: pwsh, then
    // powershell, then cmd; macOS: Terminal.app; Linux: the common emulators)
    // and spawns the first executable that actually exists. Argv arrays only;
    // the folder arrives through the spawn cwd (START and the POSIX sh -c
    // wrapper both honor it; the wrapper single-quote-escapes the folder).
    openTerminal: {
      input: input(),
      output: obj({ ok: bool }),
    },
  },
  events: {
    updated: { schema: obj({}) },
  },
})
