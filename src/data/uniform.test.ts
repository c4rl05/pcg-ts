import { describe, expect, it } from "vitest";
import { cloneGeometry } from "../graph/clone.js";
import { copyElements, gatherPoints } from "../nodes/util.js";
import { AttributeSet } from "./attribute.js";
import { deriveGeometry } from "./derive.js";
import { addUniformDefault, isUniformDefault, resizeForOverwrite } from "./overwrite.js";
import { createPointCloud, STANDARD_POINT_ATTRS } from "./points.js";

describe("uniform point attributes", () => {
  it("shares only the compact tuple across unrelated clouds, copies and smaller gathers", () => {
    const src = createPointCloud(17);
    const other = createPointCloud(9);
    const columns = [src, other, deriveGeometry(src), cloneGeometry(src), gatherPoints(src, [8, 2, 2])]
      .map(g => g.attrs.point.require("scale"));
    const tuple = (attr: typeof columns[number]) => (attr as unknown as { _data: Float32Array })._data;
    const shared = tuple(columns[0]);
    expect(shared.length).toBe(3);
    expect(columns.every(a => tuple(a) === shared)).toBe(true);
    expect(columns.map(a => a.capacity)).toEqual([17, 9, 17, 17, 3]);
    columns[0].writable()[0] = 7;
    columns[2].set(0, 8);
    other.attrs.point.resize(20);
    columns[1].fill([2, 2, 2]);
    expect(tuple(columns[3])).toBe(shared);
    expect(tuple(columns[4])).toBe(shared);
    expect(columns.map(a => a.get(0))).toEqual([7, 2, 8, 1, 1]);
    expect(columns[4].data.length).toBe(9);
    expect(new Set(columns.map(a => a.data.buffer)).size).toBe(columns.length);
    expect(createPointCloud(5).attrs.point.require("scale").getTuple(4)).toEqual([1, 1, 1]);
  });

  it("distinguishes tuple width, component order, signed zero and nonstandard values", () => {
    const set = new AttributeSet();
    resizeForOverwrite(set, 3);
    const values = [[1], [0, 1], [1, 0], [-0, 1], [0, 0, 1], [1, 1, 0, 0, 1], [0.1, NaN]];
    for (const [i, v] of values.entries()) addUniformDefault(set, String(i), "f32", v.length, v);
    for (const [i, v] of values.entries()) {
      const attr = set.require(String(i));
      expect(attr.getTuple(2)).toEqual(v.map(Math.fround));
      expect(Array.from(attr.data)).toEqual([...v, ...v, ...v].map(Math.fround));
    }
  });

  it("reads every standard tuple without expanding untouched defaults", () => {
    const points = createPointCloud(97_336).attrs.point;
    for (const spec of STANDARD_POINT_ATTRS) {
      const attr = points.require(spec.name);
      const tuple = typeof spec.defaultValue === "number" ? [spec.defaultValue] : spec.defaultValue;
      const compact = spec.name !== "P" && spec.name !== "seed";
      expect(attr.capacity).toBe(points.count);
      expect(isUniformDefault(attr)).toBe(compact);
      const reuse = [99];
      expect(attr.getTuple(points.count - 1, reuse)).toBe(reuse);
      expect(reuse).toEqual(tuple);
      expect(attr.get(123, spec.tupleSize - 1)).toBe(tuple[spec.tupleSize - 1]);
      expect(attr.get(points.count)).toBeUndefined();
      expect(isUniformDefault(attr)).toBe(compact);
    }
  });

  it("materializes once and preserves partial writes and earlier dense views", () => {
    const points = createPointCloud(17).attrs.point;
    const rot = points.require("rot");
    const view = rot.data;
    expect(isUniformDefault(rot)).toBe(false);
    expect(view.length).toBe(68);
    expect(rot.data).toBe(view);
    rot.setTuple(3, [1, 0, 0, 0]);
    expect(view[12]).toBe(1);
    expect(view[15]).toBe(0);
    expect(view[67]).toBe(1);
    const scale = points.require("scale");
    scale.fill([2, 3, 4], 2, 5);
    expect(scale.getTuple(1)).toEqual([1, 1, 1]);
    expect(scale.getTuple(4)).toEqual([2, 3, 4]);
    expect(scale.getTuple(5)).toEqual([1, 1, 1]);
    points.require("boundsMax").set(16, 5, 2);
    expect(points.require("boundsMax").getTuple(16)).toEqual([0, 0, 5]);
  });

  it("uses typed storage conversions, including signed zero, before and after expansion", () => {
    const points = new AttributeSet();
    resizeForOverwrite(points, 11);
    addUniformDefault(points, "f", "f32", 3, [-0, 0.1, 0]);
    addUniformDefault(points, "i", "u32", 1, -1);
    expect(points.require("f").getTuple(8)).toEqual([-0, Math.fround(0.1), 0]);
    expect(points.require("i").get(8)).toBe(0xffffffff);
    expect(Array.from(points.require("f").data.slice(24, 27))).toEqual([-0, Math.fround(0.1), 0]);
    expect(points.require("i").writable()[8]).toBe(0xffffffff);
  });

  it("keeps growth, replacement, and copying valid on compact columns", () => {
    const points = createPointCloud(7).attrs.point;
    points.resize(11);
    expect(points.require("rot").getTuple(6)).toEqual([0, 0, 0, 1]);
    expect(points.require("rot").getTuple(10)).toEqual([0, 0, 0, 1]);
    const fresh = createPointCloud(7).attrs.point;
    fresh.resize(4);
    const density = fresh.replace("density", "f32", 1, 0.25);
    expect(Array.from(density.data)).toEqual([0.25, 0.25, 0.25, 0.25, 1, 1, 1]);
    fresh.resize(6);
    expect(density.get(5)).toBe(0.25);
    fresh.require("scale").copyFrom(fresh.require("boundsMin"), 0, 2, 2);
    expect(fresh.require("scale").getTuple(2)).toEqual([0, 0, 0]);
    expect(fresh.require("scale").getTuple(4)).toEqual([1, 1, 1]);
  });

  it("preserves compact defaults through clones, derivations and repeated gathers", () => {
    const src = createPointCloud(1024);
    src.attrs.point.require("density").set(3, 0.125);
    const copy = cloneGeometry(src);
    const fork = deriveGeometry(src);
    const block = gatherPoints(fork, Uint32Array.from({ length: 512 }, (_, i) => i + 1));
    const scattered = gatherPoints(block, [2, 511, 2, 0]);
    const identity = new AttributeSet();
    copyElements(src.attrs.point, identity, undefined, 1024);
    const sets = [src, copy, fork, block, scattered].map(g => g.attrs.point).concat(identity);
    for (const set of sets) {
      expect(isUniformDefault(set.require("rot"))).toBe(true);
      expect(isUniformDefault(set.require("density"))).toBe(false);
    }
    expect(Array.from(scattered.attrs.point.require("density").data)).toEqual([0.125, 1, 0.125, 1]);
    for (const [i, set] of sets.entries()) {
      expect(set.require("rot").getTuple(0)).toEqual([0, 0, 0, 1]);
      set.require("rot").set(0, i + 1);
    }
    expect(sets.map(s => s.require("rot").get(0))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("preserves noninteger reads, bounds checks and empty selections", () => {
    const src = createPointCloud(12);
    const dst = gatherPoints(src, [0, NaN, 1.5, 11]);
    expect(Array.from(dst.attrs.point.require("density").data)).toEqual([1, NaN, NaN, 1]);
    expect(dst.attrs.point.require("rot").getTuple(2)).toEqual([0, 1, 0, 0]);
    expect(() => gatherPoints(src, [0, 12])).toThrow(/out of bounds/);
    expect(gatherPoints(src, []).attrs.point.require("scale").data.length).toBe(0);
    expect(gatherPoints(src, [11]).attrs.point.require("scale").getTuple(0)).toEqual([1, 1, 1]);
  });
});
