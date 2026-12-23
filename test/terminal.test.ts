// "Open a terminal here" policy tests (src/terminal.ts).
//
// Serge's 2026-12-23 spec: on Windows the priority is pwsh, then powershell,
// then cmd, and the terminal opens AT the panel's root folder. There is no
// single cross-platform command for this, so the chains and the
// first-existing-wins launcher are pinned here. Plain script style, same as
// the other tests in this suite.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import {
  appleScriptQuote,
  launchFirst,
  resolveExecutable,
  shQuote,
  terminalLaunches,
  type SpawnLike,
} from "../src/terminal.ts";

// ---------- quoting ----------
assert.equal(shQuote("plain"), "'plain'");
assert.equal(shQuote("sp ace"), "'sp ace'");
// the only injection-proof POSIX quote: close the string, escaped literal
// quote, reopen ('a'\''b' is the classic form shQuote produces)
assert.equal(shQuote("a'b"), "'a'\\''b'");
assert.equal(appleScriptQuote('C:\\a"b'), 'C:\\\\a\\"b');

// ---------- Windows chain: pwsh > powershell > cmd (Serge, 2026-12-23) ----------
// Each shell is handed off by a hidden `cmd /c start`: a console app spawned
// with stdio "ignore" gets EOF on its stdin and dies within milliseconds
// (probed 2026-12-23), and `start` is what gives it a fresh console with
// working stdin and its own window.
{
  const launches = terminalLaunches("win32", "D:\\repo", (exe) => `C:\\bin\\${exe}.exe`);
  assert.deepEqual(
    launches,
    [
      { file: "C:\\bin\\cmd.exe", args: ["/c", "start", "", "C:\\bin\\pwsh.exe"], windowsHide: true },
      { file: "C:\\bin\\cmd.exe", args: ["/c", "start", "", "C:\\bin\\powershell.exe"], windowsHide: true },
      { file: "C:\\bin\\cmd.exe", args: ["/c", "start", "", "C:\\bin\\cmd.exe"], windowsHide: true },
    ],
    "pwsh first, then powershell, then cmd, each handed off by the hidden wrapper",
  );
}
{
  const have = new Set(["pwsh", "cmd"]);
  const launches = terminalLaunches("win32", "D:\\repo", (exe) => (have.has(exe) ? `C:\\bin\\${exe}.exe` : null));
  assert.deepEqual(
    launches.map((l) => l.args[3]),
    ["C:\\bin\\pwsh.exe", "C:\\bin\\cmd.exe"],
    "a shell that is not installed drops out; the rest keep their order",
  );
}
{
  const launches = terminalLaunches("win32", "D:\\repo", () => null);
  assert.deepEqual(launches, [], "nothing installed -> empty chain, the launcher reports failure");
}

// ---------- macOS chain: Terminal.app first, AppleScript fallback ----------
{
  const launches = terminalLaunches("darwin", "/Users/serge/my repo", () => null);
  assert.deepEqual(launches, [
    { file: "open", args: ["-a", "Terminal", "/Users/serge/my repo"] },
    { file: "osascript", args: ["-e", 'tell application "Terminal" to do script "cd /Users/serge/my repo"'] },
  ]);
}

// ---------- Linux chain: no standard exists, probe the usual emulators ----------
{
  const launches = terminalLaunches("linux", "/tmp/x", (exe) => `/usr/bin/${exe}`);
  assert.deepEqual(
    launches,
    [
      { file: "/usr/bin/gnome-terminal", args: ["--", "sh", "-c", "cd '/tmp/x' && exec ${SHELL:-/bin/sh} -i"] },
      { file: "/usr/bin/konsole", args: ["--workdir", "/tmp/x"] },
      { file: "/usr/bin/kitty", args: ["--directory", "/tmp/x"] },
      { file: "/usr/bin/xterm", args: ["-e", "sh", "-c", "cd '/tmp/x' && exec ${SHELL:-/bin/sh} -i"] },
    ],
    "konsole/kitty get their directory flag; gnome-terminal/xterm get the cd wrapper",
  );
}
{
  // a single quote inside the directory survives the sh -c wrapper intact
  const launches = terminalLaunches("linux", "/home/o'brien/x", (exe) => (exe === "xterm" ? "/usr/bin/xterm" : null));
  assert.deepEqual(launches, [
    {
      file: "/usr/bin/xterm",
      args: ["-e", "sh", "-c", `cd '/home/o'\\''brien/x' && exec \${SHELL:-/bin/sh} -i`],
    },
  ]);
}

// ---------- resolveExecutable: PATHEXT-aware PATH scan, then known paths ----------
{
  const dir = mkdtempSync(join(tmpdir(), "gitc-terminal-"));
  // The bare-name scan (exact executable name, no extension) behaves the same
  // on every OS, so it is the cross-platform anchor of this block.
  writeFileSync(join(dir, "pwsh"), "");
  const origPath = process.env.PATH;
  const origPatheXT = process.env.PATHEXT;
  try {
    process.env.PATH = `${dir}${path.delimiter}${origPath ?? ""}`;
    process.env.PATHEXT = ".EXE;.CMD";
    assert.equal(
      resolveExecutable("pwsh"),
      join(dir, "pwsh"),
      "the PATH scan finds the planted executable by its bare name",
    );
    assert.equal(resolveExecutable("no-such-exe-ggc"), null, "an unknown executable resolves to null");
    if (process.platform === "win32") {
      // PATHEXT-appending with case-insensitive matching is Windows behaviour:
      // planting pwsh-ext.exe means the scan may return the PATHEXT casing
      // (pwsh-ext.EXE), which is the very same file spawn will run. A
      // case-sensitive filesystem (the CI ubuntu runner) never resolves
      // pwsh-ext -> pwsh-ext.EXE, so this half is pinned to Windows only.
      writeFileSync(join(dir, "pwsh-ext.exe"), "");
      assert.equal(
        resolveExecutable("pwsh-ext")?.toLowerCase(),
        join(dir, "pwsh-ext.exe").toLowerCase(),
        "on Windows the PATHEXT scan finds pwsh-ext.exe regardless of casing",
      );
    }
  } finally {
    process.env.PATH = origPath;
    if (origPatheXT === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = origPatheXT;
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- launchFirst: first candidate that actually spawns wins ----------
type FakeCall = {
  file: string;
  args: string[];
  options: Record<string, unknown>;
  unrefed: boolean;
  listeners: Record<string, () => void>;
};

function fakeSpawn(script: Array<"spawn" | "error" | "throw">) {
  const calls: FakeCall[] = [];
  const fn: SpawnLike = (file, args, options) => {
    const i = calls.length;
    calls.push({
      file,
      args,
      options: options as unknown as Record<string, unknown>,
      unrefed: false,
      listeners: {},
    });
    const outcome = script[i] ?? "error";
    if (outcome === "throw") throw new Error("spawn refused");
    const call = calls[i];
    return {
      on(event: "spawn" | "error", listener: () => void) {
        call.listeners[event] = listener;
        // fire after the launcher has registered both listeners
        queueMicrotask(() => call.listeners[outcome]?.());
      },
      unref() {
        call.unrefed = true;
      },
    };
  };
  return { fn, calls };
}

{
  // pwsh missing on this box -> powershell opens instead
  const { fn, calls } = fakeSpawn(["error", "spawn"]);
  const result = await launchFirst(
    [{ file: "pwsh.exe", args: [] }, { file: "powershell.exe", args: [], windowsHide: true }],
    "D:\\repo",
    fn,
  );
  assert.equal(result.ok, true);
  assert.equal(result.used, "powershell.exe");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].unrefed, false, "a failed candidate is never unref'd");
  assert.equal(calls[1].unrefed, true, "the winner is unref'd so the server never waits for it");
  assert.equal(calls[1].options.cwd, "D:\\repo", "the terminal opens AT the project root");
  assert.equal(calls[1].options.detached, true, "detached: its own console window (Node docs, options.detached)");
  assert.equal(calls[1].options.stdio, "ignore");
  assert.equal(calls[1].options.windowsHide, true, "the launch's windowsHide wins (the hidden hand-off wrapper)");
}
{
  // a synchronous throw (spawn refused) falls through like an async error
  const { fn, calls } = fakeSpawn(["throw", "spawn"]);
  const result = await launchFirst([{ file: "a", args: [] }, { file: "b", args: [] }], "/tmp", fn);
  assert.equal(result.ok, true);
  assert.equal(result.used, "b");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.windowsHide, false, "a direct terminal keeps its window: it IS the feature");
}
{
  // nothing spawns -> honest failure, every candidate tried
  const { fn, calls } = fakeSpawn(["error", "error"]);
  const result = await launchFirst([{ file: "a", args: [] }, { file: "b", args: [] }], "/tmp", fn);
  assert.equal(result.ok, false);
  assert.equal(result.used, null);
  assert.equal(calls.length, 2);
}
{
  // empty chain -> failure without spawning anything
  const { fn, calls } = fakeSpawn(["spawn"]);
  const result = await launchFirst([], "/tmp", fn);
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
}

console.log(
  "terminal test: OK — Windows chain is pwsh > powershell > cmd at the project root; macOS Terminal.app and the Linux emulator probes fall through honestly",
);