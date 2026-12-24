// npm run build && npm run bench:filter
// Native CPU cooks only. Alternate order and change seeds on every cook.
import { cpus } from "node:os";
import { makeField } from "../dist/index.js";
import { grid, expression, run } from "./filter-workload.mjs";

// Diagnostic lower-cost predicate for this integer lattice only.
const control = makeField("grid-control", 1, ({ geo }) => {
  const xyz = geo.attrs.point.require("P").data;
  const data = new Float32Array(geo.pointCount);
  for (let i = 0; i < data.length; i++) {
    const x = xyz[3 * i], y = xyz[3 * i + 1], z = xyz[3 * i + 2];
    const phase = Math.fround(z - Math.fround(4 * Math.floor(Math.fround(z / 4))));
    data[i] = Number(x * x + y * y >= 36) * Number(phase === 2);
  }
  return { data, tupleSize: 1 };
});

console.log(process.version, cpus()[0].model, "median ms per uncached cook");
const rows = [];
for (const [n, expected, batch] of [[10, 340, 20], [22, 4972, 4], [46, 47932, 1]]) {
  // Exposing the grid forces materialization with the same predicate.
  const graphs = [grid(n, expression), grid(n, control), grid(n, expression, true)];
  const reference = await run(graphs[1], 1, expected);
  const actual = await run(graphs[0], 1, expected);
  for (const key of ["P", "seed"]) {
    const a = actual.attrs.point.require(key).data;
    const b = reference.attrs.point.require(key).data;
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) throw Error(key + " mismatch");
  }
  const times = graphs.map(() => []);
  for (let round = 0; round < 42; round++) {
    for (let offset = 0; offset < graphs.length; offset++) {
      const k = (round + offset) % graphs.length;
      const start = performance.now();
      for (let i = 0; i < batch; i++) await run(graphs[k], 2 + round * batch + i, expected);
      if (round >= 11) times[k].push((performance.now() - start) / batch);
    }
  }
  const [standard, onePass, exposedGrid] = times.map(t => +t.sort((a, b) => a - b)[15].toFixed(4));
  rows.push({ candidates: n ** 3, survivors: expected, standard, onePass, exposedGrid });
}
console.table(rows);
