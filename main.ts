// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the
// smallest lossless PNG. Pure Node 22 stdlib (node:fs, node:path, node:zlib).
// Pipeline per image: decode the stored PNG, reduce the colour type
// (palette / grey / RGB / RGBA, whichever is smallest), pick the best of the
// five PNG filters per scanline by least absolute filtered value, and deflate
// at level 9 (default and filtered strategies, smallest wins).
// Deterministic: no clock, no environment reads beyond the input/output
// directories, no randomness; every tie is broken by a fixed order.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 (PNG chunk checksums) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------- PNG decode (8-bit, non-interlaced) ----------
interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array; // width * height * 4
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf: Uint8Array): Decoded {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Uint8Array[] = [];
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  while (pos + 8 <= buf.length) {
    const len =
      (buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const raw = inflateSync(concat(idat));
  // channels per pixel and bytes per pixel of the stored rows
  let ch: number;
  if (colorType === 0) ch = 1;
  else if (colorType === 2) ch = 3;
  else if (colorType === 3) ch = 1;
  else if (colorType === 4) ch = 2;
  else if (colorType === 6) ch = 4;
  else throw new Error('unsupported colour type ' + colorType);
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  let prevStored: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    // Unfilter into a row of stored channels, then expand to RGBA.
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prevStored ? prevStored[x] : 0;
      const c = prevStored && x >= ch ? prevStored[x - ch] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[x] = v;
    }
    prevStored = cur;
    const out = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    if (colorType === 6) {
      out.set(cur);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        out[x * 4] = cur[x * 3];
        out[x * 4 + 1] = cur[x * 3 + 1];
        out[x * 4 + 2] = cur[x * 3 + 2];
        out[x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        out[x * 4] = cur[x];
        out[x * 4 + 1] = cur[x];
        out[x * 4 + 2] = cur[x];
        out[x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        out[x * 4] = cur[x * 2];
        out[x * 4 + 1] = cur[x * 2];
        out[x * 4 + 2] = cur[x * 2];
        out[x * 4 + 3] = cur[x * 2 + 1];
      }
    } else {
      // palette
      const pal = plte ?? new Uint8Array(0);
      for (let x = 0; x < width; x++) {
        const idx = cur[x] * 3;
        out[x * 4] = pal[idx] ?? 0;
        out[x * 4 + 1] = pal[idx + 1] ?? 0;
        out[x * 4 + 2] = pal[idx + 2] ?? 0;
        out[x * 4 + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------- PNG encode: one colour model, adaptive filters, zlib level 9 ----------
// A candidate is raw scanline bytes (filter byte + filtered row per line)
// plus the IHDR colour type and optional PLTE/tRNS chunks.
interface Candidate {
  colorType: number;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  variants: Uint8Array[];
}

function filterRows(
  raw: Uint8Array, // unfiltered scanline bytes, height * stride
  width: number,
  height: number,
  bpp: number,
): Uint8Array[] {
  // Six variants from one pass over the rows: the adaptive pick (per-row
  // least absolute filtered value) and one fixed filter each. The caller
  // ranks them by a cheap level-1 deflate: a per-byte entropy estimate
  // cannot see the long cross-row matches an unfiltered flat image keeps,
  // so it mis-ranks the fixed-None variant on transparent captures.
  const stride = width * bpp;
  const n = height * (stride + 1);
  const bufs: Uint8Array[] = [];
  for (let f = 0; f < 6; f++) bufs.push(new Uint8Array(n));
  const rowBufs: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) rowBufs.push(new Uint8Array(stride));
  const scores = new Float64Array(5);
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : raw.subarray((y - 1) * stride, y * stride);
    scores[0] = 0;
    scores[1] = 0;
    scores[2] = 0;
    scores[3] = 0;
    scores[4] = 0;
    for (let x = 0; x < stride; x++) {
      const v = row[x];
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      const f0 = v;
      const f1 = (v - a) & 0xff;
      const f2 = (v - b) & 0xff;
      const f3 = (v - ((a + b) >> 1)) & 0xff;
      const f4 = (v - paeth(a, b, c)) & 0xff;
      rowBufs[0][x] = f0;
      rowBufs[1][x] = f1;
      rowBufs[2][x] = f2;
      rowBufs[3][x] = f3;
      rowBufs[4][x] = f4;
      scores[0] += f0 >= 128 ? 256 - f0 : f0;
      scores[1] += f1 >= 128 ? 256 - f1 : f1;
      scores[2] += f2 >= 128 ? 256 - f2 : f2;
      scores[3] += f3 >= 128 ? 256 - f3 : f3;
      scores[4] += f4 >= 128 ? 256 - f4 : f4;
    }
    let best = 0;
    for (let f = 1; f < 5; f++) if (scores[f] < scores[best]) best = f;
    const o = y * (stride + 1);
    for (let f = 0; f < 5; f++) {
      bufs[f + 1][o] = f;
      bufs[f + 1].set(rowBufs[f], o + 1);
    }
    bufs[0][o] = best;
    bufs[0].set(rowBufs[best], o + 1);
  }
  return bufs;
}

function buildCandidates(img: Decoded): Candidate[] {
  const { width, height, rgba } = img;
  const n = width * height;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const cands: Candidate[] = [];
  const addRaw = (
    colorType: number,
    bpp: number,
    plte: Uint8Array | null,
    trns: Uint8Array | null,
    fill: (raw: Uint8Array) => void,
  ) => {
    const raw = new Uint8Array(width * height * bpp);
    fill(raw);
    cands.push({ colorType, plte, trns, variants: filterRows(raw, width, height, bpp) });
  };

  // Palette (<=256 distinct colours), entries ordered by frequency desc,
  // ties by colour value ascending (deterministic).
  if (counts.size <= 256) {
    const entries = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
    const index = new Map<number, number>();
    const plte = new Uint8Array(entries.length * 3);
    const alphaVals: number[] = [];
    let needTrns = false;
    entries.forEach(([key,], i) => {
      index.set(key, i);
      plte[i * 3] = (key >> 24) & 0xff;
      plte[i * 3 + 1] = (key >> 16) & 0xff;
      plte[i * 3 + 2] = (key >> 8) & 0xff;
      const a = key & 0xff;
      alphaVals.push(a);
      if (a !== 255) needTrns = true;
    });
    // tRNS: trailing 255s may be omitted.
    let trns: Uint8Array | null = null;
    if (needTrns) {
      let last = alphaVals.length - 1;
      while (last > 0 && alphaVals[last] === 255) last--;
      trns = new Uint8Array(alphaVals.slice(0, last + 1));
    }
    addRaw(3, 1, plte, trns, (raw) => {
      for (let i = 0; i < n; i++) {
        const key =
          (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
        raw[i] = index.get(key) ?? 0;
      }
    });
  }
  // Grey (opaque -> type 0, else type 4).
  if (grey) {
    if (opaque) {
      addRaw(0, 1, null, null, (raw) => {
        for (let i = 0; i < n; i++) raw[i] = rgba[i * 4];
      });
    } else {
      addRaw(4, 2, null, null, (raw) => {
        for (let i = 0; i < n; i++) {
          raw[i * 2] = rgba[i * 4];
          raw[i * 2 + 1] = rgba[i * 4 + 3];
        }
      });
    }
  }
  // RGB (opaque, non-grey) / RGBA (only when transparency is present:
  // an opaque image's RGB stream is a quarter smaller than its RGBA one,
  // and a grey image's 1-byte stream smaller still).
  if (opaque && !grey) {
    addRaw(2, 3, null, null, (raw) => {
      for (let i = 0; i < n; i++) {
        raw[i * 3] = rgba[i * 4];
        raw[i * 3 + 1] = rgba[i * 4 + 1];
        raw[i * 3 + 2] = rgba[i * 4 + 2];
      }
    });
  }
  if (!opaque) {
    addRaw(6, 4, null, null, (raw) => raw.set(rgba));
  }
  return cands;
}

function encodePng(img: Decoded, cand: Candidate, filtered: Uint8Array): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, img.width);
  dv.setUint32(4, img.height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = cand.colorType;
  const parts: Uint8Array[] = [sig, chunk('IHDR', ihdr)];
  if (cand.plte) parts.push(chunk('PLTE', cand.plte));
  if (cand.trns) parts.push(chunk('tRNS', cand.trns));
  // One zlib stream; try default and filtered strategies at level 9.
  let best: Uint8Array | null = null;
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED_STRATEGY]) {
    const z = deflateSync(filtered, { level: 9, memLevel: 9, strategy });
    if (!best || z.length < best.length) best = z;
  }
  parts.push(chunk('IDAT', best as Uint8Array));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

function squeezeOne(buf: Uint8Array): Uint8Array {
  const img = decodePng(buf);
  let best: Uint8Array | null = null;
  for (const cand of buildCandidates(img)) {
    // Rank this candidate's filter variants by a level-1 deflate (fast,
    // and it sees the cross-row matches an entropy estimate misses),
    // then deflate only the best two at level 9 and keep the smallest.
    const ranked = cand.variants
      .map((data) => ({ data, size: deflateSync(data, { level: 1 }).length }))
      .sort((a, b) => a.size - b.size)
      .slice(0, 2);
    for (const v of ranked) {
      const png = encodePng(img, cand, v.data);
      if (!best || png.length < best.length) best = png;
    }
  }
  return best as Uint8Array;
}

// ---------- main: every instance of the set in one run ----------
for (const id of readdirSync(I).sort()) {
  const image = readFileSync(join(I, id, 'image.png'));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeezeOne(new Uint8Array(image)));
}
