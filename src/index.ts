import { Plugin } from "@opencode/plugin"
import { GitControl } from "./rpc.js"
import * as g from "./git.js"
import { looksLikeRepo, searchRepos } from "./repos.js"
import { launchFirst, resolveExecutable, terminalLaunches } from "./terminal.js"
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"

// Session-instruction key the panel writes so the model sees the repository
// the user picked in the "Search subfolders…" card (see repoSelect below).
const CONTEXT_KEY = "prudentdev.git-control.repository"

// ---------------------------------------------------------------------------
// Surface liveness ledger.
//
// The GUI part pings this contract when it registers in the Desktop host, the
// TUI part when it registers in a terminal. The ledger is MODULE-global (not
// per-slot): it answers "has a GUI/TUI surface registered since this server
// process started?", which is the question `doctor` needs to stay honest about
// slash registration. It is persisted to the data dir so an out-of-process
// doctor can read it.
// ---------------------------------------------------------------------------
function dataDir(): string {
  if (process.platform === "win32") return join(homedir(), ".local", "share", "opencode")
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode")
}

const pingLedgerPath = () => join(dataDir(), "git-control-pings.json")

// Flight recorder: the GUI half appends its own slow phases (tree builds, RPC
// round-trips, repo scans) here, so a host watchdog occurrence leaves a trace
// in this file that can be read without the host's stack.
const diagPath = () => join(dataDir(), "git-control-diag.jsonl")

// Heartbeat twin of the GUI's: this runtime's own 50ms tick gaps name blocks
// here (the synchronous repo walk used to be one). A boot line per load makes
// duplicate heartbeats from watcher reloads visible instead of confusing.
let lastTickServer = Date.now()
const serverHeartbeat = setInterval(() => {
  const now = Date.now()
  const gap = now - lastTickServer
  lastTickServer = now
  if (gap >= 250) {
    try {
      appendFileSync(
        diagPath(),
        JSON.stringify({ at: new Date().toISOString(), event: "stall-server", ms: gap, detail: "" }) + "\n",
      )
    } catch {
      // never fail over a diagnostic
    }
  }
}, 50)
// unref: importing this module in a test or tool must not keep the process
// alive; the resident service loops forever on its own anyway.
serverHeartbeat.unref?.()
try {
  appendFileSync(
    diagPath(),
    JSON.stringify({ at: new Date().toISOString(), event: "boot-server", ms: 0, detail: "" }) + "\n",
  )
} catch {
  // never fail over a diagnostic
}

const surfaceLedger: Record<string, number> = {}

function recordPing(surface: string): void {
  surfaceLedger[surface] = Date.now()
  try {
    let current: Record<string, number> = {}
    try {
      current = JSON.parse(readFileSync(pingLedgerPath(), "utf8"))
    } catch {
      /* first write */
    }
    current[surface] = surfaceLedger[surface]
    mkdirSync(dataDir(), { recursive: true })
    writeFileSync(pingLedgerPath(), JSON.stringify(current))
  } catch {
    // best effort: the in-memory ledger still serves same-process readers
  }
}

type HandlerContext = {
  signal: AbortSignal
  location?: { directory?: string }
}

type AnyInput = { directory?: string }

export default Plugin.define({
  id: "prudentdev.git-control",
  async setup(ctx) {
    // Per-slot ownership: the supervisor tears a slot's registrations down when
    // the slot goes away, and a reload sets the NEW activation up BEFORE disposing
    // the old one. A "register once per process" guard therefore strands the
    // surviving slot with nothing (the observed "RPC is unavailable: git-control"
    // bug) — every activation must register its own contract. The double-load
    // trap is closed structurally at install/doctor time instead: bin/cli.mjs
    // registers the npm-name config entry (the supported route) and doctor
    // fails on a `plugins` entry pointing back into the auto-discovered folder.
    let registration: Awaited<ReturnType<typeof ctx.rpc.register>> | undefined

    // Precedence: explicit input.directory (desktop GUI, multi-project windows)
    // > the location the call was routed to > this plugin instance's location.
    const dir = (input: AnyInput | undefined, context: HandlerContext) =>
      input?.directory || context.location?.directory || ctx.location.directory

    const emitUpdated = async () => {
      try {
        await registration?.events.emit("updated", {})
      } catch {
        // plugin unloading; nothing to notify
      }
    }

    // The 2.6.7 RPC boundary rejects EVERY error body a handler raises: live
    // probes on a non-repo folder answered 400 SchemaError (GUI bridge) and
    // 500 rpc.internal (HTTP route) for both not_repo and failed bodies, no
    // matter which schema the errors map declared. So no handler throws or
    // returns an error body anymore: guard hands back a schema-valid empty
    // body per output shape instead, and status.isRepo stays the canonical
    // "no repository here" signal the clients already gate on.
    const noRepoOp = (message: string) => ({ ok: false, output: message })
    const guard = async <T>(
      input: AnyInput | undefined,
      context: HandlerContext,
      fn: () => Promise<T>,
      empty: (message: string) => T = noRepoOp as unknown as (message: string) => T,
    ): Promise<T> => {
      if (!(await g.isRepo(dir(input, context), context.signal))) {
        return empty(`${dir(input, context)} is not a git repository`)
      }
      return fn()
    }

    const mutate = async <T extends { ok: boolean }>(
      input: AnyInput | undefined,
      context: HandlerContext,
      fn: () => Promise<T>,
    ): Promise<T> =>
      guard(input, context, async () => {
        const result = await fn()
        await emitUpdated()
        return result
      })

    registration = await ctx.rpc.register(GitControl, {
      status: async (input, context) => {
        const c = context as HandlerContext
        const cwd = dir(input as AnyInput, c)
        if (!(await g.isRepo(cwd, c.signal))) {
          return {
            isRepo: false,
            branch: null,
            upstream: null,
            ahead: 0,
            behind: 0,
            remotes: [],
            files: [],
            filesTotal: 0,
            filesTruncated: false,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            merging: false,
          }
        }
        return g.readStatus(cwd, c.signal)
      },

      branches: async (input, context) => {
        const c = context as HandlerContext
        return guard(
          input as AnyInput,
          c,
          () => g.readBranches(dir(input as AnyInput, c), c.signal),
          () => ({ current: null, local: [], remote: [] }),
        )
      },

      // Not wrapped in guard() by design: this is the one method that works
      // outside a repository — it creates one.
      init: async (input, context) => {
        const c = context as HandlerContext
        const result = await g.initRepo(dir(input, context), c.signal)
        if (result.ok) await emitUpdated()
        return result
      },

      setRemote: async (input, context) => {
        const c = context as HandlerContext
        const url = ((input as { url?: string }).url ?? "").trim()
        if (!url) return { ok: false, output: "Paste the clone URL from your git hosting page first" }
        return mutate(input as AnyInput, c, () => g.setRemote(dir(input as AnyInput, c), url, c.signal))
      },

      fetch: async (input, context) => {
        const c = context as HandlerContext
        return mutate(input as AnyInput, c, () => g.fetchAll(dir(input as AnyInput, c), c.signal))
      },

      pull: async (input, context) => {
        const c = context as HandlerContext
        const { strategy } = input as { strategy: "ff" | "rebase" | "merge" }
        return mutate(input as AnyInput, c, () => g.pull(dir(input as AnyInput, c), strategy, c.signal))
      },

      push: async (input, context) => {
        const c = context as HandlerContext
        const setUpstream = (input as { setUpstream?: boolean }).setUpstream === true
        return mutate(input as AnyInput, c, () => g.push(dir(input as AnyInput, c), setUpstream, c.signal))
      },

      prLink: async (input, context) => {
        const c = context as HandlerContext
        return guard(input as AnyInput, c, () => g.prInfo(dir(input as AnyInput, c), c.signal))
      },

      stage: async (input, context) => {
        const c = context as HandlerContext
        const paths = (input as { paths?: string[] }).paths ?? []
        return mutate(input as AnyInput, c, () => g.stage(dir(input as AnyInput, c), paths, c.signal))
      },

      unstage: async (input, context) => {
        const c = context as HandlerContext
        const paths = (input as { paths?: string[] }).paths ?? []
        return mutate(input as AnyInput, c, () => g.unstage(dir(input as AnyInput, c), paths, c.signal))
      },

      commit: async (input, context) => {
        const c = context as HandlerContext
        const { message, stageAll } = input as { message: string; stageAll?: boolean }
        if (!message || !message.trim()) return { ok: false, output: "Commit message is empty", hash: null }
        return mutate(input as AnyInput, c, () => g.commit(dir(input as AnyInput, c), message, stageAll === true, c.signal))
      },

      checkout: async (input, context) => {
        const c = context as HandlerContext
        const { name, create, force } = input as { name: string; create?: boolean; force?: boolean }
        return mutate(input as AnyInput, c, () =>
          g.checkout(dir(input as AnyInput, c), name, create === true, force === true, c.signal),
        )
      },

      merge: async (input, context) => {
        const c = context as HandlerContext
        const branch = (input as { branch: string }).branch
        return mutate(input as AnyInput, c, () => g.merge(dir(input as AnyInput, c), branch, c.signal))
      },

      abort: async (input, context) => {
        const c = context as HandlerContext
        return mutate(input as AnyInput, c, () => g.abortMerge(dir(input as AnyInput, c), c.signal))
      },

      log: async (input, context) => {
        const c = context as HandlerContext
        // Clamp server-side: the GUI asks for 15, but the boundary must not
        // trust a caller (or a stale cached closure) into a huge history
        // payload inside a switch frame.
        const asked = Number((input as { limit?: number }).limit)
        const limit = Math.min(100, Math.max(1, Number.isFinite(asked) && asked > 0 ? Math.round(asked) : 20))
        return guard(
          input as AnyInput,
          c,
          () => g.readLog(dir(input as AnyInput, c), limit, c.signal),
          () => ({ commits: [] }),
        )
      },

      diff: async (input, context) => {
        const c = context as HandlerContext
        const path = (input as { path?: string }).path ?? ""
        const hash = typeof (input as { hash?: string }).hash === "string" ? (input as { hash: string }).hash.trim() : ""
        if (!path) return { ok: false, path: "", output: "diff requires a file path" }
        return guard(
          input as AnyInput,
          c,
          () => g.readDiff(dir(input as AnyInput, c), path, c.signal, hash || undefined),
          (message) => ({ ok: false, path: "", output: message }),
        )
      },

      show: async (input, context) => {
        const c = context as HandlerContext
        const hash = (input as { hash?: string }).hash ?? ""
        if (!hash) return { hash: "", subject: "show requires a commit hash", author: "", when: "", files: [] }
        return guard(
          input as AnyInput,
          c,
          () => g.readCommit(dir(input as AnyInput, c), hash, c.signal),
          (message) => ({ hash: "", subject: message, author: "", when: "", files: [] }),
        )
      },

      revertCommit: async (input, context) => {
        const c = context as HandlerContext
        const hash = (input as { hash?: string }).hash ?? ""
        if (!hash) return { ok: false, output: "revertCommit requires a commit hash" }
        return mutate(input as AnyInput, c, () => g.revertCommit(dir(input as AnyInput, c), hash, c.signal))
      },

      applyCommit: async (input, context) => {
        const c = context as HandlerContext
        const hash = (input as { hash?: string }).hash ?? ""
        if (!hash) return { ok: false, output: "applyCommit requires a commit hash" }
        return mutate(input as AnyInput, c, () => g.applyCommit(dir(input as AnyInput, c), hash, c.signal))
      },

      checkoutFile: async (input, context) => {
        const c = context as HandlerContext
        const { hash, path } = input as { hash?: string; path?: string }
        if (!hash || !path) return { ok: false, output: "checkoutFile requires a commit hash and a file path" }
        return mutate(input as AnyInput, c, () => g.checkoutFile(dir(input as AnyInput, c), hash!, path!, c.signal))
      },

      discard: async (input, context) => {
        const c = context as HandlerContext
        const path = (input as { path?: string }).path ?? ""
        if (!path) return { ok: false, output: "discard requires a file path" }
        return mutate(input as AnyInput, c, () => g.discardFile(dir(input as AnyInput, c), path, c.signal))
      },

      // Surface liveness beacon (see the ledger above). Fire-and-forget from the
      // GUI/TUI parts; never fails the caller.
      ping: async (input) => {
        const surface = (input as { surface?: string }).surface
        if (surface === "gui" || surface === "tui") recordPing(surface)
        return { ok: true }
      },

      // Flight recorder (see diagPath): never fails the caller - a diagnostic
      // that breaks the thing it diagnoses would be its own kind of bug.
      diag: async (input) => {
        const i = input as { event?: string; ms?: number; detail?: string }
        const event = String(i.event || "").slice(0, 40)
        if (!event) return { ok: false }
        try {
          appendFileSync(
            diagPath(),
            JSON.stringify({
              at: new Date().toISOString(),
              event,
              ms: Math.round(i.ms || 0),
              detail: String(i.detail || "").slice(0, 200),
            }) + "\n",
          )
        } catch {
          // never fail the caller over a diagnostic
        }
        return { ok: true }
      },

      // Batched twin of diag: one appendFileSync for the whole batch, same
      // sanitisation per line, same never-fail contract. Capped at 500 lines
      // per call so a stuck GUI client cannot turn one RPC into a huge write
      // inside the host's draw cycle.
      diagBatch: async (input) => {
        const i = input as { lines?: { event?: string; ms?: number; detail?: string }[] }
        const lines = Array.isArray(i.lines) ? i.lines.slice(0, 500) : []
        const buf: string[] = []
        for (const l of lines) {
          const event = String((l && l.event) || "").slice(0, 40)
          if (!event) continue
          buf.push(
            JSON.stringify({
              at: new Date().toISOString(),
              event,
              ms: Math.round(Number(l.ms) || 0),
              detail: String((l && l.detail) || "").slice(0, 200),
            }),
          )
        }
        if (!buf.length) return { ok: false }
        try {
          appendFileSync(diagPath(), buf.join("\n") + "\n")
        } catch {
          // never fail the caller over a diagnostic
        }
        return { ok: true }
      },

      repoSearch: async (input, context) => {
        const c = context as HandlerContext
        const i = input as { root?: string; resume?: boolean }
        const root = (i.root || "").trim() || dir(input as AnyInput, c)
        return searchRepos(root, { resume: i.resume === true })
      },

      // Selecting a repository does two things: the panel roots itself there
      // (the GUI keeps that state), and — when the routed session id is supplied
      // — the choice becomes an instruction entry on that session, which is how
      // the selected repository reaches the model's context. Both steps are
      // independent: a host without the instructions API still gets the panel.
      repoSelect: async (input, context) => {
        const c = context as HandlerContext
        const i = input as { path?: string; sessionID?: string }
        const target = (i.path ?? "").trim()
        if (!target || !looksLikeRepo(target)) {
          return { ok: false, path: target, branch: null, message: `${target || "(empty path)"} is not a git repository` }
        }
        let branch: string | null = null
        try {
          branch = (await g.readStatus(target, c.signal)).branch
        } catch {
          // the branch label is cosmetic; the selection stands without it
        }
        if (i.sessionID) {
          try {
            await ctx.session.instructions.entry.put({
              sessionID: i.sessionID,
              key: CONTEXT_KEY,
              value: { path: target, branch, selectedAt: Date.now() },
            })
          } catch {
            // host without the (experimental) instructions API: panel-only selection
          }
        }
        return { ok: true, path: target, branch, message: null }
      },

      repoClear: async (input, context) => {
        const i = input as { sessionID?: string }
        if (i.sessionID) {
          try {
            await ctx.session.instructions.entry.remove({ sessionID: i.sessionID, key: CONTEXT_KEY })
          } catch {
            // best effort, like the put above
          }
        }
        return { ok: true }
      },

      repoSelected: async (input, context) => {
        const i = input as { sessionID?: string }
        if (!i.sessionID) return { ok: false, path: null, branch: null }
        try {
          const entries = await ctx.session.instructions.entry.list({ sessionID: i.sessionID })
          const hit = entries.find((e) => e.key === CONTEXT_KEY)
          const value = hit?.value as { path?: string; branch?: string | null } | undefined
          if (hit && typeof value?.path === "string") {
            return { ok: true, path: value.path, branch: value.branch ?? null }
          }
        } catch {
          // host without the instructions API: nothing to adopt
        }
        return { ok: false, path: null, branch: null }
      },

      openFolder: async (input, context) => {
        const c = context as HandlerContext
        const target = dir(input as AnyInput, c)
        try {
          if (!statSync(target).isDirectory()) return { ok: false }
        } catch {
          return { ok: false }
        }
        try {
          const [cmd, args] =
            process.platform === "win32"
              ? (["explorer.exe", [target]] as const)
              : process.platform === "darwin"
                ? (["open", [target]] as const)
                : (["xdg-open", [target]] as const)
          const child = spawn(cmd, [...args], { detached: true, stdio: "ignore" })
          child.unref()
          return { ok: true }
        } catch {
          return { ok: false }
        }
      },

      openTerminal: async (input, context) => {
        const c = context as HandlerContext
        const target = dir(input as AnyInput, c)
        try {
          if (!statSync(target).isDirectory()) return { ok: false }
        } catch {
          return { ok: false }
        }
        // Same validation as openFolder: only an EXISTING directory, and the
        // terminal opens AT it (spawn cwd). Windows chain is Serge's priority
        // order (2026-12-23): pwsh, then powershell, then cmd; the first
        // executable that exists on this machine wins.
        const launches = terminalLaunches(process.platform, target, resolveExecutable)
        const result = await launchFirst(launches, target)
        return { ok: result.ok }
      },
    })

    console.log(`[git-control] Git control panel ready in ${ctx.location.directory}`)

    return () => {
      // Every activation owns its heartbeat: watcher reloads re-import this
      // module, and without clearing here each stale activation's 50ms timer
      // lives on forever (19 duplicates were recording one 565ms block 19
      // times at once).
      clearInterval(serverHeartbeat)
      void registration?.dispose()
    }
  },
})