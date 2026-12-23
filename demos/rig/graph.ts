/**
 * The graph: eight passes over one rig.
 *
 *   feet and screen -> view -> towers -> trusses -> branches -> wires -> swings -> lamps -> cables
 *
 * `view` reserves the room round the screen, so nothing grows in front of it;
 * the wires that lift the screen claim that room back.
 *
 * `swings` hangs bars on joints. Each is kept clear of everything through all
 * of its swing, and the lamps and cables that come after keep out of its way.
 *
 * Each pass takes the rig the last one made and returns a bigger one, and
 * sees everything already standing. That is why a lamp never ends up inside
 * a truss that grew past it, and why turning a lamp slider leaves every
 * truss where it was: the passes before it do not cook again.
 */
import {
  Graph,
  type Field,
  abs,
  component,
  attribute,
  fieldToJson,
  mergePoints,
  min,
  mul,
  perlinNoise,
  pointList,
  pointsToPath,
  position,
  remap,
  setAttribute,
  spawnInstances,
  sub,
  sweepProfile,
  vec,
} from "pcg-ts";
import { type RigLinkMust, type RigRule, rigAttach, rigGrow, rigLink, rigReserve } from "pcg-ts/rig";
import { KIT, SCREEN } from "./kit.js";

export const PASSES = ["view", "towers", "trusses", "branches", "wires", "swings", "lamps", "cables"] as const;
export const OUTPUTS = { instances: "instances", wires: "wires", rig: "rig", bodies: "bodies" } as const;
/** The columns the page reads: which body each piece moves with, and for a lamp the row it is in and its place along it. */
export const CHANNELS = { body: "bodyIndex", group: "group", groupIndex: "groupIndex" } as const;

export interface RigOptions {
  readonly seed: number;
  /** Pieces of truss, over every pass. */
  readonly trusses: number;
  /** Metres between lamps along a truss. */
  readonly lampEvery: number;
  /** Chance that a side of a truss has a branch. */
  readonly branches: number;
  /** Chance that a bar swings under a section of truss. */
  readonly swings: number;
  /** Chance that a place on the side of a truss has a cable. */
  readonly cables: number;
  /** Half the clear width round the camera's path, in metres; 0 lets the rig grow across it. */
  readonly clear: number;
}

/** The hall the rig has to stay inside, in metres: half width, half depth, and height. */
export const HALL = { x: 13, z: 8.5, top: 11.5 } as const;

/** Feet, as x and z on the floor. Set out by hand: nothing about them is regular. */
const FEET: readonly (readonly [number, number])[] = [
  [-11, -5.5],
  [-9.5, 5],
  [-3.2, -7],
  [-1, 1],
  [3.5, 7],
  [6.5, -6.2],
  [11, 3.5],
];

/** The middle of the screen. */
const SCREEN_AT = [0.9, 4.7, 0] as const;

/** The path the camera flies and the rig keeps clear of: a closed loop at height, as x, y, z. */
export function flightPath(): number[] {
  const out: number[] = [];
  const n = 120;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(8.2 * Math.cos(a), 6.6 + 1.9 * Math.sin(a * 2 + 0.6), 4.9 * Math.sin(a));
  }
  return out;
}

const x = (): Field => component(position(), 0);
const y = (): Field => component(position(), 1);
const z = (): Field => component(position(), 2);

/** Above 0 inside the hall, between two heights. */
function hall(low: number): RigLinkMust {
  const across = min(sub(HALL.x, abs(x())), sub(HALL.z, abs(z())));
  const height = min(sub(y(), low), sub(HALL.top, y()));
  return { rule: "inside", region: fieldToJson(min(across, height)) };
}

const QUARTERS = [0, 90, 180, 270];

export function buildRigGraph(o: RigOptions): Graph {
  const g = new Graph(o.seed);

  const feet = g.add(pointList, { positions: FEET.flatMap(([fx, fz]) => [fx, 0, fz]) }, "feet");
  const asFeet = g.add(setAttribute, { name: "pieceType", type: "string", stringValue: "foot" }, "asFeet");
  g.connect(feet, "out", asFeet, "in");
  const screen = g.add(pointList, { positions: [...SCREEN_AT] }, "screen");
  const asScreen = g.add(setAttribute, { name: "pieceType", type: "string", stringValue: "screen" }, "asScreen");
  g.connect(screen, "out", asScreen, "in");
  const roots = g.add(mergePoints, {}, "roots");
  g.connect(asFeet, "out", roots, "in");
  g.connect(asScreen, "out", roots, "in");

  const view = g.add(
    rigReserve,
    {
      kit: KIT,
      rules: [{ from: { piece: "screen" }, box: { center: [0, -0.1, 0], size: [SCREEN.width + 2.4, SCREEN.height + 1.2, SCREEN.width + 2.4] } }],
      tag: "view",
    },
    "view",
  );

  const flight = g.add(pointList, { positions: flightPath() }, "flight");
  const path = g.add(pointsToPath, { closed: true }, "path");
  g.connect(flight, "out", path, "in");

  const clear: RigLinkMust[] = o.clear > 0 ? [{ rule: "clearOfPath", radius: o.clear }] : [];
  const limits = [{ tag: "truss", max: o.trusses }];
  // The first passes stop short of the budget, or nothing is left to branch with.
  const mains = [{ tag: "truss", max: Math.round(o.trusses * 0.66) }];

  // Straight up, to a height that noise over the floor sets, so towers stop
  // at different levels and the trusses they carry pass over one another.
  const top = remap(
    perlinNoise({ seed: { from: "node", variant: 1 }, frequency: 0.19, position: mul(position(), vec(1, 0, 1)) }),
    -0.45,
    0.45,
    5,
    HALL.top,
  );
  const straight = (piece: string, tag: string): RigRule => ({
    name: `${piece} up`,
    from: { tag },
    place: [{ piece, socket: "a" }],
    must: [{ rule: "inside", region: fieldToJson(min(sub(top, y()), sub(HALL.top - 0.6, y()))) }],
  });
  const towers = g.add(
    rigGrow,
    { kit: KIT, rules: [straight("joiner", "end"), straight("section", "joint")], must: clear, limits: mains, pass: "towers" },
    "towers",
  );

  // Level from here on. Every candidate is offered in all four turns and
  // only the one the right way up can stay, so a corner goes left or right
  // and never up or down.
  const run = (joiner: number, corners: number, pass: string | undefined, depth: number): RigRule[] => [
    {
      name: "joint",
      from: { tag: "end", ...(pass === undefined ? {} : { pass }) },
      place: [
        { piece: "joiner", socket: "a", turns: QUARTERS, weight: joiner },
        { piece: "cornerLeft", socket: "a", turns: QUARTERS, weight: corners },
        { piece: "cornerRight", socket: "a", turns: QUARTERS, weight: corners },
      ],
      must: [{ rule: "upright" }],
      maxDepth: depth,
      retreat: 2,
    },
    { name: "section", from: { tag: "joint", ...(pass === undefined ? {} : { pass }) }, place: [{ piece: "section", socket: "a", turns: QUARTERS }], must: [{ rule: "upright" }], retreat: 1 },
  ];
  const trusses = g.add(
    rigGrow,
    {
      kit: KIT,
      rules: [
        {
          name: "off the tower",
          from: { tag: ["end", "joint"], pass: "towers" },
          place: ["cornerLeft", "cornerRight"].map((piece) => ({ piece, socket: "a", turns: QUARTERS })),
        },
        ...run(7, 1.4, "trusses", 60),
      ],
      must: [hall(3), ...clear],
      limits: mains,
      pass: "trusses",
    },
    "trusses",
  );

  const branches = g.add(
    rigGrow,
    {
      kit: KIT,
      rules: [
        {
          name: "branch",
          // The level sides only: a branch off the top or bottom could not lie flat.
          from: { socket: ["front", "back"], pass: "trusses" },
          at: { random: 1 },
          chance: o.branches,
          place: [{ piece: "clamp", socket: "base", turns: QUARTERS }],
        },
        ...run(4, 3, "branches", 80),
      ],
      must: [hall(3), ...clear],
      limits,
      pass: "branches",
    },
    "branches",
  );

  // A bracket, a pole and a bar, or none of the three: each rule takes back
  // the ones before it when it cannot place its own.
  const swings = g.add(
    rigGrow,
    {
      kit: KIT,
      rules: [
        {
          name: "bracket",
          from: { socket: "under", pass: ["trusses", "branches"] },
          at: { random: 1 },
          chance: o.swings,
          place: [{ piece: "bracket", socket: "hang" }],
        },
        { name: "pole", from: { tag: "pin" }, place: [{ piece: "pole", socket: "top" }], retreat: 1 },
        { name: "bar", from: { tag: "turn" }, place: [{ piece: "bar", socket: "mount" }], retreat: 2 },
      ],
      must: [hall(2.4), ...clear],
      pass: "swings",
    },
    "swings",
  );

  const lamps = g.add(
    rigAttach,
    {
      kit: KIT,
      rules: [
        {
          name: "lamp",
          from: { tag: "side" },
          at: { every: o.lampEvery },
          place: [{ piece: "head", socket: "mount" }],
          // A lamp's own -X, its clamp, is what points up when it hangs.
          must: [{ rule: "upright", axis: [-1, 0, 0] }],
        },
      ],
      must: clear,
      pass: "lamps",
    },
    "lamps",
  );

  // Four wires from the eyes of the screen up to whatever truss is over them.
  const wires = g.add(
    rigLink,
    {
      kit: KIT,
      rules: [
        {
          name: "lift",
          kind: "brace",
          type: "wire",
          from: { tag: "eye" },
          to: { tag: "side" },
          toAt: { every: 0.2 },
          distance: [0.3, 7],
          slope: [50, 90],
          facing: 89,
          radius: 0.008,
          tries: 64,
        },
      ],
      must: clear,
      claims: ["view"],
    },
    "wires",
  );

  // Cables from the upright sides of one truss to those of another, last of
  // all: they find their way between the lamps.
  const cables = g.add(
    rigLink,
    {
      kit: KIT,
      rules: [
        {
          // To every bar that swings, from something that does not swing with it. The
          // slack is what the bar takes up as it goes: one too short for that is refused.
          name: "feed",
          from: { piece: "bar", socket: ["front", "back"] },
          at: { every: 0.6 },
          to: { socket: ["front", "back"], pieceTag: "truss" },
          distance: [1.2, 6],
          slack: [0.2, 0.5],
          radius: 0.02,
          sameBody: false,
          perPiece: 2,
          pick: "random",
          chance: Math.min(1, o.cables * 4),
        },
        {
          name: "slung",
          from: { socket: ["front", "back"], pieceTag: "truss" },
          at: { every: 0.6 },
          distance: [1.8, 7.5],
          facing: 78,
          slack: [0.03, 0.22],
          radius: 0.02,
          sameRun: false,
          perPiece: 2,
          pick: "random",
          chance: o.cables,
        },
      ],
      must: clear,
    },
    "cables",
  );

  const spawn = g.add(
    spawnInstances,
    { assetAttr: "pieceType", instanceAttrs: [CHANNELS.body, CHANNELS.group, CHANNELS.groupIndex] },
    "spawn",
  );
  g.connect(roots, "out", view, "rig");
  let last: typeof towers = view as unknown as typeof towers;
  for (const next of [towers, trusses, branches, wires, swings, lamps, cables]) {
    // A rig travels on three pins: its pieces and links, its bodies, and the room it reserved.
    g.connect(last, "rig", next, "rig");
    g.connect(last, "bodies", next, "bodies");
    g.connect(last, "volumes", next, "volumes");
    g.connect(path, "out", next, "avoid");
    last = next as unknown as typeof towers;
  }
  g.connect(last, "rig", spawn, "in");
  g.output(spawn, "instances", OUTPUTS.instances);
  // The rig itself, for the page to move: cables hang from what swings, so the page bends them.
  g.output(last, "rig", OUTPUTS.rig);
  g.output(last, "bodies", OUTPUTS.bodies);
  // The wires hold still, and can be finished here.
  const skin = g.add(sweepProfile, { profile: "circle", sides: 6, radius: attribute("radius", 1) }, "wireSkin");
  g.connect(wires, "curves", skin, "in");
  g.output(skin, "out", OUTPUTS.wires);
  return g;
}
