import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(__dirname, '../assets');
const SIZE = 256;

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function wrapIcoFromPng(pngBuf, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(1, 4); // image count

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(6 + 16, 12); // offset

  return Buffer.concat([header, entry, pngBuf]);
}

function renderIconPixels(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = 16;
  const radius = 48;
  const cx = size / 2;
  const cy = size / 2;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      // Rounded square SDF
      const rx = Math.max(Math.abs(x - cx) - (size / 2 - pad - radius), 0);
      const ry = Math.max(Math.abs(y - cy) - (size / 2 - pad - radius), 0);
      const dist = Math.hypot(rx, ry) - radius;

      if (dist > 1) {
        rgba[idx + 3] = 0;
        continue;
      }

      const alpha = dist <= 0 ? 255 : Math.max(0, Math.min(255, Math.round((1 - dist) * 255)));

      // Subtle dark slate gradient background (#0f172a -> #16233b)
      const grad = y / size;
      let r = Math.round(15 + grad * 10);
      let g = Math.round(23 + grad * 14);
      let b = Math.round(42 + grad * 22);

      // Subtle inner border ring
      if (dist > -4.5 && dist <= -0.5) {
        r = 56;
        g = 189;
        b = 248;
      }

      // Draw crisp cyan chevron + lead node emblem (Agent Fleet formation)
      const nx = (x - cx) / (size / 2);
      const ny = (y - cy) / (size / 2);

      const inLeadChevron =
        ny > -0.46 &&
        ny < 0.08 &&
        Math.abs(Math.abs(nx) - (ny + 0.44) * 0.85) < 0.085;
      const inWingChevron =
        ny > -0.04 &&
        ny < 0.46 &&
        Math.abs(Math.abs(nx) - (ny + 0.04) * 0.95) < 0.085;
      const inCenterDot = Math.hypot(nx, ny + 0.14) < 0.095;

      if (inLeadChevron || inCenterDot) {
        r = 56;
        g = 189;
        b = 248;
      } else if (inWingChevron) {
        r = 52;
        g = 211;
        b = 153;
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = alpha;
    }
  }
  return rgba;
}

fs.mkdirSync(assetsDir, { recursive: true });
const pngBuf = encodePng(SIZE, SIZE, renderIconPixels(SIZE));
const icoBuf = wrapIcoFromPng(pngBuf, SIZE);
fs.writeFileSync(path.join(assetsDir, 'icon.png'), pngBuf);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), icoBuf);
console.log('[desktop] generated assets/icon.png and assets/icon.ico');
