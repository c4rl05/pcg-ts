import { describe, expect, it, vi } from "vitest";
import { Attribute } from "./attribute.js";
import { STANDARD_POINT_ATTRS, createPointCloud } from "./points.js";

describe("createPointCloud", () => {
  it.each([0, 1, 7, 8, 9, 97_336])("allocates exactly %i point slots", (count) => {
    const points = createPointCloud(count).attrs.point;
    expect(points.count).toBe(count);
    expect(points.capacity).toBe(count);
    for (const attr of points) {
      expect(attr.capacity).toBe(count);
      expect(attr.data.length).toBe(count * attr.tupleSize);
      expect(attr.data.buffer.byteLength).toBe(count * attr.tupleSize * 4);
    }
  });

  it.each([-1, 1.5, NaN, Infinity])("rejects an invalid initial count of %s", (count) => {
    expect(() => createPointCloud(count)).toThrow(/count must be a non-negative integer/);
  });

  it.each([1, 11])("only fills nonzero dense defaults for %i points", (count) => {
    const fill = vi.spyOn(Attribute.prototype, "fillDefault");
    try {
      const points = createPointCloud(count).attrs.point;
      const filled = [...points].filter(attr => fill.mock.contexts.some(target => target === attr));
      expect(filled.map(attr => attr.name)).toEqual(count === 1 ? ["rot", "scale", "density", "color"] : []);
      for (const spec of STANDARD_POINT_ATTRS) {
        const tuple = typeof spec.defaultValue === "number" ? [spec.defaultValue] : spec.defaultValue;
        const attr = points.require(spec.name);
        expect(attr.defaultValue).toEqual(tuple);
        for (let i = 0; i < points.count; i++) expect(attr.getTuple(i)).toEqual(tuple);
      }
    } finally {
      fill.mockRestore();
    }
  });

  it("clears stale slots on regrowth and doubles from the exact initial capacity", () => {
    const points = createPointCloud(11).attrs.point;
    for (const attr of points) attr.writable().fill(42);
    points.resize(3);
    points.resize(9);
    expect(points.capacity).toBe(11);
    for (const attr of points) {
      expect(attr.getTuple(2)).toEqual(Array(attr.tupleSize).fill(42));
      expect(attr.getTuple(3)).toEqual(attr.defaultValue);
      expect(attr.getTuple(8)).toEqual(attr.defaultValue);
    }
    points.resize(12);
    expect(points.capacity).toBe(22);
    for (const attr of points) {
      expect(attr.getTuple(2)).toEqual(Array(attr.tupleSize).fill(42));
      expect(attr.getTuple(10)).toEqual(attr.defaultValue);
      expect(attr.getTuple(11)).toEqual(attr.defaultValue);
    }
  });

  it("creates a points-only geometry", () => {
    const geo = createPointCloud(5);
    expect(geo.pointCount).toBe(5);
    expect(geo.vertexCount).toBe(0);
    expect(geo.primitiveCount).toBe(0);
    expect(geo.attrs.detail.count).toBe(1);
  });

  it("declares the standard attributes in a stable order", () => {
    const geo = createPointCloud(1);
    expect(geo.attrs.point.names()).toEqual([
      "P",
      "rot",
      "scale",
      "density",
      "boundsMin",
      "boundsMax",
      "color",
      "seed",
    ]);
    expect(geo.attrs.point.names()).toEqual(STANDARD_POINT_ATTRS.map((s) => s.name));
  });

  it("uses the documented types and tuple sizes", () => {
    const points = createPointCloud(1).attrs.point;
    for (const spec of STANDARD_POINT_ATTRS) {
      const attr = points.require(spec.name);
      expect(attr.type, spec.name).toBe(spec.type);
      expect(attr.tupleSize, spec.name).toBe(spec.tupleSize);
    }
    expect(points.require("P").data).toBeInstanceOf(Float32Array);
    expect(points.require("seed").data).toBeInstanceOf(Uint32Array);
  });

  it("initializes every point to the standard defaults", () => {
    const points = createPointCloud(5).attrs.point;
    for (const i of [0, 4]) {
      expect(points.require("P").getTuple(i)).toEqual([0, 0, 0]);
      expect(points.require("rot").getTuple(i)).toEqual([0, 0, 0, 1]);
      expect(points.require("scale").getTuple(i)).toEqual([1, 1, 1]);
      expect(points.require("density").get(i)).toBe(1);
      expect(points.require("boundsMin").getTuple(i)).toEqual([0, 0, 0]);
      expect(points.require("boundsMax").getTuple(i)).toEqual([0, 0, 0]);
      expect(points.require("color").getTuple(i)).toEqual([1, 1, 1, 1]);
      expect(points.require("seed").get(i)).toBe(0);
    }
  });

  it("applies defaults to points added by resize", () => {
    const geo = createPointCloud(2);
    const points = geo.attrs.point;
    points.require("density").set(0, 0.25);
    points.resize(9);
    expect(points.require("density").get(0)).toBe(0.25);
    expect(points.require("density").get(8)).toBe(1);
    expect(points.require("rot").getTuple(8)).toEqual([0, 0, 0, 1]);
    expect(points.require("color").getTuple(8)).toEqual([1, 1, 1, 1]);
  });
});
