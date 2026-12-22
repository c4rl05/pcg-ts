/**
 * The curve a cable hangs in, against the textbook one worked out with
 * `Math.cosh` in `rig.testsupport.ts`.
 */
import { describe, expect, it } from "vitest";
import { Catenary, linkCurve, sinhCosh } from "./catenary.js";
import type { Vec3 } from "./kit.js";
import { MOST_CHORDS, segmentDistance2 } from "./links.js";
import { add, hang, norm, pointSegment, rng } from "./rig.testsupport.js";

/** Ends and a length: level, sloping, steep, all but vertical; all but taut to very slack. */
function cases(n: number, seed: number): { a: Vec3; b: Vec3; rest: number }[] {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => {
    const a: Vec3 = [r() * 20 - 10, r() * 20 - 10, r() * 20 - 10];
    const turn = r() * Math.PI * 2;
    const level = [0, 5, 45, 80, 89, 89.99][i % 6] * (Math.PI / 180) * (r() < 0.5 ? -1 : 1);
    const len = 0.05 + r() * 30;
    const b: Vec3 = [a[0] + len * Math.cos(level) * Math.cos(turn), a[1] + len * Math.sin(level), a[2] + len * Math.cos(level) * Math.sin(turn)];
    const slack = [1e-6, 1e-4, 0.01, 0.1, 1, 20][Math.floor(r() * 6)];
    return { a, b, rest: norm(add(b, a, -1)) * (1 + slack) };
  });
}

const curveAt = (c: Catenary, n: number): Vec3[] => {
  const P = new Float64Array((n + 1) * 3);
  for (let i = 0; i <= n; i++) c.at(i / n, P, i * 3);
  return Array.from({ length: n + 1 }, (_, i) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]);
};
const lengthOf = (points: readonly Vec3[]): number => points.slice(1).reduce((sum, p, i) => sum + norm(add(p, points[i], -1)), 0);

describe("catenary", () => {
  it("sinhCosh is Math.sinh and Math.cosh", () => {
    for (const x of [0, 1e-9, 1e-3, 0.3, 0.999, 1, 1.0001, 2.5, 10, 17, 40, 300, 700]) {
      for (const v of [x, -x]) {
        const { sinh, cosh } = sinhCosh(v);
        expect(Math.abs(sinh - Math.sinh(v))).toBeLessThanOrEqual(1e-13 * (1 + Math.abs(v)) * Math.abs(Math.sinh(v)));
        expect(Math.abs(cosh - Math.cosh(v))).toBeLessThanOrEqual(1e-13 * (1 + Math.abs(v)) * Math.cosh(v));
      }
    }
  });

  it("is the textbook curve, evenly spaced over the ground, its ends the ends to the bit", () => {
    const c = new Catenary();
    let curved = 0;
    for (const { a, b, rest } of cases(600, 1)) {
      c.set(...a, ...b, rest);
      const points = curveAt(c, 40);
      expect(points[0]).toEqual(a);
      expect(points[40]).toEqual(b);
      const ref = hang(a, b, rest);
      let off = 0;
      points.forEach((p, i) => (off = Math.max(off, norm(add(p, ref.over(i / 40), -1)))));
      expect(off, JSON.stringify({ a, b, rest })).toBeLessThan(1e-5 * rest + 1e-7);
      const mid = add(add(a, b), [0, 0, 0]).map((v) => v / 2) as unknown as Vec3;
      if (norm(add(points[20], mid, -1)) > 0.01) curved++;
    }
    expect(curved).toBeGreaterThan(300);
  });

  it("is as long as its rest length, and straight when that is no more than the distance", () => {
    const c = new Catenary();
    for (const { a, b, rest } of cases(120, 2)) {
      c.set(...a, ...b, rest);
      // Steep ones run nearly all their length in the last hair of ground.
      expect(Math.abs(lengthOf(curveAt(c, 20000)) / rest - 1), JSON.stringify({ a, b, rest })).toBeLessThan(1e-5);
      const d = norm(add(b, a, -1));
      for (const short of [d, d * 0.5, 0]) {
        c.set(...a, ...b, short);
        for (const p of curveAt(c, 7)) expect(pointSegment(p, a, b)).toBeLessThan(1e-6);
      }
    }
  });

  it("hangs straight down and up again when one end is over the other", () => {
    const c = new Catenary();
    for (const [ay, by, rest] of [[0, 0, 4], [0, -3, 5], [2, 9, 7.5], [1, 1, 0.01]]) {
      for (const h of [0, 1e-9, 1e-7]) {
        c.set(1, ay, 2, 1 + h, by, 2, rest);
        const points = curveAt(c, 3000);
        expect(Math.abs(lengthOf(points) - rest), `${ay} ${by} ${rest} ${h}`).toBeLessThan(1e-3 * rest);
        const lowest = Math.min(...points.map((p) => p[1]));
        expect(lowest).toBeCloseTo((ay + by - rest) / 2, 3);
      }
    }
    // Over itself, no longer than the drop: straight.
    c.set(0, 0, 0, 0, 5, 0, 5);
    expect(Math.min(...curveAt(c, 9).map((p) => p[1]))).toBe(0);
  });

  it("never strays from its chords by more than it says", () => {
    const c = new Catenary();
    let nearest = 0;
    for (const { a, b, rest } of cases(400, 3)) {
      c.set(...a, ...b, rest);
      const n = c.chords(0.005, MOST_CHORDS);
      expect(n).toBeLessThanOrEqual(MOST_CHORDS);
      const stray = c.stray(n);
      const ends = curveAt(c, n);
      const fine = curveAt(c, n * 12);
      let worst = 0;
      fine.forEach((p, i) => {
        const k = Math.min(n - 1, Math.floor(i / 12));
        worst = Math.max(worst, pointSegment(p, ends[k], ends[k + 1]));
      });
      expect(worst, JSON.stringify({ a, b, rest })).toBeLessThanOrEqual(stray * (1 + 1e-6) + 1e-9);
      if (stray > 1e-6) nearest = Math.max(nearest, worst / stray);
    }
    // The bound is a bound and not a wild one.
    expect(nearest).toBeGreaterThan(0.8);
  });

  it("linkCurve gives a host the same curve, in f32", () => {
    for (const { a, b, rest } of cases(120, 4)) {
      const n = 33;
      const got = linkCurve(a, b, rest, n);
      const ref = hang(a, b, rest);
      for (let i = 0; i < n; i++) {
        const p: Vec3 = [got[i * 3], got[i * 3 + 1], got[i * 3 + 2]];
        expect(norm(add(p, ref.over(i / (n - 1)), -1)), JSON.stringify({ a, b, rest, i })).toBeLessThan(1e-5 * rest + 1e-5);
      }
      expect([...got.subarray(0, 3), ...got.subarray(n * 3 - 3)]).toEqual([...a, ...b].map(Math.fround));
    }
    const mine = new Float32Array(12);
    expect(linkCurve([0, 0, 0], [1, 0, 0], 1, 2, mine)).toBe(mine);
  });

  it("linkCurve refuses what it cannot draw", () => {
    const [a, b] = [[0, 0, 0], [1, 0, 0]];
    for (const points of [1, 0, 2.5, NaN]) expect(() => linkCurve(a, b, 1, points)).toThrow(/linkCurve: points must be a whole number of 2 or more/);
    expect(() => linkCurve(a, b, 1, 4, new Float32Array(9))).toThrow(/linkCurve: out holds 9 numbers, and 4 points need 12/);
    expect(() => linkCurve(a, b, NaN, 4)).toThrow(/must be finite/);
    expect(() => linkCurve([0, Infinity, 0], b, 1, 4)).toThrow(/must be finite/);
    expect(() => linkCurve([0, 0], b, 1, 4)).toThrow(/must be finite/);
  });
});

describe("segmentDistance2", () => {
  it("is the least distance between two segments, by brute force", () => {
    const r = rng(9);
    const p3 = (k: number): Vec3 => [r() * k, r() * k, r() * k];
    for (let i = 0; i < 400; i++) {
      const [p, u] = [p3(2), p3(2)];
      // Crossing, parallel, in line and of no length.
      const d = p3(1);
      const q = i % 7 === 0 ? p : add(p, d);
      const v = i % 5 === 0 ? add(u, d, r() < 0.5 ? 2 : -0.5) : i % 11 === 0 ? u : add(u, p3(1));
      let best = Infinity;
      for (let k = 0; k <= 400; k++) best = Math.min(best, pointSegment(add(p, add(q, p, -1), k / 400), u, v));
      const got = Math.sqrt(segmentDistance2(p, 0, q, 0, u, 0, v, 0));
      expect(got).toBeLessThanOrEqual(best + 1e-9);
      expect(got).toBeGreaterThan(best - 0.006);
    }
  });
});
