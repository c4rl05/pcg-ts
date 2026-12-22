#!/usr/bin/env node
/**
 * How long the rig solver takes, against the speeds it was designed to.
 *
 *   npm run build && npm run bench:rig
 *
 * Reads `dist/`, one thread. Every figure is the median of the rounds after
 * a warm-up, with the cases interleaved, so a slow moment on the machine
 * falls on all of them. Prints a table and exits 1 when a target is missed
 * by more than half, which a busy machine alone does not explain.
 */
import { createPointCloud, makeGeometryItem } from "../dist/index.js";
import { rigAttach, rigGrow, rigLink } from "../dist/rig/index.js";

const UP = [0, 1, 0];
const HALF = 0.1816;
const socket = (id, kind, tag, at, out, up, more = {}) => ({ id, kind, tag, frame: { at, out, up }, ...more });
const ends = (tag, h) => [socket("a", "point", tag, [-h, 0, 0], [-1, 0, 0], UP), socket("b", "point", tag, [h, 0, 0], [1, 0, 0], UP)];
const side = (id, y, z, up) => socket(id, "rail", "side", [-0.9, y * HALF, z * HALF], [0, y, z], up, { length: 1.8, spacing: 0.5 });
const beam = (length) => [{ center: [0, 0, 0], size: [length, 2 * HALF, 2 * HALF] }];

const KIT = {
  name: "bench-truss",
  pieces: [
    {
      id: "section",
      tags: ["truss"],
      solid: beam(2),
      sockets: [...ends("end", 1), side("under", -1, 0, [0, 0, 1]), side("front", 0, 1, UP), side("back", 0, -1, [0, -1, 0]), side("over", 1, 0, [0, 0, -1])],
    },
    { id: "joiner", tags: ["truss"], solid: beam(0.7), sockets: ends("joint", 0.35) },
    {
      id: "corner",
      tags: ["truss"],
      solid: [
        { center: [-0.0842, 0, 0], size: [0.5316, 2 * HALF, 2 * HALF] },
        { center: [0, 0, 0.2658], size: [2 * HALF, 2 * HALF, 0.1684] },
      ],
      sockets: [socket("a", "point", "joint", [-0.35, 0, 0], [-1, 0, 0], UP), socket("b", "point", "joint", [0, 0, 0.35], [0, 0, 1], UP)],
    },
    {
      id: "clamp",
      tags: ["truss"],
      solid: [{ center: [0.175, 0, 0], size: [0.35, 2 * HALF, 2 * HALF] }],
      sockets: [socket("base", "point", "base", [0, 0, 0], [-1, 0, 0], UP), socket("b", "point", "joint", [0.35, 0, 0], [1, 0, 0], UP)],
    },
    { id: "cap", tags: [], solid: [{ center: [0.02, 0, 0], size: [0.04, 2 * HALF, 2 * HALF] }], sockets: [socket("a", "point", "cap", [0, 0, 0], [-1, 0, 0], UP)] },
    {
      id: "head",
      tags: ["light"],
      solid: [
        { center: [0.0569, 0, 0], size: [0.1137, 0.3016, 0.3286] },
        { center: [0.3358, 0, 0], size: [0.4442, 0.2296, 0.394] },
      ],
      clearance: [{ center: [0.375, 0, 0], size: [0.5, 0.52, 0.52] }],
      sockets: [socket("mount", "point", "mount", [0, 0, 0], [-1, 0, 0], UP)],
    },
  ],
};

const grow = (pass, maxDepth) => [
  {
    from: { tag: "end", ...(pass && { pass }) },
    place: [
      { piece: "joiner", socket: "a", weight: 5 },
      { piece: "corner", socket: "a", turns: [0, 90, 180, 270], weight: 3 },
    ],
    else: { piece: "cap", socket: "a" },
    maxDepth,
    retreat: 2,
  },
  { from: { tag: "joint", ...(pass && { pass }) }, place: [{ piece: "section", socket: "a" }], maxDepth: maxDepth + 1, retreat: 1 },
];
const BRANCHES = [{ from: { tag: "side", pass: "trunk" }, at: { random: 1 }, chance: 0.25, place: [{ piece: "clamp", socket: "base" }] }, ...grow("branch", 60)];
const HEADS = [{ from: { tag: "side" }, at: { every: 0.6 }, place: [{ piece: "head", socket: "mount" }], must: [{ rule: "upright", axis: [-1, 0, 0] }] }];

const NONE = new Set();
function run(def, params, inputs) {
  const full = { ...def.defaultParams, kit: KIT, ...params };
  return def.execute({ inputs, params: full, seed: 7, checkCancelled() {}, readOutputs: NONE });
}

function roots(count, gap, piece) {
  const geo = createPointCloud(count);
  geo.attrs.point.add("pieceType", "string", 1, piece);
  const P = geo.attrs.point.require("P").writable();
  const wide = Math.ceil(Math.sqrt(count));
  for (let i = 0; i < count; i++) P.set([(i % wide) * gap, 0, Math.floor(i / wide) * gap], i * 3);
  return { rig: [makeGeometryItem(geo)] };
}

const pieces = (out) => out.rig[0].geo.pointCount;

/** Trusses, branches off them, and a head wherever one can hang. */
const rig = (starts, truss, depth) => pieces(whole(starts, truss, depth));

/** One open socket at a time: the shape that gets least from evaluating fields once a wave. */
function line(weight) {
  const rules = [
    { from: { tag: ["end", "joint"] }, place: [{ piece: "section", socket: "a", weight }, { piece: "joiner", socket: "a" }] },
  ];
  return pieces(run(rigGrow, { rules, limits: [{ max: 1000 }] }, roots(1, 1, "clamp")));
}

/** A cable from every other place on the sides, over a rig grown beforehand: the linking pass alone. */
const CABLES = [{ from: { socket: ["front", "back"] }, at: { every: 0.6 }, distance: [1.5, 7], slack: [0.03, 0.2], sameRun: false, chance: 0.35, perPiece: 2, pick: "random" }];
function whole(starts, truss, depth) {
  const trunk = run(rigGrow, { rules: grow(undefined, depth), pass: "trunk" }, starts);
  return run(rigAttach, { rules: HEADS }, run(rigGrow, { rules: BRANCHES, pass: "branch", limits: [{ tag: "truss", max: truss }] }, trunk));
}
const links = (rig) => run(rigLink, { rules: CABLES }, rig).rig[0].geo.primitiveCount;

const NOISE = { fn: "add", args: [1, { fn: "mul", args: [0.8, { fn: "perlinNoise", opts: { frequency: 0.1 } }] }] };
const starts5k = roots(12, 8, "section");
const startsBlock = roots(1, 8, "section");
const linked5k = whole(starts5k, 2260, 40);
const linkedBlock = whole(startsBlock, 90, 12);
const CASES = [
  { name: "finite rig, three passes", target: 30, run: () => rig(starts5k, 2260, 40) },
  { name: "one block, three passes", target: 2, run: () => rig(startsBlock, 90, 12) },
  { name: "one long line, plain weights", run: () => line(1) },
  { name: "one long line, a noise weight", run: () => line(NOISE) },
  { name: "cables over the finite rig", run: () => links(linked5k) },
  { name: "cables over the block", run: () => links(linkedBlock) },
];

const WARM = 10;
const ROUNDS = 60;
for (const c of CASES) c.ms = [];
for (let i = 0; i < WARM + ROUNDS; i++) {
  for (const c of CASES) {
    const start = performance.now();
    c.pieces = c.run();
    if (i >= WARM) c.ms.push(performance.now() - start);
  }
}

let missed = false;
console.log(`${"case".padEnd(32)}${"made".padStart(8)}${"median ms".padStart(11)}${"slowest".padStart(9)}${"us each".padStart(10)}${"target".padStart(8)}`);
for (const c of CASES) {
  c.ms.sort((a, b) => a - b);
  const median = c.ms[c.ms.length >> 1];
  if (c.target !== undefined && median > c.target * 1.5) missed = true;
  const cells = [String(c.pieces).padStart(8), median.toFixed(2).padStart(11), c.ms.at(-1).toFixed(1).padStart(9), ((median * 1000) / c.pieces).toFixed(1).padStart(10)];
  console.log(c.name.padEnd(32) + cells.join("") + String(c.target ?? "").padStart(8));
}
if (missed) {
  console.error("bench:rig: a case took more than 1.5 times its target");
  process.exit(1);
}
