/**
 * Minimal LZMA ("LZMA-alone" / .lzma) decoder — enough for Dukascopy .bi5 files.
 * Straight port of the reference decoder in the LZMA SDK (LzmaSpec.cpp, public domain).
 */
const kTop = 1 << 24;

class RangeDecoder {
  range = 0xffffffff;
  code = 0;
  pos: number;
  constructor(private buf: Uint8Array, start: number) {
    this.pos = start + 1; // first byte is always 0
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | this.buf[this.pos++]) >>> 0;
  }
  private normalize() {
    if (this.range < kTop) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | (this.buf[this.pos++] ?? 0)) >>> 0;
    }
  }
  bit(probs: Uint16Array, i: number): number {
    const p = probs[i];
    const bound = (this.range >>> 11) * p;
    let b: number;
    if (this.code < bound) { probs[i] = p + ((2048 - p) >>> 5); this.range = bound >>> 0; b = 0; }
    else { probs[i] = p - (p >>> 5); this.code = (this.code - bound) >>> 0; this.range = (this.range - bound) >>> 0; b = 1; }
    this.normalize();
    return b;
  }
  direct(numBits: number): number {
    let res = 0;
    do {
      this.range = this.range >>> 1;
      this.code = (this.code - this.range) >>> 0;
      const neg = this.code >>> 31;           // 1 when the subtraction went "negative"
      if (neg) this.code = (this.code + this.range) >>> 0;
      this.normalize();
      res = ((res << 1) + (neg ? 0 : 1)) >>> 0;
    } while (--numBits);
    return res;
  }
}

const tree = (rc: RangeDecoder, probs: Uint16Array, off: number, numBits: number) => {
  let m = 1;
  for (let i = 0; i < numBits; i++) m = (m << 1) + rc.bit(probs, off + m);
  return m - (1 << numBits);
};
const treeRev = (rc: RangeDecoder, probs: Uint16Array, off: number, numBits: number) => {
  let m = 1, sym = 0;
  for (let i = 0; i < numBits; i++) { const b = rc.bit(probs, off + m); m = (m << 1) + b; sym |= b << i; }
  return sym;
};

class LenDecoder {
  choice = new Uint16Array(2).fill(1024);
  low = new Uint16Array(16 << 3).fill(1024);
  mid = new Uint16Array(16 << 3).fill(1024);
  high = new Uint16Array(256).fill(1024);
  decode(rc: RangeDecoder, posState: number): number {
    if (!rc.bit(this.choice, 0)) return tree(rc, this.low, posState << 3, 3);
    if (!rc.bit(this.choice, 1)) return 8 + tree(rc, this.mid, posState << 3, 3);
    return 16 + tree(rc, this.high, 0, 8);
  }
}

export function lzmaDecompress(input: Uint8Array): Uint8Array {
  let d = input[0];
  const lc = d % 9; d = Math.floor(d / 9);
  const lp = d % 5, pb = Math.floor(d / 5);
  let size = 0, known = false;
  for (let i = 0; i < 8; i++) if (input[5 + i] !== 0xff) known = true;
  if (known) for (let i = 7; i >= 0; i--) size = size * 256 + input[5 + i];
  const out = new Uint8Array(known ? size : input.length * 8);
  let outPos = 0;
  const rc = new RangeDecoder(input, 13);
  const lit = new Uint16Array(0x300 << (lc + lp)).fill(1024);
  const isMatch = new Uint16Array(12 << 4).fill(1024), isRep0Long = new Uint16Array(12 << 4).fill(1024);
  const isRep = new Uint16Array(12).fill(1024), isRepG0 = new Uint16Array(12).fill(1024);
  const isRepG1 = new Uint16Array(12).fill(1024), isRepG2 = new Uint16Array(12).fill(1024);
  const posSlot = new Uint16Array(4 << 6).fill(1024), posDec = new Uint16Array(115).fill(1024), align = new Uint16Array(16).fill(1024);
  const lenDec = new LenDecoder(), repLenDec = new LenDecoder();
  let state = 0, rep0 = 0, rep1 = 0, rep2 = 0, rep3 = 0;
  const pbMask = (1 << pb) - 1, lpMask = (1 << lp) - 1;
  const getByte = (dist: number) => out[outPos - dist];
  while (!known || outPos < size) {
    const posState = outPos & pbMask;
    if (!rc.bit(isMatch, (state << 4) + posState)) {
      const prev = outPos > 0 ? out[outPos - 1] : 0;
      const off = 0x300 * (((outPos & lpMask) << lc) + (prev >> (8 - lc)));
      let sym = 1;
      if (state >= 7) {
        let matchByte = getByte(rep0 + 1);
        do {
          const mb = (matchByte >> 7) & 1; matchByte <<= 1;
          const b = rc.bit(lit, off + ((1 + mb) << 8) + sym);
          sym = (sym << 1) | b;
          if (mb !== b) break;
        } while (sym < 0x100);
      }
      while (sym < 0x100) sym = (sym << 1) | rc.bit(lit, off + sym);
      out[outPos++] = sym - 0x100;
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      continue;
    }
    let len: number;
    if (rc.bit(isRep, state)) {
      if (!rc.bit(isRepG0, state)) {
        if (!rc.bit(isRep0Long, (state << 4) + posState)) {
          state = state < 7 ? 9 : 11;
          out[outPos] = getByte(rep0 + 1); outPos++;
          continue;
        }
      } else {
        let dist: number;
        if (!rc.bit(isRepG1, state)) dist = rep1;
        else {
          if (!rc.bit(isRepG2, state)) dist = rep2;
          else { dist = rep3; rep3 = rep2; }
          rep2 = rep1;
        }
        rep1 = rep0; rep0 = dist;
      }
      len = repLenDec.decode(rc, posState);
      state = state < 7 ? 8 : 11;
    } else {
      rep3 = rep2; rep2 = rep1; rep1 = rep0;
      len = lenDec.decode(rc, posState);
      state = state < 7 ? 7 : 10;
      const lenState = Math.min(len, 3);
      const slot = tree(rc, posSlot, lenState << 6, 6);
      if (slot < 4) rep0 = slot;
      else {
        const nd = (slot >> 1) - 1;
        let dist = ((2 | (slot & 1)) << nd) >>> 0;
        if (slot < 14) dist += treeRev(rc, posDec, dist - slot, nd);
        else { dist += rc.direct(nd - 4) * 16; dist += treeRev(rc, align, 0, 4); }
        rep0 = dist >>> 0;
      }
      if (rep0 === 0xffffffff) break; // end marker
      if (rep0 >= outPos) throw new Error("lzma: bad distance");
    }
    len += 2;
    if (known) len = Math.min(len, size - outPos);
    for (let i = 0; i < len; i++) { out[outPos] = getByte(rep0 + 1); outPos++; }
  }
  return known ? out : out.slice(0, outPos);
}
