/**
 * The worker host in-process: what a browser worker that boots late does to
 * the pool, and what a name the worker does not know reads as. The same two
 * things run in real workers in `tests/workerNodes.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { Graph, GraphSerializationError, diagnosticsOf, pointGrid, serializeGraph, type SerializedGraph } from "../index.js";
import { createCookWorkerHost } from "./host.js";
import { CookWorkerPool, type CookWorkerLike } from "./pool.js";
import type { MainToWorkerMessage, WorkerToMainMessage } from "./protocol.js";

/** A browser-style worker over the real host, with its boot under the test's control. */
function fakeWorker(opts: { dropUntilBoot: boolean }) {
  const received: MainToWorkerMessage["t"][] = [];
  const posted: WorkerToMainMessage["t"][] = [];
  let toPool: (ev: unknown) => void = () => {};
  let booted = false;
  const early: MainToWorkerMessage[] = [];
  const emit = (msg: WorkerToMainMessage): void => {
    posted.push(msg.t);
    toPool({ data: msg });
  };
  const host = createCookWorkerHost(emit);
  const deliver = (msg: MainToWorkerMessage): void => {
    received.push(msg.t);
    // A task of its own, as a real message is.
    setTimeout(() => host(msg), 0);
  };
  const worker: CookWorkerLike = {
    postMessage(message) {
      const msg = message as MainToWorkerMessage;
      if (booted) deliver(msg);
      else if (!opts.dropUntilBoot) early.push(msg);
    },
    terminate() {},
    addEventListener(type, listener) {
      if (type === "message") toPool = listener;
    },
  };
  const boot = (): void => {
    booted = true;
    for (const msg of early) deliver(msg);
    emit({ t: "ready" });
  };
  return { worker, boot, received, posted };
}

function gridJson(): SerializedGraph {
  const graph = new Graph(1);
  graph.output(graph.add(pointGrid, { countX: 3, countZ: 2 }), "out", "points");
  return serializeGraph(graph);
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("a worker that becomes ready after the first cook was posted", () => {
  it.each([
    ["dropped, so the cook is sent again", true, ["resend"]],
    ["queued, so the repeat is ignored", false, ["cook", "resend"]],
  ])("early messages %s", async (_name, dropUntilBoot, received) => {
    const fake = fakeWorker({ dropUntilBoot });
    const pool = new CookWorkerPool({ workers: 1, createWorker: () => fake.worker });
    const cooked = pool.cook({ graph: gridJson() });
    await settle();
    fake.boot();
    const { outputs } = await cooked;
    expect(outputs.points).toHaveLength(1);
    await settle();
    expect(fake.received).toEqual(received);
    // Cooked once, whichever way the message arrived.
    expect(fake.posted.filter((t) => t === "ok")).toHaveLength(1);
    await pool.close();
  });

  it("repeats a release that was posted before it was ready", async () => {
    const fake = fakeWorker({ dropUntilBoot: true });
    const pool = new CookWorkerPool({ workers: 1, createWorker: () => fake.worker });
    const json = gridJson();
    const cooked = pool.cook({ graph: json });
    await settle();
    pool.release(json);
    fake.boot();
    await cooked;
    expect(fake.received).toEqual(["resend", "release"]);
    await pool.close();
  });
});

describe("a name the worker does not know", () => {
  async function refusal(node: object): Promise<Error> {
    const fake = fakeWorker({ dropUntilBoot: false });
    fake.boot();
    const pool = new CookWorkerPool({ workers: 1, createWorker: () => fake.worker });
    const graph = { formatVersion: 1, seed: 0, nodes: [node], connections: [], outputs: [] };
    const err = await pool.cook({ graph: graph as unknown as SerializedGraph }).then(
      () => new Error("cooked"),
      (e: Error) => e,
    );
    await pool.close();
    return err;
  }

  it("keeps the loader's record and names the worker's registry as the cause", async () => {
    const err = await refusal({ id: "x", type: "jitterPoint", params: {} });
    expect(err).toBeInstanceOf(GraphSerializationError);
    const [record] = diagnosticsOf(err);
    expect(record).toMatchObject({
      code: "unknown-node-type",
      nodeId: "x",
      got: "jitterPoint",
      path: "/nodes/0/type",
      fix: 'replace "jitterPoint" with "jitterPoints"',
    });
    expect(record.didYouMean?.[0]).toBe("jitterPoints");
    expect(record.message).toContain("has a registry of its own");
    expect(err.message).toBe(diagnosticsOf(err).map((d) => d.message).join("\n"));
  });

  it("says the same of a subgraph", async () => {
    const err = await refusal({ id: "x", type: "subgraph", params: {}, ref: { name: "mine/bed" } });
    expect(diagnosticsOf(err)[0]?.code).toBe("unknown-subgraph");
    expect(err.message).toContain("has a registry of its own");
  });

  it("leaves every other refusal as the loader wrote it", async () => {
    const err = await refusal({ id: "x", type: "pointGrid", params: { nope: 1 } });
    expect(err).toBeInstanceOf(GraphSerializationError);
    expect(err.message).not.toContain("registry of its own");
  });
});
