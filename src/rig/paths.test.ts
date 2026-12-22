/** Distances and sections from paths, and the shared box test, against sampling and a test written here. */
import { describe, expect, it } from "vitest";
import { OVERLAP, TOUCH, boxesMeet, buildBoxes, storedRadii } from "../nodes/boxTable.js";
import type { Vec3 } from "./kit.js";
import { AvoidPaths, segmentBoxDistance2 } from "./paths.js";
import { type WorldBox, add, dot, norm, path, penetration, poseOf, randomQuat, rng, roots, volumeCloud, worldBox } from "./rig.testsupport.js";

const oriented = (b: WorldBox) => ({
  centre: Float64Array.from(b.c),
  axes: Float64Array.from(b.axes.flat()),
  half: Float64Array.from(b.half),
  aligned: Uint8Array.of(0),
});
/** Distance from a segment to a box: convex in the position along it, so a coarse scan and then thirds. */
function sampled(a: Vec3, b: Vec3, box: WorldBox): number {
  const at = (t: number): number => {
    const d = add(add(a, add(b, a, -1), t), box.c, -1);
    return norm(box.axes.map((ax, k) => Math.max(0, Math.abs(dot(d, ax)) - box.half[k])) as unknown as Vec3);
  };
  let where = 0;
  for (let i = 0; i <= 100; i++) if (at(i / 100) < at(where)) where = i / 100;
  let [lo, hi] = [Math.max(0, where - 0.01), Math.min(1, where + 0.01)];
  for (let k = 0; k < 80; k++) {
    const [m, n] = [lo + (hi - lo) / 3, hi - (hi - lo) / 3];
    if (at(m) < at(n)) hi = n;
    else lo = m;
  }
  return Math.min(at(where), at(lo));
}
const V = (r: () => number, s: number): Vec3 => [(r() - 0.5) * s, (r() - 0.5) * s, (r() - 0.5) * s];

describe("segmentBoxDistance2", () => {
  it("is the least distance, for segments that miss, touch, cross, lie inside, run along a face or are a point", () => {
    const r = rng(8);
    const kinds = { inside: 0, outside: 0 };
    for (let k = 0; k < 3000; k++) {
      const box = worldBox(poseOf(V(r, 4), k % 4 === 0 ? [0, 0, 0, 1] : randomQuat(r)), { center: [0, 0, 0], size: [r() * 3 + 0.01, r() * 3 + 0.01, r() * 3 + 0.01] });
      const a = V(r, 10);
      const along = box.axes[k % 3];
      const b: Vec3 = k % 5 === 0 ? add(a, along, r() * 8) : k % 7 === 0 ? a : V(r, 10);
      const got = Math.sqrt(segmentBoxDistance2(Float64Array.from([9, 9, 9, ...a]), Float64Array.from([9, 9, 9, ...b]), 3, oriented(box), 0));
      const want = sampled(a, b, box);
      expect(Math.abs(got - want)).toBeLessThan(1e-6);
      kinds[want === 0 ? "inside" : "outside"]++;
    }
    expect(kinds.inside).toBeGreaterThan(100);
    expect(kinds.outside).toBeGreaterThan(1000);
  });
});

describe("AvoidPaths", () => {
  it("finds the nearest of many segments, whatever their size", () => {
    const r = rng(5);
    const points = Array.from({ length: 60 }, (_, i) => V(r, i % 9 === 0 ? 60 : 12));
    const paths = new AvoidPaths("rigGrow", path(...points), 2);
    expect(paths.segments).toBe(59);
    // The path is stored as f32, so the comparison reads it back.
    const f = points.map((p) => Array.from(Float32Array.from(p)) as unknown as Vec3);
    let near = 0;
    for (let k = 0; k < 400; k++) {
      const box = worldBox(poseOf(V(r, 16), randomQuat(r)), { center: [0, 0, 0], size: [r() + 0.05, r() + 0.05, r() + 0.05] });
      const least = Math.min(...f.slice(1).map((b, i) => sampled(f[i], b, box)));
      for (const radius of [0.3, 1, 2]) {
        if (Math.abs(least - radius) < 1e-5) continue;
        expect(paths.nearer(oriented(box), 0, radius)).toBe(least < radius);
        if (least < radius) near++;
      }
    }
    expect(near).toBeGreaterThan(100);
  });
  it("carries a section up a vertical path and round a doubled point", () => {
    const at = (p: Vec3) => oriented(worldBox(poseOf(p, [0, 0, 0, 1]), { center: [0, 0, 0], size: [0.1, 0.1, 0.1] }));
    const up = new AvoidPaths("rigGrow", path([0, 0, 0], [0, 10, 0]), 10);
    expect(up.insideSection(at([0.9, 5, 0]), 0, 1, 0.5)).toBe(true);
    expect(up.insideSection(at([1.2, 5, 0]), 0, 1, 0.5)).toBe(false);
    expect(up.insideSection(at([0, 5, 0.7]), 0, 1, 0.5)).toBe(false);
    expect(up.insideSection(at([0, 10.9, 0]), 0, 1, 0.5)).toBe(true);
    const doubled = new AvoidPaths("rigGrow", path([0, 0, 0], [0, 0, 0]), 10);
    expect(doubled.insideSection(at([0.5, 0, 0]), 0, 1, 0.5)).toBe(true);
    expect(doubled.insideSection(at([0, 3, 0]), 0, 1, 0.5)).toBe(false);
    expect(doubled.nearer(at([0, 1, 0]), 0, 1)).toBe(true);
  });
});

describe("the box test shared with boxContact", () => {
  it("agrees with a separating-axis test written here, on boxes read by buildBoxes", () => {
    const r = rng(14);
    const list = Array.from({ length: 90 }, (_, i) => ({ at: V(r, 7), size: [r() * 2 + 0.05, r() * 2 + 0.05, r() * 2 + 0.05] as Vec3, rot: i % 4 === 0 ? undefined : randomQuat(r) }));
    const cloud = volumeCloud(list);
    const T = buildBoxes("boxContact", cloud, "boxes", new Map());
    const pts = cloud.attrs.point;
    const [P, rot, hi] = [pts.require("P").data, pts.require("rot").data, pts.require("boundsMax").data];
    const mine = list.map((_, i) => worldBox(poseOf([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]], [rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3]]), { center: [0, 0, 0], size: [hi[i * 3] * 2, hi[i * 3 + 1] * 2, hi[i * 3 + 2] * 2] }));
    let met = 0;
    for (let i = 0; i < list.length; i++) for (let j = 0; j < list.length; j++) {
      const depth = penetration(mine[i], mine[j]);
      expect(Math.abs(depth)).toBeGreaterThan(1e-9);
      expect(boxesMeet(OVERLAP, T, T.half, i, T, j)).toBe(depth > 0);
      expect(boxesMeet(TOUCH, T, T.half, i, T, j)).toBe(depth > 0);
      if (depth > 0 && i !== j) met++;
    }
    expect(met).toBeGreaterThan(100);
  });
  it("reads lengths and rotations as Math.hypot did, to the last few bits", () => {
    const r = rng(15);
    const quats = Array.from({ length: 200 }, () => randomQuat(r).map((c) => c * (0.5 + r())) as unknown as readonly [number, number, number, number]);
    const geo = roots(quats.map((rot) => ({ type: "x", rot })));
    geo.attrs.point.require("boundsMax").writable().fill(1.25);
    const T = buildBoxes("boxContact", geo, "boxes", new Map());
    const rot = geo.attrs.point.require("rot").data;
    const radii = storedRadii(T);
    for (let i = 0; i < quats.length; i++) {
      const q = Array.from(rot.subarray(i * 4, i * 4 + 4));
      const len = Math.hypot(...q);
      const m = poseOf([0, 0, 0], q.map((c) => c / len) as unknown as readonly [number, number, number, number]);
      [...m.x, ...m.y, ...m.z].forEach((v, k) => expect(Math.abs(T.axes[i * 9 + k] - v)).toBeLessThan(1e-15 * 4));
      expect(Math.abs(radii[i] - Math.hypot(T.half[i * 3], T.half[i * 3 + 1], T.half[i * 3 + 2]))).toBeLessThan(1e-15 * 4);
    }
  });
});
