import { describe, expect, it } from "vitest";
import type { Geometry } from "../data/index.js";
import { add, component, div, eq, ge, mod, mul, sub, type Field, index, position } from "../fields/index.js";
import { Graph, cook, firstGeometry } from "../graph/index.js";
import { filterByExpression } from "./filtering.js";
import { pointGrid } from "./sources.js";

const x = component(position(), 0), y = component(position(), 1), z = component(position(), 2);
const mixed = mul(ge(add(mul(x, x), mul(y, y)), 1), eq(mod(z, 2), 1));
const dims = { countX: 19, countY: 13, countZ: 7, origin: [-0.9, 1.3, -3], spacing: [0.1, -0.2, 1] };

function setup(predicate: Field, tapped = false, countZ = 7) {
  const g = new Graph(19);
  const source = g.add(pointGrid, { ...dims, countZ }, "grid");
  const filter = g.add(filterByExpression, { predicate }, "filter");
  g.connect(source, "out", filter, "in");
  g.output(filter, "out", "out");
  if (tapped) g.output(source, "out", "full");
  return { g, source, filter };
}

function same(actual: Geometry, expected: Geometry) {
  expect(actual.pointCount).toBe(expected.pointCount);
  expect(actual.attrs.point.names()).toEqual(expected.attrs.point.names());
  for (const a of actual.attrs.point) {
    const b = expected.attrs.point.require(a.name);
    expect(a.defaultValue).toEqual(b.defaultValue);
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
  }
}

describe("pointGrid feeding filterByExpression", () => {
  it("matches a tapped grid including f32 boundaries, empty, full and NaN selections", async () => {
    for (const predicate of [mixed, eq(add(x, 0), 0.1), ge(add(x, 0), -2),
      sub(add(x, 0), x), div(sub(x, x), 0)]) {
      const { g } = setup(predicate);
      const reference = setup(predicate, true).g;
      for (const seed of [1, 2147483647]) {
        g.setSeed(seed);
        reference.setSeed(seed);
        const a = await cook(g), b = await cook(reference);
        same(firstGeometry(a.outputs.out)!, firstGeometry(b.outputs.out)!);
        const item = g.require("grid").cache!.outputs.out[0];
        expect(Object.getOwnPropertyDescriptor(item, "geo")?.get).toBeDefined();
        expect((await cook(g)).stats.cached).toBe(2);
      }
    }
  });

  it("can expose the cached grid and rejected points on a later cook", async () => {
    const { g, source, filter } = setup(mixed);
    await cook(g);
    g.output(source, "out", "full");
    g.output(filter, "rest", "rest");
    const result = await cook(g);
    expect(result.stats.cached).toBe(1);
    const ref = setup(mixed, true);
    ref.g.output(ref.filter, "rest", "rest");
    const expected = await cook(ref.g);
    for (const pin of ["full", "out", "rest"]) {
      same(firstGeometry(result.outputs[pin])!, firstGeometry(expected.outputs[pin])!);
    }
  });

  it("uses the current predicate on source cache hits, including an unsupported field", async () => {
    const { g, filter } = setup(mixed);
    await cook(g);
    for (const field of [ge(add(y, 0), 0), ge(index(), 75)]) {
      g.setParam(filter, "predicate", field);
      const result = await cook(g);
      expect(result.stats.cached).toBe(1);
      const reference = await cook(setup(field, true).g);
      same(firstGeometry(result.outputs.out)!, firstGeometry(reference.outputs.out)!);
    }
  });

  it("leaves small, shared, monitored and index-dependent grids eager", async () => {
    const shared = setup(mixed);
    const extra = shared.g.add(filterByExpression, { predicate: mixed }, "extra");
    shared.g.connect(shared.source, "out", extra, "in");
    for (const { g } of [setup(mixed, false, 1), setup(ge(index(), 1)), shared]) {
      await cook(g);
      expect(Object.getOwnPropertyDescriptor(g.require("grid").cache!.outputs.out[0], "geo")?.get).toBeUndefined();
    }
    const { g } = setup(mixed);
    await cook(g, { tripwire: true });
    expect(Object.getOwnPropertyDescriptor(g.require("grid").cache!.outputs.out[0], "geo")?.get).toBeUndefined();
  });
});
