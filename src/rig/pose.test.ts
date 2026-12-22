/** Angles and rotations: right against `Math`, exact at quarter turns, and unmoved by being stored. */
import { describe, expect, it } from "vitest";
import { matrixFromQuat, mulRows, sinCosDeg, storeRotation } from "./pose.js";
import { axisQuats, poseOf, randomQuat, rng } from "./rig.testsupport.js";

describe("poses", () => {
  it("sinCosDeg is the sine and cosine, exact and without -0 at quarter turns", () => {
    const r = rng(1);
    for (let k = 0; k < 2000; k++) {
      const deg = (r() - 0.5) * 2000;
      const { sin, cos } = sinCosDeg(deg);
      expect(Math.abs(sin - Math.sin((deg * Math.PI) / 180))).toBeLessThan(1e-13);
      expect(Math.abs(cos - Math.cos((deg * Math.PI) / 180))).toBeLessThan(1e-13);
    }
    const quarter = [[0, 1], [1, 0], [0, -1], [-1, 0]];
    for (let k = -9; k < 9; k++) {
      const { sin, cos } = sinCosDeg(k * 90);
      expect([sin, cos]).toEqual(quarter[((k % 4) + 4) % 4]);
    }
    expect(sinCosDeg(-1e-20).cos).toBe(1);
  });
  it("a stored rotation reads back as the matrix that was tested, bit for bit", () => {
    const r = rng(2);
    const m = new Float64Array(9);
    const quat = new Float32Array(4);
    const back = new Float64Array(9);
    for (const q of [...axisQuats(), ...Array.from({ length: 500 }, () => randomQuat(r))]) {
      expect(matrixFromQuat(m, 0, ...q)).toBe(true);
      const { x, y, z } = poseOf([0, 0, 0], q);
      [...x, ...y, ...z].forEach((v, k) => expect(Math.abs(m[k] - v)).toBeLessThan(1e-6));
      const want = m.slice();
      storeRotation(m, 0, quat, 0);
      m.forEach((v, k) => expect(Math.abs(v - want[k])).toBeLessThan(3e-7));
      matrixFromQuat(back, 0, quat[0], quat[1], quat[2], quat[3]);
      expect(Array.from(back)).toEqual(Array.from(m));
    }
  });
  it("mulRows poses one frame inside another", () => {
    const r = rng(3);
    const [a, b, c] = [new Float64Array(9), new Float64Array(9), new Float64Array(9)];
    matrixFromQuat(a, 0, ...randomQuat(r));
    matrixFromQuat(b, 0, ...randomQuat(r));
    mulRows(c, 0, a, 0, b, 0);
    for (let row = 0; row < 3; row++) for (let k = 0; k < 3; k++) {
      expect(c[row * 3 + k]).toBeCloseTo(a[row * 3] * b[k] + a[row * 3 + 1] * b[3 + k] + a[row * 3 + 2] * b[6 + k], 12);
    }
  });
  it("refuses what is no rotation", () => {
    const m = new Float64Array(9);
    const bad: [number, number, number, number][] = [[0, 0, 0, 0], [NaN, 0, 0, 1], [Infinity, 0, 0, 1]];
    for (const q of bad) expect(matrixFromQuat(m, 0, ...q)).toBe(false);
  });
});
