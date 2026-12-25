import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { PerformanceObserver, performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const mean = values => values.reduce((sum, n) => sum + n, 0) / values.length;

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

async function collect() {
  for (let i = 0; i < 2; i++) {
    await setImmediate();
    global.gc();
  }
  await setImmediate();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return { heapUsed, arrayBuffers };
}

// A pass returns its own elapsed time so fresh graph construction and edits
// can stay outside cook timing. Wall time and GC include the entire loop.
export async function measure({ warmup, samples }, pass) {
  for (let i = 0; i < warmup; i++) await pass(i);
  const times = new Array(samples);
  const before = await collect();
  const events = [];
  const observer = new PerformanceObserver(list => events.push(...list.getEntries()));
  observer.observe({ entryTypes: ["gc"] });
  const start = performance.now();
  for (let i = 0; i < samples; i++) times[i] = await pass(i + warmup);
  const end = performance.now();
  await setImmediate();
  await setImmediate();
  events.push(...observer.takeRecords());
  observer.disconnect();
  const gc = events.filter(e => e.startTime >= start && e.startTime < end);
  const after = await collect();
  const sorted = [...times].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(p * samples) - 1];
  return {
    times, before, after, elapsed: end - start, mean: mean(times), p50: median(times),
    p95: percentile(0.95), p99: percentile(0.99), max: sorted.at(-1),
    gcEvents: gc.length, gcTotal: gc.reduce((sum, e) => sum + e.duration, 0),
    gcMax: gc.reduce((max, e) => Math.max(max, e.duration), 0),
    peakRssKiB: process.resourceUsage().maxRSS,
  };
}

// Install before importing the workload. Count explicit numeric constructors
// with new storage, excluding views, implicit slices, JS objects and internals.
export function allocationCounter() {
  let bytes = 0, buffers = 0;
  for (const name of ["Float32Array", "Float64Array", "Uint32Array", "Int32Array", "Uint8Array",
    "Int8Array", "Uint16Array", "Int16Array", "Uint8ClampedArray"]) {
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
  return {
    reset() { bytes = buffers = 0; },
    read(n) { return { bytesPerCook: bytes / n, buffersPerCook: buffers / n }; },
  };
}

export function summarize(runs) {
  const result = {};
  for (const key of ["mean", "p50", "p95", "p99", "max", "elapsed", "gcEvents", "gcTotal", "gcMax"]) {
    result[key] = median(runs.map(row => row[key]));
  }
  return result;
}

function child(script, bundle, job, census) {
  const args = ["--expose-gc", fileURLToPath(script), "--worker", JSON.stringify({ bundle, job, census })];
  return JSON.parse(execFileSync(process.execPath, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
}

// Each process runs one case, one revision and one mode, then exits. Never
// load the other build, the bundler or allocation instrumentation into it.
export async function suite(script, jobs, entry, worker) {
  if (process.argv[2] === "--worker") {
    const { bundle, job, census } = JSON.parse(process.argv[3]);
    const counter = census ? allocationCounter() : undefined;
    const result = await worker(await import(pathToFileURL(bundle).href), job, counter);
    process.stdout.write(JSON.stringify(result));
    return;
  }
  const { values } = parseArgs({ options: {
    baseline: { type: "string" }, json: { type: "string" }, rounds: { type: "string" },
    case: { type: "string", multiple: true },
  } });
  const rounds = Number(values.rounds ?? (values.baseline ? 2 : 1));
  assert(Number.isSafeInteger(rounds) && rounds > 0, "Expected a positive integer for --rounds");
  if (values.case) {
    for (const name of values.case) assert(jobs.some(j => j.name === name), "Unknown case " + name);
    jobs = jobs.filter(j => values.case.includes(j.name));
  }
  const sources = values.baseline ? { baseline: resolve(values.baseline), current: root } : { current: root };
  const report = { node: process.version, cpu: cpus()[0].model, rounds, sources, cases: [] };
  const { build } = await import("esbuild");
  const cache = resolve(root, "node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(resolve(cache, "bench-"));
  const bundles = {};
  try {
    for (const [label, source] of Object.entries(sources)) {
      const outfile = resolve(dir, label + ".mjs");
      await build({
        stdin: { contents: entry, resolveDir: root }, alias: { "pcg-ts": resolve(source, "src") },
        loader: { ".json": "text" }, platform: "node", target: "node" + process.versions.node.split(".")[0],
        bundle: true, format: "esm", outfile,
      });
      bundles[label] = outfile;
    }
    console.log(report.node, report.cpu, rounds, "round(s), times in ms");
    for (const job of jobs) {
      const labels = Object.keys(bundles);
      const results = {};
      for (const label of labels) {
        const census = child(script, bundles[label], job, true);
        assert.deepEqual(census.check, results[labels[0]]?.check ?? census.check, "Output mismatch: " + job.name);
        results[label] = { ...census, runs: [] };
      }
      for (let i = 0; i < rounds; i++) {
        for (const label of labels) {
          const row = child(script, bundles[label], job, false);
          assert.deepEqual(row.check, results[label].check, "Timed output mismatch: " + job.name);
          results[label].runs.push(row);
        }
        labels.reverse();
      }
      for (const result of Object.values(results)) result.summary = summarize(result.runs);
      report.cases.push({ ...job, results });
      console.log(job.name, ...Object.entries(results).map(([label, r]) =>
        label + " p50 " + r.summary.p50.toFixed(4) + " p95 " + r.summary.p95.toFixed(4) +
        " GC " + r.summary.gcTotal.toFixed(3) + " / " + job.samples + " passes, " +
        Math.round(r.bytesPerCook) + " bytes, " + +r.buffersPerCook.toFixed(2) + " buffers/cook"));
      if (values.json) writeFileSync(values.json, JSON.stringify(report) + "\n");
    }
    return report;
  } finally {
    for (const file of Object.values(bundles)) unlinkSync(file);
    rmdirSync(dir);
  }
}
