/**
 * Registers only after a wait, as a module that loads a WASM file or a table
 * first would: long enough that the pool's first cook has been posted by
 * then. What it registers is a SUBGRAPH over the custom node, so the same
 * run covers `registerSubgraph` in a worker.
 */
import { Graph, hasRegisteredSubgraph, registerSubgraph } from "pcg-ts";

await new Promise((resolve) => setTimeout(resolve, 250));
const { sunflower } = await import("./nodes.js");

export const BED = "garden/bed";

if (!hasRegisteredSubgraph(BED)) {
  const inner = new Graph(1);
  inner.add(sunflower, { count: 30 }, "flower");
  registerSubgraph(BED, {
    graph: inner,
    inputs: [],
    outputs: [{ name: "out", node: "flower", pin: "out" }],
  });
}
