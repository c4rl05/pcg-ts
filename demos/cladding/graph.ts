/**
 * The graph: five passes over one rig.
 *
 *   masses -> hatches -> plant -> panels -> infill
 *
 * `masses` grows blocks on the faces of blocks. The rest cover the faces that
 * are left, whatever shape that is: nothing here knows where a block stands
 * against another. A panel that would run into one is refused like any piece
 * that would overlap, a smaller one is tried, and what no panel reaches the
 * infill does.
 *
 * It is the same solver that grows the trusses of the rig demo, given
 * other pieces and other rules.
 */
import { Graph, type Field, component, fieldToJson, max, perlinNoise, pointList, position, remap, setAttribute, spawnInstances, sub, vec, mul } from "pcg-ts";
import { type RigOption, rigAttach, rigGrow } from "pcg-ts/rig";
import { BLOCKS, CELL, KIT } from "./kit.js";

export const PASSES = ["masses", "hatches", "plant", "panels", "infill"] as const;
export const OUTPUTS = { instances: "instances", rig: "rig", bodies: "bodies" } as const;
/** The columns the page reads: which body a piece moves with, and a number of its own for its shade. */
export const CHANNELS = { body: "bodyIndex", seed: "seed" } as const;

export interface CladdingOptions {
  readonly seed: number;
  readonly blocks: number;
  /** How far a block may stand out past the one it is on, in cells. */
  readonly overhang: number;
  /** Share of places on the walls that try for a hatch. */
  readonly hatches: number;
  /** Share of windows among the panels, 0 to 1. */
  readonly windows: number;
}

const TURNS = [0, 90, 180, 270];
const WALLS = { tag: "wall" } as const;

/** Noise over the whole pile, from 0 to 1, so that windows and hatches come in patches and not one by one. */
const patches = (variant: number, frequency: number): Field =>
  max(0, remap(perlinNoise({ seed: { from: "node", variant }, frequency, position: mul(position(), vec(1, 1.6, 1)) }), -0.15, 0.35, 0, 1));

export function buildCladdingGraph(o: CladdingOptions): Graph {
  const g = new Graph(o.seed);
  const base = g.add(pointList, { positions: [0, (BLOCKS.hall[1] * CELL) / 2, 0] }, "base");
  const asHall = g.add(setAttribute, { name: "pieceType", type: "string", stringValue: "hall" }, "asHall");
  g.connect(base, "out", asHall, "in");

  const blocks = (socket: "foot" | "flank"): RigOption[] => [
    { piece: "tower", socket, weight: 2 },
    { piece: "bar", socket, turns: socket === "foot" ? [0, 90] : [0], weight: 3 },
    { piece: "cube", socket, weight: 3 },
    { piece: "pod", socket, weight: 2 },
  ];
  const masses = g.add(
    rigGrow,
    {
      kit: KIT,
      rules: [
        { name: "on top", from: { tag: "roof" }, at: { every: 2 * CELL }, chance: 0.12, place: blocks("foot"), must: [{ rule: "overhang", metres: o.overhang * CELL }] },
        { name: "off a side", from: WALLS, at: { every: 2 * CELL }, chance: 0.02, place: blocks("flank"), must: [{ rule: "overhang", metres: o.overhang * CELL }] },
      ],
      // Off the ground, or standing on it.
      must: [{ rule: "inside", region: fieldToJson(sub(component(position(), 1), -0.01)) }],
      limits: [{ tag: "block", max: o.blocks }],
      pass: "masses",
    },
    "masses",
  );

  // A frame and the door hinged in it. Where the door has no room to open, the
  // frame is taken back and the place is left for a panel.
  const hatches = g.add(
    rigGrow,
    {
      kit: KIT,
      rules: [
        { name: "frame", from: WALLS, at: { cells: CELL }, chance: fieldToJson(mul(patches(1, 0.16), o.hatches)), place: [{ piece: "frame", socket: "back" }], must: [{ rule: "overhang" }] },
        { name: "door", from: { tag: "hinge" }, place: [{ piece: "door", socket: "hinge" }], retreat: 1 },
      ],
      pass: "hatches",
    },
    "hatches",
  );

  const plant = g.add(
    rigAttach,
    {
      kit: KIT,
      rules: [{ name: "plant", from: { tag: "roof" }, at: { every: 2 * CELL }, chance: 0.05, place: [{ piece: "plant", socket: "foot", turns: [0, 90] }], must: [{ rule: "overhang" }] }],
      pass: "plant",
    },
    "plant",
  );

  // Windows stay level; plain panels go either way up.
  const window: RigOption = { piece: "window", socket: "back", turns: [0, 180], weight: fieldToJson(mul(patches(2, 0.12), o.windows * 60)) };
  const panels = g.add(
    rigAttach,
    {
      kit: KIT,
      rules: [
        { name: "wall", from: WALLS, at: { cells: CELL }, place: [window, { piece: "broad", socket: "back", turns: TURNS, weight: 5 }, { piece: "square", socket: "back", turns: TURNS, weight: 2 }], must: [{ rule: "overhang" }] },
        { name: "roof", from: { tag: "roof" }, at: { cells: CELL }, place: [{ piece: "square", socket: "back", turns: TURNS }], must: [{ rule: "overhang" }] },
        // The hall stands on the ground, so there is no covering what is under it.
        { name: "under", from: { tag: "under", piece: ["tower", "bar", "cube", "pod"] }, at: { cells: CELL }, place: [{ piece: "square", socket: "back", turns: TURNS }], must: [{ rule: "overhang" }] },
      ],
      pass: "panels",
    },
    "panels",
  );

  const infill = g.add(
    rigAttach,
    {
      kit: KIT,
      rules: [
        {
          name: "infill",
          from: { tag: ["wall", "roof", "under"], piece: Object.keys(BLOCKS) },
          at: { cells: CELL },
          // Weights this far apart make an order: a smaller piece only where no larger one fits.
          place: [
            { piece: "strip", socket: "back", turns: TURNS, weight: 1 },
            { piece: "tile", socket: "back", weight: 0.25 },
            { piece: "tuck", socket: "back", turns: TURNS, weight: 1e-6 },
            { piece: "nook", socket: "back", turns: TURNS, weight: 1e-12 },
          ],
          must: [{ rule: "overhang" }, { rule: "inside", region: fieldToJson(sub(component(position(), 1), -0.01)) }],
        },
      ],
      pass: "infill",
    },
    "infill",
  );

  const spawn = g.add(spawnInstances, { assetAttr: "pieceType", instanceAttrs: [CHANNELS.body, CHANNELS.seed] }, "spawn");
  g.connect(asHall, "out", masses, "rig");
  let last: typeof masses = masses;
  for (const next of [hatches, plant, panels, infill]) {
    g.connect(last, "rig", next, "rig");
    g.connect(last, "bodies", next, "bodies");
    last = next as unknown as typeof masses;
  }
  g.connect(last, "rig", spawn, "in");
  g.output(spawn, "instances", OUTPUTS.instances);
  g.output(last, "bodies", OUTPUTS.bodies);
  g.output(last, "rig", OUTPUTS.rig);
  return g;
}
