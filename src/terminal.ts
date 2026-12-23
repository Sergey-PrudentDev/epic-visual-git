// "Open a terminal here": per-OS fallback chains.
//
// Serge asked (2026-12-23) whether one system command opens a terminal at a
// folder across Apple, Windows and Linux. The honest answer is no: every OS
// has its own convention. So the panel asks the server, and the server walks
// an ordered chain and spawns the first executable that actually exists on
// this machine:
//
//   Windows: pwsh (PowerShell 7), then powershell (Windows PowerShell),
//            then cmd. Serge's priority order (2026-12-23). Each is a console
//            app: Node's options.detached gives it its OWN console window
//            (Node docs, child_process options.detached), and spawn-cwd
//            inheritance puts that window AT the panel's root folder.
//   macOS:   Terminal.app via `open -a Terminal <dir>`, with an AppleScript
//            `do script` fallback for a renamed or relocated Terminal.
//   Linux:   no standard exists, so the common emulators are probed in a
//            fixed order (gnome-terminal, konsole, kitty, xterm). konsole and
//            kitty take a directory flag; gnome-terminal and xterm get an
//            `sh -c 'cd <dir> && exec $SHELL -i'` wrapper.
//
// The policy is pure and injectable: chains are built from a resolver
// function, the launcher takes a spawn function, so every branch is
// unit-testable (test/terminal.test.ts) without opening a single terminal.

import { spawn as nodeSpawn } from "node:child_process"
import { statSync } from "node:fs"
import path from "node:path"

export type TerminalLaunch = {
  /** Executable to start; absolute once OS resolution produced one. */
  file: string
  args: string[]
  /**
   * Hide the child's own window. Only the Windows hand-off wrapper wants
   * this: the intermediate cmd.exe must stay invisible while `start` gives
   * the shell a fresh console window of its own.
   */
  windowsHide?: boolean
}

export type SpawnOptions = {
  cwd: string
  detached: boolean
  stdio: string
  windowsHide: boolean
}

export type ChildLike = {
  on(event: "spawn" | "error", listener: () => void): void
  unref(): void
}

export type SpawnLike = (file: string, args: string[], options: SpawnOptions) => ChildLike

/** POSIX single-quote: the only quoting that is fully injection-proof. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** Quote a folder for an AppleScript string literal. */
export function appleScriptQuote(s: string): string {
  return s.replace(/[\\"]/g, (m) => `\\${m}`)
}

/** The shell the cd-wrapper becomes after it arrives: the user's own shell. */
const SHELL_EXPANSION = "${SHELL:-/bin/sh}"

/** argv for emulators with no directory flag: cd into the folder, then become the shell. */
function cdWrapper(dir: string): string[] {
  return ["sh", "-c", `cd ${shQuote(dir)} && exec ${SHELL_EXPANSION} -i`]
}

// Serge's Windows priority (2026-12-23): pwsh, then powershell, then cmd.
const WINDOWS_SHELLS = ["pwsh", "powershell", "cmd"] as const
// Linux has no standard "open terminal here" command, so probe the usual
// emulators in a fixed order.
const LINUX_EMULATORS = ["gnome-terminal", "konsole", "kitty", "xterm"] as const

// Well-known install locations, consulted when the executable is not on PATH
// (PATH can be trimmed in service contexts; these are the MSI defaults).
const KNOWN_PATHS: Record<string, string[]> = {
  pwsh: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "C:\\Program Files\\PowerShell\\7\\preview\\pwsh.exe"],
  powershell: ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
  cmd: ["C:\\Windows\\System32\\cmd.exe"],
}

export type Resolver = (exe: string) => string | null

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** Resolve an executable: PATHEXT-aware PATH scan first, known paths second. */
export function resolveExecutable(exe: string): string | null {
  const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
  for (const root of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!root) continue
    const bare = path.join(root, exe)
    if (isFile(bare)) return bare
    for (const ext of exts) {
      const candidate = path.join(root, exe + ext)
      if (isFile(candidate)) return candidate
    }
  }
  for (const known of KNOWN_PATHS[exe] ?? []) {
    if (isFile(known)) return known
  }
  return null
}

/**
 * The ordered launch chain for one platform. Candidates whose executable does
 * not resolve are dropped; the first survivor is what gets spawned.
 */
export function terminalLaunches(platform: string, dir: string, resolve: Resolver): TerminalLaunch[] {
  const launches: TerminalLaunch[] = []
  if (platform === "win32") {
    // Serge's priority (2026-12-23): pwsh, then powershell, then cmd. Each
    // shell is handed off by `cmd /c start`, NOT spawned directly: a console
    // app spawned with stdio "ignore" gets EOF on its stdin and exits within
    // milliseconds (probed on 2026-12-23: the pwsh process was gone in 2.5s),
    // so the window Serge should see would flash and die. `start` instead
    // gives the target a FRESH console with working stdin and its own window;
    // spawn-cwd inheritance puts that console AT `dir` (START uses the parent
    // process's current directory). The wrapper cmd itself is hidden: it only
    // exists to hand off. The resolver has already proven each shell exists,
    // so no per-candidate ENOENT fallthrough is needed here.
    const cmdExe = resolve("cmd") ?? "cmd.exe"
    for (const exe of WINDOWS_SHELLS) {
      const resolved = resolve(exe)
      if (resolved) launches.push({ file: cmdExe, args: ["/c", "start", "", resolved], windowsHide: true })
    }
    return launches
  }
  if (platform === "darwin") {
    // Terminal.app is the system terminal; `open -a Terminal <dir>` opens a
    // new window AT the folder. osascript is the fallback for a renamed or
    // relocated Terminal. Both are OS binaries, so neither needs resolving.
    launches.push({ file: "open", args: ["-a", "Terminal", dir] })
    launches.push({
      file: "osascript",
      args: ["-e", `tell application "Terminal" to do script "cd ${appleScriptQuote(dir)}"`],
    })
    return launches
  }
  for (const exe of LINUX_EMULATORS) {
    const resolved = resolve(exe)
    if (!resolved) continue
    if (exe === "konsole") launches.push({ file: resolved, args: ["--workdir", dir] })
    else if (exe === "kitty") launches.push({ file: resolved, args: ["--directory", dir] })
    else if (exe === "gnome-terminal") launches.push({ file: resolved, args: ["--", ...cdWrapper(dir)] })
    else launches.push({ file: resolved, args: ["-e", ...cdWrapper(dir)] }) // xterm and friends
  }
  return launches
}

const nodeSpawnLike = nodeSpawn as unknown as SpawnLike

/**
 * Spawn the first candidate that actually launches. 'spawn' means the child
 * process exists (on Windows for a console app, that is the terminal window);
 * 'error' or a synchronous throw means this candidate is not usable here, and
 * the next one gets its turn.
 */
export async function launchFirst(
  launches: TerminalLaunch[],
  cwd: string,
  spawnFn: SpawnLike = nodeSpawnLike,
): Promise<{ ok: boolean; used: string | null }> {
  for (const launch of launches) {
    const spawned = await new Promise<boolean>((settle) => {
      let child: ChildLike
      try {
        child = spawnFn(launch.file, launch.args, {
          cwd,
          detached: true,
          stdio: "ignore",
          // Per launch: the Windows hand-off wrapper hides (its only job is
          // to hand off), while a direct terminal keeps its window, because
          // the window IS the feature (Node docs: detached:true -> own
          // console window).
          windowsHide: launch.windowsHide ?? false,
        })
      } catch {
        settle(false)
        return
      }
      child.on("spawn", () => {
        child.unref()
        settle(true)
      })
      child.on("error", () => settle(false))
    })
    if (spawned) return { ok: true, used: launch.file }
  }
  return { ok: false, used: null }
}