// Run by `bun build.mjs`: Bun 1.4.5 comes from this package's lockfile. No import leaves `node:`,
// because the Docker build stage copies only app-relay, lib-orchestrator and the Host wire types.
// Contract: docs/architecture/build-pipeline.md.
import { appendFile, copyFile, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

await mkdir(new URL('./dist/web/', import.meta.url), { recursive: true });
await Promise.all(['login.html', 'index.html', 'shared.js', 'computer.html'].map(file =>
  copyFile(new URL(`./web/${file}`, import.meta.url), new URL(`./dist/web/${file}`, import.meta.url))));
await built({ entrypoints: ['web/computer.js', 'web/computer.css'], outdir: 'dist/web', target: 'browser', format: 'esm' }, 2);
// Bun drops the legal comments that esbuild kept, and they were the only xterm.js license text in the image.
await appendFile('dist/web/computer.js', await xtermLicenseComment());
const model = await built({ entrypoints: ['web/wakeServiceModelGlobal.ts'], target: 'browser', format: 'iife' }, 1);
await Bun.write('dist/web/wakeServiceModel.js', model.outputs[0]);
if (!process.argv.includes('--web-only')) {
  // Bun inlines "development" by default; the server reads the variable at run time.
  const server = await built({ entrypoints: ['start.ts'], target: 'node', format: 'esm', packages: 'external',
    define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' } }, 1);
  await Bun.write('dist/start.js', server.outputs[0]);
}

async function built(config, outputs) {
  const result = await Bun.build({ ...config, throw: false });
  for (const log of result.logs) console.log(String(log));
  if (!result.success) throw new Error(`Bun build of ${config.entrypoints.join(', ')} failed`);
  if (result.outputs.length !== outputs)
    throw new Error(`Bun built ${result.outputs.length} outputs of ${config.entrypoints.join(', ')}, expected ${outputs}`);
  return result;
}

async function xtermLicenseComment() {
  const require = createRequire(import.meta.url);
  const texts = await Promise.all(['@xterm/xterm', '@xterm/addon-unicode11'].map(async name => {
    const text = await readFile(join(dirname(require.resolve(`${name}/package.json`)), 'LICENSE'), 'utf8');
    if (text.includes('*/')) throw new Error(`the license of ${name} would end the comment`);
    return `${name}:\n${text.trim()}`;
  }));
  return `\n/*! Bundled license information:\n\n${texts.join('\n\n')}\n*/\n`;
}
