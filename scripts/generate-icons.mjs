/**
 * Gera os ícones do PWA (192/512): "V" branco sobre fundo índigo do tema.
 * Roda no prebuild para os PNGs não precisarem ficar versionados.
 * Uso: node scripts/generate-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

function crc32(buf) {
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function makeIcon(SIZE) {
  const SS = 4;
  const scale = SIZE / 96;
  const STROKE = 13 * scale;
  const segments = [
    [27, 20, 48, 74],
    [69, 20, 48, 74],
  ].map((s) => s.map((v) => v * scale));
  const big = SIZE * SS;
  const alpha = new Uint8Array(big * big);
  for (let y = 0; y < big; y += 1) {
    for (let x = 0; x < big; x += 1) {
      const px = (x + 0.5) / SS;
      const py = (y + 0.5) / SS;
      alpha[y * big + x] = segments.some(
        ([x1, y1, x2, y2]) => distanceToSegment(px, py, x1, y1, x2, y2) <= STROKE / 2,
      )
        ? 255
        : 0;
    }
  }
  const BG = [79, 70, 229]; // índigo do tema (#4f46e5)
  const out = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      let sum = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) sum += alpha[(y * SS + sy) * big + (x * SS + sx)];
      }
      const a = sum / (SS * SS) / 255;
      const i = (y * SIZE + x) * 4;
      out[i] = Math.round(255 * a + BG[0] * (1 - a));
      out[i + 1] = Math.round(255 * a + BG[1] * (1 - a));
      out[i + 2] = Math.round(255 * a + BG[2] * (1 - a));
      out[i + 3] = 255;
    }
  }
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  for (let y = 0; y < SIZE; y += 1) {
    raw[y * (SIZE * 4 + 1)] = 0;
    out.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [192, 512]) {
  const png = makeIcon(size);
  writeFileSync(`public/icon-${size}.png`, png);
  console.log(`public/icon-${size}.png gerado:`, png.length, 'bytes');
}
