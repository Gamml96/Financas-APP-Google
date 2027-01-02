/**
 * Gera favicon, ícones PWA/apple-touch e badge da logo minimalista do Vidi:
 * dois traços arredondados sobrepostos formando um "V" coral sobre grafite.
 * Roda no prebuild; os binários gerados não ficam versionados.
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

function png(size, rgba) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function distanceToSegment(px, py, [x1, y1], [x2, y2]) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

// Traços em grade 100x100, fiéis à arte escolhida.
const PATHS = [
  [[37, 31], [57, 68], [81, 27]],
  [[24, 35], [43, 70], [47, 74], [52, 74], [57, 68]],
  [[24, 35], [24.5, 30], [27, 26.5], [31, 25], [35, 27], [37, 31]],
];
const SEGMENTS = PATHS.flatMap((path) => path.slice(1).map((point, i) => [path[i], point]));
const STROKE = 8;
const BG = [32, 40, 49]; // #202831 grafite
const CORAL = [255, 113, 93]; // #ff715d

function coverage(size) {
  const SS = 4;
  const scale = size / 100;
  const big = size * SS;
  const alpha = new Uint8Array(big * big);
  for (let y = 0; y < big; y += 1) {
    for (let x = 0; x < big; x += 1) {
      const px = (x + 0.5) / SS / scale;
      const py = (y + 0.5) / SS / scale;
      alpha[y * big + x] = SEGMENTS.some(
        ([a, b]) => distanceToSegment(px, py, a, b) <= STROKE / 2,
      ) ? 255 : 0;
    }
  }
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sum = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) sum += alpha[(y * SS + sy) * big + (x * SS + sx)];
      }
      out[y * size + x] = sum / (SS * SS) / 255;
    }
  }
  return out;
}

function iconPng(size) {
  const cov = coverage(size);
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    const a = cov[i];
    rgba[i * 4] = Math.round(CORAL[0] * a + BG[0] * (1 - a));
    rgba[i * 4 + 1] = Math.round(CORAL[1] * a + BG[1] * (1 - a));
    rgba[i * 4 + 2] = Math.round(CORAL[2] * a + BG[2] * (1 - a));
    rgba[i * 4 + 3] = 255;
  }
  return png(size, rgba);
}

function badgePng(size) {
  // Android: badge precisa ser branco sobre transparente.
  const cov = coverage(size);
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    rgba[i * 4] = 255;
    rgba[i * 4 + 1] = 255;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = Math.round(cov[i] * 255);
  }
  return png(size, rgba);
}

function ico(sizes) {
  const images = sizes.map((size) => iconPng(size));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, i) => {
    const e = 6 + i * 16;
    header[e] = size >= 256 ? 0 : size;
    header[e + 1] = size >= 256 ? 0 : size;
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(images[i].length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([header, ...images]);
}

const outputs = [
  ['public/icon-192.png', iconPng(192)],
  ['public/icon-512.png', iconPng(512)],
  ['public/icon-maskable-512.png', iconPng(512)],
  ['public/apple-touch-icon.png', iconPng(180)],
  ['public/favicon-32.png', iconPng(32)],
  ['public/favicon-16.png', iconPng(16)],
  ['public/favicon.ico', ico([16, 32, 48])],
  ['public/badge-96.png', badgePng(96)],
];
for (const [path, data] of outputs) {
  writeFileSync(path, data);
  console.log(`${path} gerado:`, data.length, 'bytes');
}
