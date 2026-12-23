// Bundle entry for the GUI harness.
//
// JSX elements are captured as plain {$$cap, props} trees (see
// test/jsx-capture-stub.mjs) and walked inside a REAL solid createRoot, so
// component bodies (signals, memos, cleanup) execute exactly as the Desktop
// host would run them — no browser, no DOM, one runtime instance.
import gui from "../src/gui.tsx";
import { BranchCombo, RepoFinder } from "../src/gui.tsx";
import { createRoot } from "solid-js";

function walk(node: unknown, out: string[], classes: Set<string>): void {
  if (node == null || node === false || node === true) return;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const n of node) walk(n, out, classes);
    return;
  }
  const n = node as { $$cap?: unknown; props?: Record<string, unknown> };
  const type = n.$$cap;
  const props = n.props ?? {};
  for (const attr of ["class", "className"]) {
    const v = props[attr];
    if (typeof v === "string") for (const c of v.split(/\s+/)) if (c) classes.add(c);
  }
  if (typeof type === "string") {
    walk(props.children, out, classes);
    return;
  }
  if (typeof type === "function") {
    // component: For/Show/ErrorBoundary et al. receive the props object
    let result: unknown;
    try {
      result = (type as (p: unknown) => unknown)(props);
    } catch {
      result = props.children;
    }
    walk(result, out, classes);
    return;
  }
  walk(props.children, out, classes);
}

export function renderPanel(
  render: (props: unknown) => unknown,
  props: unknown,
): { text: string; classes: string[] } {
  let text = "";
  let classes: string[] = [];
  createRoot((dispose) => {
    const out: string[] = [];
    const set = new Set<string>();
    try {
      walk(render(props), out, set);
    } finally {
      dispose();
    }
    text = out.join(" ");
    classes = [...set];
  });
  return { text, classes };
}

export { gui, RepoFinder, BranchCombo };