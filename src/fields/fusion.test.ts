import { describe, expect, it, vi } from "vitest";
import { createPointCloud } from "../data/index.js";
import { resolveOnAllowingNonFinite } from "../nodes/util.js";
import {
  add, component, div, eq, ge, gt, le, lt, max, min, mod, mul, ne, rem, sub,
} from "./combinators.js";
import { fieldFromJson, fieldToJson } from "./fieldJson.js";
import { fuseScalar, gridSelector, selectFused } from "./fusion.js";
import { attribute, index, position } from "./inputs.js";
import { type Field, evaluateField, makeField } from "./types.js";

const n = 2048;
const x = component(position(), 0), y = component(position(), 1), z = component(position(), 2);
const grid = mul(ge(add(mul(x, x), mul(y, y)), 36), eq(mod(z, 4), 2));

function compare(field: Field, geo = createPointCloud(n)) {
  const fused = fuseScalar(field, geo.pointCount);
  expect(fused).not.toBe(field);
  expect(fused.key).toBe(field.key);
  const read = (f: Field) => evaluateField(f, { geo, domain: "point", seed: 42 }).data;
  const expected = read(field);
  const actual = read(fused);
  expect(actual).toBeInstanceOf(Float32Array);
  expect(Array.from(actual)).toEqual(Array.from(expected));
  const keep: number[] = [], rejected: number[] = [];
  expect(selectFused(field, { geo, domain: "point", seed: 42 }, { keep, rejected })).toBe(true);
  const all = Array.from(expected.keys());
  expect(keep).toEqual(all.filter(i => Boolean(expected[i])));
  expect(rejected).toEqual(all.filter(i => !expected[i]));
  return actual;
}

describe("CPU scalar fusion", () => {
  it("packs deduplicated literals once per cached scalar, selection and grid plan", () => {
    const field = gt(add(mul(x, 0.1), 0.1), 1);
    const cloud = createPointCloud(n);
    const params = { countX: n, countY: 1, countZ: 1, origin: [0, 0, 0], spacing: [1, 1, 1] };
    const pack = vi.spyOn(Float32Array, "from");
    try {
      for (let seed = 0; seed < 2; seed++) {
        const ctx = { geo: cloud, domain: "point" as const, seed };
        expect(evaluateField(fuseScalar(field, n), ctx).data[0]).toBe(0);
        expect(selectFused(field, ctx, { keep: [] })).toBe(true);
        expect(gridSelector(field, n)!(params, new Uint8Array(n))).toBe(n - 10);
      }
      expect(pack).toHaveBeenCalledTimes(3);
      for (const [values] of pack.mock.calls) expect(values).toEqual([Math.fround(0.1), 1]);
    } finally {
      pack.mockRestore();
    }
  });

  it("keeps grid literals independent when cached kernels share their shape", () => {
    const params = { countX: n, countY: 1, countZ: 1, origin: [0, 0, 0], spacing: [1, 1, 1] };
    const first = gridSelector(lt(add(x, 2), 7), n)!;
    const second = gridSelector(lt(add(x, 3), 11), n)!;
    for (const [select, count] of [[first, 5], [second, 8], [first, 5]] as const) {
      const flags = new Uint8Array(n);
      expect(select(params, flags)).toBe(count);
      expect(flags).toEqual(new Uint8Array(n).fill(1, 0, count));
    }
  });

  it("fuses falsy scalar operands and preserves signed zero and f32 rounding", () => {
    const cloud = createPointCloud(n);
    for (const value of [0, -0, NaN, -1e-50, 16777217, 1e40]) {
      const result = compare(mul(add(x, 1), value), cloud);
      expect(result[0]).toBe(Math.fround(value));
    }
  });

  it("round-trips the Grid mask and preserves the f32 boundary over successive geometries", () => {
    const restored = fieldFromJson(JSON.parse(JSON.stringify(fieldToJson(grid))));
    for (const field of [grid, restored]) {
      for (const size of [1024, 4097]) {
        const geo = createPointCloud(size);
        const p = geo.attrs.point.require("P").writable();
        for (let i = 0; i < size; i++) {
          const angle = i * 0.01;
          p.set([6 * Math.sin(angle), 6 * Math.cos(angle), (i - 17) * 2], i * 3);
        }
        const result = compare(field, geo);
        const resolved = resolveOnAllowingNonFinite(geo, "point", field, 42, "test", "predicate");
        expect(resolved.data).toEqual(result);
        expect(result.some(v => v === 1)).toBe(true);
        expect(result.some(v => v === 0)).toBe(true);
      }
    }
  });

  const geo = createPointCloud(n);
  const data = geo.attrs.point.require("P").writable();
  const values = [0, -0, 1, -1, 0.1, -0.2, 3.5, 1e-38, 1e38, 16777217, Infinity, -Infinity, NaN];
  for (let i = 0; i < n; i++) {
    data.set([values[i % values.length], values[Math.floor(i / values.length) % values.length], 0], i * 3);
  }
  for (const [name, op] of Object.entries({
    add, sub, mul, div, min, max, mod, rem, lt, le, gt, ge, eq, ne,
  })) {
    it(name + " matches the ordinary column evaluator on edge cases", () => {
      compare(op(x, y), geo);
      compare(op(sub(add(x, 0.1), 0.1), -0), geo);
    });
  }

  it("keeps integer inputs exact until a component or arithmetic store rounds them", () => {
    const cloud = createPointCloud(n);
    cloud.attrs.point.require("seed").writable().fill(16777217);
    const id = attribute("seed", 1);
    const difference = sub(id, component(id, 0));
    const result = compare(add(difference, index()), cloud);
    expect(result[0]).toBe(1);
    expect(result[n - 1]).toBe(n);
  });

  it("shares code without baking in names or literal values", () => {
    const cloud = createPointCloud(n);
    for (const [name, value] of [["a", 2], ["quote'\n); /*", 5]] as const) {
      cloud.attrs.point.add(name, "f32", 1, value);
      const a = attribute(name, 1);
      const result = compare(add(mul(a, a), sub(value, a)), cloud);
      expect(result[0]).toBe(value * value);
    }
  });

  it("selects after the final f32 round and does not need a rejected output", () => {
    const cloud = createPointCloud(n);
    cloud.attrs.point.require("P").writable().set([
      1e-30, 1e-30, 0, -1e-30, 1e-30, 0, -1, 3, 0, Infinity, 0, 0, -Infinity, 1, 0,
    ]);
    const keep: number[] = [];
    const column = resolveOnAllowingNonFinite(cloud, "point", mul(x, y), 0,
      "filterByExpression", "predicate", { keep });
    expect(column).toBeUndefined();
    expect(keep).toEqual([2, 4]);
  });

  it("preserves attribute diagnostics and rejects invalid components through the ordinary path", () => {
    const missing = add(mul(x, x), attribute("missing", 1));
    expect(fuseScalar(missing, n)).not.toBe(missing);
    expect(() => resolveOnAllowingNonFinite(geo, "point", missing, 0, "test", "p"))
      .toThrow(/test: param "p".*missing/);
    const bad = add(mul(x, x), component(position(), 3));
    expect(fuseScalar(bad, n)).toBe(bad);
    expect(() => resolveOnAllowingNonFinite(geo, "point", bad, 0, "test", "p"))
      .toThrow(/index 3 out of range/);
  });

  it("declines small, dynamic, vector, custom, and oversized expressions", () => {
    expect(fuseScalar(grid, 100)).toBe(grid);
    const custom = makeField("custom", 1, () => ({ data: new Float32Array(n), tupleSize: 1 }));
    let deep = x as Field;
    for (let i = 0; i < 70; i++) deep = add(deep, 1);
    for (const field of [add(x, 1), add(grid, position()), add(grid, attribute("seed")),
      add(grid, custom), deep]) {
      expect(fuseScalar(field, n)).toBe(field);
      const keep: number[] = [], rejected: number[] = [];
      expect(selectFused(field, { geo, domain: "point", seed: 0 }, { keep, rejected })).toBe(false);
      expect([keep, rejected]).toEqual([[], []]);
    }
  });

  it("falls back without retrying when runtime compilation is blocked", async () => {
    // Isolate the module's one-way policy decision from the other tests.
    vi.resetModules();
    const { fuseScalar: fuse, selectFused: select } = await import("./fusion.js");
    const { add, mul, sub } = await import("./combinators.js");
    const { index } = await import("./inputs.js");
    const first = add(mul(sub(index(), 1), 2), 3);
    const second = mul(sub(add(index(), 1), 2), 3);
    let attempts = 0;
    vi.stubGlobal("Function", new Proxy(Function, {
      construct() {
        attempts++;
        throw new EvalError("blocked");
      },
    }));
    try {
      expect(select(first, { geo, domain: "point", seed: 0 }, { keep: [] })).toBe(false);
      expect(fuse(first, n)).toBe(first);
      expect(fuse(second, n)).toBe(second);
      expect(attempts).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
