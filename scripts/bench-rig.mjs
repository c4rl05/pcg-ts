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
import { BoxGeometry, MeshBasicMaterial } from "three";
import { createPointCloud, makeGeometryItem } from "../dist/index.js";
import { PooledInstances } from "../dist/three/index.js";
import { RigMotion, registerKit, rigAttach, rigGrow, rigLink, rigPorts } from "../dist/rig/index.js";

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

const HINGE = { type: "hinge", axis: [1, 0, 0], min: -12, max: 12, keepOut: 0.35 };
/** What hangs and swings, with +X down. A kit of its own, so the cases without it solve the kit they always did. */
const SWING_KIT = {
  name: "bench-swing",
  pieces: [
    {
      id: "hanger",
      tags: ["hanger"],
      solid: [{ center: [0.06, 0, 0], size: [0.12, 0.1, 0.1] }],
      sockets: [socket("mount", "point", "mount", [0, 0, 0], [-1, 0, 0], UP), socket("hook", "point", "hook", [0.12, 0, 0], [1, 0, 0], UP, { joint: HINGE })],
    },
    { id: "drop", tags: ["drop"], solid: [{ center: [0.6, 0, 0], size: [1.2, 0.1, 0.1] }], sockets: [socket("a", "point", "top", [0, 0, 0], [-1, 0, 0], UP), socket("b", "point", "foot", [1.2, 0, 0], [1, 0, 0], UP)] },
    // Hangs in the foot of a drop by a joint of its own: a body on a body.
    {
      id: "swivel",
      tags: ["swivel"],
      solid: [{ center: [0.1, 0, 0], size: [0.2, 0.08, 0.08] }],
      sockets: [socket("a", "point", "top", [0, 0, 0], [-1, 0, 0], UP, { joint: { ...HINGE, axis: [0, 0, 1], min: -20, max: 20 } }), socket("b", "point", "tail", [0.2, 0, 0], [1, 0, 0], UP)],
    },
    {
      id: "bar",
      tags: ["bar"],
      solid: [{ center: [0.05, 0, 0], size: [0.1, 0.1, 1.6] }],
      sockets: [
        socket("top", "point", "top", [0, 0, 0], [-1, 0, 0], UP),
        socket("under", "rail", "rail", [0.1, 0, -0.7], [1, 0, 0], [0, -1, 0], { length: 1.4, spacing: 0.5 }),
        socket("tip", "point", "tip", [0.05, 0, 0.8], [0, 0, 1], UP),
        socket("tail", "point", "tip", [0.05, 0, -0.8], [0, 0, -1], UP),
      ],
    },
    KIT.pieces.find((p) => p.id === "head"),
  ],
};

const FACES = [
  ["px", [1, 0, 0], UP], ["nx", [-1, 0, 0], UP], ["pz", [0, 0, 1], UP], ["nz", [0, 0, -1], UP], ["py", UP, [0, 0, 1]], ["ny", [0, -1, 0], [0, 0, 1]],
];
/** A block with a face socket on each side, cornered at its lower left seen from outside. */
function block(id, size) {
  const along = (a) => Math.abs(a[0] * size[0] + a[1] * size[1] + a[2] * size[2]);
  const sockets = FACES.map(([name, out, up]) => {
    const x = [up[1] * out[2] - up[2] * out[1], up[2] * out[0] - up[0] * out[2], up[0] * out[1] - up[1] * out[0]];
    return socket(name, "face", "face", [0, 1, 2].map((k) => ((out[k] - up[k] - x[k]) * size[k]) / 2), out, up, { size: [along(x), along(up)] });
  });
  return { id, tags: ["block"], solid: [{ center: [0, 0, 0], size }], sockets };
}
/** A panel some half-metre cells across, joined at the middle of its lower left one. `at` moves it off that, `more` goes on its socket. */
const panel = (id, nx, ny, more) => ({
  id,
  tags: ["panel"],
  solid: [{ center: [(nx - 1) / 4, (ny - 1) / 4, 0.03], size: [nx / 2, ny / 2, 0.04] }],
  sockets: [socket("back", "point", "back", [0, 0, 0], [0, 0, -1], UP, more)],
});
const CLAD_KIT = {
  name: "bench-clad",
  pieces: [
    block("block", [6, 4, 6]),
    block("slab", [60, 30, 1]),
    panel("one", 1, 1),
    panel("two", 2, 1),
    panel("four", 2, 2),
    // Hinged a hand off its upper edge, and swinging out from the wall.
    {
      id: "hatch",
      tags: ["panel"],
      solid: [{ center: [0, -0.24, 0.03], size: [0.46, 0.46, 0.04] }],
      sockets: [socket("back", "point", "back", [0, 0, 0], [0, 0, -1], UP, { joint: { type: "hinge", axis: [1, 0, 0], min: 0, max: 60, keepOut: 0.05 } })],
    },
  ],
};
const TURNS = [0, 90, 180, 270];
const COVER = (from) => [
  {
    from,
    at: { cells: 0.5 },
    place: [{ piece: "one", socket: "back" }, { piece: "two", socket: "back", turns: TURNS, weight: 3 }, { piece: "four", socket: "back", turns: TURNS, weight: 3 }],
    must: [{ rule: "overhang" }],
  },
];
const HATCHES = [{ from: { socket: ["px", "nx", "pz", "nz"] }, at: { every: 0.5 }, place: [{ piece: "hatch", socket: "back" }], must: [{ rule: "overhang" }] }];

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

/** Hangers under the trusses, a drop that swings on each, and a bar across its foot, some on a swivel. */
const HANG = [
  { from: { tag: "side", pieceTag: "truss" }, at: { every: 0.9 }, chance: 0.3, place: [{ piece: "hanger", socket: "mount" }], must: [{ rule: "upright", axis: [-1, 0, 0] }] },
  { from: { tag: "hook" }, place: [{ piece: "drop", socket: "a", turns: [0, 90] }] },
  { from: { tag: "foot" }, place: [{ piece: "bar", socket: "top", turns: [0, 90], weight: 2 }, { piece: "swivel", socket: "a", turns: [0, 90] }] },
  { from: { tag: "tail" }, place: [{ piece: "bar", socket: "top", turns: [0, 90] }] },
];
const LAMPS = [{ from: { tag: "rail" }, at: { every: 0.6 }, place: [{ piece: "head", socket: "mount" }] }];
/** 500 bodies, of which 100 hang from another. A limit each, as the drops come first and would take all of one. */
const MOVERS = [{ tag: "drop", max: 400 }, { tag: "swivel", max: 100 }];

// As a graph hands them over: frozen, one object however often it cooks.
const frozen = (v) => (v !== null && typeof v === "object" ? Object.freeze(Object.values(v).forEach(frozen) ?? v) : v);
for (const kit of [KIT, SWING_KIT, CLAD_KIT]) frozen(kit);

// The passes that swing cite a kit of their own, and read this one off the pieces.
registerKit(KIT);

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
function trusses(starts, truss, depth) {
  const trunk = run(rigGrow, { rules: grow(undefined, depth), pass: "trunk" }, starts);
  return run(rigGrow, { rules: BRANCHES, pass: "branch", limits: [{ tag: "truss", max: truss }] }, trunk);
}
const whole = (starts, truss, depth) => run(rigAttach, { rules: HEADS }, trusses(starts, truss, depth));
/** The same three passes in one block of an endless rig, begun at its ports and kept inside it. */
const PORTS = [{ faces: ["x", "z"], at: { cells: 2 }, max: [1, 2], place: [{ piece: "section", socket: "a" }] }];
let blockAt = 0;
function ported() {
  // Never the same block twice, as a world would not ask for one.
  const x = (blockAt = (blockAt + 1) % 50) * 24;
  return whole(run(rigPorts, { rules: PORTS, boundsMin: [x, 0, 0], boundsMax: [x + 24, 24, 24] }, {}), 60, 12);
}
const links = (rig) => run(rigLink, { rules: CABLES }, rig).rig[0].geo.primitiveCount;

/** Moving assemblies hung under a rig that stands: every drop and every swivel begins a body. */
const hang = (rig) => run(rigGrow, { kit: SWING_KIT, rules: HANG, pass: "hang", limits: MOVERS }, rig);
const swing = (rig) => run(rigAttach, { kit: SWING_KIT, rules: LAMPS, pass: "lamps" }, hang(rig));
/** From what swings to what stands, slack enough for most to reach whichever way it swings. */
const tie = (rig, tag, more) =>
  run(rigLink, { kit: SWING_KIT, rules: [{ from: { tag }, to: { socket: ["front", "back"] }, toAt: { every: 0.6 }, distance: [0.6, 5], slack: [0.25, 0.6], perPiece: 2, ...more }] }, rig);

/** Panels over every face of what stands: the count is of the panels alone. */
const clad = (rules, starts) => {
  const out = run(rigAttach, { kit: CLAD_KIT, rules }, starts);
  return pieces(out) - pieces(starts);
};

/** A host's frame: every joint set, every matrix and cable worked out. The time runs on, so no two are alike. */
let clock = 0;
function frame(motion) {
  clock += 1 / 60;
  for (let i = 1; i < motion.count; i++) motion.set(i, motion.max[i] * Math.sin(clock + i));
  motion.update();
  return motion.count - 1;
}

const NOISE = { fn: "add", args: [1, { fn: "mul", args: [0.8, { fn: "perlinNoise", opts: { frequency: 0.1 } }] }] };
const starts5k = roots(12, 8, "section");
const startsBlock = roots(1, 8, "section");
const linked5k = whole(starts5k, 2260, 40);
const linkedBlock = whole(startsBlock, 90, 12);
const bare5k = trusses(starts5k, 2260, 40);
const swung5k = swing(bare5k);
const tied = tie(hang(bare5k), ["tip", "rail"], { max: 500 });
const motion = new RigMotion(tied.bodies[0].geo, tied.rig[0].geo);
if (motion.count !== 501 || motion.links.count !== 500) throw new Error(`bench:rig: the frame must be of 500 bodies and 500 cables, and has ${motion.count - 1} and ${motion.links.count}`);
/** Every piece of `geo` drawn by one mesh a type: what a host does as a block lands, and each frame that it moves. */
const poolsOver = (geo) => {
  const pools = new PooledInstances();
  for (const id of new Set(geo.attrs.point.require("pieceType").stringTable)) if (id !== "") pools.mesh(id, new BoxGeometry(), new MeshBasicMaterial());
  pools.links("cable", new BoxGeometry(), new MeshBasicMaterial());
  return pools;
};
const blockGeo = ported().rig[0].geo;
const blockPools = poolsOver(blockGeo);
const landed = () => {
  const cell = blockPools.add(blockGeo);
  blockPools.update();
  blockPools.remove(cell);
  return cell.instances;
};
const movingPools = poolsOver(tied.rig[0].geo);
const movingCell = movingPools.add(tied.rig[0].geo, { motion });
const posed = () => {
  frame(motion);
  movingPools.pose(movingCell);
  movingPools.update();
  return 500;
};
const CASES = [
  { name: "finite rig, three passes", target: 30, run: () => rig(starts5k, 2260, 40) },
  { name: "one block, three passes", target: 2, times: 10, run: () => rig(startsBlock, 90, 12) },
  { name: "a block of an endless rig", target: 2, times: 10, run: () => pieces(ported()) },
  { name: "one long line, plain weights", run: () => line(1) },
  { name: "one long line, a noise weight", run: () => line(NOISE) },
  { name: "cables over the finite rig", run: () => links(linked5k) },
  { name: "cables over the block", run: () => links(linkedBlock) },
  { name: "panels over 12 blocks", run: () => clad(COVER({ tag: "face" }), roots(12, 8, "block")) },
  { name: "panels over one wall", run: () => clad(COVER({ socket: "pz" }), roots(1, 8, "slab")) },
];
/** Timed after the others and not among them: what they leave to collect would be charged to the smallest case above. */
const MOVING = [
  { name: "500 bodies hung under the rig", run: () => pieces(swing(bare5k)) - pieces(bare5k) },
  { name: "hatches over a block", run: () => clad(HATCHES, roots(1, 8, "block")) },
  { name: "cables to what swings", run: () => tie(swung5k, "tip").rig[0].geo.primitiveCount },
  { name: "a frame: 500 bodies, 500 cables", target: 0.5, run: () => frame(motion) },
  { name: "the same, into the pools", target: 0.5, run: posed },
  { name: "a block into the pools and out", times: 10, run: landed },
];

const WARM = 10;
const ROUNDS = 40;
for (const group of [CASES, MOVING]) {
  for (const c of group) c.ms = [];
  for (let i = 0; i < WARM + ROUNDS; i++) {
    for (const c of group) {
      // The shortest are run several times a round, or ten rounds would not warm them up.
      for (let n = c.times ?? 1; n > 0; n--) {
        const start = performance.now();
        c.pieces = c.run();
        if (i >= WARM) c.ms.push(performance.now() - start);
      }
    }
  }
}

let missed = false;
console.log(`${"case".padEnd(32)}${"made".padStart(8)}${"median ms".padStart(11)}${"slowest".padStart(9)}${"us each".padStart(10)}${"target".padStart(8)}`);
for (const c of [...CASES, ...MOVING]) {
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
