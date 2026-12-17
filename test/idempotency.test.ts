// Idempotency proof: OpenCode may activate a plugin twice (auto-discovery of
// ~/.config/opencode/plugins/ plus a `plugins` config entry pointing back into
// that same folder). Calling setup() twice on either plugin part must register
// exactly once — one RPC contract on the server side, one TUI badge slot and one
// keymap layer — and dispose() must release the claim so hot reloads still work.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const workDir = mkdtempSync(join(tmpdir(), "gitc-idempotency-"));

// ---------- server part: one RPC registration per process ----------
let rpcRegistrations = 0;
let disposedRegistrations = 0;
const serverCtx = {
  location: { directory: workDir },
  rpc: {
    register: async () => {
      rpcRegistrations += 1;
      return {
        events: { emit: async () => {} },
        dispose: () => {
          disposedRegistrations += 1;
        },
      };
    },
  },
} as never;

const serverPart = (await import("../src/index.ts")).default as {
  id: string;
  setup: (ctx: never) => Promise<() => void>;
};
assert.equal(serverPart.id, "prudentdev.git-control");

const dispose1 = await serverPart.setup(serverCtx);
const dispose2 = await serverPart.setup(serverCtx);
assert.equal(rpcRegistrations, 1, "double setup() must register the RPC contract exactly once");
assert.equal(disposedRegistrations, 0, "the skipped setup() must not own a registration");

dispose1();
assert.equal(disposedRegistrations, 1, "dispose() disposes the single registration");

const dispose3 = await serverPart.setup(serverCtx);
assert.equal(rpcRegistrations, 2, "after dispose(), a re-setup registers again (hot reload)");
dispose3();

// ---------- TUI part: one badge slot + one keymap layer per process ----------
let slotCount = 0;
let keymapCount = 0;
const tuiCtx = {
  client: {
    rpc: () => ({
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
      events: { on: () => () => {} },
    }),
  },
  location: { directory: workDir },
  data: { location: { default: () => ({ directory: workDir }), vcs: { invalidate: () => {} } } },
  ui: {
    slot: () => {
      slotCount += 1;
      return () => {};
    },
    toast: { show: () => {} },
    dialog: {
      alert: async () => {},
      confirm: async () => false,
      select: async () => null,
      prompt: async () => undefined,
    },
  },
  keymap: {
    layer: () => {
      keymapCount += 1;
      return () => {};
    },
  },
  theme: { text: { base: "#ffffff" } },
} as never;

// Solid's JSX is compile-time-consumed by babel-preset-solid in the real build;
// under plain node we bundle with esbuild using a never-invoked factory (the
// render callbacks never execute in a headless test). What matters here is how
// many slots / keymap layers a double setup() creates.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundleOut = path.join(repoRoot, "node_modules", ".gitc-test", "tui.mjs");
await build({
  entryPoints: [path.join(repoRoot, "src", "tui.tsx")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundleOut,
  // Solid's JSX is normally compile-time-consumed by babel-preset-solid; here we
  // link whatever runtime shape esbuild emits against a null-returning stub
  // (the render callbacks never execute in a headless test)
  tsconfigRaw: "",
  alias: { "solid-js/jsx-runtime": path.join(repoRoot, "test", "jsx-runtime-stub.mjs") },
  jsx: "transform",
  jsxFactory: "solidJsxStub",
  jsxFragment: "solidJsxStub",
  external: ["solid-js", "@opencode/plugin", "@opencode/plugin/tui", "@opencode/plugin/rpc"],
  logLevel: "silent",
});
const tuiPart = (await import(pathToFileURL(bundleOut).href)).default as {
  id: string;
  setup: (ctx: never) => Promise<() => void>;
};
assert.equal(tuiPart.id, "prudentdev.git-control.tui");

const tuiDispose1 = await tuiPart.setup(tuiCtx);
const tuiDispose2 = await tuiPart.setup(tuiCtx);
assert.equal(slotCount, 1, "double setup() must add exactly one TUI slot (footer badge)");
assert.equal(keymapCount, 1, "double setup() must add exactly one keymap layer (/git panel)");

tuiDispose1();
const tuiDispose3 = await tuiPart.setup(tuiCtx);
assert.equal(slotCount, 2, "after dispose(), a re-setup registers again (hot reload)");
assert.equal(keymapCount, 2, "after dispose(), a re-setup registers again (hot reload)");
tuiDispose3();

console.log("idempotency test: OK — one RPC registration and one TUI panel per process; hot reload still re-registers");