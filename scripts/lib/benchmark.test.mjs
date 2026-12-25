import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { measure, median, root, summarize } from "./benchmark.mjs";

test("warmup advances the workload but contributes no timing samples", async () => {
  const calls = [];
  const row = await measure({ warmup: 3, samples: 4 }, async i => {
    calls.push(i);
    return [100, 101, 102, 3, 4, 1, 2][i];
  });
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(row.times, [3, 4, 1, 2]);
  assert.equal(row.mean, 2.5);
  assert.equal(row.p50, 2.5);
  assert.equal(row.p95, 4);
  assert.equal(row.max, 4);
  assert(row.before.heapUsed > 0 && row.after.heapUsed > 0);
});

test("summaries weight processes equally and preserve raw observations", () => {
  const a = [2, 100, 1];
  assert.equal(median(a), 2);
  assert.deepEqual(a, [2, 100, 1]);
  const rows = a.map(n => ({
    mean: n, p50: n, p95: n, p99: n, max: n, elapsed: n,
    gcEvents: 0, gcTotal: 0, gcMax: 0,
  }));
  assert.deepEqual(summarize(rows), rows[0]);
});

test("a filtered comparison runs only the selected case and verifies every cycle size", () => {
  const dir = mkdtempSync(join(tmpdir(), "pcg-bench-"));
  const file = join(dir, "result.json");
  try {
    execFileSync(process.execPath, [
      "scripts/bench-filter-gc.mjs", "--case", "varying", "--baseline", root,
      "--rounds", "2", "--json", file,
    ], { cwd: root });
    const { cases } = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(cases.length, 1);
    const [{ results, samples, sizes, warmup }] = cases;
    assert.equal(warmup % sizes.length, 0);
    assert.equal(samples % sizes.length, 0);
    assert.deepEqual(results.baseline.check, results.current.check);
    for (const result of Object.values(results)) {
      assert.equal(result.check.length, sizes.length);
      assert(result.bytesPerCook > 0 && result.buffersPerCook > 0);
      assert.equal(result.runs.length, 2);
      for (const run of result.runs) {
        assert.equal(run.times.length, samples);
        assert.deepEqual(run.check, result.check);
      }
    }
  } finally {
    try { unlinkSync(file); } catch (err) { if (err.code !== "ENOENT") throw err; }
    rmdirSync(dir);
  }
});
