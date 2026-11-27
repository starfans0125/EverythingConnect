// Pure-Node PNG and ICO rasterizer for the EverythingConnect brand mark.
import { writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { SMALL_ICON_STROKE, STROKE, TILE, markGeometry } from "./brand-icon.mjs";

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodePng(width, height, rgba) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function distSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distArc(px, py, cx, cy, r, aStart, aEnd) {
  let a = Math.atan2(py - cy, px - cx);
  if (a < 0) a += 2 * Math.PI;
  const inRange = aStart <= aEnd ? (a >= aStart && a <= aEnd) : (a >= aStart || a <= aEnd);
  if (inRange) return Math.abs(Math.hypot(px - cx, py - cy) - r);
  const d1 = Math.hypot(px - (cx + r * Math.cos(aStart)), py - (cy + r * Math.sin(aStart)));
  const d2 = Math.hypot(px - (cx + r * Math.cos(aEnd)), py - (cy + r * Math.sin(aEnd)));
  return Math.min(d1, d2);
}

function sdRoundedTile(px, py) {
  const half = TILE.size / 2;
  const cx = TILE.inset + half;
  const cy = TILE.inset + half;
  const qx = Math.abs(px - cx) - (half - TILE.radius);
  const qy = Math.abs(py - cy) - (half - TILE.radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - TILE.radius;
}

/** Rasterize the EverythingConnect rounded-tile mark into an RGBA buffer. */
export function renderTileRgba(size, { tile = [255, 255, 255], ink = [0, 0, 0], stroke } = {}) {
  const g = markGeometry();
  const halfStroke = (stroke ?? (size <= 32 ? SMALL_ICON_STROKE : STROKE)) / 2;
  const rgba = Buffer.alloc(size * size * 4);
  const samples = size <= 64 ? 4 : 2;
  const step = 1 / samples;
  const scale = TILE.grid / size;
  const aa = Math.max(0.75, scale * 0.75);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let tileCov = 0;
      let markCov = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = (x + (sx + 0.5) * step) * scale;
          const py = (y + (sy + 0.5) * step) * scale;
          const dt = sdRoundedTile(px, py);
          tileCov += Math.max(0, Math.min(1, 0.5 - dt / aa));

          const dm = Math.min(
            distSegment(px, py, g.ex, g.yTop, g.cx, g.yTop),
            distSegment(px, py, g.ex, g.yTop, g.ex, g.yBot),
            distSegment(px, py, g.ex, g.yBot, g.cx, g.yBot),
            distSegment(px, py, g.ex, g.cy, g.barEnd, g.cy),
            distArc(px, py, g.cx, g.cy, g.r, g.cTip, Math.PI - g.dg),
            distArc(px, py, g.cx, g.cy, g.r, Math.PI + g.dg, 2 * Math.PI - g.cTip),
          ) - halfStroke;
          markCov += Math.max(0, Math.min(1, 0.5 - dm / aa));
        }
      }
      const n = samples * samples;
      const alpha = tileCov / n;
      if (alpha <= 0) continue;
      const fg = Math.min(1, markCov / n);
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(tile[0] * (1 - fg) + ink[0] * fg);
      rgba[idx + 1] = Math.round(tile[1] * (1 - fg) + ink[1] * fg);
      rgba[idx + 2] = Math.round(tile[2] * (1 - fg) + ink[2] * fg);
      rgba[idx + 3] = Math.round(alpha * 255);
    }
  }
  return rgba;
}

export function encodeIcoFromPngs(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let offset = 6 + dir.length;
  for (let i = 0; i < entries.length; i++) {
    const { size, png } = entries[i];
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += png.length;
  }
  return Buffer.concat([header, dir, ...entries.map(e => e.png)]);
}

export async function writeBrandIconAssets({ pngPath, icoPath, sizes = [16, 32, 48, 256] }) {
  if (pngPath) {
    const png256 = encodePng(256, 256, renderTileRgba(256));
    await writeFile(pngPath, png256);
  }
  if (icoPath) {
    const pngs = sizes.map(size => ({
      size,
      png: encodePng(size, size, renderTileRgba(size)),
    }));
    await writeFile(icoPath, encodeIcoFromPngs(pngs));
  }
}
