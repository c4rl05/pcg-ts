/**
 * The fourth answer of `neighborReach`: a chained rig node that is OWNED by
 * its cell, because the cell's box reaches it from a `rigPorts` over
 * `volumes` edges and through nothing but rig nodes.
 *
 * The defs here are stand-ins with the rig nodes' type names, pins and
 * `cellBox` declarations. The walk reads those and the edges only, so
 * nothing has to cook.
 */
import { describe, expect, it } from "vitest";
import { Graph, defineNode, subgraphNode, type NodeDef, type NodeHandle } from "../graph/index.js";
import { applyRulesNode } from "../nodes/applyRules.js";
import { forEachNode } from "../nodes/forEach.js";
import { repeatUntilNode } from "../nodes/repeatUntil.js";
import { rigAttach, rigGrow, rigLink, rigPorts, rigPrune, rigReserve } from "../rig/index.js";
import { EXEMPLAR_LIMIT, neighborReach } from "./reach.js";
import type { LevelDef } from "./types.js";
import { World } from "./world.js";

const rigNode = (type: string, cellBox?: NodeDef["cellBox"]) =>
  defineNode<Record<string, unknown>>({
    type,
    inputs: [
      { name: "rig", kind: "geometry", optional: true },
      { name: "volumes", kind: "geometry", optional: true },
    ],
    outputs: [
      { name: "rig", kind: "geometry" },
      { name: "volumes", kind: "geometry" },
    ],
    defaultParams: {},
    execute: () => ({ rig: [], volumes: [] }),
    ...(cellBox === undefined ? {} : { cellBox }),
  });

/** A stand-in declaring what the shipped node declares. */
const standIn = (def: { readonly type: string; readonly cellBox?: NodeDef["cellBox"] }) => rigNode(def.type, def.cellBox);

const ports = standIn(rigPorts);
const grow = standIn(rigGrow);
const attach = standIn(rigAttach);
const link = standIn(rigLink);
const reserve = standIn(rigReserve);
const pruned = standIn(rigPrune);
/** An ordinary node, given pins called `volumes` so that only its declaring nothing can tell. */
const filter = rigNode("filterByAttribute");
const merge = defineNode<Record<string, unknown>>({
  type: "mergePoints",
  inputs: [{ name: "in", kind: "geometry", multi: true }],
  outputs: [{ name: "out", kind: "geometry" }],
  defaultParams: {},
  execute: () => ({ out: [] }),
});

type Def = ReturnType<typeof rigNode>;

/** The defs in a row, `volumes` to `volumes`, with ids n0, n1 and so on. */
function chain(...defs: Def[]): Graph {
  const graph = new Graph(1);
  let last: NodeHandle | undefined;
  defs.forEach((def, i) => {
    const node = graph.add(def, {}, `n${i}`);
    if (last !== undefined) graph.connect(last, "volumes", node, "volumes");
    last = node;
  });
  return graph;
}

/** Ids by answer, checking that the counts agree with the unsampled lists. */
function read(graph: Graph): { owned: string[]; blocked: string[] } {
  const reach = neighborReach(graph);
  expect(reach.ownedCount).toBe(reach.owned.length);
  expect(reach.unpartitionableCount).toBe(reach.unpartitionable.length);
  return { owned: reach.owned.map((n) => n.node), blocked: reach.unpartitionable.map((n) => n.node) };
}

const at = (id: string, pin = "volumes", name = pin) => ({ name, node: { id }, pin });

/** A subgraph of one rigGrow, "grow", with `volumes` in and out. */
function growBody(): Def {
  const inner = new Graph(2);
  inner.add(grow, {}, "grow");
  return subgraphNode(inner, [at("grow")], [at("grow")]) as Def;
}

/** A subgraph of one rigPorts, with `volumes` out. */
function portsBody(): Def {
  const inner = new Graph(3);
  inner.add(ports, {}, "ports");
  return subgraphNode(inner, [], [at("ports")]) as Def;
}

/** `def` in a wrapper of its own, under the id "in", with the same pins. */
function wrapped(def: Def): Def {
  const inner = new Graph(4);
  inner.add(def, {}, "in");
  const pins = (side: readonly { readonly name: string }[]) => side.map((p) => at("in", p.name));
  return subgraphNode(inner, pins(def.inputs), pins(def.outputs)) as Def;
}

describe("neighborReach: owned by the cell", () => {
  it("owns every chained rig node the box reaches, and asks no halo for it", () => {
    const reach = neighborReach(chain(ports, grow, attach, link));
    expect(reach.owned.map((n) => [n.node, n.type, n.param])).toEqual([
      ["n1", "rigGrow", undefined],
      ["n2", "rigAttach", undefined],
      ["n3", "rigLink", undefined],
    ]);
    expect(reach.ownedCount).toBe(3);
    expect(reach.owned[0].why).toMatch(/reads the box rigPorts wrote.*needs no halo/);
    expect(reach).toMatchObject({ width: 0, unbounded: [], unpartitionable: [], unpartitionableCount: 0 });
  });

  it("blocks a chained rig node with nothing on `volumes`, and says how to fix it", () => {
    for (const def of [grow, attach, link]) {
      const reach = neighborReach(chain(def));
      expect(reach).toMatchObject({ owned: [], ownedCount: 0, unpartitionableCount: 1 });
      expect(reach.unpartitionable[0].why).toMatch(
        /no halo width.*; put rigPorts before it and connect `volumes` from node to node.*or cook the whole rig in one unpartitioned level/,
      );
    }
  });

  it("judges each node by its own box: one before rigPorts stays blocked", () => {
    expect(read(chain(grow, ports, attach))).toEqual({ owned: ["n2"], blocked: ["n0"] });
  });

  it("carries the box through rigReserve and rigPrune, which must have it to give", () => {
    expect(read(chain(ports, reserve, grow))).toEqual({ owned: ["n2"], blocked: [] });
    expect(read(chain(reserve, grow))).toEqual({ owned: [], blocked: ["n1"] });
    expect(read(chain(ports, pruned, grow))).toEqual({ owned: ["n2"], blocked: [] });
  });

  it("loses the box at any other node, and all after it do", () => {
    expect(read(chain(ports, filter, grow, attach))).toEqual({ owned: [], blocked: ["n2", "n3"] });
    const graph = new Graph(1);
    const box = graph.add(ports);
    const both = graph.add(merge);
    const rig = graph.add(grow, {}, "rig");
    graph.connect(box, "volumes", both, "in");
    graph.connect(both, "out", rig, "volumes");
    expect(read(graph)).toEqual({ owned: [], blocked: ["rig"] });
  });

  it("follows `volumes` only, on both ends of an edge", () => {
    for (const [from, to] of [["rig", "volumes"], ["volumes", "rig"], ["rig", "rig"]]) {
      const graph = new Graph(1);
      const box = graph.add(ports);
      const rig = graph.add(grow, {}, "rig");
      graph.connect(box, from, rig, to);
      expect(read(graph)).toEqual({ owned: [], blocked: ["rig"] });
    }
  });
});

describe("neighborReach: a node type nothing here has heard of", () => {
  const solver = rigNode("madeUpSolver", { pin: "volumes", role: "carrier", chained: "settles one at a time; give it the box" });
  const source = rigNode("madeUpSource", { pin: "volumes", role: "source" });

  it("is treated by what it declares, as the rig nodes are", () => {
    expect(read(chain(source, solver, grow))).toEqual({ owned: ["n1", "n2"], blocked: [] });
    expect(read(chain(ports, solver, attach))).toEqual({ owned: ["n1", "n2"], blocked: [] });
    expect(neighborReach(chain(reserve, solver)).unpartitionable).toEqual([
      { node: "n1", type: "madeUpSolver", param: undefined, why: "settles one at a time; give it the box" },
    ]);
  });

  it("is judged by the declaration and not by its name", () => {
    expect(read(chain(rigNode("rigPorts"), grow))).toEqual({ owned: [], blocked: ["n1"] });
    expect(neighborReach(chain(rigNode("rigGrow")))).toMatchObject({ ownedCount: 0, unpartitionableCount: 0 });
  });

  it("is followed on the pin it names", () => {
    const onRig = rigNode("madeUpOther", { pin: "rig", role: "carrier", chained: "settles in turn" });
    const boxOnRig = rigNode("madeUpOtherSource", { pin: "rig", role: "source" });
    for (const [pin, owned] of [["rig", true], ["volumes", false]] as const) {
      const graph = new Graph(1);
      const box = graph.add(boxOnRig);
      const node = graph.add(onRig, {}, "node");
      graph.connect(box, pin, node, pin);
      expect(read(graph)).toEqual(owned ? { owned: ["node"], blocked: [] } : { owned: [], blocked: ["node"] });
      if (owned) expect(neighborReach(graph).owned[0].why).toMatch(/on its `rig` input/);
    }
  });
});

describe("neighborReach: the box and subgraphs", () => {
  it("follows the box into a subgraph, and out again", () => {
    expect(read(chain(ports, growBody(), attach))).toEqual({ owned: ["n1/grow", "n2"], blocked: [] });
    expect(read(chain(reserve, growBody(), attach))).toEqual({ owned: [], blocked: ["n1/grow", "n2"] });
    expect(read(chain(growBody()))).toEqual({ owned: [], blocked: ["n0/grow"] });
  });

  it("follows the box out of a subgraph that holds rigPorts", () => {
    expect(read(chain(portsBody(), grow))).toEqual({ owned: ["n1"], blocked: [] });
  });

  it("follows it through nested subgraphs, both ways", () => {
    const graph = chain(wrapped(wrapped(portsBody())), wrapped(growBody()), attach);
    expect(read(graph)).toEqual({ owned: ["n1/in/grow", "n2"], blocked: [] });
  });

  it("goes by the pin an exposure names, not by what it is called", () => {
    const inner = new Graph(5);
    inner.add(ports, {}, "ports");
    inner.add(grow, {}, "grow");
    const def = subgraphNode(
      inner,
      [at("grow", "volumes", "box")],
      [at("ports", "volumes", "good"), at("ports", "rig", "volumes")],
    );
    const graph = new Graph(1);
    const a = graph.add(def, {}, "a");
    const b = graph.add(def, {}, "b");
    const c = graph.add(def, {}, "c");
    graph.connect(a, "good", b, "box");
    graph.connect(a, "volumes", c, "box");
    expect(read(graph)).toEqual({ owned: ["b/grow"], blocked: ["a/grow", "c/grow"] });
  });

  it("answers apart for one shared body, used with the box and without", () => {
    const body = growBody();
    const build = (first: Def, second: Def): Graph => {
      const graph = new Graph(1);
      for (const [name, source] of [["a", first], ["b", second]] as const) {
        const box = graph.add(source, {}, `${name}Box`);
        const use = graph.add(body, {}, name);
        const after = graph.add(attach, {}, `${name}After`);
        graph.connect(box, "volumes", use, "volumes");
        graph.connect(use, "volumes", after, "volumes");
      }
      return graph;
    };
    // Both orders, since a memo that forgot the box would repeat the first.
    expect(read(build(ports, reserve))).toEqual({ owned: ["a/grow", "aAfter"], blocked: ["b/grow", "bAfter"] });
    expect(read(build(reserve, ports))).toEqual({ owned: ["b/grow", "bAfter"], blocked: ["a/grow", "aAfter"] });
  });

  it("stays linear in distinct graphs when every level doubles, once with the box and once without", () => {
    // Without the memo this never finishes, as in reach.test.ts. The counts
    // are exact: each level keeps the box on its first copy and drops it on
    // its second, so of the 2^DEPTH bodies one alone is owned.
    const DEPTH = 24;
    let def = growBody();
    for (let i = 0; i < DEPTH; i++) {
      const g = new Graph(100 + i);
      g.add(def, {}, "with");
      g.add(def, {}, "without");
      def = subgraphNode(g, [at("with")], [at("with")]) as Def;
    }
    const reach = neighborReach(chain(ports, def, attach));
    expect(reach.ownedCount).toBe(2);
    expect(reach.owned.map((n) => n.node)).toEqual([`n1/${"with/".repeat(DEPTH)}grow`, "n2"]);
    expect(reach.unpartitionableCount).toBe(2 ** DEPTH - 1);
    expect(reach.unpartitionable).toHaveLength(EXEMPLAR_LIMIT);
  });

  it("counts owned nodes past the sample", () => {
    const reach = neighborReach(chain(ports, ...Array.from({ length: EXEMPLAR_LIMIT + 3 }, () => grow)));
    expect(reach.owned).toHaveLength(EXEMPLAR_LIMIT);
    expect(reach.ownedCount).toBe(EXEMPLAR_LIMIT + 3);
  });
});

describe("neighborReach: the box and the looping wrappers", () => {
  /** A body whose rigGrow reads `volumes`, beside an input the loop turns on. */
  const loopBody = (): Graph => {
    const inner = new Graph(6);
    inner.add(filter, {}, "turn");
    inner.add(grow, {}, "grow");
    return inner;
  };

  it("reads a plain input of either as a subgraph's", () => {
    const each = forEachNode(loopBody(), [at("turn", "rig", "each"), at("grow")], [at("turn", "rig")]);
    const until = repeatUntilNode(
      loopBody(),
      [at("turn", "rig", "carry"), at("grow")],
      [at("turn", "rig", "carry"), at("grow")],
    );
    expect(read(chain(ports, each as Def)).owned).toEqual(["n1/grow"]);
    expect(read(chain(ports, until as Def, attach))).toEqual({ owned: ["n1/grow", "n2"], blocked: [] });
  });

  it("reads the broadcast inputs of applyRules, whose rule pins no edge can feed", () => {
    const body = loopBody();
    body.connect({ id: "turn" }, "rig", { id: "grow" }, "rig");
    const rules = applyRulesNode(
      body,
      [at("turn", "rig", "wall"), at("grow")],
      [at("grow", "rig", "wall")],
    ) as Def;
    expect(read(chain(ports, rules))).toEqual({ owned: ["n1/grow"], blocked: [] });
    expect(read(chain(reserve, rules))).toEqual({ owned: [], blocked: ["n1/grow"] });
  });

  it("does not trust a pin the loop splits or feeds itself", () => {
    const split = forEachNode(loopBody(), [at("grow", "volumes", "eachPoint")], [at("grow", "rig")]);
    const until = repeatUntilNode(loopBody(), [at("grow", "volumes", "carry")], [at("grow", "volumes", "carry")]);
    for (const [def, pin] of [[split, "eachPoint"], [until, "carry"]] as const) {
      const graph = new Graph(1);
      const box = graph.add(ports);
      const loop = graph.add(def, {}, "loop");
      graph.connect(box, "volumes", loop, pin);
      expect(read(graph)).toEqual({ owned: [], blocked: ["loop/grow"] });
    }
  });

  it("does not trust what comes out of a forEach, which is nothing for an empty input", () => {
    const inner = new Graph(7);
    inner.add(filter, {}, "turn");
    inner.add(ports, {}, "ports");
    const def = forEachNode(inner, [at("turn", "rig", "each")], [at("ports")]);
    expect(read(chain(def as Def, grow))).toEqual({ owned: [], blocked: ["n1"] });
  });
});

describe("World: a level that holds a chained rig node", () => {
  const level = (graph: Graph, halo: number): LevelDef => ({
    name: "rigs",
    cellSize: 16,
    generationRadius: 16,
    halo,
    graph,
    bind: () => undefined,
  });

  it("accepts it at halo 0 when the cell owns it, inside a subgraph too", () => {
    expect(() => new World({ seed: 1, levels: [level(chain(ports, grow, link), 0)] })).not.toThrow();
    expect(() => new World({ seed: 1, levels: [level(chain(ports, growBody()), 0)] })).not.toThrow();
  });

  it("refuses it at any halo when it does not, naming the node and the fix", () => {
    for (const halo of [0, 100]) {
      expect(() => new World({ seed: 1, levels: [level(chain(ports, filter, grow), halo)] })).toThrow(
        /level 0 \("rigs"\): node "n2" grows.*put rigPorts before it and connect `volumes`.*widening it is not the fix/,
      );
    }
  });
});
