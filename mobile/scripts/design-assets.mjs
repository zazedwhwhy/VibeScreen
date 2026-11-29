// The tray console serves embedded files even when Node and the network are unavailable.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';
import Desktop from 'reicon/icons/Desktop';
import Settings from 'reicon/icons/Settings';
import Tuning2 from 'reicon/icons/Tuning2';
import Mobile from 'reicon/icons/Mobile';
import Fullscreen from 'reicon/icons/Fullscreen';

const dest = new URL('../../service/admin/design/', import.meta.url);
const font = new URL('../node_modules/@fontsource-variable/geist/', import.meta.url);
mkdirSync(dest, { recursive: true });
copyFileSync(new URL('files/geist-latin-wght-normal.woff2', font), new URL('geist.woff2', dest));
copyFileSync(new URL('LICENSE', font), new URL('Geist-LICENSE.txt', dest));
for (const [name, icon] of Object.entries({ Desktop, Settings, Tuning2, Mobile, Fullscreen })) {
  writeFileSync(new URL(name + '.svg', dest), icon.toSvg({ size: 18, strokeWidth: 1.5 }) + '\n');
}

// Keep the complete mark within the central mask-safe circle on home screens.
const mark = readFileSync(new URL('mark.svg', dest), 'utf8');
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const directory = Buffer.alloc(6 + sizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
const images = sizes.map((size, index) => {
  const png = new Resvg(mark, { fitTo: { mode: 'width', value: size } }).render().asPng();
  const entry = 6 + index * 16;
  directory[entry] = directory[entry + 1] = size % 256;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(png.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += png.length;
  return png;
});
writeFileSync(new URL('../../service/internal/winbrand/vibescreen.ico', import.meta.url), Buffer.concat([directory, ...images]));
const tile = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path fill="#ff9ff3" d="M0 0h64v64H0z"/>
  ${mark.replace('<svg ', '<svg x="8" y="8" width="48" height="48" ')}
</svg>`;
for (const size of [192, 512]) {
  const png = new Resvg(tile, { fitTo: { mode: 'width', value: size } }).render().asPng();
  writeFileSync(new URL(`../public/icon-${size}.png`, import.meta.url), png);
}
