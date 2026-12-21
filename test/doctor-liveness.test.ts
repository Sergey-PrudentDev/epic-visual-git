// Doctor liveness + JSONC-safety unit tests.
//
// The three failure modes that made 0.3.0 lie to users:
//  1. doctor printed OK while the live server had no git-control contract,
//  2. a running service that predates the install was never called out,
//  3. config edits stranded trailing comments (and wrote without a backup).
// These tests pin the probe classifier, the comment-anchored JSONC insertion,
// the diff printer, and the doctor subprocess verdict on an empty home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyPing, classifyProbe, insertTopLevelKey, lineDiff, parseLoadLines } from "../bin/cli.mjs";

// ------------------------------------------------------- probe classifier ----
assert.equal(
  classifyProbe('{"_tag":"RpcError","type":"rpc.invalid_input","message":"Expected object"}\nHTTP 400 Bad Request'),
  "registered",
  "invalid_input from a registered contract is the liveness signal (CLI body-encoding quirk)",
);
assert.equal(classifyProbe('{"isRepo":false,"ahead":0}'), "registered", "clean status JSON is registered");
assert.equal(
  classifyProbe('{"_tag":"RpcError","type":"rpc.not_found","message":"RPC is unavailable: git-control"}'),
  "missing",
  "unavailable/not_found means the contract is absent from the live server",
);
assert.equal(classifyProbe("Error: connect ECONNREFUSED 127.0.0.1:4096"), "no-service", "connection refused = no service");
assert.equal(classifyProbe("something unexpected"), "unknown", "unclassified stays unclassified (never green)");

// ------------------------------------------------- ping staleness (TTL) ----
// The ledger survives restarts: a ping only proves the CURRENT service run saw
// the surface. A 4-day-old ping from a dead Desktop session must read STALE,
// not "registered" — and a long-lived healthy session (service started before
// the ping) must stay fresh even when the ping is days old.
{
  const NOW = Date.parse("2026-12-21T12:00:00Z");
  const SVC = Date.parse("2026-12-17T05:37:37Z");
  assert.equal(classifyPing(null, SVC, NOW), "none", "no ping = none");
  assert.equal(classifyPing(SVC + 60_000, SVC, NOW), "fresh", "ping after service start = current run saw it");
  assert.equal(classifyPing(SVC - 60_000, SVC, NOW), "stale", "ping from a dead session predating the current run");
  assert.equal(classifyPing(NOW - 4 * 86_400_000, SVC, NOW), "fresh", "4-day-old ping is FRESH when the service has run that long (healthy long-lived Desktop)");
  assert.equal(classifyPing(NOW - 60_000, null, NOW), "fresh", "no service start: within TTL");
  assert.equal(classifyPing(NOW - 49 * 3_600_000, null, NOW), "stale", "no service start: beyond the 48h TTL");
  assert.equal(classifyPing(NOW - 4 * 86_400_000, null, NOW), "stale", "the 4-day dead-session ping is stale even without a service start");
}

// ------------------------------------------------- server load-line parsing ----
// OpenCode logs the plugin id QUOTED for path ids but UNQUOTED for package-name
// routes (id=epic-visual-git). The old quoted-only regex matched nothing on the
// supported npm-config route: lastStamp stayed null and the "service predates
// the install" age check failed a healthy install (reproduced by the other
// agent while the same doctor run reported the contract REGISTERED). Both
// formats must parse; foreign ids and other messages must not.
{
  const text = [
    'timestamp=2026-12-21T18:00:01.000Z level=INFO run=a1 msg="loading plugin" id=epic-visual-git',
    'timestamp=2026-12-21T18:00:01.100Z level=INFO run=a1 msg="loading plugin" id="C:\\Users\\x\\.config\\opencode\\plugins\\opencode-git-control"',
    'timestamp=2026-12-21T18:00:02.000Z level=INFO run=a1 msg="loading plugin" id=some-other-plugin',
    'timestamp=2026-12-21T18:00:03.000Z level=INFO run=a1 msg="loading plugin done" id=epic-visual-git',
    'timestamp=2026-12-21T18:00:04.000Z level=INFO run=a1 msg="something else" id=epic-visual-git',
    'timestamp=2026-12-21T18:00:05.000Z level=INFO run=a1 msg="loading plugin" id=opencode-git-control',
  ].join("\n");
  const stamps = parseLoadLines(text);
  assert.equal(stamps.length, 3, "unquoted package-name id, quoted path id, and folder-name alias all parse; foreign ids and other msgs ignored");
  assert.equal(stamps[0], Date.parse("2026-12-21T18:00:01.000Z"), "unquoted id line is the first stamp (the regression case)");
  assert.equal(stamps[1], Date.parse("2026-12-21T18:00:01.100Z"));
  assert.equal(stamps[2], Date.parse("2026-12-21T18:00:05.000Z"));
  assert.deepEqual(parseLoadLines(""), [], "empty log yields no stamps");
}

// ------------------------------------------------- JSONC insertion safety ----
const stripComments = (raw: string) => {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i);
      i = nl < 0 ? raw.length : nl;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      i = end < 0 ? raw.length : end + 1;
      continue;
    }
    out += ch;
  }
  return out;
};
const asJson = (raw: string) => JSON.parse(stripComments(raw));

// A trailing comment must stay attached to the pair it trailed — it must NOT
// drift after the inserted block (the observed regression).
{
  const raw = '{\n  "model": "x" /* keep me */\n}';
  const next = insertTopLevelKey(raw, "plugins", '["epic-visual-git"]')!;
  assert.ok(next.includes('"plugins"'), "key inserted");
  assert.ok(next.indexOf("keep me") < next.indexOf('"plugins"'), "comment stays BEFORE the inserted block (still attached to model)");
  const obj = asJson(next);
  assert.deepEqual(obj.plugins, ["epic-visual-git"]);
  assert.equal(obj.model, "x");
}
// Trailing comma already present: no double comma.
{
  const raw = '{\n  "model": "x",\n}';
  const next = insertTopLevelKey(raw, "plugins", '["epic-visual-git"]')!;
  assert.ok(!/",\s*,/.test(next), "no double comma");
  assert.deepEqual(asJson(next).plugins, ["epic-visual-git"]);
}
// Empty object: the new pair is the only entry.
{
  const next = insertTopLevelKey("{}", "plugins", '["epic-visual-git"]')!;
  assert.deepEqual(asJson(next), { plugins: ["epic-visual-git"] });
}
// Nested values: anchor is after the LAST top-level value, not inside nesting.
{
  const raw = '{\n  "a": {"b": [1, 2]},\n  "model": "x"\n}';
  const next = insertTopLevelKey(raw, "plugins", '["epic-visual-git"]')!;
  assert.ok(next.indexOf('"plugins"') > next.indexOf('"x"'), "anchored after the last value");
  assert.deepEqual(asJson(next).plugins, ["epic-visual-git"]);
}
// Leading comment line survives untouched.
{
  const raw = '// header\n{\n  "theme": "dark"\n}\n';
  const next = insertTopLevelKey(raw, "plugins", '["epic-visual-git"]')!;
  assert.ok(next.startsWith("// header"), "header comment untouched");
  assert.deepEqual(asJson(next).plugins, ["epic-visual-git"]);
}

// ------------------------------------------------------------- diff print ----
{
  const d = lineDiff(["a", "b"], ["a", "c"]);
  assert.ok(d.includes("- b") && d.includes("+ c"), "diff shows removals and additions");
}

// ------------------------------------------------ doctor on an empty home ----
// No package, no service: doctor must FAIL, print the reliable reload
// procedure, and never suggest "reload the model" as a fix.
{
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const home = mkdtempSync(join(tmpdir(), "gitc-doctor-"));
  writeFileSync(join(home, "opencode.json"), '{"model": "x"}');
  // A server-log fixture so the run exercises the FULL load-report path
  // (stamp parsing incl. the unquoted package-name id, burst grouping, and the
  // failed-load scan). With no log file serverLoadReport returns early and a
  // runtime error inside that path would slip through unnoticed.
  const logDir = join(home, ".local", "share", "opencode", "log");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    join(logDir, "opencode.log"),
    [
      'timestamp=2026-12-21T18:00:01.000Z level=INFO run=deadbeef msg="loading plugin" id=epic-visual-git',
      'timestamp=2026-12-21T18:00:05.000Z level=INFO run=deadbeef msg="service ready"',
    ].join("\n"),
  );
  const r = spawnSync(process.execPath, [join(repoRoot, "bin", "cli.mjs"), "doctor", "--home", home], {
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(r.status, 1, "doctor exits non-zero on an empty home");
  assert.match(r.stdout, /verdict\s*:\s*FAIL/);
  assert.ok(!/reload the model/.test(r.stdout), "never suggests reloading the model");
  assert.match(r.stdout, /Quit OpenCode Desktop/, "prints the reliable reload procedure");
  assert.match(r.stdout, /server log : 1 startup\/reload bursts/, "the unquoted-id load line was parsed through the full report path");
  // the untouched-model config proves the doctor run wrote nothing
  assert.equal(JSON.parse(readFileSync(join(home, "opencode.json"), "utf8")).model, "x");
  assert.equal(readdirSync(home).filter((f) => f.includes(".bak-")).length, 0, "doctor never writes backups");
}

console.log("doctor-liveness test: OK — probe classes, load-line parsing (quoted + unquoted ids), comment-anchored JSONC insertion, diff, honest FAIL verdict");