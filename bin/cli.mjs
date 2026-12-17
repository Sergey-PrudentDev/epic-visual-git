#!/usr/bin/env node
// epic-visual-git — installer and health checker.
//
// Zero runtime dependencies (plain node, ESM) so both commands work via npx even
// when nothing is installed yet, and even on OpenCode Desktop machines that ship
// the CLI outside PATH.
//
//   epic-visual-git install [--home <config-dir>]   one-command setup
//   epic-visual-git doctor  [--home <config-dir>]   prove it loaded — exactly once
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PKG = "epic-visual-git";
const MATCH = /epic-visual-git|opencode-git-control/i;
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_FILES = ["src", "dist", "bin", "package.json", "README.md", "LICENSE"];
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

function readConfigFile(dir) {
  for (const f of ["opencode.json", "opencode.jsonc"]) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) return { file: p, raw: fs.readFileSync(p, "utf8") };
  }
  return null;
}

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

function packageVersionAt(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
  } catch {
    return "?";
  }
}

// ---------------------------------------------------------------- install ----
function cmdInstall() {
  const cdir = configDir();
  const pluginsDir = path.join(cdir, "plugins");
  const target = path.join(pluginsDir, PKG);
  console.log("epic-visual-git install");
  console.log(`  config dir : ${cdir}`);
  console.log(`  target     : ${target}`);
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  for (const f of PACKAGE_FILES) {
    const s = path.join(SRC_ROOT, f);
    if (fs.existsSync(s)) fs.cpSync(s, path.join(target, f), { recursive: true });
  }
  console.log("  copied     : package files (src, dist, bin, package.json, …)");
  // shell:true — Windows refuses CreateProcess of .cmd/.bat without a shell
  const npm = spawnSync(`${NPM} install --omit=dev --no-audit --no-fund --loglevel=error`, {
    cwd: target,
    stdio: "inherit",
    shell: true,
  });
  if (npm.status !== 0) {
    console.error("  FAILED     : npm install --omit=dev inside the target folder");
    process.exit(1);
  }
  // "installed" = the package sits flat in the target's node_modules. (A
  // createRequire() probe of the bare entry would false-fail: @opencode/plugin's
  // exports map is ESM-only, no "require" condition.)
  const problems = [];
  for (const d of REQUIRED_DEPS) {
    if (!fs.existsSync(path.join(target, "node_modules", ...d.split("/"), "package.json"))) problems.push(d);
  }
  if (!fs.existsSync(path.join(target, ...GUI_BUNDLE))) problems.push("dist/gui-experimental.cjs (GUI bundle)");
  if (problems.length) {
    console.error(`  FAILED     : verification — unresolved: ${problems.join(", ")}`);
    process.exit(1);
  }
  console.log(`  deps       : ok (${REQUIRED_DEPS.join(", ")})`);
  console.log("  gui bundle : dist/gui-experimental.cjs present");
  sanitizeConfig(cdir);
  console.log("");
  console.log("Installed. The plugins folder is auto-discovered by OpenCode, so no config");
  console.log("entry is needed — and an entry pointing into this folder would load the");
  console.log("plugin twice. Restart or reload OpenCode (Desktop: Ctrl+R or relaunch),");
  console.log("then verify with:  npx epic-visual-git doctor");
}

// The discovery route activates the folder; a `plugins` entry pointing back into
// the auto-discovered directory is the double-load trap. Remove such entries.
function sanitizeConfig(cdir) {
  const cfg = readConfigFile(cdir);
  if (!cfg) {
    console.log("  config     : no opencode.json(c) present — auto-discovery needs none");
    return;
  }
  const entries = parsePlugins(cfg.raw);
  if (!entries) {
    console.log("  config     : no plugins entry — auto-discovery is enough");
    return;
  }
  const ours = entries.filter((e) => MATCH.test(e));
  if (ours.length === 0) {
    console.log("  config     : no plugin entry — auto-discovery is enough");
    return;
  }
  const kept = entries.filter((e) => !MATCH.test(e));
  writePlugins(cfg, kept);
  console.log(
    `  config     : removed redundant plugins entr${kept.length === 1 ? "y" : "ies"} [${ours.join(", ")}] — ` +
      `auto-discovery already activates the folder; an entry pointing at it would double-load`,
  );
}

function writePlugins(cfg, kept) {
  const inner = kept.map((e) => JSON.stringify(e)).join(", ");
  if (cfg.file.endsWith(".json")) {
    let obj = null;
    try {
      obj = JSON.parse(cfg.raw);
    } catch {
      obj = null;
    }
    if (obj && typeof obj === "object") {
      obj.plugins = kept;
      fs.writeFileSync(cfg.file, JSON.stringify(obj, null, 2) + "\n");
      return;
    }
  }
  // JSONC or otherwise unparseable: surgical replacement of the array body only
  const m = /"plugins"\s*:\s*\[/.exec(cfg.raw);
  const open = m.index + m[0].length - 1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let close = -1;
  for (let i = open; i < cfg.raw.length; i++) {
    const ch = cfg.raw[i];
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
  if (close < 0) {
    console.error("  config     : could not locate the plugins array — remove the entry manually");
    return;
  }
  const next = cfg.raw.slice(0, open + 1) + (inner ? " " + inner + " " : "") + cfg.raw.slice(close);
  fs.writeFileSync(cfg.file, next);
}

// ---------------------------------------------------------------- doctor ----
function detectOpenCode() {
  const r = spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 20000 });
  if (!r.error && r.status === 0 && r.stdout.trim()) {
    return { version: r.stdout.trim().replace(/^v/, ""), via: "opencode on PATH" };
  }
  const candidates = [
    path.join(process.env.LOCALAPPDATA || "", "Programs", "ai.opencode.desktop", "resources", "opencode-cli.version"),
    "C:\\Program Files\\ai.opencode.desktop\\resources\\opencode-cli.version",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "opencode-desktop", "resources", "opencode-cli.version"),
    "/Applications/OpenCode Desktop.app/Contents/Resources/opencode-cli.version",
    "/Applications/OpenCode.app/Contents/Resources/opencode-cli.version",
    "/usr/share/opencode-desktop/resources/opencode-cli.version",
    "/usr/local/share/opencode-desktop/resources/opencode-cli.version",
  ];
  for (const c of candidates) {
    try {
      const v = fs.readFileSync(c, "utf8").trim();
      if (/^\d+\.\d+\.\d+/.test(v)) return { version: v, via: c };
    } catch {
      /* keep looking */
    }
  }
  return null;
}

// The server re-logs "loading plugin" on every watcher reload inside the same
// run id, so a raw line count over the log tail is meaningless; grouping the
// lines into bursts (consecutive lines <=50ms apart) reports the latest
// startup/reload size. Burst size alone no longer implies double activation:
// Desktop activates one surface at a time (a multi-line burst is normal there)
// and every activation owns its own RPC contract, so the config-entry trap is
// checked structurally in cmdDoctor instead (see the trap check after
// findCopies). Failed loads ARE decisive though — a rejected setup never
// registers the contract, so they are counted and reported with their cause.
function serverLoadReport() {
  const lp = logPath();
  if (!fs.existsSync(lp)) return { status: "no-log", path: lp };
  const st = fs.statSync(lp);
  const start = Math.max(0, st.size - 1024 * 1024);
  const fd = fs.openSync(lp, "r");
  const buf = Buffer.alloc(st.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  const text = buf.toString("utf8");
  const stamps = [];
  const re = /timestamp=(\d{4}-\d{2}-\d{2}T[\d:.]+Z)[^\n]*?msg="loading plugin"[^\n]*?id="([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    if (!MATCH.test(m[2])) continue;
    const t = Date.parse(m[1]);
    if (!Number.isNaN(t)) stamps.push(t);
  }
  // one activation event = lines within milliseconds of each other (the startup
  // pair lands ~6ms apart); distinct startups/reloads are far more than 50ms apart
  const bursts = [];
  for (const s of stamps) {
    const last = bursts[bursts.length - 1];
    if (last && s - last[last.length - 1] <= 50) last.push(s);
    else bursts.push([s]);
  }
  const latest = bursts[bursts.length - 1] || [];
  // Failed loads in (and after) the latest burst mean the contract never
  // registered; earlier historical failures are noise and must not FAIL doctor.
  const since = latest.length ? latest[0] - 500 : 0;
  let failedLoads = 0;
  let lastFailure = "";
  const failRe = /timestamp=(\d{4}-\d{2}-\d{2}T[\d:.]+Z)[^\n]*?message="failed to load plugin"[^\n]*?plugin\.id=(\S+)[^\n]*?cause="([^"]*)"/g;
  while ((m = failRe.exec(text))) {
    if (!/prudentdev\.git-control/.test(m[2])) continue;
    const t = Date.parse(m[1]);
    if (!Number.isNaN(t) && t < since) continue;
    failedLoads += 1;
    lastFailure = m[3];
  }
  return {
    status: "ok",
    path: lp,
    latestCount: latest.length,
    bursts: bursts.length,
    failedLoads,
    lastFailure,
  };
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
  // auto-discovery route
  for (const name of [PKG, "opencode-git-control"]) {
    const p = path.join(cdir, "plugins", name);
    if (fs.existsSync(path.join(p, "package.json"))) push(p, "auto-discovery");
  }
  // config-entry route
  const cfg = readConfigFile(cdir);
  if (cfg) {
    const entries = parsePlugins(cfg.raw) || [];
    for (const e of entries) {
      if (!MATCH.test(e)) continue;
      let p = null;
      if (e.startsWith(".")) {
        p = path.resolve(cdir, e);
      } else {
        try {
          p = path.dirname(createRequire(path.join(cdir, "doctor-probe.cjs")).resolve(e));
        } catch {
          p = null;
        }
      }
      push(p, `config entry "${e}"`);
    }
  }
  // npm global route
  try {
    const g = spawnSync(`${NPM} root -g`, { encoding: "utf8", timeout: 30000, shell: true });
    if (!g.error && g.status === 0) push(path.join(g.stdout.trim(), PKG), "npm global");
  } catch {
    /* ignore */
  }
  return copies;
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
        "run `opencode plugin add epic-visual-git` or `npx epic-visual-git install`",
    );
  }
  if (copies.length > 1) {
    warns.push(`multiple copies registered (${copies.map((c) => c.path).join(" ; ")}) — each activates separately`);
  }
  // Structural double-activation trap: a `plugins` config entry resolving to
  // the auto-discovered folder activates the same folder twice. findCopies()
  // de-duplicates by realpath so the trap is invisible to it — compare config
  // entries against the discovered copy instead. (An entry pointing at the npm
  // global package is the normal `opencode plugin add` shape, not the trap.)
  const discovered = copies.find((c) => c.route === "auto-discovery");
  const trapEntries = [];
  const cfgForTrap = readConfigFile(cdir);
  if (discovered && cfgForTrap) {
    for (const e of parsePlugins(cfgForTrap.raw) || []) {
      if (!MATCH.test(e)) continue;
      let p = null;
      if (e.startsWith(".")) {
        p = path.resolve(cdir, e);
      } else {
        try {
          p = path.dirname(createRequire(path.join(cdir, "doctor-probe.cjs")).resolve(e));
        } catch {
          p = null;
        }
      }
      if (!p) continue;
      let real;
      try {
        real = fs.realpathSync(p);
      } catch {
        real = p;
      }
      if (discovered.path === p || discovered.path === real) trapEntries.push(e);
    }
  }
  if (trapEntries.length > 0) {
    fails.push(
      `plugins config entr${trapEntries.length > 1 ? "ies" : "y"} ${trapEntries.map((e) => `"${e}"`).join(", ")} ` +
        `point into the auto-discovered plugins folder — the plugin would activate twice; remove the entry ` +
        `(the install command strips it) and restart OpenCode`,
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
    const gui = path.join(primary.path, ...GUI_BUNDLE);
    if (fs.existsSync(gui)) {
      const bytes = fs.statSync(gui).size;
      console.log(`  gui bundle : ${GUI_BUNDLE.join("/")} present (${bytes.toLocaleString("en-US")} bytes)`);
    } else {
      fails.push("GUI bundle dist/gui-experimental.cjs missing — run `npm run build` in the plugin folder");
    }
    // SDK vs OpenCode runtime version
    const oc = detectOpenCode();
    let sdkVersion = "?";
    try {
      sdkVersion = JSON.parse(
        fs.readFileSync(path.join(primary.path, "node_modules", "@opencode", "plugin", "package.json"), "utf8"),
      ).version;
    } catch {
      /* already failed above */
    }
    if (oc) {
      console.log(`  opencode   : ${oc.version} via ${oc.via}`);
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
      console.log("  opencode   : not detected (no CLI on PATH, no Desktop version file) — sdk check skipped");
      warns.push("OpenCode version not detectable here; sdk match check skipped");
    }
  }

  const loads = serverLoadReport();
  if (loads.status === "no-log") {
    console.log(`  server     : no OpenCode log at ${loads.path} — server not running?`);
    warns.push("no server log found — start/reload OpenCode, then re-run doctor");
  } else {
    console.log(`  server log : ${loads.path} (${loads.bursts} startup/reload bursts in tail)`);
    if ((loads.failedLoads ?? 0) > 0) {
      fails.push(
        `${loads.failedLoads} failed plugin load(s) in/after the latest burst — last cause: ${loads.lastFailure}; ` +
          `the RPC contract never registered, fix the cause and reload OpenCode`,
      );
    }
    if (loads.latestCount === 1) {
      console.log("  load count : 1  ✓ exactly one activation in the latest startup/reload burst");
    } else if (loads.latestCount > 1) {
      // Desktop activates one surface at a time and every activation owns its
      // own RPC contract, so a multi-line burst is normal there; the double-
      // activation trap is checked structurally above, not inferred from size.
      console.log(
        `  load count : ${loads.latestCount}  — activations in the latest burst (one per Desktop surface; each owns its contract)`,
      );
    } else {
      console.log("  load count : 0 in the latest burst — installed but not active yet");
      warns.push("plugin not loaded in the latest startup/reload burst — restart/reload OpenCode, then re-run doctor");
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
  process.exit(fails.length ? 1 : 0);
}

// ------------------------------------------------------------------ main ----
if (command === "install") cmdInstall();
else if (command === "doctor") cmdDoctor();
else {
  console.log("usage: epic-visual-git <install|doctor> [--home <config-dir>]");
  process.exit(command ? 2 : 1);
}