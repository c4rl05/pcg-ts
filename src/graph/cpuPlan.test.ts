import { describe, expect, it, vi } from "vitest";
import { CpuStep } from "./cpuPlan.js";
import { makeValueItem, type DataCollection } from "./data.js";
import { cook } from "./execute.js";
import { Graph } from "./graph.js";
import { immutableParamArray } from "./paramValue.js";
import { defineNode } from "./node.js";
import { counterNode, mergeNode } from "./testNodes.js";
import { subgraphNode } from "./subgraph.js";

function values(items: DataCollection) {
  return items.map(item => item.kind === "value" ? item.value : undefined);
}

async function warm(g: Graph) {
  await cook(g);
  await cook(g);
}

describe("persistent CPU plans", () => {
  it("owns flat snapshots, preserves signed zero and tracks adjacent mutable values", async () => {
    const source = [-0, 2];
    const data = immutableParamArray(source);
    source[0] = 9;
    expect(data[0]).toBe(-0);
    expect(Object.isFrozen(data)).toBe(true);
    expect(immutableParamArray(data)).toBe(data);
    expect(() => immutableParamArray([[1]] as unknown as number[])).toThrow(TypeError);
    const labels = ["a"];
    const g = new Graph();
    const h = g.add(defineNode({
      type: "snapshot", inputs: [], outputs: [{ name: "out", kind: "value" }],
      defaultParams: { data, labels },
      execute: ({ params }) => ({ out: [makeValueItem(params.data[0]), makeValueItem(params.labels[0])] }),
    }));
    g.output(h, "out", "res");
    await warm(g);
    expect(values((await cook(g)).outputs.res)).toEqual([-0, "a"]);
    labels[0] = "b";
    expect(values((await cook(g)).outputs.res)).toEqual([-0, "b"]);
    g.setParam(h, "data", immutableParamArray([0, 2]));
    expect(values((await cook(g)).outputs.res)).toEqual([0, "b"]);
    g.setParam(h, "data", source);
    await warm(g);
    source[0] = 7;
    expect(values((await cook(g)).outputs.res)).toEqual([7, "b"]);
  });

  it("bypasses async hit processing only on unobserved CPU cooks", async () => {
    const g = new Graph();
    const h = g.add(counterNode(1).def);
    g.output(h, "out", "res");
    await warm(g);
    const parameters = vi.spyOn(CpuStep.prototype, "parameters");
    try {
      expect((await cook(g, { tripwire: false })).stats.cached).toBe(1);
      expect(parameters).not.toHaveBeenCalled();
      const progress = vi.fn();
      await cook(g, { onNodeDone: progress });
      expect(progress).toHaveBeenCalledWith(expect.objectContaining({ cached: true }));
      await cook(g, { budgetMs: 10 });
      await cook(g, { signal: new AbortController().signal });
      await cook(g, { tripwire: "node" });
      expect(parameters).toHaveBeenCalledTimes(4);
    } finally {
      parameters.mockRestore();
    }
  });

  it("prepares lazily and preserves progress, ordering and tripwire on proven hits", async () => {
    const g = new Graph();
    const a = g.add(counterNode(1).def, {}, "a");
    const b = g.add(counterNode(2).def, {}, "b");
    g.connect(a, "out", b, "in");
    g.output(b, "out", "sum");
    const remember = vi.spyOn(CpuStep.prototype, "remember");
    try {
      await cook(g);
      expect(remember).not.toHaveBeenCalled();
      await cook(g);
      expect(remember).toHaveBeenCalledTimes(2);
      const seen: string[] = [];
      const result = await cook(g, {
        tripwire: "node", onNodeDone: info => seen.push(info.id + "/" + info.cached),
      });
      expect(seen).toEqual(["a/true", "b/true"]);
      expect(result.stats.cached).toBe(2);
      expect(remember).toHaveBeenCalledTimes(2);
      expect(values(result.outputs.sum)).toEqual([3]);
    } finally {
      remember.mockRestore();
    }
  });

  it("invalidates wiring, multi-input order, removed ids and selected outputs", async () => {
    const g = new Graph();
    const a = g.add(counterNode(1).def, {}, "a");
    const b = g.add(counterNode(2).def, {}, "b");
    const m = g.add(mergeNode());
    g.connect(a, "out", m, "in");
    g.connect(b, "out", m, "in");
    g.output(m, "out", "both");
    g.output(a, "out", "first");
    await warm(g);
    expect((await cook(g, { outputs: ["first"] })).stats.cached).toBe(1);
    expect(values((await cook(g)).outputs.both)).toEqual([1, 2]);
    await warm(g);
    g.disconnect(a, "out", m, "in");
    g.connect(a, "out", m, "in");
    expect(values((await cook(g)).outputs.both)).toEqual([2, 1]);
    await warm(g);
    g.removeNode(b);
    const next = g.add(counterNode(9).def, {}, "b");
    g.connect(next, "out", m, "in");
    expect(values((await cook(g)).outputs.both)).toEqual([1, 9]);
    g.removeOutput("both");
    expect((await cook(g)).stats.cached).toBe(1);
    await expect(cook(g, { outputs: ["both"] })).rejects.toThrow(/unknown output/);
  });

  it("tracks quiet writes, seeds and upstream revisions even when a node is clean", async () => {
    const g = new Graph();
    const a = g.add(counterNode(1).def);
    const b = g.add(counterNode(2).def);
    g.connect(a, "out", b, "in");
    g.output(b, "out", "sum");
    await warm(g);
    g._setParamQuiet(a, "value", 4);
    expect(values((await cook(g)).outputs.sum)).toEqual([6]);
    g.setParam(a, "value", 4);
    expect((await cook(g)).stats.cached).toBe(2);
    g._setSeedQuiet(11);
    expect((await cook(g)).stats.cooked).toBe(2);
    g.setSeed(11);
    expect((await cook(g)).stats.cached).toBe(2);
    g.require(a.id).cache = undefined;
    expect((await cook(g)).stats.cooked).toBe(2);
  });

  it("checks mutable arrays, preserves negative zero and falls back for structural params", async () => {
    for (const cfg of [[0, 1], ["a", "b"], [[1]], new Float32Array(1), new Map([["x", 1]])]) {
      const g = new Graph();
      let runs = 0;
      const h = g.add(defineNode({
        type: "probe", inputs: [], outputs: [{ name: "out", kind: "value" }],
        defaultParams: { cfg },
        execute: () => ({ out: [makeValueItem(++runs)] }),
      }));
      g.output(h, "out", "res");
      await warm(g);
      expect((await cook(g)).stats.cached).toBe(1);
      if (cfg instanceof Map) cfg.set("x", 2);
      else if (Array.isArray(cfg[0])) cfg[0][0] = 2;
      else if (typeof cfg[0] === "string") cfg[0] = "c";
      else cfg[0] = cfg instanceof Float32Array ? 4 : -0;
      expect((await cook(g)).stats.cooked).toBe(1);
      expect((await cook(g)).stats.cached).toBe(1);
    }
  });

  it("does not serve a previous entry after failed evaluation or cancelled progress", async () => {
    const g = new Graph();
    const a = g.add(counterNode(10).def);
    const data = [1];
    const b = g.add(defineNode({
      type: "mayFail", inputs: [{ name: "in", kind: "value" }],
      outputs: [{ name: "out", kind: "value" }], defaultParams: { data },
      execute({ params }) {
        if (!params.data[0]) throw Error("zero rejected");
        return { out: [makeValueItem(params.data[0])] };
      },
    }));
    g.connect(a, "out", b, "in");
    g.output(b, "out", "res");
    await warm(g);
    data[0] = 0;
    await expect(cook(g)).rejects.toThrow(/zero rejected/);
    await expect(cook(g)).rejects.toThrow(/zero rejected/);
    data.push(3);
    data[0] = 2;
    const controller = new AbortController();
    await expect(cook(g, { signal: controller.signal, onNodeDone: () => controller.abort() })).rejects.toThrow();
    expect(values((await cook(g)).outputs.res)).toEqual([2]);
  });

  it("checks nested memo keys and keeps separate plans for queued cooks and graphs", async () => {
    const child = new Graph();
    const source = child.add(counterNode(1).def);
    const def = subgraphNode(child, [], [{ name: "res", node: source, pin: "out" }]);
    const graphs = [new Graph(3), new Graph(7)];
    for (const g of graphs) {
      g.output(g.add(def), "res", "res");
      await warm(g);
    }
    child.setParam(source, "value", 8);
    const results = await Promise.all([cook(graphs[0]), cook(graphs[1]), cook(graphs[0])]);
    for (const r of results) expect(values(r.outputs.res)).toEqual([8]);
    expect(results[2].stats.cached).toBe(1);
  });

  it("heals a parameter edit while awaiting an executing node", async () => {
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const g = new Graph();
    const h = g.add(defineNode({
      type: "pause", inputs: [], outputs: [{ name: "out", kind: "value" }],
      defaultParams: { value: 1 },
      async execute({ params }) {
        const value = params.value;
        if (value === 2) {
          started();
          await gate;
        }
        return { out: [makeValueItem(value)] };
      },
    }));
    g.output(h, "out", "res");
    await warm(g);
    g.setParam(h, "value", 2);
    const pending = cook(g);
    await waiting;
    g.setParam(h, "value", 3);
    const queued = cook(g);
    release();
    expect(values((await pending).outputs.res)).toEqual([2]);
    expect(values((await queued).outputs.res)).toEqual([3]);
    expect((await cook(g)).stats.cached).toBe(1);
  });

  it("rechecks demand, volatile entries and GPU provenance", async () => {
    const g = new Graph();
    const h = g.add(defineNode({
      type: "mode", gpu: "always", inputs: [], defaultParams: {},
      outputs: [{ name: "out", kind: "value" }, { name: "side", kind: "value", onDemand: true }],
      execute({ readOutputs, gpu }) {
        return { out: [makeValueItem(gpu ? 3 : readOutputs?.has("side") ? 2 : 1)], side: [] };
      },
    }));
    g.output(h, "out", "res");
    await warm(g);
    g.output(h, "side", "side");
    expect(values((await cook(g)).outputs.res)).toEqual([2]);
    await warm(g);
    const gpu = { cacheSalt: "test", resolveField: () => null };
    expect(values((await cook(g, { gpu })).outputs.res)).toEqual([3]);
    expect(values((await cook(g)).outputs.res)).toEqual([2]);
    const state = g.require(h.id);
    state.cache = { ...state.cache!, volatile: true };
    expect((await cook(g)).stats.cooked).toBe(1);
    g.removeOutput("side");
    expect(values((await cook(g)).outputs.res)).toEqual([1]);
  });
});
