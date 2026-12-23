// One-tap pull-request URLs: the Azure DevOps page preselects branches from
// its OWN query vocabulary (sourceRef/targetRef — what its address bar
// canonicalizes to), and the PR target must come from the REMOTE's default
// branch, not from local remote-tracking refs that go stale. Field report:
// sending only sourceBranch/targetBranch left the page on its own defaults
// (a stale release branch preselected), and a stale local origin/master made
// the target "master" where the repository's real default was "main".
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";

import { adoPrCreateUrl, adoPrSegments, remoteDefaultBranch } from "../src/git.ts";

// (a) remote-path parsing: vs-ssh v3/ prefix, _git/ segment, trailing slash,
//     percent-encoded project names, and unparseable junk
assert.deepEqual(adoPrSegments("org/proj/_git/repo"), { org: "org", project: "proj", repo: "repo" }, "_git form parses");
assert.deepEqual(adoPrSegments("org/My%20Pr/_git/repo"), { org: "org", project: "My%20Pr", repo: "repo" }, "encoded project survives");
assert.deepEqual(adoPrSegments("v3/org/proj/repo"), { org: "org", project: "proj", repo: "repo" }, "vs-ssh v3/ prefix stripped");
assert.deepEqual(adoPrSegments("org/proj/_git/repo/"), { org: "org", project: "proj", repo: "repo" }, "trailing slash ignored");
assert.equal(adoPrSegments("solo"), null, "a path without project+repo is not parseable");

// (b) the URL carries ADO's own vocabulary AND the legacy pair, identical values
const url = adoPrCreateUrl({ org: "org", project: "proj", repo: "repo" }, "main", "serj.FixUnlink");
assert.ok(url.startsWith("https://dev.azure.com/org/proj/_git/repo/pullRequestCreate?"), "canonical ADO path");
assert.ok(url.includes("sourceRef=refs%2Fheads%2Fserj.FixUnlink"), "sourceRef preselects the current branch");
assert.ok(url.includes("targetRef=refs%2Fheads%2Fmain"), "targetRef preselects the default branch");
assert.ok(
  url.includes("sourceBranch=refs%2Fheads%2Fserj.FixUnlink&targetBranch=refs%2Fheads%2Fmain"),
  "legacy pair carries the SAME values, so either vocabulary preselects correctly",
);

// (c) default-branch resolution against REAL local git repositories
const root = mkdtempSync(join(tmpdir(), "evg-pr-url-"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const idc = ["-c", "user.email=test@example.invalid", "-c", "user.name=Test"];

const seed = join(root, "seed");
mkdirSync(seed, { recursive: true });
git(seed, "init", "-b", "main");
writeFileSync(join(seed, "f.txt"), "x");
git(seed, "add", ".");
git(seed, ...idc, "commit", "-m", "init");
const bare = join(root, "bare.git");
git(seed, "clone", "--bare", seed, bare);
const work = join(root, "work");
git(bare, "clone", bare, work);
assert.equal(await remoteDefaultBranch(work), "main", "the remote's HEAD is the default branch");

// stale local origin/HEAD (the field failure): local says master, remote says main
git(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
assert.equal(await remoteDefaultBranch(work), "main", "remote truth beats a stale local origin/HEAD");

// unreachable remote with a real local origin/master ref: local fallback must work
const work2 = join(root, "work2");
mkdirSync(work2, { recursive: true });
git(work2, "init");
writeFileSync(join(work2, "f.txt"), "x");
git(work2, "add", ".");
git(work2, ...idc, "commit", "-m", "init");
git(work2, "remote", "add", "origin", join(root, "missing.git"));
const sha = git(work2, "rev-parse", "HEAD");
git(work2, "update-ref", "refs/remotes/origin/master", sha);
git(work2, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
assert.equal(await remoteDefaultBranch(work2), "master", "when the remote is unreachable, local refs decide");

// nothing to go on at all: honest last-resort default
const work3 = join(root, "work3");
mkdirSync(work3, { recursive: true });
git(work3, "init");
git(work3, "remote", "add", "origin", join(root, "missing2.git"));
assert.equal(await remoteDefaultBranch(work3), "main", "no remote and no local refs: fall back to main");

rmSync(root, { recursive: true, force: true });

console.log("pr-url test: OK - ADO sourceRef/targetRef vocabulary, v3/_git parsing, remote-first default branch with local fallback");