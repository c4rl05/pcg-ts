/**
 * Fixed-size records in one growing buffer, with cells taking and freeing
 * ranges of it. A streamed world that made a mesh per cell per asset draws
 * hundreds of times a frame; one that keeps every cell's instances of an asset
 * in one pool draws each asset once.
 *
 * This file knows nothing of a renderer: it is arrays and bookkeeping, for a
 * host that uploads them its own way. `PooledInstances` is the three.js side.
 */

/** 32-bit words in a record: 64 bytes, which is an instance, a link or a body's matrix. */
export const POOL_RECORD_WORDS = 16;

/** Dirty ranges with no more than this many records between them go up as one: a second upload costs more than 4 KB. */
const DIRTY_GAP = 64;

/** Records a cell holds. `start` changes when the pool closes its gaps, so read it, never keep it. */
export interface PoolRange {
  readonly start: number;
  readonly count: number;
}

interface Span {
  start: number;
  count: number;
}

function fail(message: string): never {
  throw new Error(`InstancePool: ${message}`);
}

/** Sort spans by start and join those that touch, or nearly do. */
function joined(spans: Span[], gap: number): Span[] {
  spans.sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last !== undefined && s.start <= last.start + last.count + gap) last.count = Math.max(last.count, s.start + s.count - last.start);
    else out.push({ start: s.start, count: s.count });
  }
  return out;
}

export class InstancePool {
  /** The records, as `words` and as `floats`: two views of one buffer. Both are REPLACED when the pool grows. */
  words: Uint32Array<ArrayBuffer>;
  floats: Float32Array<ArrayBuffer>;
  private top = 0;
  private used = 0;
  private readonly ranges = new Set<Span>();
  /** Gaps under the top, in order, no two touching. */
  private holes: Span[] = [];
  private dirty: Span[] = [];

  /** `capacity` is where it starts, in records; it doubles when it has to. */
  constructor(capacity = 1024) {
    if (!Number.isInteger(capacity) || capacity < 1) fail(`capacity must be a whole number of records from 1 up, got ${capacity}`);
    this.words = new Uint32Array(capacity * POOL_RECORD_WORDS);
    this.floats = new Float32Array(this.words.buffer);
  }

  /** Records there is room for before the arrays are replaced. */
  get capacity(): number {
    return this.words.length / POOL_RECORD_WORDS;
  }

  /** One past the last record in use: how many instances to draw. */
  get highWater(): number {
    return this.top;
  }

  /** Records in use. The rest, up to `highWater`, are gaps: all zero, so an instance there has no size and draws nothing. */
  get live(): number {
    return this.used;
  }

  /**
   * Take `count` records, in the lowest gap that holds them, or at the top.
   * They are all zero, and already counted as changed: write them before the
   * next `takeDirty`.
   */
  alloc(count: number): PoolRange {
    if (!Number.isInteger(count) || count < 0) fail(`alloc was given ${count}; it takes a whole number of records from 0 up`);
    const range: Span = { start: 0, count };
    this.ranges.add(range);
    if (count === 0) return range;
    range.start = this.place(count);
    this.used += count;
    this.dirty.push({ start: range.start, count });
    return range;
  }

  /** Give a range back. Its records are zeroed, so they stop drawing at the next upload. */
  free(range: PoolRange): void {
    this.owned("free", range);
    this.ranges.delete(range as Span);
    if (range.count === 0) return;
    this.used -= range.count;
    this.clear(range.start, range.count);
  }

  /** Say that records of a range were rewritten: `count` of them from `from`, or all. */
  touch(range: PoolRange, from = 0, count = range.count - from): void {
    this.owned("touch", range);
    if (!(from >= 0 && count >= 0 && from + count <= range.count)) fail(`touch was given ${count} records from ${from}, and the range has ${range.count}`);
    if (count > 0) this.dirty.push({ start: range.start + from, count });
  }

  /**
   * Close gaps by moving ranges down, until there are none or `most` records
   * have moved, and return how many did. The last range goes into the lowest
   * gap that holds it; when none does, the range above the lowest gap slides
   * down into it.
   */
  compact(most = Infinity): number {
    let moved = 0;
    if (this.holes.length === 0 || !(most > 0)) return 0;
    const order = [...this.ranges].filter((r) => r.count > 0).sort((a, b) => a.start - b.start);
    while (this.holes.length > 0 && moved < most) {
      const last = order[order.length - 1];
      const hole = this.holes.find((h) => h.count >= last.count);
      const range = hole === undefined ? order[this.after(order, this.holes[0].start)] : last;
      const from = range.start;
      const to = (hole ?? this.holes[0]).start;
      const W = POOL_RECORD_WORDS;
      this.words.copyWithin(to * W, from * W, (from + range.count) * W);
      if (hole !== undefined) {
        hole.start += range.count;
        hole.count -= range.count;
        if (hole.count === 0) this.holes.splice(this.holes.indexOf(hole), 1);
        this.clear(from, range.count);
      } else {
        // The gap comes out on the range's other side, as wide as it was.
        const width = from - to;
        this.holes.shift();
        this.clear(to + range.count, width);
      }
      range.start = to;
      this.dirty.push({ start: to, count: range.count });
      moved += range.count;
      if (hole !== undefined) {
        order.pop();
        order.splice(this.after(order, to), 0, range);
      }
    }
    return moved;
  }

  /** The records changed since the last call, as ranges in order, none past `highWater`. Upload them, or everything when the arrays were replaced. */
  takeDirty(): PoolRange[] {
    const out: Span[] = [];
    for (const s of joined(this.dirty, DIRTY_GAP)) {
      const count = Math.min(s.start + s.count, this.top) - s.start;
      if (count > 0) out.push({ start: s.start, count });
    }
    this.dirty = [];
    return out;
  }

  /** The place in `order` of the first range at or above `start`. */
  private after(order: readonly Span[], start: number): number {
    let lo = 0;
    let hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (order[mid].start < start) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private owned(method: string, range: PoolRange): void {
    if (!this.ranges.has(range as Span)) fail(`${method} was given a range this pool does not hold; it was freed already, or came from another pool`);
  }

  private place(count: number): number {
    const i = this.holes.findIndex((h) => h.count >= count);
    if (i >= 0) {
      const hole = this.holes[i];
      const start = hole.start;
      hole.start += count;
      hole.count -= count;
      if (hole.count === 0) this.holes.splice(i, 1);
      return start;
    }
    const start = this.top;
    this.top += count;
    if (this.top > this.capacity) this.grow(this.top);
    return start;
  }

  private grow(least: number): void {
    let capacity = this.capacity;
    while (capacity < least) capacity *= 2;
    const words = new Uint32Array(capacity * POOL_RECORD_WORDS);
    words.set(this.words);
    this.words = words;
    this.floats = new Float32Array(words.buffer);
  }

  /** Zero records and make them a gap, or lower the top when they end at it. */
  private clear(start: number, count: number): void {
    this.words.fill(0, start * POOL_RECORD_WORDS, (start + count) * POOL_RECORD_WORDS);
    this.dirty.push({ start, count });
    this.holes = joined([...this.holes, { start, count }], 0);
    const last = this.holes[this.holes.length - 1];
    if (last.start + last.count === this.top) {
      this.top = last.start;
      this.holes.pop();
    }
  }
}
