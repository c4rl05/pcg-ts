/**
 * The graph of ONE BLOCK, and the level that streams it.
 *
 *   ports -> trunks -> branches -> meet -> swings -> lamps -> cables
 *
 * A block is solved alone, on whatever worker is free, in whatever order the
 * camera asks. `ports` settles where trusses cross its six faces, from the
 * world's seed and from fields read AT the border, and the block across the
 * border settles the same. `volumes` goes from node to node after it and holds
 * every pass inside the block.
 *
 * `swings` hangs bars on joints. The solver keeps each clear of everything, the
 * border and the lane included, through all of its swing, and refuses those it
 * cannot, so the page may move every joint as far as it goes.
 *
 * WHAT MAKES A RUN LONG is that the ports are not scattered. Growth inside a
 * block cannot steer for a port on the far side, so where a run would come
 * out is a matter of luck. Instead the chance of a port is a field that
 * changes slowly ALONG the way it crosses and quickly across it: a line that
 * has a port at one border has one at the next too, nearly always, and growth
 * that prefers straight on joins the two. `scatter` turns this off, to see
 * what the same growth does with ports placed at random.
 */
import {
  type Field,
  Graph,
  type LevelDef,
  add,
  component,
  fieldToJson,
  floor,
  hashCombine,
  length,
  lt,
  max,
  min,
  mod,
  mul,
  perlinNoise,
  position,
  sin,
  step,
  sub,
  vec,
} from "pcg-ts";
import { type RigLinkMust, type RigPortRule, type RigRule, type RuleNumber, rigAttach, rigGrow, rigLink, rigPorts } from "pcg-ts/rig";
import { CORNER_ARM } from "../rig/kit.js";
import { BLOCK, KIT, PITCH } from "./kit.js";

export const PASSES = ["ports", "trunks", "branches", "meet", "swings", "lamps", "cables"] as const;
/** The rig itself, and what in it moves: the page draws and poses straight from these. */
export const OUTPUTS = { rig: "rig", bodies: "bodies" } as const;

export interface TrussOptions {
  readonly seed: number;
  /** 0 to 1: how much of the lattice has a truss crossing the borders. */
  readonly ports: number;
  /** Chance that a hub joins the next truss, where there is one in line with it. */
  readonly branches: number;
  /** Chance that a bar swings under a section of truss, on the whole: see `bars`. */
  readonly swings: number;
  /** 0 to 1: how much of the world has lamps under its trusses. */
  readonly lamps: number;
  /** Chance that a place on the side of a truss has a cable. */
  readonly cables: number;
  /** Place the ports at random instead of in lines. */
  readonly scatter: boolean;
}

// ------------------------------------------------------------------ //
// The lane: where the camera flies, and nothing may stand.
// ------------------------------------------------------------------ //

/** Half its width, in metres. */
export const LANE = 1.9;
/** The lane runs along +Z for ever and sways: metres to the side, per metre, and where in its turn it begins. */
const SWAY = { x: [[8.5, 0.041, 0.4], [3.4, 0.093, 2.1]], y: [[5.2, 0.033, 1.3], [2.6, 0.078, 0.2]] } as const;

const sway = (z: number, terms: readonly (readonly [number, number, number])[]): number => terms.reduce((s, [a, k, p]) => s + a * Math.sin(k * z + p), 0);
/** The middle of the lane at `z`. */
export const laneAt = (z: number): readonly [number, number, number] => [sway(z, SWAY.x), sway(z, SWAY.y), z];

const swayField = (p: Field, terms: readonly (readonly [number, number, number])[]): Field =>
  terms.map(([a, k, turn]) => mul(a, sin(add(mul(component(p, 2), k), turn)))).reduce((s, t) => add(s, t));

/**
 * Above 0 in the lane. A region and not a path on `avoid`, because the lane
 * has no end: a field is the same for every block, and both sides of a border
 * read it at the same points. A piece is read at its corners and its middle,
 * a metre apart at most, which the lane's width allows for.
 */
const inLane = (p: Field = position()): Field =>
  sub(LANE, length(vec(sub(component(p, 0), swayField(p, SWAY.x)), sub(component(p, 1), swayField(p, SWAY.y)))));
const clear: RigLinkMust = { rule: "outside", region: fieldToJson(inLane()) };

// ------------------------------------------------------------------ //
// The lines.
// ------------------------------------------------------------------ //

const at = (p: Field, axis: 0 | 1 | 2): Field => component(p, axis);
/** Which cell of the lattice a point is in, along one axis. */
const cell = (p: Field, axis: 0 | 1 | 2): Field => floor(mul(at(p, axis), 1 / PITCH));
const odd = (p: Field, axis: 0 | 1 | 2): Field => mod(cell(p, axis), 2);
const even = (p: Field, axis: 0 | 1 | 2): Field => sub(1, odd(p, axis));

/**
 * 1 where a line along `axis` may run: along x in the even rows of the even
 * layers, along z in the odd layers, along y in the columns between. No two
 * lines of different ways then ever need the same joint, and each can go
 * straight on for as long as its ports do.
 */
const weave = (p: Field, axis: 0 | 1 | 2): Field =>
  axis === 0 ? mul(even(p, 1), even(p, 2)) : axis === 1 ? mul(odd(p, 0), odd(p, 2)) : mul(odd(p, 1), even(p, 0));

/** Metres for the lines along an axis to change over, along it and across it. */
const ALONG = 400;
const ACROSS = 7.3;

/** 1 where a line along `axis` runs, 0 elsewhere. Fields of the world alone, so every block and every pass reads the same lines. */
function line(p: Field, axis: 0 | 1 | 2, o: TrussOptions): Field {
  const scale = [0, 1, 2].map((a) => 1 / (a === axis ? ALONG : ACROSS)) as [number, number, number];
  // The seed is written out: `from: "node"` would give each pass, and each block, lines of its own.
  const n = perlinNoise({ seed: hashCombine(o.seed, axis), position: mul(p, vec(...scale)) });
  // Perlin noise keeps to the middle of its range: from none of the lines at 0 to nearly all at 1.
  return mul(weave(p, axis), step(0.55 - (axis === 1 ? 0.85 : 1) * o.ports, n));
}
const AXES = [0, 1, 2] as const;
/** 1 on any line at all. */
const anyLine = (p: Field, o: TrussOptions): Field => AXES.map((a) => line(p, a, o)).reduce((s, l) => add(s, l));

/** 1 at the joints that are hubs: two in every four along each line, at the same places in the world on every line. */
const hubHere = (p: Field): Field =>
  AXES.map((a) => mul(weave(p, a), lt(mod(cell(p, a), 4), 1.5))).reduce((s, l) => add(s, l));

/**
 * The way out of a cell from its middle to a point, as whole steps along each
 * axis. A socket at the end of a joint's arm is 0.35 m from the middle, which
 * is how a field of position alone knows the way the arm points.
 */
const wayOf = (p: Field): Field => {
  const from = sub(sub(mul(p, 1 / PITCH), floor(mul(p, 1 / PITCH))), 0.5);
  return floor(add(mul(from, PITCH / CORNER_ARM), 0.5));
};
/** 1 where the section after the next joint would stand in the lane, so a run turns before it. */
const laneAhead = (): Field => {
  const p = position();
  const way = wayOf(p);
  return [0.7, 1.7, 2.7].map((m) => lt(-0.35, inLane(sub(p, mul(way, m))))).reduce((s, l) => max(s, l));
};
/** Joints that branch on their own account, each to wherever there is room: a few loose ends. */
const LOOSE = 0.012;
/**
 * The chance that a hub's free arm grows. It looks one joint and two joints
 * away along the arm for another line with a hub to end at, and a branch that
 * starts there nearly always arrives.
 */
function reaches(o: TrussOptions): Field | number {
  // Scattered ports have no lines to look for.
  if (o.scatter) return o.branches * 0.2;
  const p = position();
  const way = wayOf(p);
  const next = add(p, mul(way, PITCH));
  const second = add(p, mul(way, 2 * PITCH));
  const here = anyLine(next, o);
  const there = mul(sub(1, here), mul(anyLine(second, o), hubHere(second)));
  return add(mul(o.branches, add(mul(here, hubHere(next)), there)), LOOSE);
}

/**
 * The same question asked at a border: the chance that a branch crosses it
 * here, along `axis`. The hubs it would join are half a pitch and one and a
 * half away on either side. Without these, branches would stop short of every
 * border: measured, a third fewer trusses crossed one than crossed any plane
 * inside a block.
 * Inside, a branch has two chances, one from each end; here it has one, so it
 * is given the odds of two.
 */
function crosses(axis: 0 | 1 | 2, o: TrussOptions): Field {
  const off = (pitches: number): Field => {
    const by = [0, 1, 2].map((a) => (a === axis ? pitches * PITCH : 0)) as [number, number, number];
    return add(position(), vec(...by));
  };
  const line = (pitches: number): Field => anyLine(off(pitches), o);
  const hub = (pitches: number): Field => mul(line(pitches), hubHere(off(pitches)));
  const [below, above] = [hub(-0.5), hub(0.5)];
  const one = mul(below, above);
  const two = add(mul(below, mul(sub(1, line(0.5)), hub(1.5))), mul(above, mul(sub(1, line(-0.5)), hub(-1.5))));
  return mul(o.branches * (2 - o.branches), add(one, two));
}

/** The chance of a bar: more near the lane, where the camera sees them swing, and few in the fog. */
const bars = (o: TrussOptions): Field => mul(o.swings, add(0.4, mul(2, min(1, max(0, mul(add(inLane(), 14), 0.12))))));

const ruleNumber = (v: Field | number): RuleNumber => (typeof v === "number" ? v : fieldToJson(v));
const QUARTERS = [0, 90, 180, 270];

/** A joint, then a section, then a joint. The corners' share is tiny in a trunk: they are there for when the way ahead is shut. */
const run = (o: { corners: number; hub: number | Field; pass?: string; depth: number }): RigRule[] => {
  const pass = o.pass === undefined ? {} : { pass: o.pass };
  return [
    {
      name: "joint",
      from: { tag: "end", ...pass },
      place: [
        { piece: "joiner", socket: "a", weight: ruleNumber(sub(1, laneAhead())) },
        { piece: "hub", socket: "a", weight: ruleNumber(o.hub) },
        { piece: "cornerLeft", socket: "a", turns: QUARTERS, weight: o.corners },
        { piece: "cornerRight", socket: "a", turns: QUARTERS, weight: o.corners },
      ],
      maxDepth: o.depth,
    },
    { name: "section", from: { tag: "joint", ...pass }, place: [{ piece: "section", socket: "a" }] },
  ];
};

export function buildBlockGraph(o: TrussOptions): Graph {
  const g = new Graph(o.seed);
  const crossing = (axis: 0 | 1 | 2): RigPortRule => ({
    name: `along ${"xyz"[axis]}`,
    faces: "xyz"[axis] as "x" | "y" | "z",
    at: { cells: PITCH },
    chance: o.scatter ? o.ports * 0.15 : fieldToJson(line(position(), axis, o)),
    place: [{ piece: "half", socket: "border" }],
  });
  const tying = (axis: 0 | 1 | 2): RigPortRule => ({
    name: `branch along ${"xyz"[axis]}`,
    faces: "xyz"[axis] as "x" | "y" | "z",
    at: { cells: PITCH },
    chance: fieldToJson(crosses(axis, o)),
    place: [{ piece: "tie", socket: "border" }],
  });
  const crossings = AXES.map(crossing);
  if (!o.scatter && o.branches > 0) crossings.push(...AXES.map(tying));
  const ports = g.add(rigPorts, { kit: KIT.name, rules: crossings, must: [clear] }, "ports");

  const trunks = g.add(
    rigGrow,
    { kit: KIT.name, rules: run({ corners: 0.0005, hub: mul(sub(1, laneAhead()), mul(hubHere(position()), 1000)), depth: 60 }), must: [clear], pass: "trunks" },
    "trunks",
  );
  const branches = g.add(
    rigGrow,
    {
      kit: KIT.name,
      rules: [
        { name: "branch", from: { tag: "spur", pass: "trunks" }, chance: ruleNumber(reaches(o)), place: [{ piece: "section", socket: "a" }] },
        // Where a hub already stands there is no room for this, and `meet` joins the two.
        { name: "tie", from: { tag: "tie" }, place: [{ piece: "joiner", socket: "a" }] },
        ...run({ corners: 0.02, hub: 0.05, pass: "branches", depth: 80 }),
      ],
      must: [clear],
      pass: "branches",
    },
    "branches",
  );
  // Where the open end of one run stands at the open joint of another, they are joined already: say so.
  const meet = g.add(rigLink, { kit: KIT.name, rules: [{ name: "meet", kind: "closure", from: { tag: ["end", "tie"] }, to: { tag: ["joint", "spur"] } }] }, "meet");

  // A bracket, a pole and a bar, or none of the three: each rule takes back
  // the ones before it when it cannot place its own.
  const swings = g.add(
    rigGrow,
    {
      kit: KIT.name,
      rules: [
        {
          name: "bracket",
          from: { piece: "section", tag: "side" },
          at: { random: 1 },
          chance: ruleNumber(bars(o)),
          place: [{ piece: "bracket", socket: "hang" }],
          // A section lies any way up, so all four sides are asked and the one that faces down answers.
          must: [{ rule: "upright", axis: [-1, 0, 0] }],
        },
        { name: "pole", from: { tag: "pin" }, place: [{ piece: "pole", socket: "top" }], retreat: 1 },
        { name: "bar", from: { tag: "turn" }, place: [{ piece: "bar", socket: "mount" }], retreat: 2 },
      ],
      must: [clear],
      pass: "swings",
    },
    "swings",
  );

  const lampsHere = perlinNoise({ seed: hashCombine(o.seed, 7), frequency: 0.045 });
  const lamps = g.add(
    rigAttach,
    {
      kit: KIT.name,
      rules: [
        {
          // A bar is there to carry lamps, whatever the trusses round it do.
          name: "lamp on a bar",
          from: { piece: "bar", tag: "side" },
          at: { every: 0.6 },
          place: [{ piece: "head", socket: "mount" }],
          must: [{ rule: "upright", axis: [-1, 0, 0] }],
        },
        {
          name: "lamp",
          from: { piece: "section", tag: "side" },
          at: { every: 0.85 },
          chance: fieldToJson(step(0.5 - o.lamps, lampsHere)),
          place: [{ piece: "head", socket: "mount" }],
          must: [{ rule: "upright", axis: [-1, 0, 0] }],
        },
      ],
      must: [clear],
      pass: "lamps",
    },
    "lamps",
  );
  const cables = g.add(
    rigLink,
    {
      kit: KIT.name,
      rules: [
        {
          // To a bar that swings, from something that does not swing with it. The slack is
          // what the bar takes up as it goes: a cable too short for that is refused.
          name: "feed",
          from: { piece: "bar", tag: "side" },
          at: { every: 0.6 },
          to: { piece: "section", tag: "side" },
          distance: [1.2, 6],
          slack: [0.2, 0.5],
          radius: 0.02,
          sameBody: false,
          perPiece: 1,
          pick: "random",
          chance: Math.min(1, o.cables * 4),
        },
        {
          name: "slung",
          from: { piece: "section", tag: "side" },
          at: { every: 0.6 },
          distance: [2, 7.5],
          facing: 80,
          slope: [0, 50],
          slack: [0.03, 0.18],
          radius: 0.02,
          sameRun: false,
          perPiece: 2,
          pick: "random",
          chance: o.cables,
        },
      ],
      must: [clear],
    },
    "cables",
  );

  let last: typeof trunks = ports as unknown as typeof trunks;
  for (const next of [trunks, branches, meet, swings, lamps, cables]) {
    g.connect(last, "rig", next, "rig");
    g.connect(last, "bodies", next, "bodies");
    // The block itself is on this wire: a pass left off it could build across the border.
    g.connect(last, "volumes", next, "volumes");
    last = next as unknown as typeof trunks;
  }
  g.output(last, "rig", OUTPUTS.rig);
  g.output(last, "bodies", OUTPUTS.bodies);
  return g;
}

/** One level of cubes. What differs from cell to cell is the block's box and the graph's seed; the ports' seed is the level's. */
export function blockLevel(graph: Graph, generationRadius: number, retainRadius: number): LevelDef {
  return {
    name: "blocks",
    cellSize: BLOCK,
    cellMode: "xyz",
    generationRadius,
    retainRadius,
    graph,
    bindPatches: (ctx) => {
      if (ctx.cellMode !== "xyz") throw new Error("trusses: expected an xyz cell");
      return {
        patches: [
          { node: "ports", param: "boundsMin", value: [...ctx.min] },
          { node: "ports", param: "boundsMax", value: [...ctx.max] },
          { node: "ports", param: "seed", value: ctx.levelSeed },
        ],
        seed: hashCombine(ctx.seed, 1),
      };
    },
  };
}
