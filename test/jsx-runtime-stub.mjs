// Test-only JSX runtime stub.
// The idempotency test bundles src/tui.tsx with esbuild; Solid's JSX is normally
// compile-time-consumed by babel-preset-solid, and whichever automatic-runtime
// shape esbuild emits here would import solid-js/jsx-runtime (not linkable under
// plain node). The render callbacks are never invoked in a headless test, so a
// null-returning stub is enough to link the module and count registrations.
export function jsx() {
  return null;
}
export function jsxs() {
  return null;
}
export function jsxDEV() {
  return null;
}
export const Fragment = "Fragment";
export default { jsx, jsxs, jsxDEV, Fragment };