// The Vibelink Sales app's icons and Play Store graphics: the same wifi mark as the main app, on blue instead of green,
// so a rep can tell the two apart on the home screen. Writes the launcher icons into the sales flavour's own resources
// (android/app/src/sales/res, which override the main ones) and the store listing images into release/sales-store/.
//   node scripts/sales-icons.mjs
import sharp from 'sharp';
import { mkdirSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const mainRes = `${root}android/app/src/main/res/`;
const salesRes = `${root}android/app/src/sales/res/`;
const store = `${root}release/sales-store/`;
const BLUE = '#1d4ed8';
const HUE = 95;   // green #0f7a5f turned to roughly #1d4ed8; the white mark is unchanged

for (const dir of readdirSync(mainRes).filter((d) => d.startsWith('mipmap-') && !d.includes('anydpi'))) {
  mkdirSync(`${salesRes}${dir}`, { recursive: true });
  for (const f of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_background.png']) {
    if (!existsSync(`${mainRes}${dir}/${f}`)) continue;
    await sharp(`${mainRes}${dir}/${f}`).modulate({ hue: HUE, saturation: 1.6 }).png().toFile(`${salesRes}${dir}/${f}`);
  }
}

// The same mark as scripts/icon.mjs, centred on a canvas of the given size.
const mark = (cx, cy, scale) => `
  <g transform="translate(${cx - 12 * scale} ${cy - 12 * scale}) scale(${scale})">
    <path d="M4 8.5C9.5 3.5 14.5 3.5 20 8.5" stroke="#fff" stroke-width="2.2" stroke-linecap="round" opacity="0.55" fill="none"/>
    <path d="M6.8 12.3C10.5 9 13.5 9 17.2 12.3" stroke="#fff" stroke-width="2.2" stroke-linecap="round" opacity="0.8" fill="none"/>
    <path d="M9.7 16C11.3 14.6 12.7 14.6 14.3 16" stroke="#fff" stroke-width="2.2" stroke-linecap="round" fill="none"/>
    <circle cx="12" cy="19.3" r="1.4" fill="#fff"/>
  </g>`;
mkdirSync(store, { recursive: true });

// Play Store icon: 512 x 512, no transparency.
await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="${BLUE}"/>${mark(256, 256, 17)}</svg>`))
  .flatten({ background: BLUE }).png().toFile(`${store}icon-512.png`);

// Feature graphic: 1024 x 500.
await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="500">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1e40af"/><stop offset="1" stop-color="#0ea5e9"/></linearGradient></defs>
  <rect width="1024" height="500" fill="url(#g)"/>
  <rect x="96" y="150" width="200" height="200" rx="44" fill="rgba(255,255,255,0.16)"/>
  ${mark(196, 250, 6.5)}
  <text x="340" y="232" font-family="Segoe UI, Roboto, Arial, sans-serif" font-size="64" font-weight="700" fill="#fff">Vibelink Sales</text>
  <text x="342" y="292" font-family="Segoe UI, Roboto, Arial, sans-serif" font-size="30" fill="#e0f2fe">Leads, coverage checks and targets</text>
  <text x="342" y="334" font-family="Segoe UI, Roboto, Arial, sans-serif" font-size="30" fill="#e0f2fe">for ISP sales teams</text>
</svg>`)).flatten({ background: '#1e40af' }).png().toFile(`${store}feature-graphic-1024x500.png`);

console.log('sales icons written to', salesRes, 'and store graphics to', store);
