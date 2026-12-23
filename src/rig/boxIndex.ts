/**
 * The live spatial index: axis-aligned extents that can be added and removed
 * one at a time, which the library's other indexes (built once per cook)
 * cannot do and a solver that places and retreats needs.
 *
 * A hash grid with one LEVEL per doubling of size. A box lives in the level
 * whose cell is at least as long as the box, so it covers at most eight
 * cells, and a query walks only the levels that hold something. That keeps a
 * long pipe, a small clamp and a stage-sized reservation in one index without
 * one of them setting the cost of the others.
 *
 * It answers with candidates in no order a caller may read; every answer
 * built on it must be the same for any order.
 */

/** A level's cell is 2^level; levels run from here, so tiny boxes share one. */
const MIN_LEVEL = -4;
const MAX_LEVEL = 40;

/** One over the cell size, by level from MIN_LEVEL. */
const INVERSE = Float64Array.from({ length: MAX_LEVEL - MIN_LEVEL + 1 }, (_, l) => 2 ** -(l + MIN_LEVEL));

export class BoxIndex {
  private lo = new Float64Array(3 * 256);
  private hi = new Float64Array(3 * 256);
  private level = new Int8Array(256);
  private live = new Uint8Array(256);
  private stamp = new Int32Array(256);
  private stampNow = 0;
  private boxes = 0;

  /** Hash table of occupied cells: 4 key words and the head of the cell's entry list. */
  private keys = new Float64Array(4 * 1024);
  private heads = new Int32Array(1024).fill(-2);
  private mask = 1023;
  private cells = 0;

  private entryBox = new Int32Array(1024);
  private entryNext = new Int32Array(1024);
  private entries = 0;
  private freeEntry = -1;

  /** Live boxes per level, and the levels in use. */
  private readonly perLevel = new Int32Array(MAX_LEVEL - MIN_LEVEL + 1);

  /** The levels anything was ever put in run from the one to the other. */
  private bottom = MAX_LEVEL - MIN_LEVEL + 1;
  private top = -1;

  /** The level the smallest boxes go in. */
  private readonly floor: number;

  /**
   * `least` is the smallest cell, in the units boxes are given in: boxes
   * under it share cells of that size. For small things asked for by the
   * large region, whose own tiny cells would be too many to walk. By default
   * every box is in a cell about its own size.
   */
  constructor(least = 0) {
    let level = MIN_LEVEL;
    while (level < MAX_LEVEL && 1 / INVERSE[level - MIN_LEVEL] < least) level++;
    this.floor = level;
  }

  /** Add a box, its extent given; returns its id. Ids are never reused. */
  add(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number {
    const id = this.boxes++;
    if (id === this.level.length) this.growBoxes();
    const o = id * 3;
    this.lo[o] = x0;
    this.lo[o + 1] = y0;
    this.lo[o + 2] = z0;
    this.hi[o] = x1;
    this.hi[o + 1] = y1;
    this.hi[o + 2] = z1;
    this.live[id] = 1;
    const extent = Math.max(x1 - x0, y1 - y0, z1 - z0);
    let level = 0;
    let cell = 1;
    while (cell < extent && level < MAX_LEVEL) {
      cell *= 2;
      level++;
    }
    while (cell * 0.5 >= extent && level > MIN_LEVEL) {
      cell *= 0.5;
      level--;
    }
    if (level < this.floor) {
      level = this.floor;
      cell = 1 / INVERSE[level - MIN_LEVEL];
    }
    this.level[id] = level;
    this.perLevel[level - MIN_LEVEL]++;
    this.bottom = Math.min(this.bottom, level - MIN_LEVEL);
    this.top = Math.max(this.top, level - MIN_LEVEL);
    const inv = 1 / cell;
    const cx1 = Math.floor(x1 * inv);
    const cy1 = Math.floor(y1 * inv);
    const cz1 = Math.floor(z1 * inv);
    for (let cx = Math.floor(x0 * inv); cx <= cx1; cx++) {
      for (let cy = Math.floor(y0 * inv); cy <= cy1; cy++) {
        for (let cz = Math.floor(z0 * inv); cz <= cz1; cz++) {
          const slot = this.slotFor(level, cx, cy, cz);
          let e = this.freeEntry;
          if (e >= 0) this.freeEntry = this.entryNext[e];
          else {
            e = this.entries++;
            if (e === this.entryBox.length) {
              this.entryBox = grow(this.entryBox);
              this.entryNext = grow(this.entryNext);
            }
          }
          this.entryBox[e] = id;
          this.entryNext[e] = this.heads[slot];
          this.heads[slot] = e;
        }
      }
    }
    return id;
  }

  /** Take a box out of every later query. */
  remove(id: number): void {
    if (this.live[id] === 0) return;
    this.live[id] = 0;
    const level = this.level[id];
    this.perLevel[level - MIN_LEVEL]--;
    const inv = INVERSE[level - MIN_LEVEL];
    const o = id * 3;
    const cx1 = Math.floor(this.hi[o] * inv);
    const cy1 = Math.floor(this.hi[o + 1] * inv);
    const cz1 = Math.floor(this.hi[o + 2] * inv);
    for (let cx = Math.floor(this.lo[o] * inv); cx <= cx1; cx++) {
      for (let cy = Math.floor(this.lo[o + 1] * inv); cy <= cy1; cy++) {
        for (let cz = Math.floor(this.lo[o + 2] * inv); cz <= cz1; cz++) {
          const slot = this.find(level, cx, cy, cz);
          if (slot < 0) continue;
          let prev = -1;
          for (let e = this.heads[slot]; e >= 0; e = this.entryNext[e]) {
            if (this.entryBox[e] === id) {
              if (prev < 0) this.heads[slot] = this.entryNext[e];
              else this.entryNext[prev] = this.entryNext[e];
              this.entryNext[e] = this.freeEntry;
              this.freeEntry = e;
              break;
            }
            prev = e;
          }
        }
      }
    }
  }

  /** Every live box whose extent meets the given one, boundary included, each once; the count is `out.length`. */
  query(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: number[]): number[] {
    out.length = 0;
    const { lo, hi, stamp } = this;
    const now = ++this.stampNow;
    for (let l = this.bottom; l <= this.top; l++) {
      if (this.perLevel[l] === 0) continue;
      const level = l + MIN_LEVEL;
      const inv = INVERSE[l];
      const ax = Math.floor(x0 * inv);
      const ay = Math.floor(y0 * inv);
      const az = Math.floor(z0 * inv);
      const bx = Math.floor(x1 * inv);
      const by = Math.floor(y1 * inv);
      const bz = Math.floor(z1 * inv);
      // More cells than the index holds: read the boxes instead, all levels
      // at once. The same set by another route.
      if (!((bx - ax + 1) * (by - ay + 1) * (bz - az + 1) <= this.cells + 8)) {
        out.length = 0;
        for (let id = 0; id < this.boxes; id++) {
          const o = id * 3;
          if (this.live[id] === 0) continue;
          if (lo[o] > x1 || hi[o] < x0 || lo[o + 1] > y1 || hi[o + 1] < y0 || lo[o + 2] > z1 || hi[o + 2] < z0) continue;
          out.push(id);
        }
        return out;
      }
      for (let cx = ax; cx <= bx; cx++) {
        for (let cy = ay; cy <= by; cy++) {
          for (let cz = az; cz <= bz; cz++) {
            const slot = this.find(level, cx, cy, cz);
            if (slot < 0) continue;
            for (let e = this.heads[slot]; e >= 0; e = this.entryNext[e]) {
              const id = this.entryBox[e];
              if (stamp[id] === now) continue;
              stamp[id] = now;
              const o = id * 3;
              if (lo[o] > x1 || hi[o] < x0 || lo[o + 1] > y1 || hi[o + 1] < y0 || lo[o + 2] > z1 || hi[o + 2] < z0) continue;
              out.push(id);
            }
          }
        }
      }
    }
    return out;
  }

  private find(level: number, x: number, y: number, z: number): number {
    let slot = cellHash(level, x, y, z) & this.mask;
    for (;;) {
      if (this.heads[slot] === -2) return -1;
      const k = slot * 4;
      if (this.keys[k] === level && this.keys[k + 1] === x && this.keys[k + 2] === y && this.keys[k + 3] === z) return slot;
      slot = (slot + 1) & this.mask;
    }
  }

  private slotFor(level: number, x: number, y: number, z: number): number {
    if ((this.cells + 1) * 2 > this.mask) this.growCells();
    let slot = cellHash(level, x, y, z) & this.mask;
    for (;;) {
      const k = slot * 4;
      if (this.heads[slot] === -2) {
        this.keys[k] = level;
        this.keys[k + 1] = x;
        this.keys[k + 2] = y;
        this.keys[k + 3] = z;
        this.heads[slot] = -1;
        this.cells++;
        return slot;
      }
      if (this.keys[k] === level && this.keys[k + 1] === x && this.keys[k + 2] === y && this.keys[k + 3] === z) return slot;
      slot = (slot + 1) & this.mask;
    }
  }

  private growCells(): void {
    const keys = this.keys;
    const heads = this.heads;
    // By four: a rig fills this once and drops it, so the copies are the cost.
    const size = heads.length * 4;
    this.keys = new Float64Array(size * 4);
    this.heads = new Int32Array(size).fill(-2);
    this.mask = size - 1;
    for (let s = 0; s < heads.length; s++) {
      if (heads[s] === -2) continue;
      const k = s * 4;
      let slot = cellHash(keys[k], keys[k + 1], keys[k + 2], keys[k + 3]) & this.mask;
      while (this.heads[slot] !== -2) slot = (slot + 1) & this.mask;
      const to = slot * 4;
      this.keys[to] = keys[k];
      this.keys[to + 1] = keys[k + 1];
      this.keys[to + 2] = keys[k + 2];
      this.keys[to + 3] = keys[k + 3];
      this.heads[slot] = heads[s];
    }
  }

  private growBoxes(): void {
    this.lo = grow(this.lo);
    this.hi = grow(this.hi);
    this.level = grow(this.level);
    this.live = grow(this.live);
    this.stamp = grow(this.stamp);
  }
}

/** The same column with four times the room: a solver's columns live for one cook, so copies cost more than slack. */
export function grow<T extends Float64Array | Float32Array | Int32Array | Uint32Array | Int8Array | Uint8Array>(a: T): T {
  const next = new (a.constructor as new (n: number) => T)(a.length * 4);
  next.set(a);
  return next;
}

function cellHash(level: number, x: number, y: number, z: number): number {
  let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f) ^ Math.imul(level, 0x9e3779b9);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  return (h ^ (h >>> 12)) >>> 0;
}
