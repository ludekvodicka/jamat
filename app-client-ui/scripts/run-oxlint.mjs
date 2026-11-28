import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";

const require = createRequire(import.meta.url);
const oxlintBin = resolve(require.resolve("oxlint/package.json"), "..", "bin", "oxlint");
const extraArgs = process.argv.slice(2);
const cwd = process.cwd();

function collectFiles(directory, files) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) collectFiles(full, files);
    else if (/\.(?:ts|tsx)$/.test(entry.name)) files.push(relative(cwd, full).split(sep).join("/"));
  }
}

// oxlint walks ancestor .gitignore files; inside an ignored worktree directory its directory walk
// skips every nested folder, so pass source files in chunks when running under a dot-directory.
const insideDotDirectory = cwd.split(/[\\/]/).some(segment => segment.startsWith("."));
if (!insideDotDirectory) {
  const result = spawnSync(process.execPath, [oxlintBin, "--type-aware", ...extraArgs], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const files = ["start.ts", "electron.vite.config.ts"];
for (const directory of ["app", "preload", "renderer", "shared"]) collectFiles(join(cwd, directory), files);
files.sort();

let failed = false;
const chunkSize = 100;
for (let index = 0; index < files.length; index += chunkSize) {
  const chunk = files.slice(index, index + chunkSize);
  const result = spawnSync(process.execPath, [oxlintBin, "--type-aware", ...extraArgs, ...chunk], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
