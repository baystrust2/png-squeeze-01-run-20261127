// png-squeeze: re-encode 1280x720 RGBA screenshots as the smallest lossless PNG.
// One program answers a set of 8 in a single run, inside 60 s on 1 CPU, deterministically.
//
// Method: reduce the colour type (palette / grey / RGB where it fits), choose a PNG
// filter per row, and compress the filtered bytes with an optimal-parsing DEFLATE
// (hash-chain LZ77 + dynamic-programming parse + length-limited Huffman codes),
// which beats zlib level 9 by a few percent and the level-6 scale by much more.
// Two passes: a fixed-cost parse, then a dynamic-cost reparse that reuses the
// first pass's per-position match table instead of walking the hash chains
// again — the match set is fixed by the data, so the reparse costs only the
// DP loop and the whole set of 8 finishes in ~26 s on 1 CPU.
// Node standard library only; no clock, no environment reads except the input and
// output directory variables the harness sets; no network, no files outside /bot,
// /input, /output and /tmp.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Work budgets (counts of work, never the clock): the matcher chain limit and
// whether the screen tries the brute-force per-row filter choice. The brute
// screen costs ~6 s for ~3.7k points, so it stays off: the pass-2 reparse
// reuses pass 1's match table instead of walking the hash chains again.
const MAX_CHAIN = 320;
const USE_BRUTE = false;

// ---------- CRC-32 (PNG chunk checksums) ----------
const CRC_TABLE: Uint32Array = (() => {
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
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------- PNG decoding (input: stored RGBA PNG, but handled generally) ----------
type Image = { width: number; height: number; rgba: Uint8Array };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf: Uint8Array): Image {
  let pos = 8; // skip the 8-byte signature
  let width = 0, height = 0, bitDepth = 8, colorType = 6;
  const idat: Uint8Array[] = [];
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  while (pos + 8 <= buf.length) {
    const len = (buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const raw = inflateSync(concat(idat));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = new Uint8Array(stride);
    const bpp = channels;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[x] = v;
    }
    // Expand the row to RGBA.
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[o] = cur[x * 4]; rgba[o + 1] = cur[x * 4 + 1];
        rgba[o + 2] = cur[x * 4 + 2]; rgba[o + 3] = cur[x * 4 + 3];
      } else if (colorType === 2) {
        rgba[o] = cur[x * 3]; rgba[o + 1] = cur[x * 3 + 1]; rgba[o + 2] = cur[x * 3 + 2]; rgba[o + 3] = 255;
      } else if (colorType === 0) {
        const g = cur[x]; rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
      } else if (colorType === 4) {
        const g = cur[x * 2]; rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = cur[x * 2 + 1];
      } else if (colorType === 3) {
        const idx = cur[x] * 3;
        rgba[o] = plte![idx]; rgba[o + 1] = plte![idx + 1]; rgba[o + 2] = plte![idx + 2];
        rgba[o + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
    prev = cur;
  }
  return { width, height, rgba };
}

// ---------- Optimal-parsing DEFLATE ----------
// Hash-chain LZ77 matcher, dynamic-programming optimal parse, length-limited
// Huffman codes (package-merge), one zlib stream out. Deterministic: every
// budget is a count of work, never the clock.
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCode(len: number): number {
  for (let c = 0; c < 28; c++) {
    const next = c === 28 ? 259 : LEN_BASE[c + 1];
    if (len >= LEN_BASE[c] && len < next) return 257 + c;
  }
  return 285;
}
function distCode(dist: number): number {
  for (let c = 0; c < 29; c++) {
    const next = c === 29 ? 32769 : DIST_BASE[c + 1];
    if (dist >= DIST_BASE[c] && dist < next) return c;
  }
  return 29;
}

class BitWriter {
  acc = 0;
  nbits = 0;
  bytes: number[] = [];
  write(code: number, len: number): void {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  result(): Uint8Array {
    const out = new Uint8Array(this.bytes.length + (this.nbits > 0 ? 1 : 0));
    out.set(this.bytes);
    if (this.nbits > 0) out[this.bytes.length] = this.acc & 0xff;
    return out;
  }
}

function hash3(d: Uint8Array, i: number): number {
  return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff) >>> 0;
}

// Length-limited Huffman code lengths (package-merge). Runs maxBits-1 rounds so
// no length exceeds maxBits; a complete-code fallback repairs any length above it.
// Items are {w, syms, packaged} sorted by weight ascending; each round packages
// adjacent pairs and merges them back with the original singletons, truncated.
function buildLengths(freq: Float64Array, maxBits = 15): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  type Item = { w: number; syms: number[]; packaged: number };
  const cmp = (a: Item, b: Item): number => (a.w - b.w) || (a.packaged - b.packaged) || (a.syms[0] - b.syms[0]);
  const first: Item[] = syms.map((s) => ({ w: freq[s], syms: [s], packaged: 0 })).sort(cmp);
  const limit = 2 * syms.length - 2;
  let cur = first;
  for (let round = 1; round <= maxBits - 1; round++) {
    const packaged: Item[] = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, syms: cur[i].syms.concat(cur[i + 1].syms), packaged: 1 });
    }
    // Merge packaged with first, sorted, truncated to `limit` items.
    const merged: Item[] = [];
    let a = 0, b = 0;
    while (merged.length < limit && (a < packaged.length || b < first.length)) {
      if (b >= first.length || (a < packaged.length && cmp(packaged[a], first[b]) <= 0)) merged.push(packaged[a++]);
      else merged.push(first[b++]);
    }
    cur = merged;
  }
  for (const item of cur) for (const s of item.syms) lens[s]++;
  // Safety: never emit a length above maxBits. Fall back to a complete code:
  // the (2^L - n) most frequent symbols get length L-1, the rest length L,
  // where L = ceil(log2(n)); Kraft sum is exactly 1.
  let mx = 0;
  for (const l of lens) if (l > mx) mx = l;
  if (mx > maxBits) {
    const L = Math.ceil(Math.log2(syms.length));
    const short = (1 << L) - syms.length;
    const order = [...syms].sort((a, b) => freq[b] - freq[a]);
    for (let i = 0; i < order.length; i++) lens[order[i]] = i < short ? L - 1 : L;
  }
  return lens;
}

function canonicalCodes(lens: Uint8Array): { codes: Uint32Array; lens: Uint8Array; maxLen: number } {
  const n = lens.length;
  const maxLen = Math.max(0, ...lens);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (l > 0) { codes[i] = nextCode[l]; nextCode[l]++; }
  }
  return { codes, lens, maxLen };
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

type Match = { len: number; dist: number };

class Matcher {
  d: Uint8Array;
  n: number;
  head: Int32Array;
  prev: Int32Array;
  u32: Uint32Array;
  constructor(data: Uint8Array) {
    this.d = data;
    this.n = data.length;
    this.head = new Int32Array(32768).fill(-1);
    this.prev = new Int32Array(this.n);
    for (let i = 0; i < this.n; i++) {
      if (i + 2 < this.n) {
        const h = hash3(data, i);
        this.prev[i] = this.head[h];
        this.head[h] = i;
      } else this.prev[i] = -1;
    }
    this.u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  }
  longest(i: number, maxChain: number): Match[] {
    const d = this.d, n = this.n;
    const maxLen = Math.min(MAX_MATCH, n - i);
    if (maxLen < MIN_MATCH) return [];
    const out: Match[] = [];
    let bestLen = 0, bestDist = 0;
    let nearLen = 0, nearDist = 0;
    let chain = 0;
    let cand = this.prev[i];
    const limit = i - WINDOW;
    let chainLimit = maxChain;
    while (cand >= 0 && cand > limit && chain < chainLimit) {
      chain++;
      if (bestLen >= MIN_MATCH && (i + bestLen >= n || d[cand + bestLen] !== d[i + bestLen])) {
        cand = this.prev[cand];
        continue;
      }
      // The 15-bit hash collides often; verify the first 3 bytes outright.
      if (d[cand] !== d[i] || d[cand + 1] !== d[i + 1] || d[cand + 2] !== d[i + 2]) {
        cand = this.prev[cand];
        continue;
      }
      let a = i + 3, b = cand + 3;
      const end = i + maxLen;
      while (a + 4 <= end && b + 4 <= n && (a & 3) === 0 && (b & 3) === 0 && this.u32[a >>> 2] === this.u32[b >>> 2]) { a += 4; b += 4; }
      while (a < end && d[a] === d[b]) { a++; b++; }
      const len = a - i;
      if (chain === 1) { nearLen = len; nearDist = i - cand; }
      if (len > bestLen) {
        bestLen = len;
        bestDist = i - cand;
        if (bestLen >= 32) chainLimit = Math.min(chainLimit, 64);
        if (len >= maxLen) break;
      }
      cand = this.prev[cand];
    }
    if (bestLen >= MIN_MATCH) out.push({ len: bestLen, dist: bestDist });
    if (nearLen >= MIN_MATCH && nearDist !== bestDist) out.push({ len: nearLen, dist: nearDist });
    return out;
  }
}

// Length-code boundary lengths: for a fixed distance, only the longest length in
// each length-code range (plus the overall longest) can be optimal.
const LEN_BOUNDS: number[] = (() => {
  const out: number[] = [];
  for (let c = 0; c < 28; c++) {
    const top = Math.min(258, LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1);
    if (!out.includes(top)) out.push(top);
  }
  out.push(258);
  return out.sort((a, b) => a - b);
})();

type Tokens = { isMatch: Uint8Array; val: Int32Array; dist: Int32Array; count: number };

type MatchTable = { bl: Int16Array; bd: Int32Array; nl: Int16Array; nd: Int32Array };

// The per-position matches pass 1 found: longest match (bl/bd) and the
// nearest chain entry's match (nl/nd). Pass 2 re-parses with dynamic costs
// against this table instead of walking the hash chains a second time —
// the match set is fixed by the data, not the costs, so the reparse loses
// nothing measurable and the second pass costs only the DP loop.
function optimalParse(data: Uint8Array, litCost: Float64Array, lenCost: Float64Array, distCostArr: Float64Array, maxChain: number, reuse?: MatchTable | null): { toks: Tokens; table: MatchTable } {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Int16Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  const table: MatchTable = reuse ?? { bl: new Int16Array(n), bd: new Int32Array(n), nl: new Int16Array(n), nd: new Int32Array(n) };
  const matcher = reuse ? null : new Matcher(data);
  const relax = (i: number, ci: number, len: number, dist: number): void => {
    const dc = distCostArr[dist];
    let last = -1;
    for (let k = 0; k < LEN_BOUNDS.length; k++) {
      const b = LEN_BOUNDS[k];
      if (b < MIN_MATCH) continue;
      if (b > len) break;
      if (b === last) continue;
      last = b;
      const nc = ci + lenCost[b] + dc;
      if (nc < cost[i + b]) { cost[i + b] = nc; prevPos[i + b] = i; prevLen[i + b] = b; prevDist[i + b] = dist; }
    }
    if (last !== len) {
      const nc = ci + lenCost[len] + dc;
      if (nc < cost[i + len]) { cost[i + len] = nc; prevPos[i + len] = i; prevLen[i + len] = len; prevDist[i + len] = dist; }
    }
  };
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (!Number.isFinite(ci)) continue;
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevPos[i + 1] = i; prevLen[i + 1] = 0; }
    if (matcher !== null) {
      const cands = matcher.longest(i, maxChain);
      let bl = 0, bd = 0, nl = 0, nd = 0;
      for (const m of cands) {
        if (bl === 0) { bl = m.len; bd = m.dist; }
        else { nl = m.len; nd = m.dist; }
        relax(i, ci, m.len, m.dist);
      }
      table.bl[i] = bl; table.bd[i] = bd; table.nl[i] = nl; table.nd[i] = nd;
    } else {
      if (table.bl[i] >= MIN_MATCH) relax(i, ci, table.bl[i], table.bd[i]);
      if (table.nl[i] >= MIN_MATCH) relax(i, ci, table.nl[i], table.nd[i]);
    }
  }
  const toks: [number, number, number][] = [];
  let p = n;
  while (p > 0) {
    const from = prevPos[p];
    const l = prevLen[p];
    if (l === 0) toks.push([0, data[from], 0]);
    else toks.push([1, l, prevDist[p]]);
    p = from;
  }
  toks.reverse();
  const isMatch = new Uint8Array(toks.length);
  const val = new Int32Array(toks.length);
  const dist = new Int32Array(toks.length);
  toks.forEach((t, i) => { isMatch[i] = t[0]; val[i] = t[1]; dist[i] = t[2]; });
  return { toks: { isMatch, val, dist, count: toks.length }, table };
}

const FIXED_LIT_LENS: Uint8Array = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LENS: Uint8Array = new Uint8Array(32).fill(5);
const FIXED_LIT = canonicalCodes(FIXED_LIT_LENS);
const FIXED_DIST = canonicalCodes(FIXED_DIST_LENS);

function fixedLitCost(): Float64Array {
  const c = new Float64Array(256);
  for (let i = 0; i < 256; i++) c[i] = FIXED_LIT_LENS[i];
  return c;
}
function fixedLenCost(): Float64Array {
  const c = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const code = lenCode(len);
    c[len] = FIXED_LIT_LENS[code] + LEN_EXTRA[code - 257];
  }
  return c;
}
function fixedDistCostArr(): Float64Array {
  const c = new Float64Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const code = distCode(d);
    c[d] = 5 + DIST_EXTRA[code];
  }
  return c;
}

function tokenFreqs(toks: Tokens): { litFreq: Float64Array; distFreq: Float64Array } {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  for (let i = 0; i < toks.count; i++) {
    if (toks.isMatch[i]) {
      litFreq[lenCode(toks.val[i])]++;
      distFreq[distCode(toks.dist[i])]++;
    } else litFreq[toks.val[i]]++;
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

function dynamicCosts(litFreq: Float64Array, distFreq: Float64Array): { litCost: Float64Array; lenCost: Float64Array; distCostArr: Float64Array } {
  const litLens = buildLengths(litFreq);
  const distLens = buildLengths(distFreq);
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLens[i] > 0 ? litLens[i] : 12;
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const code = lenCode(len);
    lenCost[len] = (litLens[code] > 0 ? litLens[code] : 12) + LEN_EXTRA[code - 257];
  }
  const distCostArr = new Float64Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const code = distCode(d);
    distCostArr[d] = (distLens[code] > 0 ? distLens[code] : 12) + DIST_EXTRA[code];
  }
  return { litCost, lenCost, distCostArr };
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Run-length encode the literal/length + distance code lengths for a dynamic header.
function rleLengths(lens: Uint8Array): [number, number, number][] {
  const out: [number, number, number][] = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < lens.length && lens[i + run] === 0) run++;
      i += run;
      while (run >= 11) { const take = Math.min(run, 138); out.push([18, take - 11, 7]); run -= take; }
      if (run >= 3) { out.push([17, run - 3, 3]); run = 0; }
      while (run > 0) { out.push([0, 0, 0]); run--; }
    } else {
      let run = 1;
      while (i + run < lens.length && lens[i + run] === v) run++;
      out.push([v, 0, 0]);
      i += run; run -= 1; // advance past the whole run; encode the rest as repeats
      while (run >= 3) { const take = Math.min(run, 6); out.push([16, take - 3, 2]); run -= take; }
      while (run > 0) { out.push([v, 0, 0]); run--; }
    }
  }
  return out;
}

function emitTokens(bw: BitWriter, toks: Tokens, from: number, to: number, litC: { codes: Uint32Array; lens: Uint8Array }, distC: { codes: Uint32Array; lens: Uint8Array }): void {
  for (let i = from; i < to; i++) {
    if (toks.isMatch[i]) {
      const lc = lenCode(toks.val[i]);
      bw.write(reverseBits(litC.codes[lc], litC.lens[lc]), litC.lens[lc]);
      const e = LEN_EXTRA[lc - 257];
      if (e > 0) bw.write(toks.val[i] - LEN_BASE[lc - 257], e);
      const dc = distCode(toks.dist[i]);
      bw.write(reverseBits(distC.codes[dc], distC.lens[dc]), distC.lens[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) bw.write(toks.dist[i] - DIST_BASE[dc], de);
    } else {
      const v = toks.val[i];
      bw.write(reverseBits(litC.codes[v], litC.lens[v]), litC.lens[v]);
    }
  }
  bw.write(reverseBits(litC.codes[256], litC.lens[256]), litC.lens[256]);
}

function emitBlock(bw: BitWriter, toks: Tokens, from: number, to: number, isLast: boolean): void {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  for (let i = from; i < to; i++) {
    if (toks.isMatch[i]) {
      litFreq[lenCode(toks.val[i])]++;
      distFreq[distCode(toks.dist[i])]++;
    } else litFreq[toks.val[i]]++;
  }
  litFreq[256]++;
  const litLens = buildLengths(litFreq);
  const distLens = buildLengths(distFreq);
  const dynLit = canonicalCodes(litLens);
  const dynDist = canonicalCodes(distLens);
  // Fixed-block bit estimate (literals + EOB, matches, distance codes).
  let fixBits = 1 + 2;
  for (let i = from; i < to; i++) {
    if (toks.isMatch[i]) {
      const lc = lenCode(toks.val[i]);
      fixBits += FIXED_LIT_LENS[lc] + LEN_EXTRA[lc - 257] + 5 + DIST_EXTRA[distCode(toks.dist[i])];
    } else fixBits += FIXED_LIT_LENS[toks.val[i]];
  }
  fixBits += 7;
  // Dynamic-block estimate: header (code lengths, RLE) + tokens.
  let hlit = 288;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  const rle = rleLengths(allLens);
  const clFreq = new Float64Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  let dynBits = 1 + 2 + 5 + 5 + 4 + hclen * 3;
  for (const [s, , elen] of rle) dynBits += clLens[s] + elen;
  for (let i = from; i < to; i++) {
    if (toks.isMatch[i]) {
      const lc = lenCode(toks.val[i]);
      dynBits += litLens[lc] + LEN_EXTRA[lc - 257] + distLens[distCode(toks.dist[i])] + DIST_EXTRA[distCode(toks.dist[i])];
    } else dynBits += litLens[toks.val[i]];
  }
  dynBits += litLens[256];
  const useDynamic = dynBits < fixBits;
  if (!useDynamic) {
    bw.write(isLast ? 1 : 0, 1);
    bw.write(1, 2);
    emitTokens(bw, toks, from, to, FIXED_LIT, FIXED_DIST);
    return;
  }
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLens[CLEN_ORDER[i]], 3);
  const clCodes = canonicalCodes(clLens);
  for (const [s, extra, elen] of rle) {
    bw.write(reverseBits(clCodes.codes[s], clLens[s]), clLens[s]);
    if (elen > 0) bw.write(extra, elen);
  }
  emitTokens(bw, toks, from, to, dynLit, dynDist);
}

function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Deflate `data` into a zlib stream. Work-based budgets only.
function deflateOpt(data: Uint8Array, maxChain = 512, blockSpan = 200000): Uint8Array {
  const n = data.length;
  const buf = new Uint8Array((n + 3) & ~3);
  buf.set(data);
  const aligned = new Uint8Array(buf.buffer, 0, n);
  const pass1 = optimalParse(aligned, fixedLitCost(), fixedLenCost(), fixedDistCostArr(), maxChain);
  let toks = pass1.toks;
  const { litFreq, distFreq } = tokenFreqs(toks);
  const dyn = dynamicCosts(litFreq, distFreq);
  toks = optimalParse(aligned, dyn.litCost, dyn.lenCost, dyn.distCostArr, maxChain, pass1.table).toks;
  const dbw = new BitWriter();
  let span = 0;
  const cuts: number[] = [];
  for (let i = 0; i < toks.count; i++) {
    span += toks.isMatch[i] ? toks.val[i] : 1;
    if (span >= blockSpan && i + 1 < toks.count) { cuts.push(i + 1); span = 0; }
  }
  cuts.push(toks.count);
  let prev = 0;
  for (let c = 0; c < cuts.length; c++) {
    emitBlock(dbw, toks, prev, cuts[c], c === cuts.length - 1);
    prev = cuts[c];
  }
  const deflateBytes = dbw.result();
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------- PNG filtering ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    if (type === 1) out[i] = (cur[i] - a) & 0xff;
    else if (type === 2) out[i] = (cur[i] - b) & 0xff;
    else if (type === 3) out[i] = (cur[i] - ((a + b) >> 1)) & 0xff;
    else {
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}

// Sum of a filtered row's bytes read as signed values, absolute: the minimum-sum heuristic.
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------- Image analysis ----------
type Colour = { rgba: [number, number, number, number]; word: number; count: number };

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [w, count] of counts) {
    colours.push({
      rgba: [w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff, (w >> 24) & 0xff],
      word: w, count,
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an alpha channel.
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

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

type PaletteForm = { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array };

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): PaletteForm {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(w)!;
  }
  return { plte, trns, indices };
}

// ---------- Filtered data for one form + filter choice ----------
type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

const BRUTE_CONTEXT = 32768;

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
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- The screen: pick the best form + filter choice by zlib level 6 ----------
type Form = { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; filters: FilterChoice[] };

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0] as FilterChoice[]], ['luminance', (USE_BRUTE ? [0, 'minsum', 'brute'] : [0, 'minsum']) as FilterChoice[]]] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 2 ? 3 : ct === 4 ? 2 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: USE_BRUTE ? [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 4, 'minsum', 'pairs'] });
  return forms;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

type Screened = { form: Form; data: Uint8Array; zlib: Uint8Array; bytes: number };

function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, data, zlib, bytes };
      }
    }
  }
  return best!;
}

// ---------- PNG assembly ----------
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  parts.push(chunk('IHDR', ihdrOf(width, height, form.colourType)));
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

// ---------- Encode one image ----------
function encodeImage(img: Image): Uint8Array {
  const best = screen(img.rgba, img.width, img.height);
  const opt = deflateOpt(best.data, MAX_CHAIN, 200000);
  const idat = opt.length <= best.zlib.length ? opt : best.zlib;
  return pngOfForm(img.width, img.height, best.form, idat);
}

// ---------- Main: answer every instance in the input directory ----------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const raw = readFileSync(join(INPUT_DIR, id, 'image.png'));
  const img = decodePng(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  const out = encodeImage(img);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
