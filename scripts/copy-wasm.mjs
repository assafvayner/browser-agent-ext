// Opt-in packaging of the wllama wasm runtime (D19).
//
// Default `pnpm build` ships WITHOUT the 9.7 MB wasm: in-browser inference is
// experimental and off by default, and we keep artifacts small. WXT copies
// public/ wholesale, so the wasm is only copied in by
// `pnpm build:local-model` (copy -> build -> --clean) and never sits in
// public/ between builds.
//
// Usage: node scripts/copy-wasm.mjs [--clean]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'node_modules', '@wllama', 'wllama', 'esm', 'wasm', 'wllama.wasm');
const DEST_DIR = path.join(ROOT, 'public', 'wasm');
const DEST = path.join(DEST_DIR, 'wllama.wasm');

if (process.argv.includes('--clean')) {
  fs.rmSync(DEST_DIR, { recursive: true, force: true });
  console.log('copy-wasm: removed public/wasm (default-build artifact)');
  process.exit(0);
}

if (!fs.existsSync(SRC)) {
  console.error(`copy-wasm: ${SRC} not found (run pnpm install first)`);
  process.exit(1);
}
fs.mkdirSync(DEST_DIR, { recursive: true });
fs.copyFileSync(SRC, DEST);
const mb = (fs.statSync(DEST).size / 1024 / 1024).toFixed(1);
console.log(`copy-wasm: public/wasm/wllama.wasm (${mb} MB)`);