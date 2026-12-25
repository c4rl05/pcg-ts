// Run with Node from an installed copy of pcg-ts or after npm run build.
import {
  Graph, add, component, cook, filterByExpression, firstGeometry,
  ge, mul, pointGrid, position,
} from "pcg-ts";

const graph = new Graph(42);
const grid = graph.add(pointGrid, {
  countX: 64, countY: 64, countZ: 1, origin: [-32, -32, 0], spacing: [1, 1, 1],
});
const p = position();
const x = component(p, 0);
const y = component(p, 1);
const radiusSquared = add(mul(x, x), mul(y, y));
const outside = graph.add(filterByExpression, { predicate: ge(radiusSquared, 100) });
graph.connect(grid, "out", outside, "in");
graph.output(outside, "out", "points");

async function inspect(label) {
  const { outputs, stats } = await cook(graph);
  const geo = firstGeometry(outputs.points);
  if (!geo) throw new Error("Missing points output");
  const positions = geo.attrs.point.require("P");
  const xyz = positions.data;
  let minX = Infinity;
  for (let i = 0; i < geo.pointCount; i++) {
    minX = Math.min(minX, xyz[i * positions.tupleSize]);
  }
  console.log(label, { points: geo.pointCount, minX, cooked: stats.cooked, cached: stats.cached });
}

await inspect("initial");
await inspect("unchanged");
graph.setParam(outside, "predicate", ge(radiusSquared, 400));
await inspect("larger radius");
