/**
 * Generate toolbar icons from public/icon/office-worker.svg — the "office
 * worker" emoji from Twemoji (CC-BY 4.0, see public/icon/CREDITS.md) — into
 * public/icon/{16,32,48,128}.png.
 * Usage: node scripts/gen-icons.mjs   (requires: pnpm add -D sharp)
 */
import sharp from 'sharp';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(resolve(root, 'public/icon/office-worker.svg'));
mkdirSync(resolve(root, 'public/icon'), { recursive: true });

for (const size of [16, 32, 48, 128]) {
  await sharp(svg, { density: 300 })
    .resize(size, size)
    .png()
    .toFile(resolve(root, `public/icon/${size}.png`));
  console.log(`public/icon/${size}.png`);
}