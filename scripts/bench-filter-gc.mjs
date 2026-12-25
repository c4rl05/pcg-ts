// npm run bench:filter:gc -- --rounds 4 --json filter.json
import { createHash } from "node:crypto";
import { measure, suite } from "./lib/benchmark.mjs";

const counts = { 10: 340, 22: 4972, 46: 47932 };
const jobs = ["grid", "filtered", "varying", "dense"].map(name => ({
  name, sizes: name === "varying" ? [10, 22, 46] : [46],
  // Whole cycles of all three sizes, with identical seed ranges per build.
  warmup: 60, samples: 720,
}));

await suite(import.meta.url, jobs, 'export * from "./scripts/filter-workload.mjs"', async (
  { grid, expression, run }, job, counter,
) => {
  const { sizes, name, warmup, samples } = job;
  const graphs = sizes.map(n => grid(n, name === "grid" ? undefined : expression));
  const last = [];
  async function pass(i) {
    const k = i % sizes.length, n = sizes[k];
    const start = performance.now();
    const geo = await run(graphs[k], i + 1, name === "grid" ? n ** 3 : counts[n]);
    if (name === "dense") {
      for (const attr of geo.attrs.point) {
        if (attr.data.length !== geo.pointCount * attr.tupleSize) throw Error("Bad dense length");
      }
    }
    const elapsed = performance.now() - start;
    last[k] = geo;
    return elapsed;
  }

  let result;
  if (counter) {
    for (let i = 0; i < sizes.length; i++) await pass(i);
    counter.reset();
    for (let i = warmup + samples - sizes.length; i < warmup + samples; i++) await pass(i);
    result = counter.read(sizes.length);
  } else {
    result = await measure(job, pass);
  }
  // Reading every dense buffer here must not charge materialization to
  // sparse consumers or contaminate the allocation census.
  const check = last.map(geo => {
    const hash = createHash("sha256");
    for (const attr of geo.attrs.point) hash.update(attr.name).update(attr.data);
    return hash.digest("hex");
  });
  return { ...result, check };
});
