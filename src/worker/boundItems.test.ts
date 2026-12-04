/**
 * Data items bound into a node do not cross to a worker, and a pooled cook
 * that would read them is refused rather than run on an empty list.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  Graph,
  GraphValidationError,
  World,
  cook,
  createPointCloud,
  dataInput,
  diagnosticsOf,
  makeGeometryItem,
  mergePoints,
  pointGrid,
  pointList,
  subgraphNode,
} from "../index.js";
import { resolveExposedParam } from "../nodes/subgraphParams.js";
import { outputsDiff } from "../runtime/runtime.testsupport.js";
import { CookWorkerPool } from "./pool.js";
import { bundleWorkerEntry, type BundledEntry } from "./worker.testsupport.js";

let entry: BundledEntry;
let pool: CookWorkerPool;

beforeAll(async () => {
  entry = await bundleWorkerEntry();
  pool = new CookWorkerPool({ workers: 1, createWorker: entry.createWorker });
}, 120_000);

afterAll(async () => {
  await pool.close();
  entry.cleanup();
});

const items = () => [makeGeometryItem(createPointCloud(5))];

/** `plan` (a dataInput) feeds "merged"; "grid" does not read it. */
function planGraph(bound: boolean) {
  const graph = new Graph(1);
  const plan = graph.add(dataInput, bound ? { items: items() } : {}, "plan");
  const grid = graph.add(pointGrid, { countX: 2, countZ: 2 }, "grid");
  const merge = graph.add(mergePoints, {}, "merge");
  graph.connect(plan, "out", merge, "in");
  graph.connect(grid, "out", merge, "in");
  graph.output(merge, "out", "merged");
  graph.output(grid, "out", "grid");
  return { graph, plan };
}

const refusal = (graph: Graph, outputs?: readonly string[]): Promise<unknown> =>
  pool.cookCell({ graph, patches: [], ...(outputs ? { outputs } : {}) }).then(
    () => undefined,
    (e: unknown) => e,
  );

describe("data items bound into a pooled graph", () => {
  it("are refused, naming the node and the ways out", async () => {
    const err = await refusal(planGraph(true).graph);
    expect(err).toBeInstanceOf(GraphValidationError);
    expect((err as Error).message).toContain('node "plan" (type "dataInput") has 1 data item bound to its "items" param');
    expect((err as Error).message).toContain("bind instead of bindPatches");
    expect((err as Error).message).toContain("pointList");
    expect(diagnosticsOf(err)[0]).toMatchObject({ code: "not-serializable", nodeId: "plan", param: "items" });
  });

  it("are refused on every cook, and no longer once the list is empty", async () => {
    const { graph, plan } = planGraph(true);
    expect(await refusal(graph)).toBeInstanceOf(GraphValidationError);
    expect(await refusal(graph)).toBeInstanceOf(GraphValidationError);
    graph.setParam(plan, "items", []);
    expect(await refusal(graph)).toBeUndefined();
    graph.setParam(plan, "items", items());
    expect(await refusal(graph)).toBeInstanceOf(GraphValidationError);
  });

  it("are refused inside a subgraph body, with the path to the node", async () => {
    const inner = new Graph(2);
    const plan = inner.add(dataInput, { items: items() }, "plan");
    const def = subgraphNode(inner, [], [{ name: "out", node: plan, pin: "out" }]);
    const graph = new Graph(1);
    graph.output(graph.add(def, {}, "district"), "out", "points");
    const err = await refusal(graph);
    expect((err as Error).message).toContain('node "district/plan"');
    expect(diagnosticsOf(err)[0]?.nodePath).toEqual(["district", "plan"]);
  });

  it("are refused through a subgraph's exposed items param, naming the subgraph node", async () => {
    const graph = new Graph(1);
    graph.output(graph.add(exposedPlan([]), { plan: items() }, "district"), "out", "points");
    expect((await cook(graph)).outputs.points).toHaveLength(1);
    const err = await refusal(graph);
    expect((err as Error).message).toContain('node "district" (type "subgraph") has 1 data item bound to its "plan" param');
  });

  it("do not matter to a cook that never reads them", async () => {
    const { graph } = planGraph(true);
    expect(await refusal(graph, ["grid"])).toBeUndefined();
    expect(await refusal(graph, ["merged"])).toBeInstanceOf(GraphValidationError);
  });

  it("reach the caller of World.update", async () => {
    const { graph } = planGraph(true);
    const level = { name: "district", cellSize: 10, generationRadius: 12, graph, bindPatches: () => [] };
    const world = new World({ seed: 1, pool, levels: [level] });
    await expect(world.update([0, 0, 0])).rejects.toThrow('node "plan"');
    expect(world.cells("district")).toHaveLength(0);
  });
});

/** A subgraph whose `plan` param is its dataInput's items; the body holds `own`. */
function exposedPlan(own: ReturnType<typeof items>) {
  const inner = new Graph(2);
  const plan = inner.add(dataInput, { items: own }, "plan");
  return subgraphNode(inner, [], [{ name: "out", node: plan, pin: "out" }], [
    resolveExposedParam(inner, {
      name: "plan",
      targets: [{ node: plan, param: "items" }],
      description: "The plan.",
      default: [],
    }),
  ]);
}

describe("what keeps working", () => {
  it("a body's items that the instance replaces with none", async () => {
    const graph = new Graph(1);
    graph.output(graph.add(exposedPlan(items()), { plan: [] }, "district"), "out", "points");
    const local = (await cook(graph)).outputs;
    expect(outputsDiff(local, await pool.cookCell({ graph, patches: [] }))).toBeNull();
  });

  it("a body's items that only an output the node does not expose, or nothing connects to, reads", async () => {
    const inner = new Graph(2);
    const plan = inner.add(dataInput, { items: items() }, "plan");
    const grid = inner.add(pointGrid, {}, "grid");
    inner.output(plan, "out", "debug");
    const def = subgraphNode(inner, [], [
      { name: "out", node: grid, pin: "out" },
      { name: "plan", node: plan, pin: "out" },
    ]);
    const graph = new Graph(1);
    const district = graph.add(def, {}, "district");
    graph.output(district, "out", "points");
    const local = (await cook(graph)).outputs;
    expect(outputsDiff(local, await pool.cookCell({ graph, patches: [] }))).toBeNull();
    graph.output(district, "plan", "plan");
    expect(await refusal(graph)).toBeInstanceOf(GraphValidationError);
  });

  it("a dataInput with no items cooks as it does locally", async () => {
    const { graph } = planGraph(false);
    const pooled = await pool.cookCell({ graph, patches: [] });
    expect(outputsDiff((await cook(graph)).outputs, pooled)).toBeNull();
  });

  it("a subgraph that was cooked locally first, whose portals still hold that cook's input", async () => {
    const inner = new Graph(2);
    const merge = inner.add(mergePoints, {}, "merge");
    const def = subgraphNode(
      inner,
      [{ name: "in", node: merge, pin: "in" }],
      [{ name: "out", node: merge, pin: "out" }],
    );
    const graph = new Graph(1);
    const sub = graph.add(def, {}, "sub");
    graph.connect(graph.add(pointGrid, {}, "grid"), "out", sub, "in");
    graph.output(sub, "out", "points");
    const local = (await cook(graph)).outputs;
    expect(outputsDiff(local, await pool.cookCell({ graph, patches: [] }))).toBeNull();
  });

  it("the route the message names: positions patched into a pointList", async () => {
    const graph = new Graph(1);
    graph.output(graph.add(pointList, {}, "points"), "out", "points");
    const patches = [{ node: "points", param: "positions", value: [1, 2, 3, 4, 5, 6] }];
    const [item] = (await pool.cookCell({ graph, patches })).points;
    expect(item.kind === "geometry" && item.geo.pointCount).toBe(2);
  });
});
