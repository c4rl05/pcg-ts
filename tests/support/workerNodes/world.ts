// world.ts: a graph that uses the node, and a World that cooks its cells on the pool.
import { Graph, type LevelDef, World, jitterPoints } from "pcg-ts";
import { sunflower } from "./nodes.js";
import { pool } from "./pool.js";

export const graph = new Graph(7);
const flower = graph.add(sunflower, { count: 200 }, "flower");
const jitter = graph.add(jitterPoints, { amount: [0.1, 0, 0.1] }, "jitter");
graph.connect(flower, "out", jitter, "in");
graph.output(jitter, "out", "points");

export const flowers: LevelDef = {
  name: "flowers",
  cellSize: 32,
  generationRadius: 40,
  graph,
  // `bindPatches`, not `bind`: only a level that uses it cooks on the pool.
  bindPatches(ctx) {
    if (ctx.cellMode !== "xz") throw new Error("flowers: expected an xz cell");
    const center = [(ctx.min[0] + ctx.max[0]) / 2, 0, (ctx.min[1] + ctx.max[1]) / 2];
    return { seed: ctx.seed, patches: [{ node: "flower", param: "center", value: center }] };
  },
};

export const world = new World({ seed: 1, pool, levels: [flowers] });
