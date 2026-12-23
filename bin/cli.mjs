#!/usr/bin/env node
// epic-visual-git — installer and health checker.
//
// Zero runtime dependencies (plain node, ESM) so both commands work via npx even
// when nothing is installed yet, and even on OpenCode Desktop machines that ship
// the CLI outside PATH.
//
//   epic-visual-git install [--home <config-dir>]   one-command setup
//   epic-visual-git doctor  [--home <config-dir>]   prove it is LIVE, not just installed
//
// Supported route (0.4.x): the package is installed into npm global and the
// npm-name form is registered under `plugins` in the global opencode.json(c) —
// the same shape `opencode plugin add` writes, and the route that activates the
// Desktop GUI. The old auto-discovery folder route is legacy: it loads the
// server/TUI parts but the GUI is NOT guaranteed, and a folder copy plus a
// config entry would double-load (doctor fails on that combination).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PKG = "epic-visual-git";
const MATCH = /epic-visual-git|opencode-git-control/i;
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REQUIRED_DEPS = ["@opencode/plugin", "solid-js", "@opentui/core", "@opentui/solid"];
// on Windows npm is a .cmd batch file; spawnSync needs the resolved name
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const GUI_BUNDLE = ["dist", "gui-experimental.cjs"];

const argv = process.argv.slice(2);
const command = argv[0];

function argValue(name) {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(name + "="));
  return eq ? eq.slice(name.length + 1) : undefined;
}

const opts = { home: argValue("--home") };

function isWin() {
  return process.platform === "win32";
}

function configDir() {
  if (opts.home) return path.resolve(opts.home);
  if (isWin()) return path.join(os.homedir(), ".config", "opencode");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
}

function dataDir() {
  // --home isolates everything (config, data, log) so clean-machine dry runs
  // never read the real server log
  if (opts.home) return path.join(path.resolve(opts.home), ".local", "share", "opencode");
  if (isWin()) return path.join(os.homedir(), ".local", "share", "opencode");
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode");
}

function logPath() {
  return path.join(dataDir(), "log", "opencode.log");
}

function pingLedgerPath() {
  return path.join(dataDir(), "git-control-pings.json");
}

function readConfigFile(dir) {
  for (const f of ["opencode.json", "opencode.jsonc"]) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) return { file: p, raw: fs.readFileSync(p, "utf8") };
  }
  return null;
}

function packageVersionAt(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
  } catch {
    return "?";
  }
}

// ------------------------------------------------------------- JSONC tools ----
// Tolerant reader: returns the plugins array entries, or null when absent.
// Works on JSONC too (comments outside strings are skipped by the string scan).
function parsePlugins(raw) {
  const m = /"plugins"\s*:\s*\[/.exec(raw);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let close = -1;
  for (let i = open; i < raw.length; i++) {
    const ch = raw[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return null;
  const body = raw.slice(open + 1, close);
  const entries = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let x;
  while ((x = re.exec(body))) {
    try {
      entries.push(JSON.parse(`"${x[1]}"`));
    } catch {
      entries.push(x[1]);
    }
  }
  return entries;
}

// Next index at/after i that is neither whitespace nor a // or /* */ comment.
function skipWsComments(raw, i) {
  for (;;) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i);
      i = nl < 0 ? raw.length : nl + 1;
      continue;
    }
    if (raw[i] === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      i = end < 0 ? raw.length : end + 2;
      continue;
    }
    return i;
  }
}

// Insert a new top-level key into a JSONC object WITHOUT stranding comments:
// the insertion lands directly after the last complete top-level value, so a
// comment that trailed the previous pair stays attached to it (it does not
// drift after the inserted block). Returns the new text, or null when the
// document has no top-level object.
export function insertTopLevelKey(raw, key, valueJson) {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  // Walk the top-level object once. Record `lastValueEnd` = offset just after
  // the last COMPLETE top-level value (a string value not followed by ':',
  // a scalar token, or a nested {..}/[..] that closed back to depth 1). Keys
  // are never recorded: a top-level string whose next significant character
  // is ':' is a key, not a value.
  let depth = 0;
  let inStr = false;
  let esc = false;
  let lastValueEnd = -1;
  let pairCount = 0;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') {
        inStr = false;
        if (depth === 1) {
          // closing a top-level string: key if next significant char is ':',
          // otherwise a value (record its end)
          const nxt = skipWsComments(raw, i + 1);
          if (raw[nxt] !== ":") {
            lastValueEnd = i + 1;
            pairCount += 1;
          }
        }
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 1) {
        lastValueEnd = i + 1;
        pairCount += 1;
      }
      continue;
    }
    if (depth === 1 && (ch === "-" || (ch >= "0" && ch <= "9") || ch === "t" || ch === "f" || ch === "n")) {
      // scalar value token (number / true / false / null)
      let j = i;
      while (j < raw.length && /[A-Za-z0-9_.+-]/.test(raw[j])) j++;
      i = j - 1;
      lastValueEnd = j;
      pairCount += 1;
      continue;
    }
  }
  const pair = `"${key}": ${valueJson}`;
  if (pairCount === 0) {
    // empty object: the new pair is the first (and only) entry
    return raw.slice(0, start + 1) + pair + raw.slice(start + 1);
  }
  // Anchor AFTER any whitespace/comment trailing the last value, so a comment
  // that annotated the previous pair stays attached to it instead of drifting
  // after the inserted block.
  const next = skipWsComments(raw, lastValueEnd);
  if (raw[next] === ",") {
    // trailing comma already present: append after it, no extra comma
    return raw.slice(0, next + 1) + "\n  " + pair + raw.slice(next + 1);
  }
  return raw.slice(0, next) + "," + "\n  " + pair + raw.slice(next);
}

// Surgical replacement of the plugins array body only (comments elsewhere kept).
function writePluginsBody(raw, entries) {
  const m = /"plugins"\s*:\s*\[/.exec(raw);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let close = -1;
  for (let i = open; i < raw.length; i++) {
    const ch = raw[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return null;
  const inner = entries.map((e) => JSON.stringify(e)).join(", ");
  return raw.slice(0, open + 1) + (inner ? " " + inner + " " : "") + raw.slice(close);
}

// LCS line diff for printing what a config write changed.
export function lineDiff(a, b) {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push("- " + a[i++]);
    else out.push("+ " + b[j++]);
  }
  while (i < n) out.push("- " + a[i++]);
  while (j < m) out.push("+ " + b[j++]);
  return out;
}

// Never rewrite a user config without a timestamped backup and a printed diff.
function backupAndWrite(file, next, label) {
  const before = fs.readFileSync(file, "utf8");
  if (before === next) {
    console.log(`  config     : ${label} (no change)`);
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const bak = `${file}.bak-${stamp}`;
  fs.writeFileSync(bak, before);
  fs.writeFileSync(file, next);
  console.log(`  config     : ${label}`);
  console.log(`  backup     : ${path.basename(bak)}`);
  const d = lineDiff(before.split(/\r?\n/), next.split(/\r?\n/));
  for (const line of d.slice(0, 30)) console.log(`    ${line}`);
  if (d.length > 30) console.log(`    … ${d.length - 30} more diff lines`);
}

// Where does a `plugins` entry resolve to (folder path), or null?
function entryPath(cdir, entry) {
  if (entry.startsWith(".")) return path.resolve(cdir, entry);
  try {
    return path.dirname(createRequire(path.join(cdir, "doctor-probe.cjs")).resolve(entry));
  } catch {
    return null;
  }
}

function discoveredFolderCopy(cdir) {
  for (const name of [PKG, "opencode-git-control"]) {
    const p = path.join(cdir, "plugins", name);
    if (fs.existsSync(path.join(p, "package.json"))) return p;
  }
  return null;
}

// ---------------------------------------------------------------- install ----
function globalRoot() {
  try {
    const g = spawnSync(`${NPM} root -g`, { encoding: "utf8", timeout: 30000, shell: true });
    if (!g.error && g.status === 0) return g.stdout.trim();
  } catch {
    /* ignore */
  }
  return null;
}

function ensureGlobalPackage() {
  const root = globalRoot();
  const want = packageVersionAt(SRC_ROOT);
  if (root) {
    const installed = packageVersionAt(path.join(root, PKG));
    if (!process.env.EPIC_GIT_TARBALL && installed !== "?" && installed === want) {
      console.log(`  npm global : ${PKG}@${installed} already present at ${root}`);
      return true;
    }
  }
  const spec = process.env.EPIC_GIT_TARBALL ? JSON.stringify(process.env.EPIC_GIT_TARBALL) : PKG;
  console.log(`  npm global : installing ${spec} …`);
  const r = spawnSync(`${NPM} install -g ${spec} --no-audit --no-fund --loglevel=error`, {
    stdio: "inherit",
    shell: true,
  });
  if (r.status !== 0) {
    console.error("  FAILED     : npm install -g of the package");
    process.exit(1);
  }
  const root2 = globalRoot();
  const installed = root2 ? packageVersionAt(path.join(root2, PKG)) : "?";
  if (installed === "?") {
    console.error("  FAILED     : package not resolvable under npm global root after install");
    process.exit(1);
  }
  console.log(`  npm global : ${PKG}@${installed}`);
  return true;
}

function cmdInstall() {
  const cdir = configDir();
  console.log("epic-visual-git install");
  console.log(`  config dir : ${cdir}`);
  console.log("  route      : npm global package + `plugins` config entry (the route that activates the Desktop GUI)");

  ensureGlobalPackage();

  // The supported registration: npm-name entry under `plugins`. Trap entries
  // (pointing back into an auto-discovered folder) are removed in the same
  // write; unrelated entries are never touched.
  const discovered = discoveredFolderCopy(cdir);
  let cfg = readConfigFile(cdir);
  if (!cfg) {
    const file = path.join(cdir, "opencode.json");
    fs.mkdirSync(cdir, { recursive: true });
    fs.writeFileSync(file, `{\n  "plugins": [${JSON.stringify(PKG)}]\n}\n`);
    console.log(`  config     : created ${path.basename(file)} with the plugins entry`);
  } else {
    let raw = cfg.raw;
    const entries = parsePlugins(raw) || [];
    const notes = [];
    // strip trap entries: a plugins entry resolving into the auto-discovered
    // folder would load the plugin twice
    const kept = [];
    for (const e of entries) {
      if (MATCH.test(e) && discovered) {
        const p = entryPath(cdir, e);
        if (p) {
          let real = p;
          try {
            real = fs.realpathSync(p);
          } catch {
            /* keep */
          }
          if (real === path.resolve(discovered) || p === path.resolve(discovered)) {
            notes.push(`removed trap entry "${e}" (points into the auto-discovered folder)`);
            continue;
          }
        }
      }
      kept.push(e);
    }
    if (!kept.some((e) => e === PKG)) {
      kept.push(PKG);
      notes.push(`added "${PKG}" to plugins`);
    }
    if (notes.length === 0) {
      console.log(`  config     : plugins entry "${PKG}" already registered — nothing to do`);
    } else {
      const hasArray = parsePlugins(raw) !== null;
      const next = hasArray
        ? writePluginsBody(raw, kept)
        : insertTopLevelKey(raw, "plugins", `[${kept.map((e) => JSON.stringify(e)).join(", ")}]`);
      if (next === null) {
        console.error("  config     : could not edit the config safely — add the entry manually: \"plugins\": [\"epic-visual-git\"]");
        process.exit(1);
      }
      backupAndWrite(cfg.file, next, notes.join("; "));
    }
  }

  // Legacy folder copy: warn loudly, never delete silently (it may be a dev repo).
  if (discovered) {
    console.log("");
    console.log(`  NOTE: a copy of this package also sits in the auto-discovered folder:`);
    console.log(`        ${discovered}`);
    console.log("        The folder route is TUI-only (GUI not guaranteed) and, together with the");
    console.log("        config entry above, would DOUBLE-LOAD the plugin. doctor will fail on");
    console.log("        this combination. If that folder is not your development checkout,");
    console.log("        remove it, e.g.:");
    if (isWin()) console.log(`          Remove-Item -Recurse -Force "${discovered}"`);
    else console.log(`          rm -rf "${discovered}"`);
  }

  console.log("");
  console.log("Installed. Now load it:");
  console.log("  1. Quit OpenCode Desktop COMPLETELY (tray / menu bar → Quit, not just the window)");
  console.log("     and relaunch it. The server is a child process of the app — reloading the");
  console.log("     model or a session does NOT reload plugins, and a service that was already");
  console.log("     running when you installed may never pick the plugin up at all.");
  console.log("  2. Verify with:  npx epic-visual-git doctor");
  const cli = resolveCli();
  if (cli) {
    console.log(`     or probe the live contract directly:`);
    console.log(`       "${cli.exe}" api post /api/rpc/git-control/status --data {}`);
    console.log(`       (a rpc.invalid_input answer means the contract IS registered)`);
  }
}

// ------------------------------------------------------------ doctor bits ----
// Resolve the OpenCode CLI ourselves: `opencode` is frequently NOT on PATH.
// 2.6+ (Rune) hosts keep it under their data home with the version embedded
// in the directory name (no sidecar version file):
//   Windows  %APPDATA%\rune-opencode.stable\cli\2.6.7-x64-<hash>\opencode-cli.exe
//   macOS    ~/Library/Application Support/rune-opencode.stable/cli/…
//   Linux    $XDG_CONFIG_HOME/rune-opencode.stable/cli/…
// 2.5-era Desktops ship it next to the app with an opencode-cli.version
// file; that route stays as the fallback.
function runeCliCandidates() {
  const homes = [];
  if (isWin()) {
    if (process.env.APPDATA) homes.push(path.join(process.env.APPDATA, "rune-opencode.stable"));
  } else if (process.platform === "darwin") {
    homes.push(path.join(os.homedir(), "Library", "Application Support", "rune-opencode.stable"));
  } else {
    homes.push(
      path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "rune-opencode.stable"),
    );
  }
  const out = [];
  for (const home of homes) {
    let dirs;
    try {
      dirs = fs.readdirSync(path.join(home, "cli"));
    } catch {
      continue;
    }
    for (const d of dirs) {
      const exe = path.join(home, "cli", d, isWin() ? "opencode-cli.exe" : "opencode-cli");
      if (!fs.existsSync(exe)) continue;
      const m = /^(\d+\.\d+\.\d+)/.exec(d);
      out.push({ exe, version: m ? m[1] : "?" });
    }
  }
  out.sort((a, b) => (a.version < b.version ? 1 : a.version > b.version ? -1 : 0));
  return out;
}

function resolveCli() {
  try {
    const r = spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 20000 });
    if (!r.error && r.status === 0 && r.stdout.trim()) return { exe: "opencode", version: r.stdout.trim().replace(/^v/, "") };
  } catch {
    /* keep looking */
  }
  for (const c of runeCliCandidates()) return c;
  const versionFiles = [
    path.join(process.env.LOCALAPPDATA || "", "Programs", "ai.opencode.desktop", "resources", "opencode-cli.version"),
    "C:\\Program Files\\ai.opencode.desktop\\resources\\opencode-cli.version",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "opencode-desktop", "resources", "opencode-cli.version"),
    "/Applications/OpenCode Desktop.app/Contents/Resources/opencode-cli.version",
    "/Applications/OpenCode.app/Contents/Resources/opencode-cli.version",
    "/usr/share/opencode-desktop/resources/opencode-cli.version",
    "/usr/local/share/opencode-desktop/resources/opencode-cli.version",
  ];
  for (const vf of versionFiles) {
    try {
      const v = fs.readFileSync(vf, "utf8").trim();
      if (!/^\d+\.\d+\.\d+/.test(v)) continue;
      const exe = vf.replace(/\.version$/, isWin() ? ".exe" : "");
      if (fs.existsSync(exe)) return { exe, version: v };
      return { exe: null, version: v, versionFile: vf };
    } catch {
      /* keep looking */
    }
  }
  return null;
}

// Classify the answer of `cli api post /api/rpc/git-control/status --data {}`.
// The CLI's body encoding quirk means a registered contract answers with an
// input-validation error (rpc.invalid_input) rather than clean JSON — that
// class flip (vs unavailable / connection errors) is the liveness signal.
export function classifyProbe(text) {
  const t = (text || "").trim();
  if (!t) return "no-service";
  if (/rpc\.invalid_input|rpc\.ok|"isRepo"|"ok"\s*:/.test(t)) return "registered";
  if (/ECONNREFUSED|ECONNRESET|connect(?:ion)? .*(refused|failed|error)|cannot connect|unable to connect|server .*not.*running|no server|service .*not.*running/i.test(t))
    return "no-service";
  if (/unavailable|not[_ -]found|404|method not found|no such|unknown (rpc|method|route)/i.test(t)) return "missing";
  return "unknown";
}

// The ping ledger SURVIVES server restarts, so a raw timestamp only proves
// that SOME session saw the surface: a 4-day-old "registered" ping from a dead
// Desktop session must not read as live (the same drift argument as the log
// lines). A ping newer than the current service start is valid — the current
// run recorded it; when the service start is unknown, fall back to a TTL.
export const PING_TTL_MS = 48 * 60 * 60 * 1000;
export function classifyPing(pingTs, serviceStart, now = Date.now()) {
  if (!pingTs) return "none";
  if (serviceStart) return pingTs >= serviceStart ? "fresh" : "stale";
  return now - pingTs <= PING_TTL_MS ? "fresh" : "stale";
}

function rpcProbe() {
  const cli = resolveCli();
  if (!cli || !cli.exe) return { status: "no-cli", cli };
  const r = spawnSync(cli.exe, ["api", "post", "/api/rpc/git-control/status", "--data", "{}"], {
    encoding: "utf8",
    timeout: 30000,
  });
  const text = `${r.stdout || ""}\n${r.stderr || ""}`;
  const status = classifyProbe(text);
  return { status, cli, text: text.trim().slice(0, 200) };
}

// Running background service: port + PID + process start time (Windows).
function windowsServiceInfo() {
  if (!isWin()) return null;
  const ps =
    "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -match 'opencode') { [pscustomobject]@{ pid=$p.Id; name=$p.ProcessName; port=$_.LocalPort; started=$p.StartTime.ToString('s') } } } | ConvertTo-Json -Compress";
  try {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 45000 });
    if (r.error || r.status !== 0 || !r.stdout.trim()) return null;
    let rows = JSON.parse(r.stdout);
    if (!Array.isArray(rows)) rows = [rows];
    const srv = rows.find((x) => /opencode-cli/i.test(x.name)) || rows.find((x) => x.port);
    if (!srv) return null;
    return { pid: srv.pid, name: srv.name, port: srv.port, startedAt: Date.parse(srv.started) };
  } catch {
    return null;
  }
}

function desktopDetected() {
  if (isWin()) {
    try {
      const r = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-Process -Name OpenCode,opencode-desktop -ErrorAction SilentlyContinue | Measure-Object).Count"], {
        encoding: "utf8",
        timeout: 30000,
      });
      return !r.error && r.status === 0 && parseInt(r.stdout.trim(), 10) > 0;
    } catch {
      return false;
    }
  }
  try {
    const r = spawnSync("pgrep", ["-f", "OpenCode Desktop"], { encoding: "utf8", timeout: 10000 });
    if (!r.error && r.status === 0) return true;
    const r2 = spawnSync("pgrep", ["-f", "opencode-desktop"], { encoding: "utf8", timeout: 10000 });
    return !r2.error && r2.status === 0;
  } catch {
    return false;
  }
}

function readPingLedger() {
  try {
    return JSON.parse(fs.readFileSync(pingLedgerPath(), "utf8"));
  } catch {
    return {};
  }
}

// Scans log text for "loading plugin" lines about this plugin and returns the
// parse timestamps. OpenCode QUOTES the id for path ids but logs it UNQUOTED
// for package-name routes (id=epic-visual-git) — the old quoted-only regex
// matched nothing on the supported npm-config route, leaving lastStamp null
// and making the age check fail a perfectly healthy install. Accept both.
// Exported pure function so tests can pin both log formats without a server.
export function parseLoadLines(text) {
  const stamps = [];
  const re = /timestamp=(\d{4}-\d{2}-\d{2}T[\d:.]+Z)[^\n]*?msg="loading plugin"[^\n]*?id=(?:"([^"]*)"|(\S+))/g;
  let m;
  while ((m = re.exec(text))) {
    const id = m[2] !== undefined ? m[2] : m[3];
    if (!MATCH.test(id)) continue;
    const t = Date.parse(m[1]);
    if (!Number.isNaN(t)) stamps.push(t);
  }
  return stamps;
}

// The server re-logs "loading plugin" on every watcher reload inside the same
// run id, so a raw line count over the log tail is meaningless; grouping the
// lines into bursts (consecutive lines <=50ms apart) reports the latest
// startup/reload size. Burst size alone implies nothing about health: Desktop
// activates one surface at a time (a multi-line burst is normal there) and
// every activation owns its own RPC contract. Failed loads ARE decisive —
// a rejected setup never registers the contract, so they are counted and
// reported with their cause. All load stamps are returned so the age check can
// ask "did anything reload AFTER the plugin landed?".
function serverLoadReport() {
  const lp = logPath();
  if (!fs.existsSync(lp)) return { status: "no-log", path: lp, stamps: [] };
  const st = fs.statSync(lp);
  const start = Math.max(0, st.size - 1024 * 1024);
  const fd = fs.openSync(lp, "r");
  const buf = Buffer.alloc(st.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  const text = buf.toString("utf8");
  const stamps = parseLoadLines(text);
  const bursts = [];
  for (const s of stamps) {
    const last = bursts[bursts.length - 1];
    if (last && s - last[last.length - 1] <= 50) last.push(s);
    else bursts.push([s]);
  }
  const latest = bursts[bursts.length - 1] || [];
  const since = latest.length ? latest[0] - 500 : 0;
  let failedLoads = 0;
  let lastFailure = "";
  const failRe = /timestamp=(\d{4}-\d{2}-\d{2}T[\d:.]+Z)[^\n]*?message="failed to load plugin"[^\n]*?plugin\.id=(\S+)[^\n]*?cause="([^"]*)"/g;
  let fm;
  while ((fm = failRe.exec(text))) {
    if (!/prudentdev\.git-control/.test(fm[2])) continue;
    const t = Date.parse(fm[1]);
    if (!Number.isNaN(t) && t < since) continue;
    failedLoads += 1;
    lastFailure = fm[3];
  }
  return {
    status: "ok",
    path: lp,
    latestCount: latest.length,
    bursts: bursts.length,
    failedLoads,
    lastFailure,
    stamps,
    lastStamp: stamps.length ? stamps[stamps.length - 1] : null,
  };
}

// First timestamp of the newest `run=` id in the log tail = current service
// run start (cross-platform fallback when process enumeration is unavailable).
function logRunStart() {
  const lp = logPath();
  if (!fs.existsSync(lp)) return null;
  const st = fs.statSync(lp);
  const start = Math.max(0, st.size - 1024 * 1024);
  const fd = fs.openSync(lp, "r");
  const buf = Buffer.alloc(st.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  const text = buf.toString("utf8");
  const runs = [...text.matchAll(/run=([0-9a-f]{6,})/g)];
  if (!runs.length) return null;
  const id = runs[runs.length - 1][1];
  const first = new RegExp(`timestamp=([\\d:.\\-T]+Z)[^\\n]*run=${id}`).exec(text);
  return first ? Date.parse(first[1]) : null;
}

function findCopies(cdir) {
  const copies = [];
  const seen = new Set();
  const push = (p, route) => {
    if (!p || !fs.existsSync(path.join(p, "package.json"))) return;
    let real;
    try {
      real = fs.realpathSync(p);
    } catch {
      real = p;
    }
    if (seen.has(real)) return;
    seen.add(real);
    copies.push({ path: p, route });
  };
  // auto-discovery route (legacy, TUI-only)
  const disc = discoveredFolderCopy(cdir);
  if (disc) push(disc, "auto-discovery (legacy, TUI-only)");
  // config-entry route (supported)
  const cfg = readConfigFile(cdir);
  if (cfg) {
    for (const e of parsePlugins(cfg.raw) || []) {
      if (!MATCH.test(e)) continue;
      push(entryPath(cdir, e), `config entry "${e}"`);
    }
  }
  // npm global route
  const g = globalRoot();
  if (g) push(path.join(g, PKG), "npm global");
  return copies;
}

function pluginMtimeAt(primary) {
  let max = 0;
  for (const f of [
    "package.json",
    "bin/cli.mjs",
    "src/index.ts",
    "src/tui.tsx",
    "src/gui.tsx",
    "gui/plugin.toml",
    "gui/init.js",
    "dist/gui-experimental.cjs",
  ]) {
    try {
      max = Math.max(max, fs.statSync(path.join(primary.path, f)).mtimeMs);
    } catch {
      /* optional file */
    }
  }
  return max;
}

function fmtTs(ts) {
  return ts ? new Date(ts).toISOString().replace("T", " ").slice(0, 19) + "Z" : "never";
}

function cmdDoctor() {
  const cdir = configDir();
  const fails = [];
  const warns = [];
  console.log("epic-visual-git doctor");
  console.log(`  cli        : ${packageVersionAt(SRC_ROOT)} at ${SRC_ROOT}`);
  console.log(`  config dir : ${cdir}`);

  const copies = findCopies(cdir);
  if (copies.length === 0) {
    fails.push(
      "package not found in the plugins folder, in any config entry, or in npm global — " +
        "run `npx epic-visual-git install` (or `opencode plugin add epic-visual-git`)",
    );
  }
  // Supported route = config entry. A folder copy alongside it double-loads.
  // The npm-name form does not resolve through createRequire() from the config
  // dir (global packages are not in its resolution path), so the entry route
  // is detected structurally: any matching non-trap entry counts.
  const disc = copies.find((c) => c.route.startsWith("auto-discovery"));
  const cfgForDl = readConfigFile(cdir);
  const cfgEntries = cfgForDl ? (parsePlugins(cfgForDl.raw) || []).filter((e) => MATCH.test(e)) : [];
  const trapEntries = [];
  const configEntries = [];
  for (const e of cfgEntries) {
    const p = entryPath(cdir, e);
    if (disc && p) {
      let real = p;
      try {
        real = fs.realpathSync(p);
      } catch {
        /* keep */
      }
      if (path.resolve(disc.path) === p || path.resolve(disc.path) === real) {
        trapEntries.push(e);
        continue;
      }
    }
    configEntries.push(e);
  }
  if (trapEntries.length > 0) {
    fails.push(
      `plugins config entr${trapEntries.length > 1 ? "ies" : "y"} ${trapEntries.map((e) => `"${e}"`).join(", ")} ` +
        `point into the auto-discovered plugins folder — the plugin would activate twice; remove the entry ` +
        `(re-run npx epic-visual-git install, which strips it) and restart OpenCode`,
    );
  }
  if (disc && configEntries.length > 0) {
    fails.push(
      `double load: the package is BOTH in the auto-discovered folder (${disc.path}) AND registered via a ` +
        `plugins config entry (${configEntries.map((e) => `"${e}"`).join(", ")}) — the folder route is ` +
        `TUI-only and the combination loads the plugin twice; remove the folder copy (or move a dev ` +
        `checkout out of ${path.join(cdir, "plugins")})`,
    );
  } else if (disc && configEntries.length === 0 && trapEntries.length === 0) {
    warns.push(
      `route is the auto-discovered folder (${disc.path}): Desktop 2.6+ discovers the gui/plugin.toml ` +
        `manifest from it, but the supported end-user route is the npm config entry — ` +
        `npx epic-visual-git install (a folder copy plus a config entry would double-load)`,
    );
  }

  const primary = copies[0];
  if (primary) {
    console.log(`  package    : ${packageVersionAt(primary.path)} at ${primary.path}   [route: ${primary.route}]`);
    const depLines = [];
    for (const d of REQUIRED_DEPS) {
      const depPkg = path.join(primary.path, "node_modules", ...d.split("/"), "package.json");
      try {
        const vp = JSON.parse(fs.readFileSync(depPkg, "utf8")).version;
        depLines.push(`${d} ${vp}`);
      } catch {
        fails.push(`dependency not installed in the copy: ${d}`);
      }
    }
    if (depLines.length) console.log(`  deps       : ${depLines.join("  ·  ")}`);
    // 0.6+ GUI is the Psychoscript manifest (gui/plugin.toml + gui/init.js);
    // the old Solid .cjs bundle is a 2.5-era leftover, informational only.
    const manifest = path.join(primary.path, "gui", "plugin.toml");
    const windowEntry = path.join(primary.path, "gui", "init.js");
    const bundle = path.join(primary.path, ...GUI_BUNDLE);
    if (fs.existsSync(manifest)) {
      const hasEntry = fs.existsSync(windowEntry);
      console.log(`  gui        : gui/plugin.toml manifest${hasEntry ? " + gui/init.js window half" : ""}`);
      if (!hasEntry) fails.push("gui/plugin.toml present but gui/init.js missing — the window half would not load");
    } else if (fs.existsSync(bundle)) {
      const bytes = fs.statSync(bundle).size;
      console.log(`  gui bundle : legacy ${GUI_BUNDLE.join("/")} present (${bytes.toLocaleString("en-US")} bytes) — 2.5-era only`);
      warns.push(
        "package carries no gui/plugin.toml manifest: Desktop 2.6+ will not show the Git panel " +
          "(only 2.5.x loads the legacy bundle) — use a 0.6+ package on 2.6+ hosts",
      );
    } else {
      fails.push("no GUI at all: gui/plugin.toml manifest missing and legacy dist/gui-experimental.cjs missing");
    }
    // SDK vs OpenCode runtime version
    const oc = resolveCli();
    let sdkVersion = "?";
    try {
      sdkVersion = JSON.parse(
        fs.readFileSync(path.join(primary.path, "node_modules", "@opencode", "plugin", "package.json"), "utf8"),
      ).version;
    } catch {
      /* already failed above */
    }
    if (oc && oc.version) {
      console.log(`  opencode   : ${oc.version} via ${oc.exe || oc.versionFile}`);
      const sdkMM = sdkVersion.split(".").slice(0, 2).join(".");
      const ocMM = oc.version.split(".").slice(0, 2).join(".");
      if (sdkMM === ocMM) {
        console.log(`  sdk match  : @opencode/plugin ${sdkVersion} == OpenCode ${oc.version}`);
      } else {
        warns.push(
          `SDK / OpenCode version mismatch: @opencode/plugin ${sdkVersion} vs OpenCode ${oc.version} — ` +
            `reinstall the plugin against your OpenCode version if the panel misbehaves`,
        );
      }
    } else {
      console.log("  opencode   : not detected (no CLI on PATH, no Desktop version file)");
      warns.push("OpenCode CLI not detectable here; sdk match and liveness probe skipped");
    }
  }

  // ---- liveness: is the plugin LIVE in a running service? ----
  const probe = rpcProbe();
  const svc = windowsServiceInfo();
  const ledger = readPingLedger();
  const desktop = desktopDetected();
  const loads = serverLoadReport();

  console.log("");
  console.log("  --- liveness (live service, not filesystem state) ---");
  if (svc) {
    console.log(`  service    : pid ${svc.pid} (${svc.name}) on 127.0.0.1:${svc.port}, started ${fmtTs(svc.startedAt)}`);
  }
  if (probe.status === "no-cli") {
    console.log("  live probe : no OpenCode CLI found to probe with");
    fails.push("no running OpenCode service detectable (no CLI, no listening service) — start/restart OpenCode, then re-run doctor");
  } else if (probe.status === "registered") {
    console.log(`  live probe : git-control contract REGISTERED on the live server (probe via ${probe.cli.exe})`);
  } else if (probe.status === "missing") {
    console.log(`  live probe : git-control contract MISSING from the live server (${probe.text})`);
    fails.push(
      "the running server does NOT expose the git-control RPC contract — the plugin is installed but not loaded; " +
        "fully quit OpenCode Desktop and relaunch it (reloading the model reloads nothing), then re-run doctor",
    );
  } else if (probe.status === "no-service") {
    console.log("  live probe : server not reachable");
    fails.push("no running OpenCode service — start/restart OpenCode Desktop, then re-run doctor");
  } else {
    console.log(`  live probe : unclassified answer (${probe.text})`);
    warns.push("could not classify the live probe answer; treating registration as unverified");
  }

  // Three different questions, reported separately: server contract, TUI
  // surface, GUI surface. A log line never answers any of them, and a ping
  // only counts for the CURRENT service run (classifyPing): the ledger
  // survives restarts, so a stale ping from a dead session must not read as
  // live — same drift argument as the log lines.
  const serviceStart = svc?.startedAt || logRunStart();
  const guiPing = classifyPing(ledger.gui, serviceStart);
  const tuiPing = classifyPing(ledger.tui, serviceStart);
  const staleNote = (ts) =>
    `STALE — last ping ${fmtTs(ts)} belongs to an earlier service run (or is older than ${PING_TTL_MS / 3600000}h): ` +
    `the current host session has NOT pinged, treat /git as absent until it does`;
  console.log(`  gui surface: ${guiPing === "fresh" ? `registered in Desktop (pinged ${fmtTs(ledger.gui)})` : guiPing === "stale" ? staleNote(ledger.gui) : "never registered (no GUI panel / /git in a live Desktop)"}`);
  console.log(`  tui surface: ${tuiPing === "fresh" ? `registered (pinged ${fmtTs(ledger.tui)})` : tuiPing === "stale" ? staleNote(ledger.tui) : "not seen in a TUI since last server start"}`);
  if (probe.status === "registered") {
    if (desktop && guiPing !== "fresh") {
      fails.push(
        `Desktop is running but the GUI part has not pinged in the current service run` +
          (guiPing === "stale" ? ` (last ping ${fmtTs(ledger.gui)} is stale)` : " (no ping at all)") +
          `: /git is absent from the command palette — fully quit OpenCode Desktop and relaunch it, then re-run doctor`,
      );
    } else if (guiPing !== "fresh" && tuiPing !== "fresh") {
      warns.push("no host surface has pinged the server in the current service run; /git cannot be registered in any host until Desktop or a TUI session loads the plugin");
    }
  }

  // Age check: a service that started before the plugin landed can only have
  // the plugin if the watcher reloaded AFTER the install. No reload since then
  // = it never loaded it (the "service predates the install" failure mode).
  // BUT a successful live probe (contract REGISTERED) is direct proof of load
  // and OVERRIDES log parsing: log line formats drift (the server logs the id
  // unquoted for package-name routes), the live RPC answer does not drift.
  if (primary) {
    const pluginMtime = pluginMtimeAt(primary);
    const probeProvesLoad = probe.status === "registered";
    const reloadedSince = loads.lastStamp !== null && pluginMtime > 0 && loads.lastStamp >= pluginMtime;
    if (serviceStart && pluginMtime && serviceStart < pluginMtime && !reloadedSince) {
      if (probeProvesLoad) {
        console.log("  service age: service predates the plugin files, but the live probe shows the contract");
        console.log("               REGISTERED — probe beats log parsing; the watcher reloaded it (a missed log");
        console.log("               line format can no longer fail a healthy install)");
      } else {
        fails.push(
          `the running service (started ${fmtTs(serviceStart)}) predates the installed plugin files ` +
            `(${fmtTs(pluginMtime)}) and nothing reloaded since — it cannot have loaded the plugin; ` +
            `fully quit OpenCode Desktop and relaunch it, then re-run doctor`,
        );
      }
    } else if (serviceStart && pluginMtime && serviceStart >= pluginMtime) {
      console.log(`  service age: started after the plugin landed — startup load applies`);
    }
  }

  if (loads.status === "no-log") {
    console.log(`  server log : none at ${loads.path} — consistent with no service running`);
  } else {
    console.log(`  server log : ${loads.bursts} startup/reload bursts in tail (informational only — bursts prove nothing about health)`);
    if ((loads.failedLoads ?? 0) > 0) {
      fails.push(
        `${loads.failedLoads} failed plugin load(s) in/after the latest burst — last cause: ${loads.lastFailure}; ` +
          `the RPC contract never registered, fix the cause and fully restart OpenCode`,
      );
    }
  }

  console.log("");
  for (const w of warns) console.log(`  ⚠ WARNING: ${w}`);
  for (const f of fails) console.log(`  ✗ FAIL: ${f}`);
  if (warns.length) {
    console.log("");
    console.log("  ⚠" + "⚠".repeat(39));
    console.log("  ⚠  WARNINGS ABOVE — read them before trusting the install");
    console.log("  ⚠" + "⚠".repeat(39));
  }
  console.log(`  verdict    : ${fails.length ? "FAIL" : warns.length ? "OK with warnings" : "OK"}`);
  if (fails.length) {
    console.log("");
    console.log("  Reliable reload procedure (a model or session reload reloads NO plugins):");
    console.log("    1. Quit OpenCode Desktop COMPLETELY (tray / menu bar → Quit)");
    console.log("    2. Relaunch OpenCode Desktop");
    console.log("    3. Re-run:  npx epic-visual-git doctor");
  }
  process.exit(fails.length ? 1 : 0);
}

// ------------------------------------------------------------------ main ----
// Guarded so test files can import the pure helpers (insertTopLevelKey,
// lineDiff, classifyProbe) without running a command or exiting the process.
// Compare REAL paths: on Linux/macOS npm installs the bin as a symlink, so
// process.argv[1] is the symlink path while import.meta.url is the resolved
// module path (a raw compare silently no-op'd every invocation there).
function isEntryModule() {
  try {
    return fs.realpathSync(process.argv[1] || "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
const isMain = isEntryModule();
if (isMain) {
  if (command === "install") cmdInstall();
  else if (command === "doctor") cmdDoctor();
  else {
    console.log("usage: epic-visual-git <install|doctor> [--home <config-dir>]");
    process.exit(command ? 2 : 1);
  }
}