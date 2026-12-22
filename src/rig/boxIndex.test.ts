/** The live index against a plain list, under random adds, removes and queries. */
import { describe, expect, it } from "vitest";
import { BoxIndex } from "./boxIndex.js";
import { rng } from "./rig.testsupport.js";

type Extent = [number, number, number, number, number, number];
const meets = (a: Extent, b: Extent): boolean => a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2];

/** Runs `steps` random operations and returns how many queries had an answer. `wrong` forgets the removals. */
function compare(seed: number, steps: number, spread: number, size: () => number, centre = 0, wrong = false): number {
  const r = rng(seed);
  const index = new BoxIndex();
  const live = new Map<number, Extent>();
  const box = (): Extent => {
    const at = [0, 1, 2].map(() => centre + (r() - 0.5) * spread);
    const s = [size(), size(), size()];
    return [at[0], at[1], at[2], at[0] + s[0], at[1] + s[1], at[2] + s[2]];
  };
  const out: number[] = [];
  let found = 0;
  for (let k = 0; k < steps; k++) {
    const what = r();
    if (what < 0.45) {
      const b = box();
      live.set(index.add(...b), b);
    } else if (what < 0.65 && live.size > 0) {
      const id = [...live.keys()][Math.floor(r() * live.size)];
      live.delete(id);
      if (!wrong) index.remove(id);
    } else {
      const q = box();
      index.query(...q, out);
      const want = [...live].filter(([, b]) => meets(b, q)).map(([id]) => id);
      expect(new Set(out).size).toBe(out.length);
      expect([...out].sort((a, b) => a - b)).toEqual(want.sort((a, b) => a - b));
      if (want.length > 0) found++;
    }
  }
  return found;
}

describe("BoxIndex", () => {
  it("agrees with a list of like-sized boxes", () => {
    const r = rng(1);
    expect(compare(1, 2500, 12, () => r() * 2)).toBeGreaterThan(300);
  });
  it("agrees with a list when sizes run from nothing to the whole world", () => {
    const r = rng(2);
    const size = (): number => (r() < 0.1 ? 0 : 10 ** (r() * 8 - 4));
    expect(compare(2, 2500, 100, size)).toBeGreaterThan(300);
  });
  it("agrees far from the origin", () => {
    const r = rng(3);
    for (const centre of [1e6, -1e6, 3e7]) expect(compare(3, 800, 12, () => r() * 3, centre)).toBeGreaterThan(100);
  });
  it("the comparison can fail: a box left in after its removal is caught", () => {
    const r = rng(4);
    expect(() => compare(4, 1500, 12, () => r() * 2, 0, true)).toThrow();
  });
  it("counts a shared boundary as meeting, on every side", () => {
    const index = new BoxIndex();
    const id = index.add(0, 0, 0, 1, 1, 1);
    for (let k = 0; k < 6; k++) {
      const q: Extent = [0.2, 0.2, 0.2, 0.8, 0.8, 0.8];
      const a = k % 3;
      if (k < 3) [q[a], q[a + 3]] = [1, 1.5];
      else [q[a], q[a + 3]] = [-0.5, 0];
      expect(index.query(...q, [])).toEqual([id]);
      if (k < 3) q[a] += 1e-9;
      else q[a + 3] -= 1e-9;
      expect(index.query(...q, [])).toEqual([]);
    }
  });
  it("removing twice, or adding after a removal, disturbs nothing else", () => {
    const index = new BoxIndex();
    const a = index.add(0, 0, 0, 1, 1, 1);
    const b = index.add(0, 0, 0, 1, 1, 1);
    index.remove(a);
    index.remove(a);
    const c = index.add(0.5, 0.5, 0.5, 2, 2, 2);
    expect(c).not.toBe(a);
    expect(index.query(0, 0, 0, 1, 1, 1, []).sort()).toEqual([b, c]);
  });
  it("still finds a small box where its cell number is past 32 bits", () => {
    const index = new BoxIndex();
    // 3e8 m over a 1/16 m cell is 4.8e9.
    const id = index.add(3e8, 0, 0, 3e8, 0.01, 0.01);
    expect(index.query(3e8, 0, 0, 3e8, 0.01, 0.01, [])).toEqual([id]);
  });
});
