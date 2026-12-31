/**
 * Generate the extension icon: a pixel-art mouse pointer (white fill, black
 * trim) on a soft-purple rounded tile, at 16/32/48/128 px.
 *
 * The sprite is the MAP below ('B' = black trim, 'W' = white fill, '.' =
 * transparent). Edit the map and re-run to iterate:
 *   node scripts/gen-icons.mjs
 * It writes public/icon/pointer.svg (the committed source) and the PNGs.
 * Requires: pnpm add -D sharp
 */
import sharp from 'sharp';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 16x16 sprite grid.
const MAP = [
  '................',
  '...B............',
  '...BB...........',
  '...BWB..........',
  '...BWWB.........',
  '...BWWWB........',
  '...BWWWWB.......',
  '...BWWWWWB......',
  '...BWWWWWWB.....',
  '...BWWWWWWWB....',
  '...BWWWWWWWWB...',
  '...BBBBBBBBBB...',
  '.........BBB....',
  '..........BBB...',
  '..........BBB...',
  '................',
];

const BG = '#a78bfa'; // soft purple tile
const CELL = 32; // 16 cells * 32 = 512 viewBox

function buildSvg() {
  const rows = MAP.length;
  const cols = Math.max(...MAP.map((r) => r.length));
  const w = cols * CELL;
  const h = rows * CELL;
  const rects = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < MAP[y].length; x++) {
      const ch = MAP[y][x];
      if (ch === '.') continue;
      rects.push(
        `<rect x="${x * CELL}" y="${y * CELL}" width="${CELL}" height="${CELL}" fill="${ch === 'B' ? '#000000' : '#ffffff'}"/>`,
      );
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
  <!-- Browser Agent Ext icon: pixel-art mouse pointer (white, black trim)
       on a soft-purple tile. Sprite lives in scripts/gen-icons.mjs. -->
  <rect width="${w}" height="${h}" rx="${Math.round(CELL * 3.25)}" fill="${BG}"/>
  ${rects.join('\n  ')}
</svg>
`;
}

const svg = buildSvg();
mkdirSync(resolve(root, 'public/icon'), { recursive: true });
writeFileSync(resolve(root, 'public/icon/pointer.svg'), svg);
console.log('public/icon/pointer.svg');

for (const size of [16, 32, 48, 128]) {
  await sharp(Buffer.from(svg), { density: 300 })
    .resize(size, size)
    .png()
    .toFile(resolve(root, `public/icon/${size}.png`));
  console.log(`public/icon/${size}.png`);
}