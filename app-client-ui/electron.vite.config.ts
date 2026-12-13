import { resolve } from "node:path"

import react from "@vitejs/plugin-react"
import { defineConfig, externalizeDepsPlugin } from "electron-vite"
import { DevRestartQuiet } from "./scripts/devRestartQuiet"
import { gatewayBuildPlugin } from "./scripts/gatewayBuildPlugin"

// The three entries are explicit because this package keeps each program at its own top level
// (`app/`, `preload/`, `renderer/`), instead of the `src/{main,preload,renderer}` layout
// electron-vite discovers on its own.
// preserveSymlinks in the Vite module graph: this tree is reached through a `subst` virtual disk,
// and without it the main entry is bundled twice, which splits every module-level singleton in half.
// Main and preload rebuild, and Electron restarts, only after their inputs stay unchanged this long;
// with JAMAT_V3_DEV_RESTART_QUIET_SECONDS=off they never rebuild and only an explicit restart picks a change up.
const restartQuiet = DevRestartQuiet.watchOf(process.env)

export default defineConfig({
  main: {
    cacheDir: resolve(__dirname, "out/.vite-main"),
    resolve: { preserveSymlinks: true },
    plugins: [gatewayBuildPlugin(resolve(__dirname, "..")), externalizeDepsPlugin()],
    build: {
      watch: restartQuiet,
      rollupOptions: {
        input: {
          start: resolve(__dirname, "start.ts"),
        },
      },
    },
  },
  preload: {
    cacheDir: resolve(__dirname, "out/.vite-preload"),
    resolve: { preserveSymlinks: true },
    plugins: [externalizeDepsPlugin()],
    build: { watch: restartQuiet, lib: { entry: resolve(__dirname, "preload/index.ts") } },
  },
  renderer: {
    cacheDir: resolve(__dirname, "out/.vite-renderer"),
    root: resolve(__dirname, "renderer"),
    resolve: {
      preserveSymlinks: true,
      dedupe: [
        "@codemirror/commands",
        "@codemirror/language",
        "@codemirror/language-data",
        "@codemirror/search",
        "@codemirror/state",
        "@codemirror/view",
        "@lezer/highlight",
        "@viz-js/viz",
        "dockview",
        "dompurify",
        "mermaid",
        "react",
        "react-dom",
        "react-markdown",
        "rehype-sanitize",
        "remark-directive",
        "remark-gfm",
        "shiki",
        "vega",
        "vega-interpreter",
        "vega-lite",
        "yaml",
      ],
    },
    server: { fs: { allow: [resolve(__dirname, "..")] } },
    optimizeDeps: {
      rolldownOptions: {
        resolve: { symlinks: true },
      },
    },
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "renderer/index.html"),
        },
      },
    },
  },
})
