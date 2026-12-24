import {
  Graph, add, component, cook, eq, filterByExpression, firstGeometry, ge,
  mod, mul, pointGrid, position,
} from "../dist/index.js";

const p = position();
const x = component(p, 0), y = component(p, 1), z = component(p, 2);
export const expression = mul(ge(add(mul(x, x), mul(y, y)), 36), eq(mod(z, 4), 2));

export function grid(n, predicate, exposeGrid = false) {
  const g = new Graph(0);
  const source = g.add(pointGrid, {
    countX: n, countY: n, countZ: n,
    origin: [1 - n, 1 - n, 0], spacing: [2, 2, 2],
  }, "grid");
  if (predicate) {
    const keep = g.add(filterByExpression, { predicate }, "keep");
    g.connect(source, "out", keep, "in");
    g.output(keep, "out", "out");
    if (exposeGrid) g.output(source, "out", "full");
  } else {
    g.output(source, "out", "out");
  }
  return g;
}

export async function run(graph, seed, expected) {
  graph.setSeed(seed);
  const { outputs, stats } = await cook(graph);
  const geo = firstGeometry(outputs.out);
  if (stats.cached || !stats.cooked || geo.pointCount !== expected) {
    throw Error("Unexpected cache hit or survivor count");
  }
  return geo;
}
