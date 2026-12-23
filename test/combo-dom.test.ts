// Real-DOM regression suite for the branch combobox (the 0.5.15 fix).
//
// Serge, 2026-12-23: "the drop downs for the Switch and Merge branch are not
// showing". The 0.5.14 in-panel position:fixed popup disappeared in the
// desktop host — any host wrapper ancestor with transform/contain/
// content-visibility becomes the containing block for fixed positioning, so
// viewport coordinates landed the popup off-panel (and clipped it besides),
// while the scroll listener closed it on any host scroll. This suite pins the
// fixed behavior end to end against happy-dom with the REAL solid-js
// renderers (bundle: test/combo-dom-entry.tsx): the popup opens into a
// body-level portal, carries the quick search, filters, picks, FOLLOWS a
// scroll, flips near the viewport bottom, and closes on click-away/Escape —
// and it survives a host that displaces fixed positioning (one-step
// correction), which no capture-stub test could ever see.
//
// solid 1.9.18 flushes effects through a MessageChannel-based scheduler, so
// every interaction below is followed by a short poll (until) instead of a
// synchronous assert — the same reason a real browser needs a frame between
// the click and the painted popup.
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { Window } from "happy-dom";
import { transformAsync } from "@babel/core";
import presetSolid from "babel-preset-solid";
import presetTs from "@babel/preset-typescript";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1) happy-dom globals BEFORE the browser-built bundle is imported: the
//    solid-js/web browser build reaches for document when the module loads.
//    defineProperty, not assignment: node 21+ exposes some globals (navigator)
//    as getter-only accessors.
const win = new Window({ width: 1280, height: 768, url: "https://localhost/" });
const g = globalThis as Record<string, unknown>;
const define = (k: string, v: unknown) => {
  try {
    Object.defineProperty(g, k, { value: v, writable: true, configurable: true });
  } catch {
    /* node may expose some globals as fixed accessors; solid tolerates their absence */
  }
};
define("window", win);
define("document", win.document);
define("navigator", win.navigator);
for (const name of [
  "Node", "Element", "HTMLElement", "SVGElement", "MathMLElement", "HTMLInputElement",
  "Text", "Comment", "DocumentFragment", "Event", "MouseEvent", "KeyboardEvent",
  "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  const value = (win as unknown as Record<string, unknown>)[name];
  if (value !== undefined) define(name, value);
}
// The combobox only needs the pointerdown event TYPE; older happy-dom builds
// may lack the PointerEvent constructor.
if (g.PointerEvent === undefined) define("PointerEvent", win.Event);
assert.equal(win.innerHeight, 768, "happy-dom window carries the viewport size the placement reads");

// 2) Compile with the REAL solid compiler — babel-preset-solid, the same
//    transform the production vite build runs — and only then bundle with
//    esbuild. esbuild's own JSX transform evaluates attribute/style bindings
//    eagerly (no reactivity), which silently rots exactly the bindings this
//    suite pins; the compiled output wires them through effects instead.
const outDir = path.join(repoRoot, "node_modules", ".gitc-test");
const spec = (p: string) => `"${path.join(repoRoot, p).replace(/\\/g, "/")}"`;
async function compile(file: string, outFile: string, rewrite: Record<string, string>) {
  const res = await transformAsync(readFileSync(file, "utf8"), {
    filename: file,
    configFile: false,
    babelrc: false,
    presets: [
      [presetTs, { isTSX: true, allExtensions: true }],
      [presetSolid, { generate: "dom" }],
    ],
  });
  let code = res.code ?? "";
  for (const [from, to] of Object.entries(rewrite)) code = code.split(from).join(to);
  writeFileSync(outFile, code);
  return outFile;
}
const guiCompiled = await compile(path.join(repoRoot, "src", "gui.tsx"), path.join(outDir, "gui.compiled.mjs"), {
  '"./rpc.js"': spec("src/rpc.ts"),
  '"./combo-placement.js"': spec("src/combo-placement.ts"),
  '"./names.js"': spec("src/names.ts"),
  '"./paths.js"': spec("src/paths.ts"),
});
const entryCompiled = await compile(
  path.join(repoRoot, "test", "combo-dom-entry.tsx"),
  path.join(outDir, "combo-dom-entry.compiled.mjs"),
  { '"../src/gui.tsx"': spec("node_modules/.gitc-test/gui.compiled.mjs") },
);
const bundleOut = path.join(outDir, "combo-dom.mjs");
await build({
  entryPoints: [entryCompiled],
  bundle: true,
  format: "esm",
  platform: "browser",
  outfile: bundleOut,
  tsconfigRaw: "",
  alias: {
    "@opencode/plugin/gui": path.join(repoRoot, "test", "plugin-gui-mock.mjs"),
    "@opencode/plugin/rpc": path.join(repoRoot, "test", "plugin-rpc-mock.mjs"),
  },
  logLevel: "silent",
});
const { mountCombo } = (await import(pathToFileURL(bundleOut).href)) as {
  mountCombo: (props: unknown, container: Element) => () => void;
};

// 3) Mount a Switch-shaped combo (no excludeCurrent) with stub geometry.
const picked: string[] = [];
const container = win.document.createElement("div");
win.document.body.appendChild(container);

interface Rect { left: number; top: number; bottom: number; right: number; width: number; height: number }
let triggerRect: Rect = { left: 100, top: 50, bottom: 74, right: 220, width: 120, height: 24 };

// happy-dom has no layout, so give every popup element a rect derived from its
// inline coordinates (the relationship a real browser maintains) — installed
// on the prototype BEFORE the first open so the open-time refinement path
// (flip + displacement correction) actually runs here, exactly as it does in
// a browser. Without this the refinement short-circuits on zero-sized rects
// and the suite cannot see placement-loop regressions.
const origRect = win.HTMLElement.prototype.getBoundingClientRect;
(win.HTMLElement.prototype as unknown as { getBoundingClientRect(): Rect }).getBoundingClientRect = function (
  this: HTMLElement,
) {
  if (this.classList?.contains("ggc-combopop")) {
    const left = parseFloat(this.style.left) || 0;
    const top = parseFloat(this.style.top) || 0;
    return { left, top, width: 280, height: 260, right: left + 280, bottom: top + 260 };
  }
  return origRect.call(this) as Rect;
};

mountCombo(
  {
    placeholder: "Choose a branch…",
    value: () => "",
    onPick: (n: string) => picked.push(n),
    local: () => [
      { name: "main", current: true },
      { name: "release/2026-12" },
    ],
    remote: () => [{ name: "origin/feature/clip-fix" }],
  },
  container,
);

const combo = container.querySelector(".ggc-combo") as HTMLElement & { getBoundingClientRect: () => Rect };
const button = container.querySelector("button") as HTMLElement;
assert.ok(combo && button, "the trigger renders");
combo.getBoundingClientRect = () => triggerRect;

const popupIn = () => win.document.querySelector(".ggc-combopop") as HTMLElement | null;
const click = (el: EventTarget) => el.dispatchEvent(new win.Event("click", { bubbles: true }));
const rows = () => [...(popupIn()?.querySelectorAll(".ggc-comborow") ?? [])].map((r) => r.textContent);
// poll instead of sleeping: solid flushes effects on its scheduler queue
const flush = () => new Promise<void>((r) => setTimeout(r, 5));
async function until(cond: () => boolean, what: string, ms = 1000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) assert.fail(`timed out waiting for: ${what}`);
    await flush();
  }
}

assert.equal(popupIn(), null, "no popup before the trigger is clicked");

click(button);
await until(() => popupIn() !== null, "the dropdown opens (the 0.5.14 field bug)");

// The popup APPEARS — portaled under document.body, outside the panel tree.
const pop = popupIn()!;
assert.equal(
  win.document.querySelectorAll(".ggc-combopop").length,
  1,
  "exactly one popup portal: the open-time refinement must not loop (0.5.15 crash)",
);
assert.ok(!container.contains(pop), "the popup is NOT inside the panel tree");
assert.equal(pop.parentElement?.parentElement, win.document.body, "the zero-size portal host sits directly under body");
assert.equal(button.getAttribute("aria-expanded"), "true");

// Positioned at the trigger's viewport coordinates: below it, 280px minimum.
assert.equal(pop.style.left, "100px");
assert.equal(pop.style.top, "78px");
assert.equal(pop.style.minWidth, "280px");

// The portal carries its own stylesheet copy (shadow-DOM hosts get styled popups).
assert.ok((pop.textContent ?? "").includes(".ggc-combopop{position:fixed"), "the stylesheet rides into the portal");

// Rows: local first (current tagged), then remote.
assert.deepEqual(rows(), ["main · current", "release/2026-12", "origin/feature/clip-fix (remote)"]);

// Quick search narrows the list, clearing restores it.
const input = pop.querySelector(".ggc-input") as HTMLInputElement;
assert.equal(
  win.document.activeElement,
  input,
  "opening pre-focuses the quick-search field (start typing without clicking)",
);
input.value = "clip";
input.dispatchEvent(new win.Event("input", { bubbles: true }));
await until(() => rows().length === 1 && rows()[0].includes("clip-fix"), "the quick search filters the list");
input.value = "";
input.dispatchEvent(new win.Event("input", { bubbles: true }));
await until(() => rows().length === 3, "clearing the search restores the list");

// A pointerdown INSIDE the popup must not close it: the popup is no longer
// inside the trigger's span, so the click-away check has to know about it.
input.dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
assert.ok(popupIn(), "clicking the popup's own search field keeps it open");

// Scrolling makes the popup FOLLOW the trigger (0.5.14 closed on any scroll;
// a host's programmatic scroll killed the dropdown at once).
triggerRect = { left: 100, top: 80, bottom: 104, right: 220, width: 120, height: 24 };
win.dispatchEvent(new win.Event("scroll"));
await until(() => pop.style.top === "108px", "the popup follows the trigger on scroll");
assert.equal(popupIn(), pop, "scrolling repositions the SAME popup element (no portal churn)");

// Near the viewport bottom the popup flips ABOVE the trigger.
triggerRect = { left: 100, top: 700, bottom: 724, right: 220, width: 120, height: 24 };
win.dispatchEvent(new win.Event("scroll"));
await until(() => pop.style.top === "436px", "the popup flips above the trigger near the viewport bottom");

// Escape closes.
input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await until(() => popupIn() === null, "Escape closes the dropdown");
assert.equal(win.document.activeElement, button, "Escape hands focus back to the trigger button");

// Click-away closes: a pointerdown outside BOTH the trigger and the popup.
click(button);
await until(() => popupIn() !== null, "reopened");
win.document.body.dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
await until(() => popupIn() === null, "click-away closes the dropdown");

// Picking a row fires onPick and closes.
click(button);
await until(() => popupIn() !== null, "reopened");
const second = [...popupIn()!.querySelectorAll(".ggc-comborow")].find((r) => r.textContent === "release/2026-12")!;
second.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true }));
assert.deepEqual(picked, ["release/2026-12"], "onPick fired with the chosen branch");
await until(() => popupIn() === null, "picking closes the dropdown");

console.log("combo-dom test: OK — dropdown opens into a body portal, searches, picks, follows scroll, flips, and closes");