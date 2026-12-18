/**
 * Image blocks for read_image: raster format and natural size from the header bytes (PNG, JPEG, WebP),
 * and SVG rasterized to PNG in WebAssembly (no filesystem, no network, so external hrefs are never loaded).
 */

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

export type RasterInfo = { mime: 'image/png' | 'image/jpeg' | 'image/webp'; width: number; height: number };

/** Format and natural size of a PNG, JPEG or WebP; undefined for anything else (or a header too short to read). */
export function rasterInfo(b: Buffer): RasterInfo | undefined {
  try {
    if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('latin1', 12, 16) === 'IHDR') {
      return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      // Walk the marker segments to the first start-of-frame (SOF0-SOF15 except DHT C4, JPG C8, DAC CC).
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return undefined;
        const marker = b[i + 1]!;
        if (marker === 0xff) { i++; continue; }
        const len = b.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { mime: 'image/jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        }
        i += 2 + len;
      }
      return undefined;
    }
    if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
      const chunk = b.toString('latin1', 12, 16);
      if (chunk === 'VP8 ') return { mime: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const bits = b.readUInt32LE(21);
        return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8X') return { mime: 'image/webp', width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

let ready: Promise<void> | undefined;
function wasm(): Promise<void> {
  ready ??= readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm')).then((b) => initWasm(b));
  return ready;
}

/**
 * Rasterizes an SVG to PNG. The longer side is capped at maxSide (scaled down, aspect kept) so a huge declared size
 * cannot allocate a huge bitmap. No fonts are loaded, so <text> is not drawn (icons are normally paths).
 */
export async function rasterizeSvg(svg: Buffer, maxSide: number): Promise<{ png: Buffer; width: number; height: number; renderedWidth: number; renderedHeight: number }> {
  await wasm();
  const probe = new Resvg(svg, { font: { loadSystemFonts: false } });
  const width = Math.round(probe.width);
  const height = Math.round(probe.height);
  probe.free();
  if (!(width > 0 && height > 0)) throw new Error('SVG has no drawable size');
  const fitTo = width >= height
    ? (width > maxSide ? { mode: 'width' as const, value: maxSide } : { mode: 'original' as const })
    : (height > maxSide ? { mode: 'height' as const, value: maxSide } : { mode: 'original' as const });
  const r = new Resvg(svg, { font: { loadSystemFonts: false }, fitTo });
  try {
    const img = r.render();
    const png = Buffer.from(img.asPng());
    const out = { png, width, height, renderedWidth: img.width, renderedHeight: img.height };
    img.free();
    return out;
  } finally {
    r.free();
  }
}
