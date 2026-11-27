// png-squeeze-01 — a lossless PNG recompressor for 1280x720 screenshots.
//
// Reads each /input/<id>/image.png (a stored RGBA PNG), re-encodes it as the
// smallest lossless PNG it can, and writes /output/<id>/image.png.
//
// How it wins bytes, in order of value:
//   1. Colour-type reduction: palette (<=256 colours), grey, or RGB when the
//      image is opaque, and a tRNS key when a single fully-transparent value
//      is the only non-opaque colour. A palette form is a third of the bytes
//      of RGBA or less.
//   2. Per-row filter choice: for every row, the filter (None/Sub/Up/Average/
//      Paeth) that compresses best, chosen by actually trial-compressing each
//      candidate row (brute force) or by cheap heuristics (minimum absolute
//      sum, fewest distinct byte pairs).
//   3. A strong DEFLATE: the winning filtered stream is re-encoded at zlib
//      level 9 under several strategies and the smallest kept.
//
// Deterministic: no clock, no randomness, no environment-dependent choices.
// The same input always produces the same output bytes. Node 22, stdlib only.

import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (PNG polynomial 0xEDB88320), table built once at startup.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunk writing. Only IHDR, PLTE, tRNS, IDAT, IEND are ever emitted.
// ---------------------------------------------------------------------------

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(out.subarray(4, 8), 0);
  crcInput.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  let total = 8;
  for (const [type, data] of chunks) {
    const c = chunk(type, data);
    parts.push(c);
    total += c.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA. Handles colour types 0, 2, 3, 4, 6 at bit depth 8,
// non-interlaced, all five filters. Returns null when the file is not a PNG
// this contest would read.
// ---------------------------------------------------------------------------

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paethPredictor(left: number, above: number, upLeft: number): number {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function unfilterRow(filter: number, row: Uint8Array, prev: Uint8Array | null, bpp: number): void {
  // In place: turns filtered bytes into raw samples.
  if (filter === 0) return;
  if (filter === 1) {
    for (let i = bpp; i < row.length; i++) row[i] = (row[i] + row[i - bpp]) & 0xff;
  } else if (filter === 2) {
    if (prev !== null) for (let i = 0; i < row.length; i++) row[i] = (row[i] + prev[i]) & 0xff;
  } else if (filter === 3) {
    for (let i = 0; i < row.length; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev !== null ? prev[i] : 0;
      row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
    }
  } else if (filter === 4) {
    for (let i = 0; i < row.length; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev !== null ? prev[i] : 0;
      const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
      row[i] = (row[i] + paethPredictor(left, up, upLeft)) & 0xff;
    }
  }
}

function decodePng(bytes: Uint8Array): DecodedImage | null {
  if (bytes.length < 8) return null;
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  const idatParts: Uint8Array[] = [];
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  let idatLen = 0;
  while (pos + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (pos + 12 + len > bytes.length) return null;
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      idatParts.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) return null;
  if (colourType !== 0 && colourType !== 2 && colourType !== 3 && colourType !== 4 && colourType !== 6) return null;
  const idat = new Uint8Array(idatLen);
  let at = 0;
  for (const p of idatParts) {
    idat.set(p, at);
    at += p.length;
  }
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(idat));
  } catch {
    return null;
  }
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) return null;
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    out.set(row);
    if (filter < 0 || filter > 4) return null;
    unfilterRow(filter, out, prev, channels);
    prev = out;
  }
  // Expand samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Palette.
    if (plte === null) return null;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= plte.length) return null;
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, colour census, transparent key.
// ---------------------------------------------------------------------------

interface ColourEntry {
  word: number; // (r << 24) | (g << 16) | (b << 8) | a, as an unsigned 32-bit int
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: ColourEntry[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, ColourEntry>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const entry = counts.get(word);
      if (entry === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, { word, r, g, b, a, count: 1 });
      } else {
        entry.count++;
      }
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

// The one fully-transparent value (grey level or RGB) the image may key by
// tRNS instead of carrying an alpha channel: every pixel is opaque or that
// exact value at alpha 0, and no opaque pixel shares the value.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in a channel colour type (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba: Uint8Array, colourType: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms. Transparent entries come first (so tRNS stays short), then
// by count (most used first) or by luminance (smooth gradients stay smooth).
// ---------------------------------------------------------------------------

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: ColourEntry[], order: 'count' | 'luminance'): PaletteForm {
  const luminance = (c: ColourEntry): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word)!;
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// PNG filters. filterRow writes one row's filtered bytes (no filter byte).
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    if (prev === null) out.set(cur);
    else for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev !== null ? prev[i] : 0;
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev !== null ? prev[i] : 0;
      const upLeft = i >= bpp && prev !== null ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paethPredictor(left, up, upLeft)) & 0xff;
    }
  }
}

// Sum of absolute values of the bytes read as signed (-128..127): the PNG
// spec's minimum-sum heuristic for picking a row's filter.
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a row holds (fewer pairs
// usually means a more compressible row).
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Build the filtered image (one filter byte + filtered row per row) for a
// form's samples under a filter choice.
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Forms and the screen: every form the image can take, each weighed by zlib.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

function formsOf(rgba: Uint8Array, info: Analysis): Form[] {
  const forms: Form[] = [];
  if (info.colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, info.colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 1, 2, 4, 'minsum', 'brute'],
      });
    }
    if (!info.grey) return forms;
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (info.grey) {
    colourType = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

interface Screened {
  form: Form;
  data: Uint8Array;
  bytes: number;
}

// Screen every form x filter choice at zlib level 6; keep the smallest.
function screen(rgba: Uint8Array, info: Analysis, width: number, height: number): Screened {
  let best: Screened | null = null;
  for (const form of formsOf(rgba, info)) {
    const overhead = chunkOverhead(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  return best!;
}

// Re-encode the screened winner's filtered data at level 9 under several
// strategies; keep the smallest stream.
function finalEncode(data: Uint8Array): Uint8Array {
  const candidates: { level: number; memLevel: number; strategy: number }[] = [
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_HUFFMAN_ONLY },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_RLE },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_FILTERED },
  ];
  let best: Uint8Array | null = null;
  for (const opts of candidates) {
    const out = deflateSync(data, opts);
    if (best === null || out.length < best.length) best = out;
  }
  return best!;
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const info = analyse(rgba);
  const winner = screen(rgba, info, width, height);
  const stream = finalEncode(winner.data);
  const form = winner.form;
  const chunks: [string, Uint8Array][] = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Entry point: compress every /input/<id>/image.png into /output/<id>/.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = join(INPUT_DIR, id, 'image.png');
  let bytes: Buffer;
  try {
    bytes = readFileSync(src);
  } catch {
    continue;
  }
  const image = decodePng(new Uint8Array(bytes));
  if (image === null) throw new Error(`${id}/image.png: unreadable PNG`);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
