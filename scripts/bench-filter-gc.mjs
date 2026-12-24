// npm run build && npm run bench:filter:gc
// Node/V8 only. Use the same Node version when comparing builds.
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import { PerformanceObserver, performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Count explicit typed-array backing allocations in a separate process.
// Install before import because attribute storage caches its constructors.
// Excludes views, empty arrays, JS objects, engine internals and implicit
// allocations such as TypedArray.slice(). This measures churn, not live bytes.
const census = process.argv[2] === "--census";
let bytes = 0, buffers = 0;
if (census) {
  for (const name of ["Float32Array", "Float64Array", "Uint32Array", "Int32Array", "Uint8Array"]) {
    globalThis[name] = new Proxy(globalThis[name], {
      construct(target, args) {
        const data = Reflect.construct(target, args);
        if (data.byteLength && data.buffer !== args[0]) {
          bytes += data.byteLength;
          buffers++;
        }
        return data;
      },
    });
  }
}

const { expression, grid, run } = await import("./filter-workload.mjs");
const counts = { 10: 340, 22: 4972, 46: 47932 };
const scenarios = [
  ["grid", [46]], ["filtered", [46]], ["varying", [10, 22, 46]], ["dense output", [46]],
];
const rows = [];
for (const [name, sizes] of scenarios) {
  const graphs = sizes.map(n => grid(n, name === "grid" ? undefined : expression));
  const cook = async i => {
    const k = i % sizes.length, n = sizes[k];
    const geo = await run(graphs[k], i + 1, name === "grid" ? n ** 3 : counts[n]);
    // Charge materialization to consumers that request all output buffers.
    // This includes obtaining the arrays, not iterating over their contents.
    if (name === "dense output") {
      for (const attr of geo.attrs.point) {
        if (attr.data.length !== geo.pointCount * attr.tupleSize) throw Error("Bad dense length");
      }
    }
  };
  if (census) {
    for (let i = 0; i < sizes.length; i++) await cook(i);
    bytes = buffers = 0;
    for (let i = 0; i < sizes.length; i++) await cook(i + sizes.length);
    rows.push({ name, bytesPerCook: bytes / sizes.length, buffersPerCook: buffers / sizes.length });
    continue;
  }
  for (let i = 0; i < 30; i++) await cook(i);
  global.gc();
  await setImmediate();
  const events = [];
  const observer = new PerformanceObserver(list => events.push(...list.getEntries()));
  observer.observe({ entryTypes: ["gc"] });
  const times = [];
  const start = performance.now();
  for (let i = 30; i < 210; i++) {
    const t = performance.now();
    await cook(i);
    times.push(performance.now() - t);
  }
  const end = performance.now();
  // GC entries arrive asynchronously, including after the final cook.
  await setImmediate();
  await setImmediate();
  events.push(...observer.takeRecords());
  observer.disconnect();
  const gc = events.filter(e => e.startTime >= start && e.startTime < end).map(e => e.duration);
  times.sort((a, b) => a - b);
  const ms = x => +x.toFixed(3);
  const percentile = p => ms(times[Math.ceil(p * times.length) - 1]);
  rows.push({
    name, cooks: times.length, elapsed: ms(end - start),
    p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1),
    gcEvents: gc.length, gcTotal: ms(gc.reduce((a, b) => a + b, 0)), gcMax: ms(Math.max(0, ...gc)),
  });
}
if (census) {
  console.log(JSON.stringify(rows));
} else {
  const allocations = JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--census"]));
  console.log(process.version, cpus()[0].model, "times in ms, GC durations from Node perf_hooks");
  console.table(rows);
  console.log("Explicit typed-array allocations per cook (varying cycles through 10³, 22³, 46³)");
  console.table(allocations);
}
