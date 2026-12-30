'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// Standard CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([lenBuf, combined, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function roundedRectSdf(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - hw + r;
  const dy = Math.abs(py - cy) - hh + r;
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - r;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function blendPixel(buf, idx, r, g, b, alpha) {
  if (alpha <= 0) return;
  const sa = clamp(alpha, 0, 1);
  const da = buf[idx + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * sa + buf[idx] * da * (1 - sa)) / outA);
  buf[idx + 1] = Math.round((g * sa + buf[idx + 1] * da * (1 - sa)) / outA);
  buf[idx + 2] = Math.round((b * sa + buf[idx + 2] * da * (1 - sa)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 1.0 / size; // normalized anti-aliasing width (in 0..1 space)

  for (let y = 0; y < size; y++) {
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const idx = (y * size + x) * 4;

      // 1. Rounded square badge (#4F46E5 -> #3730A3 subtle gradient)
      const badgeDist = roundedRectSdf(nx, ny, 0.5, 0.5, 0.45, 0.45, 0.22);
      const badgeAlpha = clamp(0.5 - badgeDist / aa, 0, 1);
      if (badgeAlpha > 0) {
        const g = clamp(nx * 0.45 + ny * 0.65, 0, 1);
        const br = Math.round(lerp(99, 67, g));   // #6366F1 -> #4338CA
        const bg = Math.round(lerp(102, 56, g));
        const bb = Math.round(lerp(241, 202, g));
        blendPixel(buf, idx, br, bg, bb, badgeAlpha);
      } else {
        continue;
      }

      // 2. White envelope outline/body
      const envDist = roundedRectSdf(nx, ny, 0.48, 0.53, 0.27, 0.19, 0.045);
      const envAlpha = clamp(0.5 - envDist / aa, 0, 1);
      if (envAlpha > 0) {
        // Subtle crisp white envelope fill
        blendPixel(buf, idx, 255, 255, 255, envAlpha * 0.96);

        // V-flap line carved in indigo across the top of the envelope
        const d1 = distToSegment(nx, ny, 0.23, 0.37, 0.48, 0.555);
        const d2 = distToSegment(nx, ny, 0.48, 0.555, 0.73, 0.37);
        const flapDist = Math.min(d1, d2);
        const strokeHalf = Math.max(0.022, 0.9 / size);
        const flapAlpha = clamp(0.5 - (flapDist - strokeHalf) / aa, 0, 1);
        if (flapAlpha > 0) {
          blendPixel(buf, idx, 79, 70, 229, flapAlpha * 0.95);
        }

        // Subtle bottom-left / bottom-right fold lines for larger icons
        if (size >= 48) {
          const b1 = distToSegment(nx, ny, 0.23, 0.69, 0.41, 0.515);
          const b2 = distToSegment(nx, ny, 0.73, 0.69, 0.55, 0.515);
          const foldDist = Math.min(b1, b2);
          const foldAlpha = clamp(0.5 - (foldDist - 0.012) / aa, 0, 1);
          if (foldAlpha > 0) {
            blendPixel(buf, idx, 165, 180, 252, foldAlpha * 0.55);
          }
        }
      }

      // 3. Coral/amber pulse notification dot at top-right corner of envelope
      const dotDist = Math.hypot(nx - 0.75, ny - 0.28);
      const ringAlpha = clamp(0.5 - (dotDist - 0.145) / aa, 0, 1);
      if (ringAlpha > 0) {
        blendPixel(buf, idx, 67, 56, 202, ringAlpha);
      }
      const dotAlpha = clamp(0.5 - (dotDist - 0.105) / aa, 0, 1);
      if (dotAlpha > 0) {
        blendPixel(buf, idx, 251, 146, 60, dotAlpha); // crisp amber-orange pulse dot
      }
    }
  }

  return encodePng(size, size, buf);
}

function main() {
  const outDir = path.join(__dirname, '..', 'extension', 'icons');
  fs.mkdirSync(outDir, { recursive: true });

  for (const size of [16, 48, 128]) {
    const png = renderIcon(size);
    const outPath = path.join(outDir, `icon${size}.png`);
    fs.writeFileSync(outPath, png);
    console.log(`Generated ${outPath} (${png.length} bytes)`);
  }
}

if (require.main === module) {
  main();
}

module.exports = { renderIcon, encodePng };
