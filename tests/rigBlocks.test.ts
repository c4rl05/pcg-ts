/**
 * An endless rig in a streamed world, with the real nodes: a level accepts
 * them only when `rigPorts` gave them their cell, and then a cell is the same
 * bytes whichever way the viewpoint came, on whichever thread it cooked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Graph, type LevelDef, World, WorldValidationError, hashCombine } from "../src/index.js";
import { rigAttach, rigGrow, rigLink, rigPorts, rigReserve } from "../src/rig/index.js";
import { PIPES } from "../src/rig/rig.testsupport.js";
import { neighborReach } from "../src/runtime/reach.js";
import { coordKeys, outputsDiff } from "../src/runtime/runtime.testsupport.js";
import { CookWorkerPool } from "../src/worker/pool.js";
import { type BundledEntry, bundleWorkerEntry } from "../src/worker/worker.testsupport.js";

const SIZE = 10;
const TURNS = [0, 90, 180, 270];

function level(o: { halo?: number; dropVolumesAt?: string } = {}): LevelDef {
  const graph = new Graph(3);
  const ports = graph.add(rigPorts, { kit: PIPES, rules: [{ at: { random: 3 }, max: [1, 2], place: [{ piece: "straight", socket: "a", turns: TURNS }] }] }, "ports");
  const grow = graph.add(rigGrow, { kit: PIPES, rules: [{ from: { tag: "end" }, place: [{ piece: "straight", socket: "a", weight: 3 }, { piece: "bend", socket: "a", turns: TURNS }], maxDepth: 5, retreat: 1 }] }, "grow");
  const keep = graph.add(rigReserve, { kit: PIPES, rules: [{ from: { piece: "bend" }, box: { center: [0, 1, 0], size: [0.3, 0.3, 0.3] } }] }, "keep");
  const links = graph.add(rigLink, { kit: PIPES, rules: [{ from: { tag: "side" }, distance: [1, 4], slack: [0.05, 0.2], max: 6 }] }, "links");
  const lamps = graph.add(rigAttach, { kit: PIPES, rules: [{ from: { tag: "side" }, at: { every: 0.6 }, place: [{ piece: "lamp", socket: "mount" }] }] }, "lamps");
  const chain = [ports, grow, keep, links, lamps] as const;
  chain.slice(1).forEach((node, i) => {
    for (const pin of ["rig", "bodies", "volumes"] as const) if (pin !== "volumes" || node.id !== o.dropVolumesAt) graph.connect(chain[i], pin, node, pin);
  });
  graph.output(lamps, "rig", "rig");
  graph.output(links, "curves", "curves");
  return {
    name: "blocks",
    cellSize: SIZE,
    cellMode: "xyz",
    generationRadius: 14,
    retainRadius: 16,
    halo: o.halo,
    graph,
    bindPatches: (ctx) => {
      if (ctx.cellMode !== "xyz") throw new Error("not an xyz cell");
      return {
        patches: [
          { node: "ports", param: "boundsMin", value: [...ctx.min] },
          { node: "ports", param: "boundsMax", value: [...ctx.max] },
          { node: "ports", param: "seed", value: ctx.levelSeed },
        ],
        // Everything but the border may differ from cell to cell.
        seed: hashCombine(ctx.seed, 1),
      };
    },
  };
}

let entry: BundledEntry;
let pool: CookWorkerPool;
beforeAll(async () => {
  entry = await bundleWorkerEntry();
  pool = new CookWorkerPool({ workers: 2, createWorker: entry.createWorker });
}, 120_000);
afterAll(async () => {
  await pool.close();
  entry.cleanup();
});

async function fly(path: readonly (readonly [number, number, number])[], o: { pool?: CookWorkerPool } = {}): Promise<World> {
  const world = new World({ seed: 5, levels: [level()], ...o });
  for (const at of path) await world.update(at);
  return world;
}
const A = [4, 5, 6] as const;

describe("an endless rig in a streamed level", () => {
  it("is accepted at any halo when `volumes` runs from rigPorts to every node, and refused by name when it does not", () => {
    for (const halo of [undefined, 0, 3]) expect(() => new World({ seed: 5, levels: [level({ halo })] })).not.toThrow();
    expect(neighborReach(level().graph)).toMatchObject({ width: 0, ownedCount: 3, unboundedCount: 0, unpartitionableCount: 0 });
    expect(() => new World({ seed: 5, levels: [level({ halo: 0, dropVolumesAt: "links" })] })).toThrow(WorldValidationError);
    expect(() => new World({ seed: 5, levels: [level({ halo: 0, dropVolumesAt: "links" })] })).toThrow(/links.*put rigPorts before it and connect `volumes`/s);
  });

  it("a cell is the same bytes whichever way the viewpoint came, and on a worker", async () => {
    const worlds = await Promise.all([
      fly([A]),
      fly([[60, 5, 6], [34, -15, 20], A]),
      fly([[-40, 40, -30], [4, 25, 6], [16, 5, 6], A]),
      fly([[30, 5, 6], A], { pool }),
    ]);
    const [first, ...others] = worlds;
    const cells = first.cells("blocks");
    expect(cells.length).toBeGreaterThan(8);
    let pieces = 0;
    for (const cell of cells) {
      const rig = cell.outputs.rig![0];
      if (rig.kind === "geometry") pieces += rig.geo.pointCount;
      for (const world of others) {
        const same = world.getCell("blocks", cell.coord);
        expect(same, coordKeys([cell])[0]).toBeDefined();
        expect(outputsDiff(cell.outputs, same!.outputs)).toBeNull();
      }
    }
    expect(pieces).toBeGreaterThan(cells.length * 20);
  });

  it("neighbours in the world have the same number of pieces at the border they share", async () => {
    const world = await fly([A]);
    let shared = 0;
    const at = (cell: { outputs: Readonly<Record<string, readonly unknown[]>> }, axis: number, border: number): string[] => {
      const item = cell.outputs.rig![0] as { geo: import("../src/index.js").Geometry };
      const pts = item.geo.attrs.point;
      const P = pts.require("P").data;
      const out: string[] = [];
      // A straight joins by its origin, so the piece at a port has its P on the border.
      for (let i = 0; i < item.geo.pointCount; i++) {
        if (pts.require("pass").getString(i) === "ports" && Math.abs(P[i * 3 + axis] - border) < 1e-5) out.push([0, 1, 2].map((k) => P[i * 3 + k].toFixed(4)).join());
      }
      return out.sort();
    };
    for (const cell of world.cells("blocks")) {
      const c = cell.coord as readonly [number, number, number];
      for (let axis = 0; axis < 3; axis++) {
        const next = world.getCell("blocks", c.map((v, k) => v + (k === axis ? 1 : 0)) as unknown as typeof c);
        if (next === undefined) continue;
        const border = (c[axis] + 1) * SIZE;
        const mine = at(cell, axis, border);
        expect(mine).toEqual(at(next, axis, border));
        shared += mine.length;
      }
    }
    expect(shared).toBeGreaterThan(8);
  });
});
