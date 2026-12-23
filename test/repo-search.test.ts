// Subfolder repository walker (src/repos.ts): budgeted breadth-first walk,
// junk-dir pruning, worktree/submodule-style .git FILES, no descent into found
// repositories, depth cap, and the resumable/cacheable session semantics the
// "Search subfolders…" card relies on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DEPTH, SEARCH_CACHE_TTL_MS, looksLikeRepo, searchRepos } from "../src/repos.ts";

const root = mkdtempSync(join(tmpdir(), "gitc-repos-"));
const mk = (p: string) => mkdirSync(join(root, p), { recursive: true });

mk("a/repo1/.git"); // plain repo at depth 1
mk("b/repo2");
writeFileSync(join(root, "b", "repo2", ".git"), "gitdir: /somewhere/else/.git\n"); // worktree/submodule form
mk("node_modules/x/.git"); // pruned: dependency trees never hold wanted repos
mk("deep/mid/leaf/repo3/.git"); // repo at depth 4
mk("a/repo1/nested/.git"); // INSIDE a found repo: must not be descended into
mk("plain"); // a folder with no .git at all
// deeper than MAX_DEPTH: the repo root sits one level past the cap
mk(Array.from({ length: MAX_DEPTH + 1 }, (_, i) => `x${i + 1}`).join("/") + "/repoDeep/.git");

// ---- a zero-budget pass walks nothing and stays resumable ----
{
  const r = await searchRepos(root, { budgetMs: 0 });
  assert.equal(r.done, false, "zero budget leaves the search unfinished");
  assert.equal(r.repos.length, 0, "zero budget finds nothing yet");
  assert.equal(r.cached, false, "a fresh call is never cached");
}

// ---- resuming completes the walk with correct hits ----
{
  const r = await searchRepos(root, { resume: true, budgetMs: 10_000 });
  assert.equal(r.done, true, "resume with a real budget finishes the walk");
  assert.equal(r.cached, true, "resuming an existing session reports cached");
  assert.deepEqual(
    r.repos.map((hit) => hit.rel),
    ["a/repo1", "b/repo2", "deep/mid/leaf/repo3"],
    "breadth-first order hits: plain repos and worktree-style .git files; pruned/nested/over-deep absent",
  );
  assert.deepEqual(
    r.repos.map((hit) => hit.depth),
    [2, 2, 4],
    "depth is the repository root's level below the searched root",
  );
  assert.ok(r.repos.every((hit) => hit.path.startsWith(root)), "hits carry absolute paths");
}

// ---- a fresh call re-walks and is not cached ----
{
  const r = await searchRepos(root, { budgetMs: 10_000 });
  assert.equal(r.cached, false, "a non-resuming call starts a new session");
  assert.equal(r.done, true);
  assert.equal(r.repos.length, 3);
}

// ---- repo detection helper ----
{
  assert.equal(looksLikeRepo(join(root, "a", "repo1")), true, ".git directory counts");
  assert.equal(looksLikeRepo(join(root, "b", "repo2")), true, ".git file (worktree/submodule) counts");
  assert.equal(looksLikeRepo(join(root, "plain")), false, "folder without .git is not a repo");
  assert.equal(looksLikeRepo(join(root, "does-not-exist")), false, "missing folder is not a repo");
}

// ---- the cache TTL expires: a stale session is replaced, not resumed ----
{
  const root2 = mkdtempSync(join(tmpdir(), "gitc-repos-ttl-"));
  mkdirSync(join(root2, "r", ".git"), { recursive: true });
  const t0 = 1_800_000_000_000;
  await searchRepos(root2, { budgetMs: 10_000, now: () => t0 });
  const later = await searchRepos(root2, { resume: true, now: () => t0 + SEARCH_CACHE_TTL_MS + 1000 });
  assert.equal(later.cached, false, "a session older than the TTL is dropped and re-walked");
  assert.equal(later.done, true);
  assert.equal(later.repos.length, 1);
  rmSync(root2, { recursive: true, force: true });
}

rmSync(root, { recursive: true, force: true });

console.log("repo-search test: OK — budgeted BFS, pruning, .git files, no nested descent, depth cap, resume + TTL cache");