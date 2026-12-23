import { describe, expect, it } from "vitest";
import { Pcg32 } from "../random/index.js";
import { InstancePool, POOL_RECORD_WORDS, type PoolRange } from "./instancePool.js";

const W = POOL_RECORD_WORDS;
const fill = (pool: InstancePool, r: PoolRange, value: number): void => {
  pool.words.fill(value, r.start * W, (r.start + r.count) * W);
};

describe("InstancePool", () => {
  it("hands out ranges in order, and a freed gap to the next that fits", () => {
    const pool = new InstancePool(8);
    const [a, b, c] = [pool.alloc(3), pool.alloc(4), pool.alloc(1)];
    expect([a.start, b.start, c.start]).toEqual([0, 3, 7]);
    pool.free(b);
    expect([pool.live, pool.highWater]).toEqual([4, 8]);
    expect(pool.alloc(2).start).toBe(3);
    expect(pool.alloc(3).start).toBe(8);
    expect(pool.capacity).toBe(16);
  });

  it("lowers the top past every gap under it when the last range goes", () => {
    const pool = new InstancePool();
    const [a, b, c] = [pool.alloc(3), pool.alloc(4), pool.alloc(1)];
    pool.free(b);
    pool.free(c);
    expect(pool.highWater).toBe(3);
    pool.free(a);
    expect([pool.highWater, pool.live]).toEqual([0, 0]);
  });

  it("reports what changed once, joined, and nothing past the top", () => {
    const pool = new InstancePool();
    const a = pool.alloc(200);
    const b = pool.alloc(300);
    expect(pool.takeDirty()).toEqual([{ start: 0, count: 500 }]);
    expect(pool.takeDirty()).toEqual([]);
    pool.touch(a, 10, 5);
    pool.touch(b, 290, 10);
    expect(pool.takeDirty()).toEqual([{ start: 10, count: 5 }, { start: 490, count: 10 }]);
    pool.touch(a, 10, 5);
    pool.touch(a, 60, 5);
    expect(pool.takeDirty()).toEqual([{ start: 10, count: 55 }]);
    pool.free(b);
    expect(pool.takeDirty()).toEqual([]);
  });

  it("takes an empty range and gives it back", () => {
    const pool = new InstancePool();
    const r = pool.alloc(0);
    expect(pool.highWater).toBe(0);
    pool.free(r);
    expect(() => pool.free(r)).toThrow("freed already");
  });

  it("refuses what it does not hold", () => {
    const pool = new InstancePool();
    const r = pool.alloc(4);
    expect(() => new InstancePool().free(r)).toThrow("came from another pool");
    expect(() => pool.touch(r, 2, 3)).toThrow("3 records from 2, and the range has 4");
    expect(() => pool.alloc(1.5)).toThrow("whole number");
    expect(() => new InstancePool(0)).toThrow("capacity");
  });

  it("slides ranges down when the last fits no gap", () => {
    const pool = new InstancePool();
    const [a, b, c] = [pool.alloc(2), pool.alloc(5), pool.alloc(9)];
    fill(pool, b, 2);
    fill(pool, c, 3);
    pool.free(a);
    expect(pool.compact(1)).toBe(5);
    expect([b.start, c.start, pool.highWater]).toEqual([0, 7, 16]);
    expect(pool.compact()).toBe(9);
    expect([b.start, c.start, pool.highWater]).toEqual([0, 5, 14]);
    expect(pool.words[4 * W]).toBe(2);
    expect(pool.words[5 * W]).toBe(3);
  });

  // A stand-in for the GPU: it only ever learns what takeDirty said, or everything when the arrays were replaced.
  it.each([0, 40])("keeps every range whole, apart and uploaded through a long stream (compacting %i a step)", (most) => {
    const rng = new Pcg32(99, 1);
    const int = (n: number): number => Math.floor(rng.nextF32() * n);
    const pool = new InstancePool(4);
    let gpu = new Uint32Array(0);
    let seen: Uint32Array | undefined;
    const held: { r: PoolRange; tag: number }[] = [];
    let moved = 0;
    let worst = 0;
    for (let step = 1; step <= 3000; step++) {
      if (held.length > 30 || (held.length > 0 && rng.nextF32() < 0.4)) pool.free(held.splice(int(held.length), 1)[0].r);
      else {
        const r = pool.alloc(int(60));
        fill(pool, r, step);
        held.push({ r, tag: step });
      }
      moved += pool.compact(most);
      const dirty = pool.takeDirty();
      if (seen !== pool.words) {
        gpu = pool.words.slice();
        seen = pool.words;
      } else for (const d of dirty) gpu.set(pool.words.subarray(d.start * W, (d.start + d.count) * W), d.start * W);

      const want = new Uint32Array(pool.highWater * W);
      let live = 0;
      for (const { r, tag } of held) {
        expect(r.start + r.count).toBeLessThanOrEqual(r.count === 0 ? Infinity : pool.highWater);
        for (let k = r.start * W; k < (r.start + r.count) * W; k++) {
          if (want[k] !== 0) throw new Error(`step ${step}: two ranges share record ${k / W}`);
          want[k] = tag;
        }
        live += r.count;
      }
      expect(pool.live).toBe(live);
      expect(Buffer.compare(Buffer.from(want.buffer), Buffer.from(gpu.buffer, 0, want.byteLength))).toBe(0);
      if (step > 200 && live > 0) worst = Math.max(worst, pool.highWater / live);
    }
    expect(moved > 0).toBe(most > 0);
    if (most > 0) expect(worst).toBeLessThan(1.6);
  });
});
