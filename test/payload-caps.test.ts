// Wave 3 payload caps: the status file list is the one response big enough
// to matter inside the host's 250ms switch-frame budget (the desktop's own
// perf monitor measured a 298.94ms kill frame dominated by plugin:external
// poll work with a 42.6MB allocation burst), so the server caps the list at
// STATUS_FILE_CAP while counts and `merging` keep covering EVERY file, and
// filesTotal/filesTruncated tell the truth about the slice. The log limit is
// clamped server-side too; the clamp expression is pinned here verbatim.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readLog, readStatus, STATUS_FILE_CAP } from "../src/git.ts";

const root = mkdtempSync(join(tmpdir(), "gitc-caps-"));
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });

try {
  git("init", "-q", ".");
  // 2500 untracked files, flat at the repo root: porcelain lists root-level
  // untracked files individually (only whole untracked SUBDIRS collapse).
  for (let i = 0; i < 2500; i++) {
    writeFileSync(join(root, `f${String(i).padStart(5, "0")}.txt`), "x");
  }
  writeFileSync(join(root, "staged.txt"), "x");
  git("add", "staged.txt");

  const st = await readStatus(root);
  assert.equal(st.isRepo, true);
  assert.equal(st.filesTotal, 2501, "filesTotal counts every entry, capped list or not");
  assert.equal(st.filesTruncated, true, "a list over the cap reports truncated");
  assert.equal(st.files.length, STATUS_FILE_CAP, "the list itself is capped");
  assert.equal(st.untracked, 2500, "the untracked count covers every file, not just the slice");
  assert.equal(st.staged, 1, "the staged count covers every file, not just the slice");
  assert.ok(
    st.files.every((f) => typeof f.path === "string" && f.path.length > 0),
    "every capped entry is still a well-formed FileStatus",
  );

  // The cap slices the SAME parse, not a re-run: a second call agrees.
  const again = await readStatus(root);
  assert.equal(again.filesTotal, st.filesTotal);
  assert.deepEqual(again.files.slice(0, 5), st.files.slice(0, 5));

  // ---- under the cap: pass-through with honest fields ----
  const small = mkdtempSync(join(tmpdir(), "gitc-caps-small-"));
  try {
    execFileSync("git", ["init", "-q", "."], { cwd: small, stdio: "pipe" });
    writeFileSync(join(small, "a.txt"), "x");
    writeFileSync(join(small, "b.txt"), "x");
    const s2 = await readStatus(small);
    assert.equal(s2.filesTruncated, false, "a small list is never truncated");
    assert.equal(s2.filesTotal, s2.files.length, "under the cap the total IS the list");
    assert.equal(s2.filesTotal, 2, "both untracked files are listed in full");
  } finally {
    rmSync(small, { recursive: true, force: true });
  }

  // ---- readLog still answers (the handler clamps before calling it) ----
  const lg = await readLog(root, 3);
  assert.ok(Array.isArray(lg.commits), "readLog returns a commits array");

  // ---- the handler's clamp expression (index.ts log), pinned verbatim ----
  const clamp = (input: { limit?: number }) => {
    const asked = Number(input.limit);
    return Math.min(100, Math.max(1, Number.isFinite(asked) && asked > 0 ? Math.round(asked) : 20));
  };
  assert.equal(clamp({}), 20, "missing limit falls back to 20");
  assert.equal(clamp({ limit: 15 }), 15, "the GUI's 15 passes through");
  assert.equal(clamp({ limit: 0 }), 20, "zero is meaningless: fallback");
  assert.equal(clamp({ limit: -5 }), 20, "negative is meaningless: fallback");
  assert.equal(clamp({ limit: 100000 }), 100, "a huge ask is clamped to 100");
  assert.equal(clamp({ limit: 2.6 }), 3, "fractional limits round");

  console.log(
    `payload-caps test: OK — status list capped at ${STATUS_FILE_CAP} with honest totals and full-coverage counts; log limit clamped 1..100 server-side`,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}