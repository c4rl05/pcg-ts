import { describe, expect, it } from "vitest";
import { createPointCloud, Geometry } from "../data/index.js";
import { addUniformDefault, isUniformDefault } from "../data/overwrite.js";
import { makeGeometryItem } from "../graph/index.js";
import { copyToPoints, mergePoints, mergePrimitives } from "./pointOps.js";
import { concatPointClouds } from "./pointUnion.js";
import { copyElements, gatherPoints } from "./util.js";
import { firstGeo, runNode } from "./nodes.testsupport.js";

describe("compact defaults across nodes", () => {
  it("keeps defaults compact through copying and both merges, with independent writes", async () => {
    const src = createPointCloud(2), target = createPointCloud(3);
    const copies = firstGeo((await runNode(copyToPoints, {}, {
      source: [makeGeometryItem(src)], target: [makeGeometryItem(target)],
    })).out);
    const inputs = { in: [makeGeometryItem(copies), makeGeometryItem(src)] };
    const points = firstGeo((await runNode(mergePoints, {}, inputs)).out);
    const mesh = firstGeo((await runNode(mergePrimitives, {}, inputs)).out);
    for (const geo of [src, copies, points, mesh]) {
      expect(isUniformDefault(geo.attrs.point.require("color"))).toBe(true);
    }
    expect(mesh.pointCount).toBe(8);
    points.attrs.point.require("color").set(0, 0.25);
    copies.attrs.point.require("color").set(0, 0.5);
    expect(mesh.attrs.point.require("color").get(0)).toBe(1);
    expect(src.attrs.point.require("color").get(0)).toBe(1);
    expect(points.attrs.point.require("color").get(0)).toBe(0.25);
  });

  it("distinguishes missing, dense, and conflicting defaults including signed zero", () => {
    const a = createPointCloud(2), b = createPointCloud(2);
    addUniformDefault(a.attrs.point, "w", "f32", 1, -0);
    const same = concatPointClouds("test", [a, b]).attrs.point.require("w");
    expect(isUniformDefault(same)).toBe(true);
    expect(same.get(3)).toBe(-0);
    addUniformDefault(b.attrs.point, "w", "f32", 1, 0);
    b.attrs.point.require("density").set(1, 5);
    const mixed = concatPointClouds("test", [a, b]).attrs.point;
    expect([...mixed.require("w").data]).toEqual([-0, -0, 0, 0]);
    expect([...mixed.require("density").data]).toEqual([1, 1, 1, 5]);
    expect(isUniformDefault(a.attrs.point.require("density"))).toBe(true);
  });

  it("rotates a compact source vector instead of treating it as a constant output", async () => {
    const source = createPointCloud(2), target = createPointCloud(2);
    addUniformDefault(source.attrs.point, "axis", "f32", 3, [1, 0, 0]);
    target.attrs.point.require("rot").setTuple(1, [0, 0, 1, 0]);
    const out = firstGeo((await runNode(copyToPoints, { rotateAttrs: ["axis"] }, {
      source: [makeGeometryItem(source)], target: [makeGeometryItem(target)],
    })).out);
    const axis = out.attrs.point.require("axis");
    expect(axis.get(0)).toBe(1);
    expect(axis.get(2)).toBe(-1);
    expect(source.attrs.point.require("axis").get(0)).toBe(1);
  });
});

describe("identity gather ownership", () => {
  it("shares full numeric columns until either side writes, and copies strings", () => {
    const src = createPointCloud(3);
    const p = src.attrs.point.require("P");
    p.set(1, 4);
    const label = src.attrs.point.add("label", "string");
    label.setString(1, "green");
    const left = gatherPoints(src, [0, 1, 2]).attrs.point;
    const right = new Geometry().attrs.point;
    copyElements(src.attrs.point, right, undefined, 3);
    expect(left.require("P").data.buffer).toBe(p.data.buffer);
    expect(right.require("P").data.buffer).toBe(p.data.buffer);
    expect(left.require("label").data.buffer).not.toBe(label.data.buffer);
    label.setString(1, "red");
    expect(left.require("label").getString(1)).toBe("green");
    p.set(1, 7);
    left.require("P").set(1, 8);
    expect(right.require("P").get(1)).toBe(4);
    expect(p.get(1)).toBe(7);
    expect(isUniformDefault(left.require("color"))).toBe(true);
  });

  it("copies subsets, permutations and duplicates even with equal lengths", () => {
    const src = createPointCloud(3);
    const p = src.attrs.point.require("seed");
    p.writable().set([5, 6, 7]);
    for (const indices of [[0, 1], [0, 2, 1], [0, 1, 1]]) {
      const out = gatherPoints(src, indices).attrs.point.require("seed");
      expect(out.data.buffer).not.toBe(p.data.buffer);
      expect([...out.data]).toEqual(indices.map(i => i + 5));
    }
  });
});
