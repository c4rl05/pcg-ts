// npm run bench:graphs -- --baseline ../previous --rounds 2 --json graphs.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { measure, root, suite } from "./lib/benchmark.mjs";

const entry = `
  import "pcg-ts/primitives";
  import "pcg-ts/rig";
  export { cook, deserializeGraph } from "pcg-ts";
  export { encodeOutputs } from "pcg-ts/worker/protocol";
  import { buildLanternGraph } from "./demos/lanterns/graph";
  import { buildHouseGraph } from "./demos/brick-build/graph";
  import { buildEiffel } from "./demos/eiffel/graph";
  import { deriveGalaxy, makeHaloLevel } from "./demos/galaxy/galaxy";
  export const demos = {
    brick: buildHouseGraph, eiffel: buildEiffel, lanterns: buildLanternGraph,
    galaxy() {
      const level = makeHaloLevel(deriveGalaxy(7));
      level.bind(level.graph, { seed: 7 });
      return level.graph;
    },
  };
`;

const read = file => JSON.parse(readFileSync(resolve(root, file), "utf8"));
const corpus = read("docs/graphs.json");
const jobs = [];
for (const { file, path } of corpus) {
  jobs.push({ name: file, path, mode: "fresh", warmup: 10, samples: 12 });
}
for (const group of ["corpus", "eiffel", "brick", "galaxy", "lanterns"]) {
  if (group !== "corpus") {
    jobs.push({ name: group + "-fresh", group, mode: "fresh", warmup: 10, samples: 12 });
  }
  jobs.push({ name: group + "-cached", group, mode: "cached", warmup: 120, samples: 600 });
}
for (const [group, param] of [
  ["eiffel", "seed"], ["eiffel", "height"], ["brick", "assetId"],
  ["brick", "storeyHeight"], ["lanterns", "assetId"], ["rig", "cableRadius"], ["rig", "tubeSides"],
]) {
  jobs.push({ name: group + "-" + param, group, param, mode: "edit", warmup: 20, samples: 80 });
}

function edit(graph, param, i) {
  const bit = i % 2;
  switch (param) {
    case "assetId": graph.setParam({ id: graph._outputs[0].node }, param, "asset" + bit); break;
    case "seed": graph.setParam({ id: graph._outputs[0].node }, param, 7 + bit); break;
    case "height": graph.setParam({ id: "legUprightPlatesLit" }, param, 0.1 + 0.02 * bit); break;
    case "storeyHeight": graph.setGraphParam(param, 16 + bit); break;
    case "cableRadius": graph.setGraphParam(param, 0.035 + 0.001 * bit); break;
    case "tubeSides": graph.setGraphParam(param, 7 + bit); break;
    default: throw Error("Unknown edit " + param);
  }
}

function digest(encoded) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(encoded, (_, value) => {
    if (!ArrayBuffer.isView(value)) return value;
    hash.update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return [value.constructor.name, value.length];
  }));
  return hash.digest("hex");
}

await suite(import.meta.url, jobs, entry, async ({ cook, demos, deserializeGraph, encodeOutputs }, job, counter) => {
  const { mode, group, param, samples, warmup } = job;
  const doc = job.path && read(job.path);
  const make = doc ? () => deserializeGraph(doc) : demos[group];
  const held = mode === "fresh" ? undefined
    : group === "corpus" ? corpus.map(({ path }) => deserializeGraph(read(path)))
    : [group === "rig" ? deserializeGraph(read("graphs/examples-rig.json")) : make()];
  const opts = { tripwire: false };
  const last = [];
  let buildMs = 0;
  const finalIndex = warmup + samples - 1;
  async function pass(i) {
    const start = performance.now();
    const graphs = held ?? [make()];
    if (mode === "edit") edit(graphs[0], param, i);
    const begin = performance.now();
    if (!held && i >= warmup) buildMs += begin - start;
    let cooked = 0, cached = 0;
    for (const graph of graphs) {
      const { outputs, stats } = await cook(graph, opts);
      cooked += stats.cooked;
      cached += stats.cached;
      if (i === finalIndex) last.push(outputs);
    }
    const ms = performance.now() - begin;
    if (i >= warmup) {
      if (mode === "cached") assert(cooked === 0 && cached > 0, job.name);
      else assert(cooked > 0, job.name);
    }
    return ms;
  }

  let result;
  if (counter) {
    // Only charge allocations during cook. A fresh pass builds its graph
    // outside the census, just as construction is outside cook timing.
    if (!held) {
      const graph = make();
      counter.reset();
      last.push((await cook(graph, opts)).outputs);
    } else {
      for (let i = 0; i < 4; i++) await pass(i);
      counter.reset();
      if (mode === "edit") await pass(finalIndex - 1);
      await pass(finalIndex);
    }
    result = counter.read(mode === "edit" ? 2 : held?.length ?? 1);
  } else {
    result = await measure(job, pass);
    result.buildMs = buildMs / samples;
  }
  const check = last.map(outputs => digest(encodeOutputs(outputs).encoded));
  return { ...result, check };
});
