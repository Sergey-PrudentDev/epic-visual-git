// Real-DOM bundle entry for the combobox regression suite (test/combo-dom.test.ts).
//
// Unlike the capture-stub harness (which cannot render the popup at all — the
// capture tree never runs the portal), this entry bundles BranchCombo with the
// REAL solid-js renderers so the test can drive it against happy-dom: open the
// dropdown, assert it is portaled under document.body, filter, pick, follow a
// scroll, flip near the viewport bottom, and close on click-away/Escape.
//
// esbuild bundles this with jsxImportSource "solid-js/h" (the no-compiler JSX
// factory on top of solid-js/web) and platform "browser", so the solid-js
// browser builds run against the happy-dom globals the test installs first.
import { render } from "solid-js/web";
import { BranchCombo } from "../src/gui.tsx";

export function mountCombo(props: Parameters<typeof BranchCombo>[0], container: Element) {
  return render(() => <BranchCombo {...props} />, container);
}

export { BranchCombo };