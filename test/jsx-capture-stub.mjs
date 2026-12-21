// Capture-style JSX runtime for the headless GUI harness: esbuild's automatic
// JSX is pointed here (alias of "solid-js/web/jsx-runtime"), producing plain
// {$$cap, props} trees that the harness walker renders/serializes. The real
// solid-js core (signals, memos, roots) still runs — only the element factory
// is captured.
export const Fragment = "Fragment";
export function jsx(type, props, key) {
  return { $$cap: type, props: props ?? {}, key };
}
export const jsxs = jsx;
export const jsxDEV = jsx;