# Epic Visual Git (`epic-visual-git`)

**Epic Visual Git** is an interactive Git control panel for [OpenCode](https://opencode.ai) — pick branches, fetch, pull, stage,
commit, merge, and push from a dialog-driven GUI in the OpenCode TUI, and from a panel in the desktop app.

> Made by [PrudentDev](https://PrudentDev.com) — expert software engineering.

## Install — one command

```bash
opencode plugin add epic-visual-git
```

That single command installs the package **and** registers it in your global config, which is what activates the
plugin for both the server and the desktop GUI part (the GUI bundle is served to desktop windows from the active
plugin). No hand-editing of `opencode.json`/`opencode.jsonc` is needed. Reload or restart OpenCode afterwards
(desktop: `Ctrl+R` or relaunch), then confirm with:

```bash
npx epic-visual-git doctor
```

`doctor` prints where the package lives, which dependencies resolved, the OpenCode version it sees next to the
bundled SDK, and — read from the OpenCode server log — **how many times the plugin loaded**. The load count must be
**1**. See [doctor](#doctor) below.

## OpenCode Desktop without the CLI on PATH

OpenCode Desktop ships its CLI **outside** `PATH`. Either use the one-command installer:

```bash
npx epic-visual-git install
```

which copies the package into `~/.config/opencode/plugins/epic-visual-git`, runs `npm install --omit=dev` inside it,
verifies every dependency and the GUI bundle, and makes sure your config carries **no duplicate registration**
(the `plugins` folder is auto-discovered, so an entry pointing back into it would load the plugin twice). Zero
hand-editing. Or call the bundled CLI directly at its real location:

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
entries** in the global config. Pointing an entry back at a folder inside the auto-discovered directory activates
it **twice** — two `loading plugin` lines in the server log, two `setup()` calls. That is a known trap:

- never add a `plugins` entry that points into `~/.config/opencode/plugins/`
- `npx epic-visual-git install` removes such entries for you, and `doctor` fails loudly if the load count is not 1
- the plugin itself is defensive too: a second concurrent `setup()` is a no-op (proven by `npm test`)

## From source — contributors only

The folder-copy route is **only** for people working on the plugin itself; regular installs use the command above.
Clone the repo, install, build:

```bash
git clone https://github.com/Sergey-PrudentDev/epic-visual-git.git
cd epic-visual-git
npm install
npm run build   # vite build -> dist/gui-experimental.cjs (the desktop GUI bundle)
npm test        # idempotency + RPC suite
```

To try your checkout against your own OpenCode, place the folder under `~/.config/opencode/plugins/` (any folder
name); auto-discovery picks it up for every project — **without** a `plugins` config entry. Source edits hot-reload
through the plugin watcher; after changing `src/gui.tsx` rebuild `dist/` (`vite build --watch` reloads the GUI
live).

## doctor

```bash
npx epic-visual-git doctor [--home <config-dir>]
```

Answers, in one screen, the question "is it installed, and did it load?":

- **package** — version and path of the installed copy, and which route activated it (auto-discovery, config entry, npm global)
- **deps** — resolved versions of `@opencode/plugin`, `solid-js`, `@opentui/core`, `@opentui/solid`
- **gui bundle** — `dist/gui-experimental.cjs` present, with size
- **opencode / sdk match** — the OpenCode version detected on this machine next to the bundled SDK version, with a loud warning on a major/minor mismatch
- **load count** — `loading plugin` lines for this plugin in the latest server run, parsed from the OpenCode log
  (`~/.local/share/opencode/log/opencode.log`); **1** is healthy, more is a double-load failure with the exact fix
- **verdict** — `OK`, `OK with warnings`, or `FAIL` (exit code 1)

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
    (Azure DevOps, Bitbucket); the host's familiar web UI manages the review itself
  - **Pull** — *Fast forward only* (safe default), *Rebase*, or *Merge*, with a plain-language hint for each
  - **Fetch** — `git fetch --all --prune --tags`
  - **Branches** — searchable picker (local + remote), track remote branches on checkout, create new branches,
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