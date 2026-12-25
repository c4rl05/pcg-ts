import { describe, expect, it, vi } from "vitest";
import { createPointCloud } from "../data/index.js";
import { valueNoise } from "../noise/index.js";
import { resolveOnAllowingNonFinite } from "../nodes/util.js";
import {
  abs, acos, add, asin, atan, atan2, clamp, component, cos, div, eq, exp, exp2, floor, fract,
  ge, gt, le, length, lerp, log, log2, lt, max, min, mod, mul, ne, pow, rem, remap, select,
  sign, sin, smoothstep, sqrt, step, sub, tan, trunc, vec,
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

  it("computes repeated noise once per context and collects both sides in order", () => {
    const cloud = createPointCloud(n);
    const p = cloud.attrs.point.require("P").writable();
    for (let i = 0; i < n; i++) p[i * 3] = i / 13;
    const noise = valueNoise({ frequency: 0.3 });
    const predicate = mul(lt(length(position()), 120), gt(add(noise, valueNoise({ frequency: 0.3 })), 1));
    expect(gridSelector(predicate, n)).toBeUndefined();
    const spy = vi.spyOn(noise, "evaluate");
    try {
      const result = compare(predicate, cloud);
      expect(result.some(v => v === 1)).toBe(true);
      expect(result.some(v => v === 0)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(3); // ordinary, fused value, fused selection
    } finally {
      spy.mockRestore();
    }
  });

  it("checks dynamic widths before writing, then reuses the plan on scalar input", () => {
    const field = add(mul(attribute("a"), 2), sub(x, 1));
    const fused = fuseScalar(field, n);
    expect(fused).not.toBe(field);
    expect(fused.tupleSize).toBeUndefined();
    for (const width of [1, 3, 1]) {
      const cloud = createPointCloud(n);
      cloud.attrs.point.add("a", "f32", width, 2);
      const ctx = { geo: cloud, domain: "point" as const, seed: 1 };
      const keep = [99], rejected = [100];
      expect(selectFused(field, ctx, { keep, rejected })).toBe(width === 1);
      expect(keep).toHaveLength(width === 1 ? n + 1 : 1);
      expect(rejected).toEqual([100]);
      const expected = evaluateField(field, { ...ctx });
      const actual = resolveOnAllowingNonFinite(cloud, "point", field, 1, "test", "p");
      expect(actual.tupleSize).toBe(width);
      expect(actual.data).toEqual(expected.data);
    }
  });

  it("preserves component validation and broadcast diagnostics across opaque boundaries", () => {
    const cloud = createPointCloud(n);
    cloud.attrs.point.add("a", "f32", 2, [1, 4]);
    cloud.attrs.point.add("b", "f32", 3, 2);
    const a = attribute("a");
    const chain = (f: Field) => add(mul(f, 2), sub(x, 1));
    expect(compare(chain(component(a, 1)), cloud)[0]).toBe(7);
    expect(() => resolveOnAllowingNonFinite(cloud, "point", chain(component(a, 2)), 1, "test", "p"))
      .toThrow(/index 2 out of range/);
    expect(() => resolveOnAllowingNonFinite(cloud, "point", chain(add(a, attribute("b"))), 1, "test", "p"))
      .toThrow(/incompatible tuple sizes/);
  });

  it("fuses beneath vector roots only in node evaluation and respects the context seed", () => {
    const cloud = createPointCloud(n);
    const noise = valueNoise({ seed: { from: "node", variant: 7 } });
    const child = mul(add(noise, 1), 2);
    const chain = sub(child, 3);
    const root = vec(chain, chain);
    const spy = vi.spyOn(child, "evaluate");
    try {
      for (const seed of [3, 19]) {
        const expected = evaluateField(root, { geo: cloud, domain: "point", seed });
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockClear();
        const actual = resolveOnAllowingNonFinite(cloud, "point", root, seed, "test", "p");
        expect(actual.data).toEqual(expected.data);
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("matches the stored f32 result for scalar functions and special values", () => {
    const input = add(x, mul(y, 0.25));
    for (const op of [abs, acos, asin, atan, cos, exp, exp2, floor, fract, log, log2, sign, sin, sqrt, tan, trunc]) {
      compare(op(input), geo);
    }
    for (const field of [
      atan2(input, y), step(y, input), clamp(input, y, z), lerp(input, x, y), select(input, y, x),
      remap(input, x, y, -1, 3), remap(input, 1, 1, -0, 3),
      add(mul(pow(x, y), 3), sub(smoothstep(0, 1, x), 4)),
    ]) compare(field, geo);
  });

  it("declines small, vector, custom, and oversized expressions", () => {
    expect(fuseScalar(grid, 100)).toBe(grid);
    const custom = makeField("custom", 1, () => ({ data: new Float32Array(n), tupleSize: 1 }));
    let deep = x as Field;
    for (let i = 0; i < 70; i++) deep = add(deep, 1);
    for (const field of [add(x, 1), add(grid, position()),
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
