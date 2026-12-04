/**
 * What a pool does when a cook cannot be sent or its worker stops: the cook
 * settles, the rest of the pool goes on, and `close()` leaves nothing running.
 */
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Graph, GraphValidationError, diagnosticsOf, pointGrid, serializeGraph, type SerializedGraph } from "../index.js";
import { CookWorkerPool, type CookWorkerLike } from "./pool.js";
import { bundleWorkerEntry, type BundledEntry } from "./worker.testsupport.js";

let entry: BundledEntry;

beforeAll(async () => {
  entry = await bundleWorkerEntry();
}, 120_000);

afterAll(() => entry.cleanup());

function gridJson(): SerializedGraph {
  const graph = new Graph(1);
  graph.output(graph.add(pointGrid, { countX: 3, countZ: 2 }, "grid"), "out", "points");
  return serializeGraph(graph);
}

/** The cook's error, or what it did instead of failing. */
const errorOf = (cook: Promise<unknown>): Promise<Error> =>
  Promise.race([
    cook.then(
      () => new Error("cooked"),
      (e: Error) => e,
    ),
    new Promise<Error>((resolve) => setTimeout(() => resolve(new Error("never settled")), 5_000)),
  ]);

const deadNodeWorker = () => new Worker("process.exit(3)", { eval: true });

describe("a patch that cannot be sent", () => {
  it("fails its own cook, naming the param, and leaves the worker free", async () => {
    const pool = new CookWorkerPool({ workers: 1, createWorker: entry.createWorker });
    const graph = gridJson();
    const patches = [
      { node: "grid", param: "countX", value: 4 },
      { node: "grid", param: "countZ", value: () => 1 },
    ];
    // Once on a worker that is free, and once from the queue.
    const first = pool.cook({ graph });
    const queued = errorOf(pool.cook({ graph, patches }));
    const last = pool.cook({ graph });
    await first;
    for (const err of [await queued, await errorOf(pool.cook({ graph, patches }))]) {
      expect(err).toBeInstanceOf(GraphValidationError);
      expect(err.message).toContain('node "grid" param "countZ"');
      expect(diagnosticsOf(err)[0]).toMatchObject({ code: "invalid-param-value", nodeId: "grid", param: "countZ" });
    }
    expect((await last).outputs.points).toHaveLength(1);
    expect((await pool.cook({ graph })).outputs.points).toHaveLength(1);
    await pool.close();
  });

  it("still delivers the graph when the uncloneable cook was its first", async () => {
    const pool = new CookWorkerPool({ workers: 1, createWorker: entry.createWorker });
    const graph = gridJson();
    await errorOf(pool.cook({ graph, patches: [{ node: "grid", param: "countX", value: () => 1 }] }));
    expect((await pool.cook({ graph })).outputs.points).toHaveLength(1);
    await pool.close();
  });
});

describe("a Node worker that exits without an error", () => {
  it("fails its cook and the pool uses the others", async () => {
    let made = 0;
    const pool = new CookWorkerPool({
      workers: 2,
      createWorker: () => (made++ === 0 ? deadNodeWorker() : entry.createWorker()),
    });
    const graph = gridJson();
    const results = await Promise.all([errorOf(pool.cook({ graph })), errorOf(pool.cook({ graph }))]);
    expect(results.map((r) => r.message).sort()).toEqual([
      expect.stringContaining("exited with code 3"),
      "cooked",
    ]);
    expect(pool.workerCount).toBe(1);
    await pool.close();
  });

  it("is reported when it exited before the pool was given it", async () => {
    const pool = new CookWorkerPool({
      workers: 1,
      createWorker: async () => {
        const worker = deadNodeWorker();
        await new Promise((resolve) => worker.once("exit", resolve));
        return worker;
      },
    });
    expect((await errorOf(pool.cook({ graph: gridJson() }))).message).toContain("already exited");
  });
});

describe("a browser worker that raised an uncaught error", () => {
  it("is terminated, because a browser keeps it running", async () => {
    const listeners: Record<string, (ev: unknown) => void> = {};
    let terminated = 0;
    const worker: CookWorkerLike = {
      postMessage() {},
      terminate: () => void terminated++,
      addEventListener: (type, listener) => void (listeners[type] = listener),
    };
    const pool = new CookWorkerPool({ workers: 1, createWorker: () => worker });
    await new Promise((resolve) => setTimeout(resolve, 0));
    listeners.error({ message: "Uncaught Error: late" });
    await pool.close();
    expect(terminated).toBeGreaterThan(0);
  });
});
