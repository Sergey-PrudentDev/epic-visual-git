// GUI host harness: drives the Desktop GUI part the way the real host would —
// bundle it, call setup() with a mock host context, then assert (a) the slash
// command registers under the single-sourced name and (b) the panel component
// actually renders (server-side Solid render, no browser needed). Headless
// `opencode serve` cannot answer this question; this harness can.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { GIT_SLASH_NAME, GIT_SLASH_ALIASES } from "../src/names.ts";
import { finderAtTop, finderCrumbs, finderTop, pathInside, pathParent, pathSame } from "../src/paths.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workDir = mkdtempSync(join(tmpdir(), "gitc-gui-"));

const pings: { surface?: string }[] = [];
const added = new Map<string, unknown[]>();

const guiCtx = {
  id: "prudentdev.git-control",
  t: (key: string) => key,
  sessions: { current: () => ({ directory: workDir }) },
  layout: {
    toggle: () => {},
    open: () => {},
    state: () => "closed",
  },
  add: (token: string, item: unknown) => {
    const list = added.get(token) ?? [];
    list.push(item);
    added.set(token, list);
  },
  client: {
    rpc: () => ({
      ping: async (input: { surface: string }) => {
        pings.push(input);
        return { ok: true };
      },
      status: async () => ({
        isRepo: false,
        branch: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        remotes: [],
        files: [],
        staged: 0,
        unstaged: 0,
        untracked: 0,
        merging: false,
      }),
      repoSearch: async () => ({ repos: [], done: true, capped: false, depthReached: 0, elapsedMs: 0, cached: false, ageMs: 0 }),
      repoSelect: async () => ({ ok: true, path: "", branch: null, message: null }),
      repoClear: async () => ({ ok: true }),
      repoSelected: async () => ({ ok: false, path: null, branch: null }),
      openFolder: async () => ({ ok: true }),
      events: { on: () => () => {} },
    }),
  },
};

const bundleOut = path.join(repoRoot, "node_modules", ".gitc-test", "gui.mjs");
await build({
  entryPoints: [path.join(repoRoot, "test", "gui-harness-entry.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundleOut,
  tsconfigRaw: "",
  jsx: "automatic",
  // the project tsconfig sets jsxImportSource: "solid-js"; esbuild injects
  // `import { jsx } from "solid-js/jsx-runtime"` for JSX files, and solid-js
  // does not export that subpath — alias it to the capture stub (same trick as
  // the TUI bundle in idempotency.test.ts). The real solid-js core (signals,
  // roots) still runs, inside createRoot in the harness entry.
  jsxImportSource: "solid-js",
  alias: {
    "solid-js/jsx-runtime": path.join(repoRoot, "test", "jsx-capture-stub.mjs"),
    "@opencode/plugin/gui": path.join(repoRoot, "test", "plugin-gui-mock.mjs"),
    "@opencode/plugin/rpc": path.join(repoRoot, "test", "plugin-rpc-mock.mjs"),
  },
  logLevel: "silent",
});
// one runtime instance for both the component and the walker
const harness = (await import(pathToFileURL(bundleOut).href)) as {
  gui: { setup: (ctx: unknown) => void };
  renderPanel: (render: (props: unknown) => unknown, props: unknown) => { text: string; classes: string[] };
};
const guiPart = harness.gui;
const { renderPanel } = harness;

guiPart.setup(guiCtx as never);

// (a) slash name is single-sourced and unambiguous
const commands = (added.get("command") ?? []) as (() => Record<string, unknown>)[];
assert.ok(commands.length >= 1, "GUI part registers at least one Command");
const cmd = commands[0]();
assert.equal(cmd.slash && (cmd.slash as { name: string }).name, GIT_SLASH_NAME, "slash command uses the single-sourced name");
assert.ok(
  !(GIT_SLASH_ALIASES as readonly string[]).includes(GIT_SLASH_NAME),
  "alias set never contains the name itself (no self-collision)",
);

// both parts import the single source; no literal slash-name declarations left
for (const file of ["src/gui.tsx", "src/tui.tsx"]) {
  const src = readFileSync(path.join(repoRoot, file), "utf8");
  assert.match(src, /from "\.\/names\.js"/, `${file} imports the single source`);
  assert.ok(!/slash:\s*\{\s*name:\s*"/.test(src), `${file} declares no literal slash name`);
}

// The Rune window half (gui/init.js) is zero-build CommonJS and cannot import
// src/names.ts, so it mirrors the slash name as a literal kept in sync by
// comment. Pin the mirror: renaming GIT_SLASH_NAME must fail this test until
// the mirror is updated, exactly like the import-based halves above.
const runeSrc = readFileSync(path.join(repoRoot, "gui", "init.js"), "utf8");
assert.ok(
  runeSrc.includes(`slash: { name: ${JSON.stringify(GIT_SLASH_NAME)} }`),
  "the Rune window half mirrors the single-sourced slash name",
);

// the branch pickers carry a quick-search field, and the native dropdown popup
// gets explicit readable option colors (the panel's light text was invisible on
// the white popup — field-reported as blank branch rows)
const guiSrc = readFileSync(path.join(repoRoot, "src/gui.tsx"), "utf8");
assert.ok(guiSrc.includes("Quick search branches"), "branch quick-search input present in the panel");
assert.ok(guiSrc.includes(".ggc select option{background:#ffffff;color:#14171a}"), "select popup options carry explicit readable colors");

// v0.5.15 (Serge, 2026-12-23: "the dropdowns for the Switch and Merge branch
// are not showing"): the popup must be portaled under document.body — a host
// wrapper's transform/contain clips AND displaces an in-panel fixed popup —
// the placement geometry must come from the pure unit-tested helpers, and
// scroll must REPOSITION the popup, never close it (0.5.14 closed on any
// scroll; a host's programmatic scroll killed the dropdown at once).
assert.ok(guiSrc.includes('import { render } from "solid-js/web"'), "the popup portals through solid-js/web render");
assert.ok(guiSrc.includes("document.body.appendChild(portal)"), "the popup host is appended under document.body");
assert.ok(guiSrc.includes('from "./combo-placement.js"'), "placement geometry comes from the pure helpers");
assert.ok(!guiSrc.includes("const onScroll = () => setOpen(false)"), "scroll never closes the popup (0.5.14 regression)");

// v0.5.15 (Serge, 2026-12-23, on the Sync card: "wouldn't have to take up as
// much vertical space if the Pull Request button was moved to the left of the
// Push"): the PR button shares the Fetch/Pull/Push action row, left of Push;
// the no-remote "set origin" row keeps its place under the card
assert.ok(
  /<span class="ggc-spacer" \/>\s*\{?\s*\/?\*?[^]*?<Show when=\{s\(\)\.remotes\.length > 0\}>[\s\S]{0,600}?Pull Request ↗[\s\S]{0,300}?<\/Show>\s*<button\s*\n\s*class="ggc-btn ggc-btn--primary"/.test(
    guiSrc,
  ),
  "Pull Request sits in the Sync action row, left of Push",
);
assert.ok(guiSrc.includes("when={s().remotes.length === 0}"), "the no-remote origin row still renders");

// v0.5.15 (Serge, 2026-12-23: the search "should be preselected so they can
// just start typing"): the popup focuses its quick-search field on open and
// hands focus back to the trigger on close; preventScroll keeps the focus from
// scrolling the panel under the placed popup.
assert.ok(
  guiSrc.includes("searchInput?.focus({ preventScroll: true })"),
  "the popup pre-focuses its quick-search field on open",
);
assert.ok(
  guiSrc.includes("trigger?.focus({ preventScroll: true })"),
  "closing hands focus back to the trigger button",
);

// v0.5.16 (Serge, 2026-12-23): the console button next to the folder icon
// opens a terminal AT the panel root. The per-OS chain (Windows: pwsh, then
// powershell, then cmd) is src/terminal.ts policy, pinned by
// test/terminal.test.ts; the GUI only calls the RPC helper.
assert.ok(guiSrc.includes("Open Terminal here"), "the toolbar has a console button that opens a terminal");
assert.ok(guiSrc.includes("openTerminal()"), "the console button calls the openTerminal RPC helper");

// (b) the panel really renders
const panels = (added.get("panel") ?? []) as { render: (props: unknown) => unknown }[];
assert.ok(panels.length >= 1, "GUI part registers the side panel");
const rendered = renderPanel(panels[0].render as (props: unknown) => unknown, {
  session: { directory: workDir },
});
assert.ok(rendered.classes.includes("ggc"), "panel root markup rendered");
assert.match(rendered.text, /Epic Visual Git/, "PrudentDev credit rendered");

// (b2) the subfolder search card renders (directly: the panel's empty state is
// behind the async status() load, which this synchronous harness never flushes)
const finderOut = renderPanel(
  (harness as { RepoFinder: (props: unknown) => unknown }).RepoFinder,
  {
    root: () => workDir,
    projectRoot: () => workDir,
    sessionID: () => "sesstest",
    rpc: () => ({
      repoSearch: async () => ({ repos: [], done: true, capped: false, depthReached: 0, elapsedMs: 0, cached: false, ageMs: 0 }),
      repoSelect: async () => ({ ok: true, path: "", branch: null, message: null }),
    }),
    onPick: () => {},
  },
);
assert.match(finderOut.text, /Subfolders/, "the subfolder search card renders its title (renamed from 'Search subfolders…' 2026-12-24)");
assert.match(finderOut.text, /Looks for \.git folders|Searching…|None found/, "the card shows its idle, searching or result state");

// (b2b) the branch combobox renders with accessor-shaped props: passing an
// INVOKED value (value={sel()} instead of value={sel}) is exactly the
// "i.value is not a function" panel crash the combobox shipped with once —
// this render pins the contract so the mistake cannot ship silently again
const comboOut = renderPanel(
  (harness as { BranchCombo: (props: unknown) => unknown }).BranchCombo,
  {
    placeholder: "Choose a branch…",
    value: () => "release/2026-12",
    onPick: () => {},
    local: () => [{ name: "main", current: true }],
    remote: () => [{ name: "origin/release/2026-12" }],
  },
);
assert.ok(comboOut.text.includes("release/2026-12"), "the combobox trigger shows the picked value");
assert.ok(!comboOut.text.includes("Choose a branch"), "the placeholder yields to a picked value");

// (b3) upward-navigation path helpers (the breadcrumb's climb toward the project root)
assert.equal(pathParent("C:\\Users\\a"), "C:\\Users", "windows: strip last segment");
assert.equal(pathParent("C:\\a"), "C:\\", "windows: parent of a top-level folder is the drive root");
assert.equal(pathParent("C:\\"), null, "windows: the drive root has no parent");
assert.equal(pathParent("/a/b"), "/a", "posix: strip last segment");
assert.equal(pathParent("/a"), "/", "posix: parent of a top-level folder is /");
assert.equal(pathParent("/"), null, "posix: / has no parent");
assert.equal(pathInside("C:\\a\\b", "C:\\A"), true, "inside is case-insensitive (windows semantics)");
assert.equal(pathInside("C:\\ab", "C:\\a"), false, "a sibling prefix is not inside");
assert.equal(pathInside("C:\\a", "C:\\a"), false, "a path is not strictly inside itself");
assert.equal(pathSame("C:\\a\\b", "C:\\A\\B\\"), true, "same folder: case-insensitive, trailing separator ignored");
assert.equal(pathSame("C:\\a\\b", "C:\\a\\c"), false, "different folders are not the same");
assert.equal(finderAtTop("C:\\p", "C:\\p"), true, "the project root is the top of the climb");
assert.equal(finderAtTop("C:\\p\\s", "C:\\p"), false, "inside the project there is room to climb");
assert.equal(finderAtTop("C:\\", "C:\\p"), true, "outside the project, the drive root is its own top");
assert.equal(finderAtTop("C:\\x", "C:\\p"), true, "outside the project there is NO climbing — the boundary holds");
assert.equal(finderTop("C:\\p\\s", "C:\\p"), "C:\\p", "inside: the project root is the climb top");
assert.equal(finderTop("C:\\p", "C:\\p"), "C:\\p", "at the project root: equality counts as inside");
assert.equal(finderTop("C:\\P\\S\\", "C:\\p"), "C:\\p", "boundary match is case-insensitive and separator-tolerant");
assert.equal(finderTop("C:\\x", "C:\\p"), "C:\\x", "outside: the root is its own top — the drive is not browsable");
const cs = finderCrumbs("C:\\p\\s\\r", "C:\\p");
assert.deepEqual(cs.map((c) => c.label), ["p", "s", "r"], "crumbs run from the project root down to the searched root");
assert.deepEqual(cs.map((c) => c.path), ["C:\\p", "C:\\p\\s", "C:\\p\\s\\r"], "crumbs carry absolute jump targets");
assert.deepEqual(finderCrumbs("C:\\", "C:\\p").map((c) => c.label), ["C:"], "an outside root shows only its own crumb");
assert.deepEqual(finderCrumbs("C:\\p", "C:\\p").map((c) => c.path), ["C:\\p"], "standing AT the project root shows no clickable ancestors above the boundary");
assert.deepEqual(finderCrumbs("C:\\x\\y", "C:\\p").map((c) => c.path), ["C:\\x\\y"], "an outside root has no clickable drive ancestors");

// (c) the surface beacon fired toward the server
assert.ok(pings.some((p) => p.surface === "gui"), "GUI part pinged the server (surface beacon)");

console.log(
  "gui-harness test: OK — /git single-sourced, panel renders server-side, GUI surface beacon fires",
);