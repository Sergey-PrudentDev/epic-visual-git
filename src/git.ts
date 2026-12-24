import { spawn } from "node:child_process"
import type { BranchInfo, CommitOut, DiffOut, LogOut, OperateOut, ShowOut, StatusOut } from "./rpc.js"

export interface Run {
  code: number
  stdout: string
  stderr: string
}

/** Run git with args in cwd. No shell involved, so paths/paths with spaces are safe on Windows. */
export function git(cwd: string, args: string[], signal?: AbortSignal): Promise<Run> {
  return new Promise((resolve, reject) => {
    const proc = spawn("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    proc.stdout.on("data", (d) => (stdout += String(d)))
    proc.stderr.on("data", (d) => (stderr += String(d)))
    const abort = () => proc.kill()
    if (signal) {
      if (signal.aborted) return proc.kill()
      signal.addEventListener("abort", abort, { once: true })
    }
    proc.on("error", (error) => {
      if (signal) signal.removeEventListener("abort", abort)
      reject(error)
    })
    proc.on("close", (code) => {
      if (signal) signal.removeEventListener("abort", abort)
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

export async function isRepo(cwd: string, signal?: AbortSignal): Promise<boolean> {
  const run = await git(cwd, ["rev-parse", "--is-inside-work-tree"], signal)
  return run.code === 0 && run.stdout.trim() === "true"
}

const TRACK = /\[ahead (\d+)(?:, behind (\d+))?\]|\[behind (\d+)\]/

/** Porcelain XY codes that mean "unmerged / conflicted". */
function isUnmerged(file: { index: string; worktree: string }): boolean {
  return (
    file.index === "U" ||
    file.worktree === "U" ||
    (file.index === "A" && file.worktree === "A") ||
    (file.index === "D" && file.worktree === "D")
  )
}

/**
 * Server-side cap on the status file list. The GUI renders at most
 * FILE_ROW_CAP (80) rows and "Stage all" acts server-side on every path,
 * so a pathological repo (tens of thousands of untracked files) never needs
 * more than this crossing the RPC boundary in one response - an uncapped
 * list is one of the few payloads big enough to matter inside the host's
 * 250ms switch-frame budget. Counts and `merging` always cover EVERY file;
 * only the list itself is sliced, and `filesTotal`/`filesTruncated` tell
 * the truth about the slice.
 *
 * 2026-12-24: lowered 2000 -> 400. A WPR capture of the SliceExceeded kill
 * (anomalyco/rune#11944) showed the GUI's rebind of a capped-but-still-large
 * status list burning ~280ms of VM thread CPU in a single poll entry on a big
 * repo - the rebind burn scales with the sliced list, so 400 entries cut it
 * several-fold, well under the slice, while still leaving multiples of the
 * rows the GUI can display. The host-side bug remains the real cure; this
 * keeps our payload on the right side of its budget.
 */
export const STATUS_FILE_CAP = 400

export async function readStatus(cwd: string, signal?: AbortSignal): Promise<StatusOut> {
  const run = await git(cwd, ["status", "--porcelain=v1", "--branch", "--untracked-files=normal"], signal)
  if (run.code !== 0) throw new Error(run.stderr.trim() || "git status failed")

  let branch: string | null = null
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  const files: StatusOut["files"] = []

  for (const line of run.stdout.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith("## ")) {
      // An unborn branch reports "## No commits yet on master" — unwrap it so the
      // real branch name (master/main) shows right after `git init`.
      const header = line.slice(3).replace(/^No commits yet on /, "")
      const detached = header === "HEAD (no branch)" || header.startsWith("HEAD (detached") || header.startsWith("(no branch")
      if (!detached) {
        const dots = header.indexOf("...")
        branch = dots === -1 ? header.replace(/ .*/, "") : header.slice(0, dots)
        if (dots !== -1) upstream = header.slice(dots + 3).replace(/ .*/, "") || null
      }
      const track = TRACK.exec(header)
      if (track) {
        ahead = Number(track[1] ?? 0)
        behind = Number(track[2] ?? track[3] ?? 0)
      }
      continue
    }
    const index = line[0] ?? " "
    const worktree = line[1] ?? " "
    let path = line.slice(3)
    const arrow = path.indexOf(" -> ")
    if (arrow !== -1) path = path.slice(arrow + 4)
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
    files.push({ path, index: index === " " ? "" : index, worktree: worktree === " " ? "" : worktree })
  }

  const remotesRun = await git(cwd, ["remote", "-v"], signal)
  const remotes = new Map<string, string | null>()
  for (const line of remotesRun.stdout.split(/\r?\n/)) {
    const match = /^(.+?)\s+(\S+)\s+\(fetch\)$/.exec(line)
    if (match) remotes.set(match[1], match[2])
  }

  const refsActive = (
    await Promise.all(
      ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].map((ref) =>
        git(cwd, ["rev-parse", "-q", "--verify", ref], signal),
      ),
    )
  ).some((run) => run.code === 0)
  // cherry-pick -n conflicts leave no refs behind — unmerged files are the only trace.
  const merging = refsActive || files.some(isUnmerged)

  return {
    isRepo: true,
    branch,
    upstream,
    ahead,
    behind,
    remotes: [...remotes.entries()].map(([name, url]) => ({ name, url })),
    files: files.length > STATUS_FILE_CAP ? files.slice(0, STATUS_FILE_CAP) : files,
    filesTotal: files.length,
    filesTruncated: files.length > STATUS_FILE_CAP,
    staged: files.filter((f) => f.index !== "" && f.index !== "?").length,
    unstaged: files.filter((f) => f.worktree !== "" && f.worktree !== "?").length,
    untracked: files.filter((f) => f.index === "?" || f.worktree === "?").length,
    merging,
  }
}

function trackCounts(track: string): { ahead: number; behind: number } {
  const match = TRACK.exec(track)
  if (!match) return { ahead: 0, behind: 0 }
  return { ahead: Number(match[1] ?? 0), behind: Number(match[2] ?? match[3] ?? 0) }
}

export async function readBranches(cwd: string, signal?: AbortSignal): Promise<{ current: string | null; local: BranchInfo[]; remote: BranchInfo[] }> {
  const localRun = await git(
    cwd,
    ["for-each-ref", "refs/heads/", "--format=%(refname:short)%09%(HEAD)%09%(upstream:track)"],
    signal,
  )
  const local: BranchInfo[] = []
  let current: string | null = null
  for (const line of localRun.stdout.split(/\r?\n/)) {
    if (!line) continue
    const [name, head, track = ""] = line.split("\t")
    const { ahead, behind } = trackCounts(track)
    if (head === "*") current = name
    local.push({ name, current: head === "*", ahead, behind, remote: false })
  }

  const remoteRun = await git(cwd, ["for-each-ref", "refs/remotes/", "--format=%(refname:short)"], signal)
  const remote: BranchInfo[] = []
  for (const line of remoteRun.stdout.split(/\r?\n/)) {
    if (!line || line.endsWith("/HEAD")) continue
    remote.push({ name: line, current: false, ahead: 0, behind: 0, remote: true })
  }

  return { current, local, remote }
}

export async function readLog(cwd: string, limit: number, signal?: AbortSignal): Promise<LogOut> {
  const run = await git(
    cwd,
    ["log", `-n${Math.max(1, Math.min(100, limit))}`, "--date=relative", "--format=%h%x09%s%x09%an%x09%ad"],
    signal,
  )
  if (run.code !== 0) return { commits: [] }
  const commits = run.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash, subject, author, when] = line.split("\t")
      return { hash, subject, author: author ?? "", when: when ?? "" }
    })
  return { commits }
}

async function operate(cwd: string, args: string[], signal?: AbortSignal): Promise<OperateOut> {
  const run = await git(cwd, args, signal)
  const output = (run.stdout + "\n" + run.stderr).trim()
  return { ok: run.code === 0, output }
}

export async function fetchAll(cwd: string, signal?: AbortSignal): Promise<OperateOut> {
  return operate(cwd, ["fetch", "--all", "--prune", "--tags", "--progress"], signal)
}

export async function pull(cwd: string, strategy: "ff" | "rebase" | "merge", signal?: AbortSignal): Promise<OperateOut> {
  const flag = strategy === "ff" ? "--ff-only" : strategy === "rebase" ? "--rebase" : "--no-rebase"
  const args = strategy === "merge" ? ["pull", flag, "--no-edit"] : ["pull", flag]
  return operate(cwd, args, signal)
}

export async function push(cwd: string, setUpstream: boolean, signal?: AbortSignal): Promise<OperateOut> {
  const status = await readStatus(cwd, signal)
  if (!status.branch) return { ok: false, output: "Detached HEAD — checkout a branch before pushing." }
  const hasUpstream = (await git(cwd, ["rev-parse", "-q", "--verify", "@{upstream}"], signal)).code === 0
  const args = hasUpstream && !setUpstream ? ["push"] : ["push", "-u", "origin", status.branch]
  return operate(cwd, args, signal)
}

/** Create a repository in a folder that isn't one yet (git init). Non-destructive. */
export async function initRepo(cwd: string, signal?: AbortSignal): Promise<OperateOut> {
  if (await isRepo(cwd, signal)) return { ok: false, output: "already a git repository" }
  const run = await git(cwd, ["init", "-q"], signal)
  return {
    ok: run.code === 0,
    output:
      run.code === 0
        ? "repository initialised — files untouched, nothing leaves this machine until you add a remote and push"
        : (run.stdout + "\n" + run.stderr).trim(),
  }
}

/** Accepted origin URLs: scheme://…, scp-style ssh, or a local path (drive/UNC). */
const REMOTE_URL = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+:\S+|(?:[A-Za-z]:[\\/]|\\\\)\S+)/

/** Point the repository at a remote (git remote add / set-url origin) and fetch it once, non-interactively. */
export async function setRemote(cwd: string, url: string, signal?: AbortSignal): Promise<OperateOut> {
  const u = url.trim()
  if (!u || !REMOTE_URL.test(u)) return { ok: false, output: "that does not look like a repository URL — use the https or ssh clone URL from your git hosting page" }
  const existed = await git(cwd, ["remote", "get-url", "origin"], signal)
  const args = existed.code === 0 && existed.stdout.trim() ? ["remote", "set-url", "origin", u] : ["remote", "add", "origin", u]
  const run = await git(cwd, args, signal)
  if (run.code !== 0) return { ok: false, output: (run.stderr || run.stdout).trim() || "could not set the remote" }
  const fetch = await git(cwd, ["-c", "credential.interactive=false", "fetch", "--prune", "--tags", "origin"], signal)
  const fetched = fetch.code === 0
  const verb = existed.code === 0 && existed.stdout.trim() ? "updated to" : "added"
  return {
    ok: true,
    output: fetched
      ? `origin ${verb} ${u} — its branches were fetched`
      : `origin ${verb} ${u} — fetch did not complete (authentication?); press Fetch once you can sign in`,
  }
}

export interface PrLinkOut {
  ok: boolean
  output: string
  url: string | null
  title: string | null
}

/** Map any common remote form (https, https with user@, .git suffix, scp-style ssh, Azure ssh v3) to a web URL. */
function remoteWeb(remote: string): { host: string; path: string; web: string } | null {
  let url = remote.trim().replace(/\/+$/, "")
  if (url.endsWith(".git")) url = url.slice(0, -4)
  if (!/^https?:\/\//i.test(url)) {
    const scp = /^[A-Za-z0-9_.+-]+@([A-Za-z0-9.-]+):(\S+)$/.exec(url)
    if (scp) {
      const path = scp[2].replace(/^\/+/, "")
      return { host: scp[1], path, web: `https://${scp[1]}/${path}` }
    }
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null // plain local path or anything non-web
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
  const path = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "")
  return { host: parsed.hostname.replace(/^www\./, ""), path, web: `https://${parsed.hostname.replace(/^www\./, "")}/${path}` }
}

/** The repository's true default branch, remote-first: local remote-tracking
 *  refs go stale (a `master` deleted on the server lingers locally and would
 *  mis-preselect the pull-request target — field-reported), so ask the remote
 *  what its HEAD points at and fall back to local refs only when the remote
 *  cannot be reached at all. */
export async function remoteDefaultBranch(cwd: string, signal?: AbortSignal): Promise<string> {
  const sym = await git(cwd, ["ls-remote", "--symref", "origin", "HEAD"], signal)
  if (sym.code === 0) {
    const m = /ref:\s+refs\/heads\/(\S+)\s+HEAD\b/.exec(sym.stdout)
    if (m) return m[1]
  }
  const headRef = await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], signal)
  if (headRef.code === 0) {
    const b = headRef.stdout.trim().replace(/^origin\//, "")
    if (b) {
      const has = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`], signal)
      if (has.code === 0) return b
    }
  }
  for (const cand of ["main", "master"]) {
    const has = await git(cwd, ["ls-remote", "--heads", "origin", cand], signal)
    if (has.code === 0 && has.stdout.trim()) return cand
  }
  return "main"
}

/** Parse an Azure DevOps remote path — with or without the vs-ssh `v3/` prefix,
 *  with or without the `_git/` segment — into its org/project/repo parts. */
export function adoPrSegments(path: string): { org: string; project: string; repo: string } | null {
  const p = path.replace(/^\/+/, "").replace(/\/+$/, "")
  const stripped = p.startsWith("v3/") ? p.slice(3) : p
  const m = /^(.+?)\/([^/]+)\/(?:_git\/)?(.+)$/.exec(stripped)
  if (!m) return null
  return { org: m[1], project: m[2], repo: m[3] }
}

/** The create-pull-request URL for Azure DevOps. The page's own query
 *  vocabulary is sourceRef/targetRef — that is what its address bar
 *  canonicalizes to and what its dropdowns preselect from; the older
 *  sourceBranch/targetBranch names are sent too, with IDENTICAL values, so
 *  every ADO build that reads either pair preselects the same branches
 *  (sending only the legacy names left the page on its own defaults —
 *  field-reported as a stale release branch preselected). */
export function adoPrCreateUrl(
  seg: { org: string; project: string; repo: string },
  base: string,
  branch: string,
): string {
  const src = encodeURIComponent(`refs/heads/${branch}`)
  const tgt = encodeURIComponent(`refs/heads/${base}`)
  return (
    `https://dev.azure.com/${seg.org}/${seg.project}/_git/${seg.repo}/pullRequestCreate` +
    `?sourceRef=${src}&targetRef=${tgt}&sourceBranch=${src}&targetBranch=${tgt}`
  )
}

/** Build the hosting web UI's "create pull request" URL for the current branch, with the last commit subject as title. */
export async function prInfo(cwd: string, signal?: AbortSignal): Promise<PrLinkOut> {
  const remoteRun = await git(cwd, ["remote", "get-url", "origin"], signal)
  const remote = remoteRun.stdout.trim()
  if (remoteRun.code !== 0 || !remote)
    return { ok: false, output: "no remote repository configured — paste a clone URL in the panel to add one", url: null, title: null }
  const branch = (await git(cwd, ["branch", "--show-current"], signal)).stdout.trim()
  if (!branch) return { ok: false, output: "you are on a detached HEAD — switch to a branch to open a pull request", url: null, title: null }

  const base = await remoteDefaultBranch(cwd, signal)

  const title = (await git(cwd, ["log", "-1", "--format=%s"], signal)).stdout.trim() || `Update ${branch}`
  const web = remoteWeb(remote)
  if (!web) return { ok: false, output: "origin points to a local path — there is no web page to open", url: null, title }

  const b = encodeURIComponent(branch)
  const t = encodeURIComponent(title)
  const clipboardHint = "the branch is preselected there, and your last commit message is on the clipboard — paste it as the title"

  if (web.host === "github.com") {
    return {
      ok: true,
      output: "opened the GitHub compare page — title pre-filled from your last commit",
      url: `${web.web}/compare/${base}...${branch}?expand=1&title=${t}`,
      title,
    }
  }
  if (web.host === "dev.azure.com" || (web.host === "vs-ssh.visualstudio.com" && web.path.startsWith("v3/")) || web.host === "ssh.dev.azure.com") {
    const seg = adoPrSegments(web.path)
    if (seg) {
      return {
        ok: true,
        output: `opened the Azure DevOps pull-request page — ${clipboardHint}`,
        url: adoPrCreateUrl(seg, base, branch),
        title,
      }
    }
  }
  if (web.host === "gitlab.com" || web.host.includes("gitlab")) {
    return {
      ok: true,
      output: "opened the GitLab merge-request page — title pre-filled from your last commit",
      url: `${web.web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${b}&merge_request%5Btarget_branch%5D=${encodeURIComponent(base)}&merge_request%5Btitle%5D=${t}`,
      title,
    }
  }
  if (web.host === "bitbucket.org") {
    return {
      ok: true,
      output: `opened the Bitbucket pull-request page — ${clipboardHint}`,
      url: `${web.web}/pull-request/new?source=${b}&dest=${encodeURIComponent(base)}`,
      title,
    }
  }
  return {
    ok: true,
    output: `opened the repository home for ${web.host} — start the pull request from its web UI; ${clipboardHint}`,
    url: web.web,
    title,
  }
}

export async function stage(cwd: string, paths: string[], signal?: AbortSignal): Promise<OperateOut> {

  if (paths.length === 0) return operate(cwd, ["add", "-A"], signal)
  return operate(cwd, ["add", "--", ...paths], signal)
}

export async function unstage(cwd: string, paths: string[], signal?: AbortSignal): Promise<OperateOut> {
  if (paths.length === 0) return operate(cwd, ["restore", "--staged", "."], signal)
  return operate(cwd, ["restore", "--staged", "--", ...paths], signal)
}

export async function commit(cwd: string, message: string, stageAll: boolean, signal?: AbortSignal): Promise<CommitOut> {
  if (stageAll) {
    const added = await git(cwd, ["add", "-A"], signal)
    if (added.code !== 0) return { ok: false, output: added.stderr.trim(), hash: null }
  }
  const run = await git(cwd, ["commit", "-m", message], signal)
  const output = (run.stdout + "\n" + run.stderr).trim()
  if (run.code !== 0) return { ok: false, output, hash: null }
  const hash = (await git(cwd, ["rev-parse", "--short", "HEAD"], signal)).stdout.trim()
  return { ok: true, output, hash: hash || null }
}

export async function checkout(
  cwd: string,
  name: string,
  create: boolean,
  force: boolean,
  signal?: AbortSignal,
): Promise<OperateOut> {
  if (create) {
    const args = ["switch", "-c", name]
    if (force) args.push("--discard-changes")
    const run = await git(cwd, args, signal)
    return { ok: run.code === 0, output: (run.stdout + "\n" + run.stderr).trim() }
  }

  // Never pass a remote-tracking name (origin/x) straight to switch: that detaches HEAD.
  const slash = name.indexOf("/")
  const stripped = slash !== -1 ? name.slice(slash + 1) : name
  const hasLocal = async (branch: string) =>
    (await git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], signal)).code === 0

  const attempts: string[][] = []
  if (await hasLocal(name)) {
    attempts.push(["switch", name])
  } else if (slash !== -1 && (await hasLocal(stripped))) {
    attempts.push(["switch", stripped]) // caller asked for "origin/x", local "x" already exists
  } else {
    // Remote-only branch: create a local branch tracking a matching remote ref.
    const remoteRun = await git(cwd, ["for-each-ref", "refs/remotes/", "--format=%(refname:short)"], signal)
    const refs = remoteRun.stdout.split(/\r?\n/).filter((ref) => ref && !ref.endsWith("/HEAD"))
    // "origin/x" given explicitly: track that exact ref, branch name drops the remote segment.
    const byExact = slash !== -1 ? refs.find((ref) => ref === name) : undefined
    // "x" or "feature/x" given: any remote ref ending with that branch path tracks it.
    const bySuffix = refs.find((ref) => ref.endsWith("/" + name))
    if (byExact) attempts.push(["switch", "-c", stripped, "--track", byExact])
    else if (bySuffix) attempts.push(["switch", "-c", name, "--track", bySuffix])
    else attempts.push(["switch", name]) // unknown ref: let git's own DWIM / error message answer
  }

  for (let i = 0; i < attempts.length; i++) {
    const args = force ? [...attempts[i], "--discard-changes"] : attempts[i]
    const run = await git(cwd, args, signal)
    const isLast = i === attempts.length - 1
    if (run.code === 0 || isLast || force) {
      return { ok: run.code === 0, output: (run.stdout + "\n" + run.stderr).trim() }
    }
  }
  return { ok: false, output: "git switch failed" }
}

/**
 * Unified diff for one file vs HEAD (covers staged and unstaged changes).
 * Untracked files have no HEAD entry, so diff them against the null device
 * to render every line as added.
 */
export async function readDiff(cwd: string, path: string, signal?: AbortSignal, hash?: string): Promise<DiffOut> {
  if (hash) {
    const parent = await git(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^`], signal)
    const from = parent.code === 0 ? parent.stdout.trim() : EMPTY_TREE
    const to = (await git(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`], signal)).stdout.trim()
    if (!to) throw new Error(`unknown commit: ${hash}`)
    const run = await git(cwd, ["diff", "-U3", "--end-of-options", from, to, "--", path], signal)
    let output = run.stdout.trim()
    if (run.code !== 0 || !output)
      output = (run.stderr || "").trim() || (await commitDiff(cwd, path, hash, signal))
    if (output.length > 400_000) output = output.slice(0, 400_000) + "\n… diff truncated …"
    return { ok: run.code === 0, path, output }
  }
  const st = await git(cwd, ["status", "--porcelain=v1", "--untracked-files=normal", "--", path], signal)
  const untracked = st.stdout.slice(0, 2) === "??"
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null"
  const args = untracked
    ? ["diff", "--no-index", "--", nullDevice, path]
    : ["diff", "-U3", "--end-of-options", "HEAD", "--", path]
  const run = await git(cwd, args, signal)
  // --no-index exits 1 when files differ, which is success for our purposes.
  const ok = run.code === 0 || run.code === 1
  let output = (run.stdout || run.stderr).trim()
  const budget = 400_000
  if (output.length > budget) output = output.slice(0, budget) + "\n… diff truncated …"
  return { ok, path, output }
}

export async function merge(cwd: string, branch: string, signal?: AbortSignal): Promise<OperateOut> {
  const run = await git(cwd, ["merge", "--no-edit", branch], signal)
  return { ok: run.code === 0, output: (run.stdout + "\n" + run.stderr).trim() }
}

/**
 * Cancel an in-progress merge and restore the working tree to its pre-merge
 * state. Refuses when no merge is running so the caller gets a clear message.
 */
/**
 * Cancel an in-progress merge, cherry-pick or revert and restore the working
 * tree to its pre-operation state. Refuses when nothing is running.
 */
export async function abortMerge(cwd: string, signal?: AbortSignal): Promise<OperateOut> {
  for (const [ref, command] of [
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
  ] as const) {
    const active = (await git(cwd, ["rev-parse", "-q", "--verify", ref], signal)).code === 0
    if (!active) continue
    const run = await git(cwd, [command, "--abort"], signal)
    return { ok: run.code === 0, output: (run.stdout + "\n" + run.stderr).trim() || `${command} aborted` }
  }
  // No sequencer ref: the only possible operation is a conflicted `cherry-pick -n`
  // (apply), which leaves unmerged files as its sole trace. Undo by resetting the
  // index back to HEAD and restoring the conflicted files from it.
  const st = await git(cwd, ["status", "--porcelain=v1", "--untracked-files=no"], signal)
  const conflicted: string[] = []
  for (const line of st.stdout.split(/\r?\n/)) {
    if (!line) continue
    const file = { index: line[0] === " " ? "" : line[0], worktree: line[1] === " " ? "" : line[1] }
    if (!isUnmerged(file)) continue
    let path = line.slice(3)
    const arrow = path.indexOf(" -> ")
    if (arrow !== -1) path = path.slice(arrow + 4)
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
    conflicted.push(path)
  }
  if (conflicted.length === 0) return { ok: false, output: "no merge in progress — nothing to abort" }
  await git(cwd, ["reset", "-q"], signal)
  const restore = await git(cwd, ["restore", "--", ...conflicted], signal)
  return {
    ok: restore.code === 0,
    output: restore.code === 0 ? "conflicts discarded — working tree restored" : (restore.stdout + "\n" + restore.stderr).trim(),
  }
}

// ---------------------------------------------------------------------------
// Commit details & revert
// ---------------------------------------------------------------------------

const HEX = /^[0-9a-fA-F]{4,40}$/

/** Git's canonical empty-tree hash — diff base for root commits. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

/**
 * Combined diff of a file brought in by a merge commit (git show --cc).
 * `git diff <first-parent> <merge>` is empty for such files, so fall back here.
 */
async function commitDiff(cwd: string, path: string, hash: string, signal?: AbortSignal): Promise<string> {
  const full = (await git(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`], signal)).stdout.trim()
  if (!full) return ""
  const run = await git(cwd, ["show", "--format=", "--cc", "-U3", "--end-of-options", full, "--", path], signal)
  return run.stdout.trim()
}

/**
 * Files touched by a commit with added/removed line counts.
 * Merge commits diff against their first parent (what the merge brought in).
 * Binary files report additions = -1 (git gives no line counts).
 */
export async function readCommit(cwd: string, hash: string, signal?: AbortSignal): Promise<ShowOut> {
  const verify = await git(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`], signal)
  if (verify.code !== 0) throw new Error(`unknown commit: ${hash}`)
  const full = verify.stdout.trim()

  const header = await git(cwd, ["show", "--no-patch", `--format=%an%x1f%aI%x1f%s`, full], signal)
  const [author = "", when = "", ...subjectParts] = header.stdout.trimEnd().split("\x1f")
  const subject = subjectParts.join("\x1f")

  const parents = await git(cwd, ["rev-list", "--parents", "-n", "1", full], signal)
  const isMerge = parents.stdout.trim().split(/\s+/).length > 2
  const range = isMerge ? [`${full}^1`, full] : []

  const numstat = await git(
    cwd,
    isMerge ? ["diff", "--numstat", "--no-color", ...range] : ["show", "--numstat", "--format=", "--no-color", full],
    signal,
  )
  const namestat = await git(
    cwd,
    isMerge ? ["diff", "--name-status", "--no-color", ...range] : ["show", "--name-status", "--format=", "--no-color", full],
    signal,
  )

  const stats = numstat.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [adds, dels, ...rest] = line.split("\t")
      const binary = adds === "-" || dels === "-"
      return {
        path: rest.join("\t"), // rename display like old => new stays intact
        additions: binary ? -1 : Number(adds) || 0,
        deletions: binary ? -1 : Number(dels) || 0,
      }
    })

  const statuses = namestat.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => (line[0] ?? "?").toUpperCase())

  const files = stats.map((stat, i) => ({ ...stat, status: statuses[i] ?? "M" }))
  return { hash: full, subject, author, when, files }
}

/**
 * Undo a whole commit by creating a new commit that reverses it
 * (git revert — history is never rewritten). Requires a clean working tree.
 */
export async function revertCommit(cwd: string, hash: string, signal?: AbortSignal): Promise<OperateOut> {
  if (!HEX.test(hash)) return { ok: false, output: "invalid commit hash" }
  const dirty = await git(cwd, ["status", "--porcelain=v1", "--untracked-files=no"], signal)
  if (dirty.stdout.trim())
    return { ok: false, output: "working tree has uncommitted changes — commit or stash them before reverting" }
  const verify = await git(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`], signal)
  if (verify.code !== 0) return { ok: false, output: `unknown commit: ${hash}` }
  const full = verify.stdout.trim()
  const parents = await git(cwd, ["rev-list", "--parents", "-n", "1", full], signal)
  const args =
    parents.stdout.trim().split(/\s+/).length > 2
      ? ["revert", "--no-edit", "-m", "1", full] // merge commit: revert the merge itself
      : ["revert", "--no-edit", full]
  return operate(cwd, args, signal)
}

/**
 * Apply one commit's changes onto the *current* branch without committing
 * anything (git cherry-pick -n): the result shows up as pending changes in
 * the working tree, ready to diff, adjust, or commit yourself. Merge commits
 * apply the changes the merge itself brought in (-m 1).
 */
export async function applyCommit(cwd: string, hash: string, signal?: AbortSignal): Promise<OperateOut> {
  if (!HEX.test(hash)) return { ok: false, output: "invalid commit hash" }
  const dirty = await git(cwd, ["status", "--porcelain=v1", "--untracked-files=no"], signal)
  if (dirty.stdout.trim())
    return { ok: false, output: "working tree has uncommitted changes — commit or stash them before applying" }
  const verify = await git(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`], signal)
  if (verify.code !== 0) return { ok: false, output: `unknown commit: ${hash}` }
  const full = verify.stdout.trim()
  const parents = await git(cwd, ["rev-list", "--parents", "-n", "1", full], signal)
  const args =
    parents.stdout.trim().split(/\s+/).length > 2
      ? ["cherry-pick", "-n", "-m", "1", full]
      : ["cherry-pick", "-n", full]
  const result = await operate(cwd, args, signal)
  if (!result.ok && /CONFLICT/.test(result.output))
    result.output += "\nFix the conflicted files and commit, or press Abort to discard the whole apply."
  return result
}

/**
 * Checkout one file from a given commit into the working tree as a pending
 * change (git restore --source=<commit>) — nothing is committed, so the diff
 * shows up in the Changes list. Refuses while the file has uncommitted
 * changes, so nothing you were working on can be silently overwritten.
 */
export async function checkoutFile(cwd: string, hash: string, path: string, signal?: AbortSignal): Promise<OperateOut> {
  if (!HEX.test(hash)) return { ok: false, output: "invalid commit hash" }
  const dirty = await git(cwd, ["status", "--porcelain=v1", "--", path], signal)
  if (dirty.stdout.trim())
    return { ok: false, output: `${path} has uncommitted changes — commit or stash them first` }
  const verify = await git(cwd, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`], signal)
  if (verify.code !== 0) return { ok: false, output: `unknown commit: ${hash}` }
  const full = verify.stdout.trim()
  const exists = await git(cwd, ["cat-file", "-e", `${full}:${path}`], signal)
  if (exists.code !== 0) return { ok: false, output: `${path} does not exist in commit ${full.slice(0, 8)}` }
  return operate(cwd, ["restore", `--source=${full}`, "--", path], signal)
}

/**
 * Discards one tracked file's uncommitted changes (index and worktree) by
 * restoring it from HEAD — `git checkout HEAD -- path`. This is the per-file
 * undo for panel operations like checkoutFile: a history checkout lands as a
 * pending change, and this puts the file back exactly as HEAD has it. The GUI
 * only offers it for files that exist in HEAD, so untracked paths are never
 * touched here (deleting a new file is a different intent).
 */
export async function discardFile(cwd: string, path: string, signal?: AbortSignal): Promise<OperateOut> {
  if (!path) return { ok: false, output: "discard requires a file path" }
  return operate(cwd, ["checkout", "HEAD", "--", path], signal)
}
