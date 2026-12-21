// Per-slot ownership proof: the OpenCode supervisor gives every activation its
// own slot and tears THAT SLOT's registrations down when the slot goes away —
// including on reload, where the NEW activation is set up BEFORE the old one is
// disposed. A "register once per process" guard therefore strands the surviving
// slot with nothing (the observed "RPC is unavailable: git-control" failure).
// What must hold instead: every setup() registers its own contract; disposing
// one activation never touches another activation's registration or UI slot;
// and a rejected registration leaves no poisoned state behind.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const workDir = mkdtempSync(join(tmpdir(), "gitc-idempotency-"));

// ---------- server part: one contract per slot, independently disposed ----------
let rpcRegistrations = 0;
let disposedRegistrations = 0;
let failNextRegister = false;
const nextRegistrationId = { n: 0 };
const liveRegistrations = new Set<number>();
const serverCtx = {
  location: { directory: workDir },
  rpc: {
    register: async () => {
      if (failNextRegister) {
        failNextRegister = false;
        throw new Error("boom");
      }
      const id = ++nextRegistrationId.n;
      rpcRegistrations += 1;
      liveRegistrations.add(id);
      return {
        events: { emit: async () => {} },
        dispose: () => {
          liveRegistrations.delete(id);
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
assert.equal(rpcRegistrations, 2, "every activation registers its own RPC contract");
assert.equal(liveRegistrations.size, 2, "both contracts are live");

// The reload race: the supervisor sets the new activation up before disposing
// the old one. Disposing the FIRST activation must not touch the surviving
// slot's registration — that is what made the GUI report
// "RPC is unavailable: git-control" after a Desktop reload.
dispose1();
assert.equal(liveRegistrations.size, 1, "disposing one activation leaves the other's contract live");
assert.equal(disposedRegistrations, 1, "and tears down exactly its own");

const dispose3 = await serverPart.setup(serverCtx);
assert.equal(rpcRegistrations, 3, "a further activation registers again");
dispose2();
dispose3();
assert.equal(liveRegistrations.size, 0, "disposing every activation leaves nothing live");
assert.equal(disposedRegistrations, 3, "each torn down exactly once");

// A rejected registration must leave no poisoned state: the next setup registers.
failNextRegister = true;
await assert.rejects(() => serverPart.setup(serverCtx), /boom/);
const dispose4 = await serverPart.setup(serverCtx);
assert.equal(rpcRegistrations, 4, "after a failed registration, the next setup registers again");
dispose4();

// ---------- TUI part: one badge slot + one keymap layer per activation ----------
let slotCount = 0;
let keymapCount = 0;
let slotDisposals = 0;
let eventUnsubscribes = 0;
const liveSlots = new Set<number>();
const nextSlotId = { n: 0 };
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
      events: { on: () => () => { eventUnsubscribes += 1 } },
      ping: async () => ({ ok: true }),
    }),
  },
  location: { directory: workDir },
  data: { location: { default: () => ({ directory: workDir }), vcs: { invalidate: () => {} } } },
  ui: {
    slot: () => {
      const id = ++nextSlotId.n;
      slotCount += 1;
      liveSlots.add(id);
      return () => {
        liveSlots.delete(id);
        slotDisposals += 1;
      };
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
// many slots / keymap layers each activation creates and owns.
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
assert.equal(slotCount, 2, "every activation adds its own TUI slot (footer badge)");
assert.equal(keymapCount, 2, "every activation adds its own keymap layer (/git panel)");

tuiDispose1();
assert.equal(liveSlots.size, 1, "disposing one activation leaves the other's slot live");
assert.equal(slotDisposals, 1, "and tears down exactly its own");
assert.equal(eventUnsubscribes, 1, "and its event subscription");

const tuiDispose3 = await tuiPart.setup(tuiCtx);
assert.equal(slotCount, 3, "a further activation adds its own slot again");
tuiDispose2();
tuiDispose3();
assert.equal(liveSlots.size, 0, "disposing every activation leaves no slot live");
assert.equal(slotDisposals, 3, "each torn down exactly once");

console.log(
  "idempotency test: OK — one RPC contract and one TUI panel per slot; disposing an activation never touches another's; failures leave no poisoned state",
);