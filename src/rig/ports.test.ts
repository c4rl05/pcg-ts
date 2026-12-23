/**
 * Blocks solved alone fit together. Every claim is about TWO blocks or more,
 * each cooked without the others, and is worked out again from the columns
 * they put out by brute force (see `rig.testsupport.ts`).
 */
import { describe, expect, it } from "vitest";
import type { Geometry } from "../data/index.js";
import { fieldToJson } from "../fields/fieldJson.js";
import { add as addFields, component, mul, position, randomField, sub } from "../fields/index.js";
import { perlinNoise } from "../noise/index.js";
import type { Kit, Vec3 } from "./kit.js";
import type { RigPortRule } from "./ports.js";
import type { RigRule } from "./rules.js";
import {
  PIPES,
  type Link,
  type Piece,
  type PortParams,
  type PortResult,
  type WorldBox,
  add,
  attach,
  boxesOf,
  columnsOf,
  conflicts,
  dot,
  grow,
  kitSocket,
  link,
  norm,
  path,
  ports,
  readLinks,
  readPieces,
  reorder,
  rng,
  roots,
  samplesOf,
  socketOf,
  worldSocket,
} from "./rig.testsupport.js";
import { type Body, moved, posesOf, randomKit, randomLinkRules, randomRules, readBodyRows, sampleJoints } from "./swing.testsupport.js";

type Cell = readonly [number, number, number];

/** Blocks `n` a side about a corner of the grid, by cell. */
const cube = (n: number, from: Cell = [0, 0, 0]): Cell[] =>
  Array.from({ length: n ** 3 }, (_, i) => [from[0] + (i % n), from[1] + (Math.floor(i / n) % n), from[2] + Math.floor(i / n / n)]);
const bounds = (c: Cell, size: Vec3): { boundsMin: Vec3; boundsMax: Vec3 } => ({
  boundsMin: [c[0] * size[0], c[1] * size[1], c[2] * size[2]],
  boundsMax: [(c[0] + 1) * size[0], (c[1] + 1) * size[1], (c[2] + 1) * size[2]],
});

interface PortRow {
  readonly id: string;
  readonly at: Vec3;
  readonly axis: number;
  readonly side: number;
  readonly pieceId: string;
  readonly rule: string;
}
function readPorts(geo: Geometry): PortRow[] {
  const pts = geo.attrs.point;
  const n = (name: string): ArrayLike<number> => pts.require(name).data;
  return Array.from({ length: geo.pointCount }, (_, i) => ({
    id: `${n("portId")[i * 2]},${n("portId")[i * 2 + 1]}`,
    at: [n("P")[i * 3], n("P")[i * 3 + 1], n("P")[i * 3 + 2]],
    axis: n("axis")[i],
    side: n("side")[i],
    pieceId: `${n("pieceId")[i * 2]},${n("pieceId")[i * 2 + 1]}`,
    rule: pts.require("rule").getString(i),
  }));
}

const cornersOf = (b: WorldBox): Vec3[] =>
  Array.from({ length: 8 }, (_, q) => b.axes.reduce<Vec3>((p, a, k) => add(p, a, (((q >> k) & 1) === 0 ? -1 : 1) * b.half[k]), b.c));
/** How far a point is past a block's border: 0 or less inside. */
const past = (p: Vec3, c: Cell, size: Vec3): number => Math.max(...p.map((v, a) => Math.max(c[a] * size[a] - v, v - (c[a] + 1) * size[a])));

/** Check that both sides of every border between the blocks have the same ports, and that their pieces meet there. Returns how many there were. */
function agree(blocks: readonly { cell: Cell; size: Vec3; ports: Geometry; pieces: readonly Piece[] }[]): number {
  let met = 0;
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;
  for (const a of blocks) {
    for (const b of blocks) {
      const axis = [0, 1, 2].find((k) => [0, 1, 2].every((q) => b.cell[q] - a.cell[q] === (q === k ? 1 : 0)));
      if (axis === undefined) continue;
      const border = b.cell[axis] * a.size[axis];
      const at = (rows: PortRow[], side: number): PortRow[] => rows.filter((p) => p.axis === axis && p.side === side).sort((x, y) => (x.id < y.id ? -1 : 1));
      const [mine, theirs] = [at(readPorts(a.ports), 1), at(readPorts(b.ports), -1)];
      expect(mine.map((p) => [p.id, p.at, p.rule])).toEqual(theirs.map((p) => [p.id, p.at, p.rule]));
      mine.forEach((p, i) => {
        met++;
        expect(near(p.at[axis], Math.fround(border))).toBe(true);
        const [one, two] = [a.pieces.find((x) => x.id === p.pieceId)!, b.pieces.find((x) => x.id === theirs[i].pieceId)!];
        expect(one.type.id).toBe(two.type.id);
        const [s, t] = [one, two].map((x) => worldSocket(x.pose, socketOf(x.type, x.ownSocket)));
        const far = 1e-6 * Math.max(1, ...p.at.map(Math.abs));
        expect(norm(add(s.at, t.at, -1))).toBeLessThan(4 * far);
        expect(norm(add(s.at, p.at, -1))).toBeLessThan(4 * far);
        expect(dot(s.out, t.out)).toBeLessThan(-1 + 1e-6);
        expect(dot(s.up, t.up)).toBeGreaterThan(1 - 1e-6);
        expect(s.out[axis]).toBeGreaterThan(1 - 1e-6);
      });
    }
  }
  return met;
}

const SIZE: Vec3 = [11, 10, 12];
const TURNS = [0, 90, 180, 270];
const CROSS: RigPortRule[] = [
  { name: "straight", place: [{ piece: "straight", socket: "a", turns: TURNS }, { piece: "tee", socket: "a", turns: [0, 45], weight: 0.6 }], at: { random: 3 }, max: [1, 2], spacing: 1 },
  { name: "bent", faces: ["x", "z"], place: [{ piece: "skew", socket: "b", turns: [0, 30, 200] }], chance: 0.6 },
];
const GROW: RigRule[] = [
  {
    from: { tag: "end" },
    place: [{ piece: "straight", socket: "a", weight: 4 }, { piece: "bend", socket: "a", turns: TURNS, weight: 3 }, { piece: "skew", socket: "a", turns: [0, 40, 215] }],
    else: { piece: "cap", socket: "a" },
    maxDepth: 6,
    retreat: 1,
  },
];
const LAMPS: RigRule[] = [{ from: { tag: "side" }, at: { every: 0.6 }, place: [{ piece: "lamp", socket: "mount" }] }];

async function block(cell: Cell, o: Partial<PortParams> & { size?: Vec3 } = {}): Promise<{ cell: Cell; size: Vec3; first: PortResult; ports: Geometry; rig: Geometry; volumes: Geometry; pieces: Piece[] }> {
  const { size = SIZE, ...rest } = o;
  const first = await ports({ kit: PIPES, rules: CROSS, ...bounds(cell, size), ...rest });
  const grown = await grow({ kit: PIPES, rules: GROW }, first, 7, false);
  const lit = await attach({ kit: PIPES, rules: LAMPS }, grown, 7, false);
  return { cell, size, first, ports: first.ports, rig: lit.rig, volumes: lit.volumes, pieces: readPieces(lit.rig, PIPES) };
}

describe("blocks that never meet while they are solved", () => {
  for (const [name, from, size] of [["at the origin", [-1, -1, -1], SIZE], ["far from it, with sizes f32 cannot hold", [410, -203, 97], [11.3, 10.7, 12.1]]] as const) {
    it(`have the same ports on both sides, and nothing of one is in another: ${name}`, async () => {
      const all = await Promise.all(cube(2, from).map((c) => block(c, { size })));
      expect(agree(all)).toBeGreaterThan(12);
      const tolerance = from[0] > 0 ? 2e-3 : undefined;
      // As one rig, all eight.
      expect(conflicts(all.flatMap((b) => b.pieces), { tolerance })).toEqual([]);
      const ids = all.flatMap((b) => b.pieces.map((p) => p.id));
      expect(new Set(ids).size).toBe(ids.length);
      let out = -Infinity;
      for (const b of all) {
        expect(b.pieces.length).toBeGreaterThan(40);
        for (const p of b.pieces) {
          if (p.pass === "ports") continue;
          for (const { box } of boxesOf(p.id, p.type, p.pose)) for (const c of cornersOf(box)) out = Math.max(out, past(c, b.cell, size));
        }
      }
      expect(out).toBeLessThan(tolerance ?? 1e-5);
    });
  }

  it("the check sees it when the block a pass reads is too big", async () => {
    const all = await Promise.all(
      cube(2).map(async (c) => {
        const first = await ports({ kit: PIPES, rules: CROSS, ...bounds(c, SIZE) });
        const wide = first.volumes.attrs.point;
        for (const [name, by] of [["boundsMin", -3], ["boundsMax", 3]] as const) wide.require(name).setTuple(0, wide.require(name).getTuple(0).map((v) => v + by));
        const { rig } = await grow({ kit: PIPES, rules: GROW }, first, 7, false);
        return readPieces(rig, PIPES);
      }),
    );
    expect(conflicts(all.flat()).length).toBeGreaterThan(0);
  });

  it("the ports are the same whatever else the graph's seed or the node decides, and others with another seed", async () => {
    const a = await block([0, 0, 0]);
    const b = await block([0, 0, 0], { seed: 1 });
    expect(columnsOf(a.ports)).not.toBe(columnsOf(b.ports));
    expect(columnsOf(a.ports)).toBe(columnsOf((await block([0, 0, 0])).ports));
  });

  it("a kit whose pieces reach across the border is kept clear of by the side it reaches into", async () => {
    const { point } = kitSocket;
    // A collar that stands half a metre past the border, and wide clearance past that.
    const kit: Kit = {
      name: "test-collars",
      pieces: [
        ...PIPES.pieces,
        {
          id: "collar",
          tags: ["pipe"],
          solid: [{ center: [0.25, 0, 0], size: [1.5, 0.3, 0.3] }],
          clearance: [{ center: [-0.7, 0.4, 0], size: [0.6, 0.5, 1.2] }],
          sockets: [point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0], { contact: 1 }), point("b", "end", [1, 0, 0], [1, 0, 0], [0, 1, 0])],
        },
      ],
    };
    const rules: RigPortRule[] = [{ place: [{ piece: "collar", socket: "a", turns: [0, 90] }], at: { random: 4 }, max: 2 }];
    const all = await Promise.all(
      cube(2).map(async (cell) => {
        const first = await ports({ kit, rules, ...bounds(cell, SIZE) });
        const { rig } = await grow({ kit, rules: GROW }, first, 3, false);
        return { cell, size: SIZE, ports: first.ports, pieces: readPieces(rig, kit), volumes: first.volumes };
      }),
    );
    expect(agree(all)).toBeGreaterThan(10);
    // A box and a clearance for each port, and the block itself.
    for (const b of all) expect(b.volumes.pointCount).toBe(1 + 2 * b.ports.pointCount);
    // The two collars of one port stand in each other, as the depths of their sockets say they may.
    const collar = (p: Piece): boolean => p.type.id === "collar";
    const pieces = all.flatMap((b) => b.pieces);
    const names = new Map(pieces.map((p) => [p.id, p]));
    expect(conflicts(pieces).filter((c) => !(collar(names.get(c.a)!) && collar(names.get(c.b)!)))).toEqual([]);
  });
});

/** A rig read back with the body of each piece. */
function asMoved(rig: Geometry, bodies: Geometry, kit: Kit): { bodies: Body[]; pieces: Piece[]; links: Link[]; bodyOf: number[] } {
  const rows = readBodyRows(bodies);
  const pieces = readPieces(rig, kit);
  const row = new Map(rows.map((b, i) => [b.id, i]));
  const body = rig.attrs.point.require("body").data;
  return { bodies: rows, pieces, links: readLinks(rig, pieces), bodyOf: pieces.map((_, i) => row.get(`${body[i * 2]},${body[i * 2 + 1]}`)!) };
}

/** Points along a link. A cable whose ends are one above the other hangs straight down from both, which the catenary has no scale for. */
function sagOf(l: Link, from: Vec3, to: Vec3): Vec3[] {
  if (l.kind !== "cable" || Math.hypot(to[0] - from[0], to[2] - from[2]) > 1e-3) return samplesOf({ kind: l.kind, rest: l.rest, from, to }, 0.2);
  return [from, to, [from[0], Math.min(from[1], to[1]) - Math.max(0, l.rest - Math.abs(to[1] - from[1])) / 2, from[2]]];
}

describe("what moves, and what hangs", () => {
  it("random rigs keep inside their block wherever their joints take them, cables too", async () => {
    const r = rng(5);
    let moving = 0;
    let cables = 0;
    let refused = 0;
    let out = -Infinity;
    let hung = -Infinity;
    let sampled = 0;
    for (let n = 0; n < 24; n++) {
      const kit = randomKit(r, { turn: 60 });
      const size: Vec3 = [7, 7, 7];
      const cell: Cell = [n % 3, -1, 2];
      const arms = kit.pieces.filter((p) => p.id.startsWith("arm")).map((p) => ({ piece: p.id, socket: "in", turns: [0, 90, 33] }));
      const first = await ports({ kit, rules: [{ place: arms, at: { random: 3 }, max: 2 }], ...bounds(cell, size), seed: n });
      const grown = await grow({ kit, rules: randomRules(r, kit, { still: 0.3 }) }, first, n, n % 4 === 0);
      const reasons = grown.rejects?.attrs.point.get("reason");
      for (let i = 0; i < (grown.rejects?.pointCount ?? 0); i++) if (reasons?.getString(i) === "block") refused++;
      const tied = await link({ kit, rules: randomLinkRules(r) }, grown, n);
      const m = asMoved(tied.rig, grown.bodies, kit);
      moving += m.bodies.length - 1;
      cables += m.links.length;
      for (let q = 0; q < 12; q++) {
        const poses = posesOf(m.bodies, sampleJoints(m.bodies, r, (["rest", "least", "most", "ends", "any"] as const)[q % 5]));
        m.pieces.forEach((p, i) => {
          if (p.pass === "ports") return;
          for (const { box } of boxesOf(p.id, p.type, p.pose)) for (const c of cornersOf(box)) out = Math.max(out, past(moved(poses, m.bodyOf[i], c), cell, size));
        });
        for (const l of m.links) {
          const [from, to] = [moved(poses, m.bodyOf[l.a.index], l.from), moved(poses, m.bodyOf[l.b.index], l.to)];
          for (const p of sagOf(l, from, to)) {
            hung = Math.max(hung, past(p, cell, size) + l.radius);
            sampled++;
          }
        }
      }
    }
    expect(out).toBeLessThan(1e-4);
    expect(hung).toBeLessThan(1e-3);
    expect(sampled).toBeGreaterThan(cables * 12 * 2);
    expect(moving).toBeGreaterThan(50);
    expect(cables).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(100);
  });
});

describe("a neighbour's piece that reaches into the block", () => {
  // The arm on the post swings 90 degrees either way, and at about -53 through what the hook of the next block puts at x 8 to 10.
  const { point } = kitSocket;
  const X: Vec3 = [1, 0, 0];
  const kit: Kit = {
    name: "test-hooks",
    pieces: [
      { id: "hook", tags: [], solid: [{ center: [0.5, 0, 0], size: [1, 0.2, 0.2] }, { center: [-0.75, 0, 1], size: [2.5, 0.2, 0.2] }], sockets: [point("in", "in", [0, 0, 0], [-1, 0, 0], [0, 1, 0])] },
      { id: "post", tags: [], solid: [{ center: [0, 0, 0], size: [0.2, 0.2, 0.2] }], sockets: [point("pin", "pin", [0.1, 0, 0], X, [0, 1, 0], { joint: { type: "hinge", axis: [0, 1, 0], min: -90, max: 90, keepOut: 0.3 } })] },
      { id: "arm", tags: [], solid: [{ center: [0.85, 0, 0], size: [1.5, 0.1, 0.1] }], sockets: [point("in", "in", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), point("tie", "tie", [1.5, -0.05, 0], [0, -1, 0], X)] },
      { id: "peg", tags: [], solid: [{ center: [0, 0, 0], size: [0.1, 0.1, 0.1] }], sockets: [point("tie", "tie", [0, -0.05, 0], [0, -1, 0], X)] },
    ],
  };
  const begin = (list: { type: string; at: Vec3 }[]): Promise<PortResult> =>
    ports({ kit, rules: [{ faces: "x", at: [[5, 5]], place: [{ piece: "hook", socket: "in" }] }], boundsMin: [0, 0, 0], boundsMax: [10, 10, 10] }, { rig: roots(list) });

  for (const sweep of [true, false]) {
    it(`is kept clear of all the way a piece swings, with \`sweep\` ${sweep}`, async () => {
      const first = await begin([{ type: "post", at: [7.2, 5, 5] }, { type: "post", at: [4, 5, 5] }]);
      expect(first.dropped).toBe(0);
      const { rig } = await grow({ kit, rules: [{ from: { tag: "pin" }, place: [{ piece: "arm", socket: "in" }], sweep }] }, first);
      // Only the post that is out of the hook's reach has one.
      expect(readPieces(rig, kit).filter((p) => p.type.id === "arm").map((p) => p.pose.p[0] < 5)).toEqual([true]);
    });
  }

  it("and all the way a cable is carried, though the rule keeps no other room for that", async () => {
    // High enough for the arm to pass over the hook, with a cable that hangs down to it.
    const tied = async (x: number): Promise<number> => {
      const first = await begin([{ type: "post", at: [x, 5.6, 5] }, { type: "peg", at: [x, 5, 3.5] }]);
      expect(first.dropped).toBe(0);
      const grown = await grow({ kit, rules: [{ from: { tag: "pin" }, place: [{ piece: "arm", socket: "in" }] }] }, first);
      expect(grown.rig.pointCount).toBe(5);
      return (await link({ kit, rules: [{ from: { tag: "tie", piece: "arm" }, to: { piece: "peg" }, distance: [0.5, 5], slack: [1, 1] }] }, grown)).rig.primitiveCount;
    };
    expect(await tied(4)).toBe(1);
    expect(await tied(7.2)).toBe(0);
  });
});

describe("where ports stand", () => {
  const straight = { piece: "straight", socket: "a" };

  it("a grid is one grid through the whole world, and `faces` says which are crossed", async () => {
    const all = await Promise.all(cube(2, [-1, -1, -1]).map((c) => block(c, { size: [12, 12, 12], rules: [{ faces: ["x", "z"], at: { cells: 2 }, max: 3, place: [straight] }] })));
    expect(agree(all)).toBeGreaterThan(20);
    for (const p of all.flatMap((b) => readPorts(b.ports))) {
      expect(p.axis).not.toBe(1);
      for (const k of [0, 1, 2]) expect(Math.abs((((p.at[k] % 2) + 2) % 2) - (k === p.axis ? 0 : 1))).toBeLessThan(1e-6);
    }
  });

  it("`max` draws between its two numbers, `spacing` keeps ports apart, and `chance` leaves some out", async () => {
    const count = async (rule: Partial<RigPortRule>): Promise<{ faces: number[]; gap: number }> => {
      const faces: number[] = [];
      let gap = Infinity;
      for (const c of cube(3)) {
        const rows = readPorts((await ports({ kit: PIPES, rules: [{ place: [straight], ...rule }], ...bounds(c, [16, 16, 16]) })).ports);
        for (let f = 0; f < 6; f++) {
          const here = rows.filter((p) => p.axis === f >> 1 && p.side === ((f & 1) === 0 ? 1 : -1));
          faces.push(here.length);
          here.forEach((p, i) => here.slice(i + 1).forEach((q) => (gap = Math.min(gap, norm(add(p.at, q.at, -1))))));
        }
      }
      return { faces, gap };
    };
    const drawn = await count({ at: { random: 12 }, max: [1, 3] });
    expect(new Set(drawn.faces)).toEqual(new Set([1, 2, 3]));
    const apart = await count({ at: { random: 40 }, spacing: 4 });
    expect(apart.gap).toBeGreaterThanOrEqual(4 - 1e-5);
    expect(Math.min(...apart.faces)).toBeGreaterThan(2);
    const some = (await count({ chance: 0.3 })).faces.reduce((a, b) => a + b, 0);
    expect(some).toBeGreaterThan(27 * 6 * 0.15);
    expect(some).toBeLessThan(27 * 6 * 0.45);
  });

  it("fields are read at the border, and both sides read the same, drawn numbers included", async () => {
    const chance = fieldToJson(addFields(perlinNoise({ frequency: 0.13 }), mul(randomField("c"), 0.9)));
    const weight = fieldToJson(randomField("w"));
    const rules: RigPortRule[] = [{ at: { random: 8 }, chance, place: [{ ...straight, weight }, { piece: "tee", socket: "a", weight: 0.5 }] }];
    const all = await Promise.all(cube(2).map((c) => block(c, { rules })));
    expect(agree(all)).toBeGreaterThan(10);
    // Nothing below y = 10.
    const high = fieldToJson(sub(component(position(), 1), 10));
    const above = await Promise.all(cube(2).map((c) => block(c, { rules: [{ at: { random: 6 }, chance: high, place: [straight] }] })));
    expect(agree(above)).toBeGreaterThan(5);
    for (const p of above.flatMap((b) => readPorts(b.ports))) expect(p.at[1]).toBeGreaterThanOrEqual(10);
  });

  it("a condition holds for the pieces of both sides, so either both have a port or neither", async () => {
    // Metres above a plane that tilts along x, so that the piece on one side may fail where the other passes.
    const slope = sub(component(position(), 1), addFields(4, mul(component(position(), 0), 0.3)));
    const inside = fieldToJson(slope);
    const all = await Promise.all(cube(2).map((c) => block(c, { rules: [{ at: { random: 12 }, place: [straight] }], must: [{ rule: "inside", region: inside }] })));
    expect(agree(all)).toBeGreaterThan(10);
    for (const b of all) {
      for (const p of b.pieces.filter((x) => x.pass === "ports")) for (const { box } of boxesOf(p.id, p.type, p.pose)) for (const c of cornersOf(box)) expect(c[1] - 4 - 0.3 * c[0]).toBeGreaterThan(-1e-4);
    }
    // A path along the borders' own line: nothing within a metre and a half of it, on either side.
    const avoid = path([11, 5, -50], [11, 5, 50]);
    const clear = await Promise.all(
      [[0, 0, 0], [1, 0, 0]].map(async (c) => {
        const first = await ports({ kit: PIPES, rules: [{ faces: "x", at: { random: 60 }, place: [straight] }], must: [{ rule: "clearOfPath", radius: 1.5 }], ...bounds(c as unknown as Cell, SIZE) }, { avoid });
        return { cell: c as unknown as Cell, size: SIZE, ports: first.ports, pieces: readPieces(first.rig, PIPES) };
      }),
    );
    expect(agree(clear)).toBeGreaterThan(5);
    for (const p of readPorts(clear[0].ports)) if (p.side === 1) expect(Math.abs(p.at[1] - 5)).toBeGreaterThanOrEqual(1.7 - 1e-5);
    // On the faces across x and z the turn picks which way is up; one of the two turns is.
    const up = await block([0, 0, 0], { rules: [{ faces: ["x", "z"], at: { random: 4 }, place: [{ ...straight, turns: [90, 0] }] }], must: [{ rule: "upright" }] });
    const stubs = up.pieces.filter((p) => p.pass === "ports");
    expect(stubs.length).toBeGreaterThan(4);
    for (const p of stubs) expect(p.pose.y[1]).toBeGreaterThan(0.99);
  });

  it("two rules that name one place make one port there", async () => {
    const twice: RigPortRule = { at: { count: 1 }, place: [{ piece: "none", socket: "a" }] };
    const kit: Kit = { name: "test-none", pieces: [{ id: "none", tags: [], solid: [], sockets: [kitSocket.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0])] }] };
    expect((await ports({ kit, rules: [twice, twice], ...bounds([0, 0, 0], SIZE) })).ports.pointCount).toBe(6);
  });
});

describe("pieces placed by hand in a block", () => {
  const one: RigPortRule[] = [{ faces: "x", at: [[5, 5]], place: [{ piece: "straight", socket: "a" }] }];
  const at = (...list: Vec3[]): Geometry => roots(list.map((p) => ({ type: "straight", at: p })));

  it("stay when they stand in it and clear of the ports, and are left out and counted when not", async () => {
    // The port on the low side fills x 0 to 2 at y 5, z 7.
    const out = await ports({ kit: PIPES, rules: one, ...bounds([0, 0, 0], SIZE) }, { rig: at([4, 5, 5], [10, 2, 2], [1, 5, 7.1], [1, 9.9, 3], [9, 1, 1]) });
    expect(out.dropped).toBe(3);
    const pieces = readPieces(out.rig, PIPES);
    expect(pieces.filter((p) => p.pass === "").map((p) => p.pose.p)).toEqual([[4, 5, 5], [9, 1, 1]]);
    expect(pieces.length).toBe(4);
    // What is left out changes nothing about the rest.
    const clean = await ports({ kit: PIPES, rules: one, ...bounds([0, 0, 0], SIZE) }, { rig: at([4, 5, 5], [9, 1, 1]) });
    expect(columnsOf(clean.rig)).toBe(columnsOf(out.rig));
  });

  it("are refused where they come in past the ports and reach out, or after other passes", async () => {
    const first = await ports({ kit: PIPES, rules: one, ...bounds([0, 0, 0], SIZE) });
    await expect(grow({ kit: PIPES, rules: GROW }, { rig: at([10, 2, 2]), volumes: first.volumes })).rejects.toThrow(/rigGrow: point 0 on pin "rig" \("straight"\), placed by hand, reaches out of the block.*`rig` pin of rigPorts/);
    const grown = await grow({ kit: PIPES, rules: GROW }, first);
    await expect(ports({ kit: PIPES, rules: one, ...bounds([0, 0, 0], SIZE) }, { rig: grown.rig })).rejects.toThrow(/rigPorts: point 0 on pin "rig".*placed by another rig node; the ports come first/);
  });
});

describe("a piece that fills no room", () => {
  const kit: Kit = {
    name: "test-empty",
    pieces: [{ id: "none", tags: [], solid: [], sockets: [kitSocket.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), kitSocket.point("b", "end", [3, 0, 0], [1, 0, 0], [0, 1, 0])] }],
  };
  it("is held to the block by its sockets", async () => {
    const place = [{ piece: "none", socket: "a" }];
    const first = await ports({ kit, rules: [{ faces: "x", at: { count: 1 }, place }], ...bounds([0, 0, 0], SIZE) }, { rig: roots([{ type: "none", at: [500, 0, 0] }]) });
    expect(first.dropped).toBe(1);
    const { rig } = await grow({ kit, rules: [{ from: { tag: "end" }, place }], maxPieces: 50 }, first);
    expect(rig.pointCount).toBeGreaterThan(2);
    for (const p of readPieces(rig, kit)) expect(p.pose.p[0]).toBeGreaterThanOrEqual(0), expect(p.pose.p[0]).toBeLessThanOrEqual(11);
  });
});

describe("rigPorts refuses, naming the place and the way out", () => {
  const ok: PortParams = { kit: PIPES, rules: [{ place: [{ piece: "straight", socket: "a" }] }], ...bounds([0, 0, 0], SIZE) };
  const cases: [string, Partial<PortParams>, RegExp][] = [
    ["no rules", { rules: [] }, /rigPorts: param "rules" must be a list of at least one rule/],
    ["a block with no size", { boundsMax: [0, 10, 12] }, /goes from 0 to 0 along x; boundsMax must be above boundsMin/],
    ["a block with no end", { boundsMax: [Infinity, 10, 12] }, /goes from 0 to Infinity along x/],
    ["a block shorter than its pieces", { boundsMax: [11, 3.9, 12] }, /3\.9 m along y, and the pieces at its two faces there reach 2 m in from each/],
    ["an axis there is none of", { rules: [{ faces: "w" as never, place: ok.rules[0].place }] }, /rules\[0\]\.faces names "w".*known: x, y, z/],
    ["a condition on other pieces", { must: [{ rule: "minDistance", tag: "pipe", distance: 3 } as never] }, /must\[0\] is "minDistance".*cannot see that/],
    ["more least than most", { rules: [{ max: [3, 1], place: ok.rules[0].place }] }, /rules\[0\]\.max must be \[least, most\]/],
    ["a rail at the border", { rules: [{ place: [{ piece: "straight", socket: "under" }] }] }, /a piece joins by a point socket/],
    ["a place off every face", { rules: [{ at: [[50, 50]], place: ok.rules[0].place }] }, /rules\[0\]\.at has no place where one of its pieces fits, on any face of a block 11 by 10 by 12 m.*x, y, z/],
    ["a place too near the edge", { rules: [{ at: [[0, 5]], place: ok.rules[0].place }] }, /has no place where one of its pieces fits/],
    ["a grid too coarse for the block", { rules: [{ at: { cells: 50 }, place: ok.rules[0].place }] }, /has no place where one of its pieces fits/],
    ["a path it is not given", { must: [{ rule: "clearOfPath", radius: 1 }] }, /nothing is connected to the "avoid" pin/],
  ];
  for (const [name, over, message] of cases) {
    it(name, async () => {
      await expect(ports({ ...ok, ...over })).rejects.toThrow(message);
    });
  }

  it("a joint at the border", async () => {
    const kit: Kit = { name: "test-hinge", pieces: [{ id: "arm", tags: [], solid: [], sockets: [kitSocket.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0], { joint: { type: "hinge", axis: [1, 0, 0], min: 0, max: 9 } })] }] };
    await expect(ports({ ...ok, kit, rules: [{ place: [{ piece: "arm", socket: "a" }] }] })).rejects.toThrow(/place\[0\]\.socket is "a", which has a joint; what crosses a border stands still/);
  });

  it("a socket whose two pieces would stand in each other", async () => {
    const bar = (contact: number): Kit => ({ name: "test-bar", pieces: [{ id: "bar", tags: [], solid: [{ center: [1, 0, 0], size: [2, 0.4, 0.4] }], sockets: [kitSocket.point("mid", "mid", [0.9, 0, 0], [-1, 0, 0], [0, 1, 0], { contact })] }] });
    const rules: RigPortRule[] = [{ place: [{ piece: "bar", socket: "mid" }] }];
    await expect(ports({ ...ok, kit: bar(0), rules })).rejects.toThrow(/place\[0\]\.socket is "mid", and two of "bar" joined back to back by it stand in each other.*`contact`/);
    expect((await ports({ ...ok, kit: bar(0.95), rules })).ports.pointCount).toBe(6);
  });

  it("`volumes` lost on the way, or of another block", async () => {
    const first = await ports(ok);
    await expect(grow({ kit: PIPES, rules: GROW }, { rig: first.rig })).rejects.toThrow(/rigGrow: point 0 on pin "rig" \("straight"\) stands at a port of a block, but pin "volumes" carries no block/);
    await expect(link({ kit: PIPES, rules: [{ from: { tag: "side" }, distance: [1, 2] }] }, { rig: first.rig })).rejects.toThrow(/rigLink: .*carries no block/);
    const next = await ports({ ...ok, ...bounds([4, 0, 0], SIZE) });
    await expect(grow({ kit: PIPES, rules: GROW }, { rig: first.rig, volumes: next.volumes })).rejects.toThrow(/at a port of another block than the one pin "volumes" carries/);
    // A rig whose ports were filtered out is only a rig that has lost its roots.
    const grown = await grow({ kit: PIPES, rules: GROW }, first);
    const rest = readPieces(grown.rig, PIPES).filter((p) => p.pass !== "ports").map((p) => p.index);
    await expect(grow({ kit: PIPES, rules: [{ from: { tag: "cap" }, place: [{ piece: "cap", socket: "a" }] }] }, { rig: reorder(grown.rig, rest) })).resolves.toBeDefined();
  });

  it("links on its rig", async () => {
    const start = roots([{ type: "straight", at: [3, 3, 3] }, { type: "straight", at: [3, 5, 3] }]);
    const tied = await link({ kit: PIPES, rules: [{ from: { tag: "side" }, distance: [1, 4] }] }, start);
    expect(tied.rig.primitiveCount).toBeGreaterThan(0);
    await expect(ports(ok, { rig: tied.rig })).rejects.toThrow(/rigPorts: .*the ports come first/);
  });

  it("two blocks on one pin, or a block turned round", async () => {
    const first = await ports(ok);
    const twice = await ports(ok);
    const both = first.volumes;
    const n = both.pointCount;
    both.attrs.point.resize(n + 1);
    both.attrs.point.require("kind").setString(n, "block");
    both.attrs.point.require("boundsMax").setTuple(n, [1, 1, 1]);
    await expect(grow({ kit: PIPES, rules: GROW }, { rig: first.rig, volumes: both })).rejects.toThrow(/holds two blocks/);
    twice.volumes.attrs.point.require("rot").setTuple(0, [0, 0.3826834, 0, 0.9238795]);
    await expect(grow({ kit: PIPES, rules: GROW }, { rig: twice.rig, volumes: twice.volumes })).rejects.toThrow(/the block, is turned/);
  });
});
