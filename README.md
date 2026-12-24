# Epic Visual Git (`epic-visual-git`)

**Epic Visual Git** is an interactive Git control panel for [OpenCode](https://opencode.ai) — pick branches, fetch, pull, stage,
commit, merge, and push from a dialog-driven GUI in the OpenCode TUI, and from a panel in the desktop app.

> Made by [PrudentDev](https://PrudentDev.com) — expert software engineering.

> **Host compatibility (0.6.x)**: the Desktop Git panel is now a Psychoscript plugin
> (`gui/plugin.toml` + a zero-build `gui/init.js`) and requires **OpenCode Desktop 2.6+** (Rune).
> On Desktop 2.5.x stay on **0.5.x**: 2.6 dropped the legacy GUI bundle 2.5 reads, and 2.5 cannot
> load a manifest. The server and TUI parts work on either host generation. The first 0.6.0 panel
> covers status, ahead/behind, fetch/pull/push with strategy, per-file and bulk stage/unstage,
> diff-on-click, commit with auto-stage, the merge banner with abort, initialize, branch
> checkout and creation, merge-into-current, history with undo/apply and a per-commit file
> detail with checkout, the pull-request button, the set-origin row for remote-less folders,
> the folder/terminal hand-offs, and the subfolder repository-search card with root selection.
>
> After a restart or a plugin reload, Desktop asks once to trust the plugin's single capability
> (`server-write`, RPC to the local git server) — Enable is the intended answer.

## Install — one command

```bash
npx -y epic-visual-git install
```

(`opencode plugin add epic-visual-git` is the equivalent upstream route; `install` does the same registration with
extra safety rails.) What it does:

1. **Installs the package into npm global** (skipped when the right version is already there), then
2. **Registers the npm-name form** (`"plugins": ["epic-visual-git"]`) in your global `opencode.json`/`opencode.jsonc`
   — the route that activates the server, TUI **and** Desktop GUI parts. The edit is surgical: a timestamped backup
   sits next to the file, the diff is printed, insertion is JSONC-aware and anchors after the last complete
   key-value pair (a trailing comment stays attached to the pair it trailed instead of drifting after the inserted
   block), and the only entries removed are double-load traps (entries pointing into the auto-discovered folder).
   Unrelated entries are never touched.
3. Prints the exact reload procedure — see below.

Then **quit OpenCode Desktop completely and relaunch it** (the server is a child process of the app; reloading the
model or a session reloads no plugins, and a service that was already running when you installed may never pick the
plugin up at all), and confirm with:

```bash
npx epic-visual-git doctor
```

`doctor` no longer trusts the filesystem or log line counts: it probes the **live** server for the RPC contract and
asks each host surface whether it registered. See [doctor](#doctor) below.

## OpenCode Desktop without the CLI on PATH

OpenCode Desktop ships its CLI **outside** `PATH`; `install` and `doctor` resolve it themselves (Windows:
`%LOCALAPPDATA%\Programs\ai.opencode.desktop\resources\opencode-cli.exe`, macOS: inside the app bundle). If you want
to call it directly:

- **Windows** (PowerShell):
  `& "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\resources\opencode-cli.exe" plugin add epic-visual-git`
  (the version it reports sits in `opencode-cli.version` next to the binary)
- **macOS**:
  `"/Applications/OpenCode Desktop.app/Contents/Resources/opencode-cli" plugin add epic-visual-git` —
  if that path differs on your machine, find it with
  `ls /Applications/*OpenCode*.app/Contents/Resources/ | grep opencode-cli`
- **Linux**: package installs keep it under the install prefix
  (`/usr/share/*/resources/opencode-cli`); for an AppImage, extract once with
  `./OpenCode*.AppImage --appimage-extract` and run
  `squashfs-root/resources/opencode-cli plugin add epic-visual-git`

## Load it exactly once (important)

OpenCode activates a plugin in two ways: by **auto-discovering** `~/.config/opencode/plugins/`, and by **`plugins`
entries** in the global config. The supported route is the config entry. A copy in the auto-discovered folder is a
legacy route: the server/TUI parts load, the Desktop GUI is **not** guaranteed, and a folder copy **plus** a config
entry loads the plugin **twice** — two `setup()` calls, two registrations per host surface:

- never add a `plugins` entry that points into `~/.config/opencode/plugins/` (an entry pointing at the npm package
  is the normal shape and is kept)
- `npx epic-visual-git install` strips trap entries for you, and `doctor` **fails** on any folder-copy + entry
  combination
- the plugin itself is per-slot: every activation owns its own RPC contract and UI slots, and disposing one
  activation never touches another's (proven by `npm test`)

## From source — contributors only

The folder route is **only** for people working on the plugin itself; regular installs use the command above.
Clone the repo, install, build:

```bash
git clone https://github.com/Sergey-PrudentDev/epic-visual-git.git
cd epic-visual-git
npm install
npm run build   # vite build -> dist/gui-experimental.cjs (the desktop GUI bundle)
npm test        # per-slot ownership + GUI harness + doctor liveness suites
```

The published npm tarball also ships the `test/` suite so users can audit the
invariants it pins (including the server-log format fixtures); running it needs
a checkout with devDependencies installed (`npm ci`), as above.

To try your checkout against your own OpenCode, place the folder under `~/.config/opencode/plugins/` (any folder
name) — but remember it is the legacy route: source edits hot-reload through the plugin watcher, and after changing
`src/gui.tsx` rebuild `dist/` (`vite build --watch` reloads the GUI live). A checkout in the plugins folder plus a
config entry double-loads; keep exactly one of the two.

## doctor

```bash
npx epic-visual-git doctor [--home <config-dir>]
```

Answers, in one screen, the question "is it installed **and live**?" — and never prints `OK` while `/git` is
unregistered:

- **package / deps / gui bundle / sdk match** — version and path of the installed copy and its route, resolved
  dependency versions, the GUI bundle size, and the OpenCode version next to the bundled SDK
- **service** — the running background service: pid, process name, listening port, start time
- **live probe** — the `git-control` RPC contract queried on the **live** server through the bundled CLI
  (registered / missing / no service). Filesystem state alone proves nothing
- **gui surface / tui surface** — liveness beacons: the GUI part pings the server when it registers in a Desktop
  host, the TUI part when it registers in a terminal. "GUI registered in Desktop" and "slash `/git` available" are
  answered from these, not from log line counts. If Desktop is running but no GUI beacon arrived, that is a **FAIL**
  with the exact fix (full quit + relaunch)
- **service age** — a service that started **before** the installed plugin files and never reloaded since is a hard
  **FAIL**: it cannot have loaded the plugin (the classic "I installed it but /git never appeared" case)
- **double-load / trap entries** — folder copy + config entry, or an entry pointing into the plugins folder: **FAIL**
- **verdict** — `OK`, `OK with warnings`, or `FAIL` (exit code 1), plus the reliable reload procedure when anything
  load-related failed

## Subfolder repository search

When the workspace folder is not itself a repository (or you simply want to act on a
sibling one), the panel's **Search subfolders…** card finds git repositories under the
current root:

- The walk runs **server-side, breadth-first, under a ~1 second wall-clock budget** — a
  huge tree never stalls the panel: when the budget runs out mid-level the remaining
  frontier is kept, and **Search deeper** resumes exactly where it stopped.
- Junk trees are pruned (`node_modules`, `dist`, `build`, `target`, …), symlinks are not
  followed, the depth is capped, and a found repository's own subtree is not descended
  (open it and search again from there instead).
- A `.git` **file** (worktree / submodule pointer) counts as a repository too.
- Results are **cached for a minute** per root: reopening the card resumes the cached
  session instead of re-walking; **Rescan** forces a fresh walk.
- The card's breadcrumb climbs **up toward the project root and no further**:
  `↑` steps one folder up and stops AT the workspace folder — the drive itself
  is never browsable, and no crumb above the boundary can exist or be clicked.
  A repository selected from outside the workspace is its own navigation top
  (only its own crumb shows; searching still descends into its subfolders).
  Searching a selected repo's parents inside the project never re-roots the panel.
- A hit that **is** the panel's current root shows a blue **✓ Selected** tag
  instead of a Select button, so the row you already picked is obvious at a glance.
- Every major card (Sync, Changes, Branch, History, Search subfolders) has a
  clickable header that **collapses it**, and the collapsed state is sticky in
  the browser's localStorage — collapse what you don't use and it stays collapsed
  across reloads. The panel column itself scrolls when the cards outgrow the
  window.
- The toolbar's actions are **icon buttons with hover text**: 📁 opens the
  rooted folder in the OS file manager (File Explorer on Windows — the server
  spawns it after validating the folder exists; the renderer can't spawn
  processes), 🖥️ opens a terminal AT that folder (Windows: PowerShell 7 first,
  then Windows PowerShell, then cmd; macOS: Terminal.app; Linux: gnome-terminal,
  konsole, kitty or xterm — the server walks the chain and spawns the first
  executable that exists), ⌂ drops the repository override and returns to the
  workspace folder, ⟳ refreshes.
- **Select** makes that repository the panel root for every action, and — in Desktop —
  writes a session instruction entry (`prudentdev.git-control.repository`) so the model
  sees the selected repository in its context. **Back to workspace** clears both.
- The selection is held **server-side** (that instruction entry is the single source of
  truth): every panel instance adopts it on mount and on updates, so it survives
  closing and reopening the panel and watcher reloads; a vanished override falls back
  to the workspace and drops the entry.
- The panel renders **only the status that belongs to its current root**: re-rooting
  (Select / Back to workspace) drops the previous folder's view immediately, so a
  folder that is not a repository can never show a phantom repository view.

## Use as an RPC from other plugins or clients

```ts
import { OpenCode } from "@opencode/client"
import { GitControl } from "epic-visual-git/rpc"

const git = OpenCode.make({ baseUrl: "http://localhost:4096" }).rpc(GitControl)
const status = await git.status()
await git.commit({ message: "feat: ship it", stageAll: true })
```

## Features

**OpenCode Desktop**: a **Git panel** in the session side region (open via the `/git` slash command, the command
palette, or the side-panel **+** menu).
**OpenCode TUI**: `/git` opens a dialog-driven control panel (also in the command palette), plus a live
`⎇ branch ↑1 ±3` footer badge.

- Panel / panel dialogs cover:
  - **Status** — branch, upstream, ahead/behind counts, porcelain file list, and a ⟳ refresh button for an
    immediate reload of status, branches, and history
  - **Diff** — click any changed file in the desktop panel for an inline colored diff
    (additions green, deletions red; untracked files render as all-added). The file list stays beside the diff in a
    split view, so you can click through files without any back-and-forth
  - **Stage / unstage** — *Stage all* / *Unstage all*, or hover any file row for its own **+ stage** / **− unstage**
    button (`git add -- <file>` / `git restore --staged -- <file>`); on a conflicted file **+** marks it resolved
  - **Not a repository?** The panel says so in plain words and offers a one-tap *Initialize repository* (`git init`) —
    nothing is modified, and nothing leaves the machine until you add a remote and push
  - **No remote?** Paste the clone URL from your git hosting page and press *Set as origin*
    (`git remote add origin <url>`, or `set-url` if origin exists, then one non-interactive fetch). Works with
    GitHub, Azure DevOps, GitLab, Bitbucket, self-hosted, or a local-path remote
  - **Commit** — message prompt, optional auto-stage, then an optional one-tap *Push now?*
  - **Push** — safe by default; publishes with `git push -u origin <branch>` when there is no upstream
  - **Pull Request ↗** — once a remote is configured, opens your host's pull-request page in the browser with the
    current branch preselected against your default branch, and your last commit message as the PR title —
    pre-filled via URL where the host supports it (GitHub, GitLab), always copied to the clipboard everywhere else
    (Azure DevOps, Bitbucket); the host's familiar web UI manages the review itself. On Azure DevOps the target
    comes from the remote's real HEAD (`git ls-remote --symref origin HEAD`), so a stale local `origin/master`
    can never mis-preselect the merge target, and the URL carries both ADO's own `sourceRef`/`targetRef`
    vocabulary and the legacy `sourceBranch`/`targetBranch` pair with identical values — the page preselects
    your branch under either vocabulary instead of falling back to its own defaults
  - **Pull** — *Fast forward only* (safe default), *Rebase*, or *Merge*, with a plain-language hint for each
  - **Fetch** — `git fetch --all --prune --tags`
  - **Branches** — searchable picker (local + remote): each picker is a combobox whose **first row inside the open dropdown is the quick-search field** — open it, type a few letters, pick from what's left; arrows move, Enter picks, Escape or click-away closes. Track remote branches on checkout, create new branches,
    explicit *discard changes* confirmation before anything destructive
  - **Merge** — pick any branch to merge into the current one. Conflicts are surfaced in-panel: conflicted files
    turn red with a `UU` mark and a ⚠ conflict counter, the banner explains the resolve-and-commit path, and an
    **Abort** button cancels a conflicted merge, revert, or apply and restores the prior state
  - **History** — the last 15 commits on a timeline; click any commit to expand it: per-file
    `+added / −removed` stats, **Apply to branch** (cherry-pick `-n`: the commit's changes land on your current
    branch as *pending* changes — nothing is committed, so you can diff and adjust first), **Undo commit**
    (`git revert` — a new commit that reverses it), and **Checkout** per file (that file's version from the
    commit lands as a pending change)
  - **Log** — the last 15 commits, right in a dialog
- Live footer badge: `⎇ main ↑1 ±3` (branch, ahead, dirty count), refreshed via RPC events.
- Everything runs through a versioned **RPC contract** (`git-control`) — the git commands execute in the
  OpenCode **server** at the project location, so the panel also works when the TUI connects to a remote server.

## Known issue (host-side)

On OpenCode Desktop 2.6.x a host bug in the plugin VM's ~250 ms slice budget can kill this panel's
window half during a session switch or a large-repo refresh (the "SliceExceeded" banner). This is a
bug in the host, not in this plugin: the panel stops and recovers on a tab Reload. The capture,
localization and upstream discussion live at
[anomalyco/rune#11944](https://github.com/anomalyco/rune/issues/11944).

## Safety

The plugin never uses `--force-push`, never rewrites history, and never pushes to a branch other than the
current one. `--discard-changes` is only ever sent after an explicit click on the red *Force* button.
Undo (revert) and apply (cherry-pick) only ever *add* commits or working-tree changes — history is never
rewritten. Both need a clean working tree, so nothing you are working on can be swallowed by them; destructive
buttons additionally use a two-step confirm. Merge conflicts never trap you: the operation stays open in the
panel until you resolve + commit, or undo it entirely with *Abort*.

## Contributing

Issues and PRs are welcome. Please open them against the repository linked in `package.json`.

## Credits & license

Created and contributed by **[PrudentDev](https://PrudentDev.com)**. MIT licensed — see [LICENSE](LICENSE).