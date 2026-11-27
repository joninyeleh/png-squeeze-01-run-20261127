// png-squeeze-01 — lossless PNG re-encoder.
//
// Reads each set's eight 1280x720 RGBA screenshots from /input/<id>/image.png
// and writes a smaller, exactly lossless PNG to /output/<id>/image.png.
// Node 22, no dependencies, no network. Deterministic: every decision depends
// only on the input bytes — no clock, no environment, no randomness — so two
// runs write identical bytes.
//
// Pipeline per image:
//   1. Decode with an own PNG decoder (chunk walk with CRC, inflate, unfilter).
//   2. Analyse: all opaque? all grey? at most 256 distinct colours? one
//      fully-transparent colour value no opaque pixel uses?
//   3. Try every lossless form that can hold the image exactly: palette
//      (entries by count or by luminance, transparent entries first so tRNS
//      stays short), grey / grey+alpha, RGB / RGBA, with a tRNS key instead
//      of an alpha channel when the image has a single transparent value.
//   4. Try the filters for each form: fixed 0/1/2/4, the minimum-sum
//      heuristic, the fewest-distinct-byte-pairs heuristic, and brute force
//      (every filter deflated per row against the 32 KiB already written,
//      smallest kept). Candidates are screened at zlib level 6; the three
//      smallest are re-ranked by one level-9 shot.
//   5. The winner is written six ways at level 9, memLevel 8: whole and
//      row-block-split (32 / 64 rows, so each block gets its own Huffman
//      tables), default and filtered strategies — smallest stream kept.
//      Output is one valid PNG: bit depth 8, no interlace, only
//      IHDR / PLTE / tRNS / IDAT / IEND chunks.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG container: signature, CRC-32, chunk assembly.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = (CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)) | 0;
  return (c ^ -1) >>> 0;
}

const asciiBytes = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** A PNG file of `chunks`, each [type, data]: signature, then each chunk with length and CRC. */
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(asciiBytes(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR data: width, height, bit depth 8, colour type, compression 0, filter 0, no interlace. */
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoder: chunk walk, inflate, unfilter, expand to RGBA.
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  let sawIdat = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('truncated chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} chunk CRC mismatch`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (width !== 0) throw new Error('two IHDR chunks');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`colour type ${colourType} not supported`);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported compression/filter/interlace');
    } else if (type === 'PLTE') {
      if (colourType !== 3) throw new Error('PLTE without colour type 3');
      if (sawIdat) throw new Error('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE length');
      palette = data;
    } else if (type === 'tRNS') {
      if (sawIdat) throw new Error('tRNS after IDAT');
      if (colourType === 3) {
        if (palette === null) throw new Error('tRNS before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS longer than palette');
      } else if (colourType === 0 || colourType === 2) {
        if (len !== (colourType === 0 ? 2 : 6)) throw new Error('bad tRNS length');
      } else {
        throw new Error(`tRNS with colour type ${colourType}`);
      }
      trns = data;
    } else if (type === 'IDAT') {
      sawIdat = true;
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    } else {
      throw new Error(`unsupported chunk ${type}`);
    }
  }
  if (!ended) throw new Error('no IEND');
  if (idat.length === 0) throw new Error('no IDAT');
  if (colourType === 3 && palette === null) throw new Error('palette image without PLTE');

  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error(`IDAT inflates to ${raw.length} bytes, not ${expected}`);

  // Unfilter in place, row by row.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`pixel ${i} names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: opacity, greyness, distinct colours, transparent key.
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else {
        counts.set(w, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((w) => {
    const bytes = new Uint8Array(Uint32Array.of(w).buffer);
    return { r: bytes[0], g: bytes[1], b: bytes[2], a: bytes[3], word: w, count: counts.get(w) as number };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent value (grey sample or RGB triple) the image may
 * key by tRNS instead of an alpha channel: every non-opaque pixel is that
 * exact value at alpha 0, and no opaque pixel has that value. -1 when none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Forms: palette, grey / grey+alpha, RGB / RGBA (+ tRNS key).
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | 'minsum' | 'pairs' | 'brute')[];
}

function orderPalette(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  const luminance = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const entries = orderPalette(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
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
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]) as number;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters: [] };
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

const PALETTE_FILTERS: (number | 'minsum' | 'pairs' | 'brute')[] = [0];
const PALETTE_LUM_FILTERS: (number | 'minsum' | 'pairs' | 'brute')[] = [0, 'minsum', 'brute'];
const CHANNEL_FILTERS: (number | 'minsum' | 'pairs' | 'brute')[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

/** Every lossless form that can hold the image exactly. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    byCount.filters = PALETTE_FILTERS;
    forms.push(byCount);
    const byLum = paletteForm(rgba, colours, 'luminance');
    byLum.filters = PALETTE_LUM_FILTERS;
    forms.push(byLum);
    // A palette holds a non-grey image in a third of the bytes of RGB or
    // less, so its RGB or RGBA form is not tried.
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// Filters: fixed, minimum-sum, fewest-distinct-pairs, brute force per row.
// ---------------------------------------------------------------------------

/** Row `cur` filtered by `type` into `out` (stride bytes, `bpp` bytes a pixel). */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct pairs of neighbouring bytes a filtered row holds. */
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

/** Bytes written before a row that brute force compresses its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a fixed filter type, or
 * 'minsum', 'pairs' or 'brute' — the lower type on a tie.
 */
function filterImage(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | 'minsum' | 'pairs' | 'brute',
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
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
        cost = deflateSync(trial[t], {
          level: BRUTE_LEVEL,
          memLevel: 9,
          ...(before.length === 0 ? {} : { dictionary: before }),
        }).length;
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
// Screening, re-ranking, final write.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const LEVEL9_OPTS = { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const LEVEL9_FILTERED_OPTS = { level: 9, memLevel: 8, strategy: constants.Z_FILTERED };

interface Candidate {
  form: Form;
  choice: number | 'minsum' | 'pairs' | 'brute';
  data: Uint8Array;
  screenBytes: number;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/**
 * Deflate `raw` as one zlib stream, but with a sync flush every `blockRows`
 * rows, so each block starts a new deflate block with its own Huffman tables
 * while the sliding-window dictionary is kept across blocks.
 */
function deflateSplit(
  raw: Uint8Array,
  rowLen: number,
  blockRows: number,
  opts: { level: number; memLevel: number; strategy: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const deflater = createDeflate(opts);
    const parts: Buffer[] = [];
    deflater.on('data', (chunk: Buffer) => parts.push(chunk));
    deflater.on('error', reject);
    deflater.on('end', () => resolve(Buffer.concat(parts)));
    const rows = raw.length / rowLen;
    let i = 0;
    const step = (): void => {
      if (i >= rows) {
        deflater.end();
        return;
      }
      const n = Math.min(blockRows, rows - i);
      const chunk = raw.subarray(i * rowLen, (i + n) * rowLen);
      i += n;
      if (i >= rows) {
        deflater.write(chunk, () => deflater.end());
      } else {
        deflater.write(chunk, () => deflater.flush(constants.Z_SYNC_FLUSH, step));
      }
    };
    step();
  });
}

/**
 * The smallest lossless PNG of the image: screen every form and filter at
 * zlib level 6, re-rank the three smallest with one level-9 shot each, then
 * write the winner six ways at level 9 (whole and row-block-split at 32 and
 * 64 rows, default and filtered strategies) and keep the smallest stream.
 */
async function encodeBest(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const candidates: Candidate[] = [];
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filterImage(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_OPTS);
      candidates.push({ form, choice, data, screenBytes: zlib.length + chunkBytes(form) });
    }
  }
  candidates.sort((a, b) => a.screenBytes - b.screenBytes);
  const top = candidates.slice(0, 3);

  // Re-rank the three smallest with one level-9 shot each.
  let winner: Candidate | null = null;
  let winnerZlib: Buffer | null = null;
  let winnerBytes = Infinity;
  for (const cand of top) {
    const zlib = deflateSync(cand.data, LEVEL9_OPTS);
    const bytes = zlib.length + chunkBytes(cand.form);
    if (bytes < winnerBytes) {
      winner = cand;
      winnerZlib = zlib;
      winnerBytes = bytes;
    }
  }
  const best = winner as Candidate;
  const bestData = best.data;
  const rowLen = width * best.form.bpp + 1;

  // Final write, six ways at level 9, memLevel 8. The re-rank shot already
  // is the whole / default-strategy variant.
  let smallest: Uint8Array = winnerZlib as Buffer;
  const wholeFiltered = deflateSync(bestData, LEVEL9_FILTERED_OPTS);
  if (wholeFiltered.length < smallest.length) smallest = wholeFiltered;
  for (const blockRows of [32, 64]) {
    for (const opts of [LEVEL9_OPTS, LEVEL9_FILTERED_OPTS]) {
      const split = await deflateSplit(bestData, rowLen, blockRows, opts);
      if (split.length < smallest.length) smallest = split;
    }
  }
  return pngOfForm(width, height, best.form, smallest);
}

// ---------------------------------------------------------------------------
// Entry point: one run answers all eight instances.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

async function main(): Promise<void> {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const inPath = join(INPUT_DIR, id, 'image.png');
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    const outPath = join(outDir, 'image.png');
    try {
      const bytes = new Uint8Array(readFileSync(inPath));
      const image = decodePng(bytes);
      const png = await encodeBest(image.rgba, image.width, image.height);
      writeFileSync(outPath, png);
    } catch (err) {
      // Fall back to the input's own stored PNG: exact, in the stated format.
      writeFileSync(outPath, readFileSync(inPath));
      console.error(`${id}: re-encode failed (${err instanceof Error ? err.message : String(err)}), copied input`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
