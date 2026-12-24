import { isBuiltin } from "node:module";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";

// The build config must not import from @opencode/plugin: 2.6.x dropped the
// SDK's gui/vite helper (and with it the dist/gui/vite.js path this config
// imported), which failed CI on the 2.6.7 pin bump. Everything below is
// inlined from that helper's own 2.5.1 source (dist/gui/vite.js + modules.js):
// compile Solid JSX, write ONE CommonJS file with dynamic imports inlined
// (the app loads no second chunk), keep the app-provided modules external with
// Electron and Node built-ins, and fail loudly on any other Effect/Solid/
// OpenCode module - the app does not provide it and a bundled copy would not
// share the app's instance. The provided list is the SDK's modules.js contract;
// these modules are externalized, so the build never resolves them.
const PROVIDED = new Set([
  "effect",
  "@opencode/plugin/gui",
  "@opencode/plugin/gui/main",
  "@opencode/plugin/rpc",
  "@opencode/schema/rpc",
  "@opencode/client",
  "@opencode/client/effect",
  "solid-js",
  "solid-js/web",
  "solid-js/store",
  "@opencode/plugin/gui/file",
  "@opencode/plugin/gui/review",
  "@opencode/plugin/gui/browser",
  "@opencode/client/solid",
]);

const OUT_FILE = "dist/gui-experimental.cjs";

function guiPlugin(): Plugin[] {
  return [
    solid(),
    {
      name: "opencode-gui",
      enforce: "pre",
      config: () => ({
        build: {
          outDir: path.dirname(OUT_FILE),
          emptyOutDir: false,
          lib: {
            entry: "src/gui.tsx",
            formats: ["cjs"],
            fileName: () => path.basename(OUT_FILE),
          },
          rollupOptions: {
            output: { exports: "named", inlineDynamicImports: true },
          },
        },
      }),
      resolveId(source) {
        if (PROVIDED.has(source) || source === "electron" || isBuiltin(source)) {
          return { id: source, external: true };
        }
        if (/^(effect|solid-js|@opencode)\//.test(source)) {
          this.error(
            `${source} is not a module the OpenCode app provides to plugin GUIs: ${[...PROVIDED].join(", ")}`,
          );
        }
        return null;
      },
    },
  ];
}

export default defineConfig({ plugins: guiPlugin() });