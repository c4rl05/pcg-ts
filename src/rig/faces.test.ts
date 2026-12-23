/**
 * Faces: rectangles a piece may join anywhere on, and cladding, which is
 * covering them. Coverage is counted here by sampling each face, so a gap or
 * an overlap shows whatever the solver believes.
 */
import { describe, expect, it } from "vitest";
import "./index.js";
import type { Kit, KitBox, PieceType, Socket, Vec3 } from "./kit.js";
import {
  type Piece,
  type Pose,
  type Quat,
  add,
  attach,
  byId,
  conflicts,
  dot,
  grow,
  joinedPose,
  kitSocket as S,
  link,
  norm,
  randomQuat,
  readLinks,
  readPieces,
  reorder,
  rng,
  roots,
  shuffled,
  socketOf,
  worldBox,
  worldSocket,
} from "./rig.testsupport.js";
import type { RigPlaces, RigRule } from "./rules.js";
import { moved, posesOf, readBodyRows } from "./swing.testsupport.js";

const X: Vec3 = [1, 0, 0];
const Y: Vec3 = [0, 1, 0];
const Z: Vec3 = [0, 0, 1];
const M = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];

/** The six faces of a box, each cornered at its lower left seen from outside. */
function faces([w, h, d]: Vec3, extra: Partial<Socket> = {}): Socket[] {
  const half: Vec3 = [w / 2, h / 2, d / 2];
  const size = (a: Vec3): number => Math.abs(dot(a, [w, h, d]));
  const one = (id: string, out: Vec3, up: Vec3): Socket => {
    const x: Vec3 = [up[1] * out[2] - up[2] * out[1], up[2] * out[0] - up[0] * out[2], up[0] * out[1] - up[1] * out[0]];
    const at = [0, 1, 2].map((k) => (out[k] - up[k] - x[k]) * half[k]) as unknown as Vec3;
    return S.face(id, "face", at, out, up, [size(x), size(up)], extra);
  };
  return [one("px", X, Y), one("nx", M(X), Y), one("pz", Z, Y), one("nz", M(Z), Y), one("py", Y, Z), one("ny", M(Y), Z)];
}

const block = (id: string, size: Vec3, extra: Partial<Socket> = {}): PieceType => ({ id, tags: ["block"], solid: [{ center: [0, 0, 0], size }], sockets: faces(size, extra) });

/** A panel `nx` by `ny` cells, lying on its own XY with +Z off the wall, joined at the middle of its lower left cell. */
function panel(id: string, cell: readonly [number, number], nx: number, ny: number, thick = 0.05): PieceType {
  const size: Vec3 = [nx * cell[0], ny * cell[1], thick];
  const box: KitBox = { center: [size[0] / 2 - cell[0] / 2, size[1] / 2 - cell[1] / 2, thick / 2], size };
  return { id, tags: ["panel"], solid: [box], sockets: [S.point("back", "back", [0, 0, 0], M(Z), Y)] };
}

const dots = (sockets: readonly Socket[]): Kit => ({
  name: "dots",
  pieces: [
    { id: "wall", tags: [], solid: [], sockets },
    { id: "dot", tags: ["dot"], solid: [], sockets: [S.point("m", "m", [0, 0, 0], M(Z), Y)] },
  ],
});
const wall = (w: number, h: number, extra: Partial<Socket> = {}): Kit => dots([S.face("f", "face", [0, 0, 0], Z, Y, [w, h], extra)]);

async function spots(kit: Kit, at: RigPlaces | undefined, seed = 1): Promise<number[][]> {
  const out = await attach({ kit, rules: [{ at, place: [{ piece: "dot", socket: "m" }], from: { piece: "wall" } }] }, roots([{ type: "wall" }]), seed, false);
  const got = readPieces(out.rig, kit).filter((p) => p.type.id === "dot");
  // The wall's X and Y are the world's, so where a dot stands is where it is on the wall.
  for (const p of got) expect(norm(add(p.pose.p, [p.at, p.atY, 0], -1))).toBeLessThan(1e-5);
  return got.map((p) => [p.at, p.atY]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}
const near = (got: readonly number[][], want: readonly number[][]): void => {
  expect(got).toHaveLength(want.length);
  got.forEach((g, i) => g.forEach((v, k) => expect(v).toBeCloseTo(want[i][k], 5)));
};
const gridOf = (xs: readonly number[], ys: readonly number[]): number[][] => ys.flatMap((y) => xs.map((x) => [x, y]));

describe("places on a face", () => {
  it("every: from edge to edge, as many as fit, centred each way", async () => {
    near(await spots(wall(3, 1), { every: 1 }), gridOf([0, 1, 2, 3], [0, 1]));
    near(await spots(wall(3.5, 1), { every: [1, 0.5] }), gridOf([0.25, 1.25, 2.25, 3.25], [0, 0.5, 1]));
  });
  it("cells: the middle of each whole cell, centred, and none when none fits", async () => {
    near(await spots(wall(3, 1), { cells: 1 }), gridOf([0.5, 1.5, 2.5], [0.5]));
    near(await spots(wall(3.4, 1.2), { cells: [1, 0.6] }), gridOf([0.7, 1.7, 2.7], [0.3, 0.9]));
    expect(await spots(wall(3, 0.9), { cells: 1 })).toEqual([]);
  });
  it("count: spread evenly each way, one in the middle by default", async () => {
    near(await spots(wall(4, 2), { count: 2 }), gridOf([1, 3], [0.5, 1.5]));
    near(await spots(wall(4, 2), { count: [4, 1] }), gridOf([0.5, 1.5, 2.5, 3.5], [1]));
    near(await spots(wall(4, 2), undefined), [[2, 1]]);
  });
  it("a list of [x, y], less what lies off the face", async () => {
    near(await spots(wall(4, 2), [[0, 0], [4, 2], [4.1, 1], [1, 2.1], [1, 1.5]]), [[0, 0], [1, 1.5], [4, 2]]);
  });
  it("random: on the face, both ways, another for another seed", async () => {
    const got = await spots(wall(4, 2), { random: 400 });
    expect(got).toHaveLength(400);
    for (const k of [0, 1]) {
      const size = [4, 2][k];
      const v = got.map((g) => g[k]).sort((a, b) => a - b);
      expect(v[0]).toBeGreaterThanOrEqual(0);
      expect(v[399]).toBeLessThanOrEqual(size);
      // Even over the way: no tenth holds less than half or more than twice its share.
      for (let t = 0; t < 10; t++) {
        const n = v.filter((c) => c >= (t * size) / 10 && c < ((t + 1) * size) / 10).length;
        expect(n).toBeGreaterThan(20);
        expect(n).toBeLessThan(80);
      }
    }
    // Neither way follows from the other.
    const mean = got.reduce((s, [x, y]) => s + (x / 4 - 0.5) * (y / 2 - 0.5), 0) / 400;
    expect(Math.abs(mean)).toBeLessThan(0.02);
    expect(await spots(wall(4, 2), { random: 400 }, 2)).not.toEqual(got);
  });
  it("cells on a rail: the middle of each", async () => {
    near(await spots(dots([S.rail("f", "face", [0, 0, 0], Z, Y, 3.4)]), { cells: 1 }), [[0.7, 0], [1.7, 0], [2.7, 0]]);
  });

  it("spacing is the straight distance between two, and capacity the most there may be", async () => {
    const got = await spots(wall(3, 3, { spacing: 1.2 }), { every: 0.25 });
    expect(got.length).toBeGreaterThan(4);
    let least = Infinity;
    got.forEach((a, i) => got.slice(i + 1).forEach((b) => (least = Math.min(least, Math.hypot(a[0] - b[0], a[1] - b[1])))));
    expect(least).toBeGreaterThan(1.199);
    // 1.25 along either way or 1 and 0.75: nearer than any grid of 1.2 squares would let two be.
    expect(least).toBeLessThan(1.26);
    expect(await spots(wall(3, 3, { capacity: 5 }), { every: 0.25 })).toHaveLength(5);
  });
  it("one place named twice is one piece, and the same place in a later pass is refused for spacing", async () => {
    expect(await spots(wall(3, 3), [[1, 1], [1, 1]])).toHaveLength(1);
    const kit = wall(3, 3, { spacing: 1 });
    const rules: RigRule[] = [{ from: { tag: "face" }, at: [[1, 1]], place: [{ piece: "dot", socket: "m" }] }];
    const one = await attach({ kit, rules, pass: "one" }, roots([{ type: "wall" }]), 1);
    const two = await attach({ kit, rules: [{ ...rules[0], at: [[1.5, 1.5], [1, 2.1]] }], pass: "two" }, one.rig, 9);
    expect(readPieces(two.rig, kit).filter((p) => p.pass === "two").map((p) => p.at)).toEqual([1]);
    expect(two.rejects!.attrs.point.require("reason").getString(0)).toBe("spacing");
    expect(Array.from(two.rejects!.attrs.point.require("socketAt").data.subarray(0, 2))).toEqual([1.5, 1.5]);
  });
});

describe("joining a face", () => {
  it("lies against it wherever it is and whichever way it is turned", async () => {
    const kit: Kit = { name: "free", pieces: [block("b", [3, 2, 4]), panel("p", [0.5, 0.5], 2, 1)] };
    const r = rng(5);
    for (let seed = 0; seed < 12; seed++) {
      const start = roots([{ type: "b", at: [r() * 40 - 20, r() * 40, r() * 40 - 20], rot: randomQuat(r) }]);
      const turns = [0, 37, 90, 211];
      const out = await attach({ kit, rules: [{ from: { tag: "face" }, at: { random: 9 }, place: [{ piece: "p", socket: "back", turns }] }] }, start, seed, false);
      const pieces = readPieces(out.rig, kit);
      const root = pieces[0];
      expect(pieces.length).toBeGreaterThan(12);
      expect(conflicts(pieces)).toEqual([]);
      for (const p of pieces.slice(1)) {
        const open = worldSocket(root.pose, socketOf(root.type, p.parentSocket), p.at, p.atY);
        const off = Math.min(...turns.map((t) => {
          const want = joinedPose(open, p.type.sockets[0], t);
          return Math.max(norm(add(want.p, p.pose.p, -1)), norm(add(want.x, p.pose.x, -1)), norm(add(want.y, p.pose.y, -1)));
        }));
        expect(off).toBeLessThan(2e-5);
        expect(p.along).toBeCloseTo(norm(add(open.at, root.pose.p, -1)), 4);
      }
    }
  });

  it("fields read where on the face a place is, and how big the face is", async () => {
    const kit = wall(4, 2);
    const pick = (name: string, index: number): unknown => ({ fn: "component", args: [{ fn: "attribute", name, tupleSize: 2 }], index });
    // More than halfway up, and less than a quarter of the way along.
    const chance = { fn: "min", args: [{ fn: "gt", args: [pick("socketAt", 1), { fn: "mul", args: [0.5, pick("socketSize", 1)] }] }, { fn: "lt", args: [pick("socketAt", 0), { fn: "mul", args: [0.25, pick("socketSize", 0)] }] }] };
    const out = await attach({ kit, rules: [{ from: { tag: "face" }, at: { cells: 0.5 }, chance: chance as never, place: [{ piece: "dot", socket: "m" }] }] }, roots([{ type: "wall" }]), 1, false);
    near(readPieces(out.rig, kit).slice(1).map((p) => [p.at, p.atY]).sort((a, b) => a[1] - b[1] || a[0] - b[0]), gridOf([0.25, 0.75], [1.25, 1.75]));
  });
});

/** How many panels stand over each of a grid of points on a face, and whether the point is hidden under another block. */
function covers(pieces: readonly Piece[], step: number): { bare: number; once: number; more: number; hidden: number } {
  const panels = pieces.filter((p) => p.type.tags.includes("panel")).map((p) => worldBox(p.pose, p.type.solid[0]));
  const blocks = pieces.filter((p) => p.type.tags.includes("block"));
  const solids = blocks.map((p) => worldBox(p.pose, p.type.solid[0]));
  const inside = (b: { c: Vec3; axes: readonly [Vec3, Vec3, Vec3]; half: Vec3 }, q: Vec3): boolean => b.axes.every((a, k) => Math.abs(dot(add(q, b.c, -1), a)) < b.half[k]);
  const n = { bare: 0, once: 0, more: 0, hidden: 0 };
  blocks.forEach((b, i) => {
    for (const s of b.type.sockets.filter((k) => k.kind === "face")) {
      for (let x = step / 2; x < s.size![0]; x += step) {
        for (let y = step / 2; y < s.size![1]; y += step) {
          const at = worldSocket(b.pose, s, x, y);
          const q = add(at.at, at.out, 0.01);
          const on = panels.filter((p) => inside(p, q)).length;
          if (solids.some((o, j) => j !== i && inside(o, q))) n.hidden++;
          else if (on === 0) n.bare++;
          else if (on === 1) n.once++;
          else n.more++;
        }
      }
    }
  });
  return n;
}

const CLAD = (cell: number, options: RigRule["place"]): RigRule[] => [{ name: "clad", from: { tag: "face" }, at: { cells: cell }, place: options, must: [{ rule: "overhang" }] }];
const TURNS = [0, 90, 180, 270];

describe("cladding", () => {
  // 0.3, 0.6 and 0.7 are not sums of powers of two, so neighbours touch only as nearly as rounding lets them.
  for (const cell of [0.3, 0.6, 0.7, 1]) {
    it(`covers every cell of ${cell} m of every face once, at any rotation, far out and near`, async () => {
      const c = [cell, cell] as const;
      const kit: Kit = {
        name: "clad",
        pieces: [block("b", [cell * 7, cell * 4, cell * 5]), panel("one", c, 1, 1), panel("two", c, 2, 1), panel("ell", c, 3, 1), panel("four", c, 2, 2)],
      };
      const place = [
        { piece: "one", socket: "back", weight: 0.2 },
        { piece: "two", socket: "back", turns: TURNS, weight: 2 },
        { piece: "ell", socket: "back", turns: TURNS, weight: 2 },
        { piece: "four", socket: "back", turns: TURNS, weight: 4 },
      ];
      const r = rng(cell * 100);
      for (let i = 0; i < 8; i++) {
        const rot: Quat = i === 0 ? [0, 0, 0, 1] : randomQuat(r);
        const far = i < 4 ? 5 : 900;
        const out = await attach({ kit, rules: CLAD(cell, place) }, roots([{ type: "b", at: [r() * far, r() * far, -r() * far], rot }]), i, false);
        const pieces = readPieces(out.rig, kit);
        // As far out as 900 m f32 positions hide a tenth of a millimetre.
        expect(conflicts(pieces, { tolerance: 3e-4 })).toEqual([]);
        expect(covers(pieces, cell / 2)).toEqual({ bare: 0, once: 2 * (28 + 20 + 35) * 4, more: 0, hidden: 0 });
        expect(new Set(pieces.map((p) => p.type.id)).size).toBe(5);
      }
    });
  }

  it("goes round what stands against a face, and leaves what is hidden", async () => {
    const kit: Kit = { name: "stack", pieces: [block("big", [6, 4, 6]), block("small", [2, 2, 2]), panel("one", [0.5, 0.5], 1, 1), panel("four", [0.5, 0.5], 2, 2)] };
    // On its roof and against its side, both on the lines of the grid.
    const start = roots([{ type: "big" }, { type: "small", at: [1, 3, 1] }, { type: "small", at: [4, 0, -1] }]);
    const out = await attach({ kit, rules: CLAD(0.5, [{ piece: "one", socket: "back", weight: 1 }, { piece: "four", socket: "back", turns: TURNS, weight: 3 }]) }, start, 3, false);
    const pieces = readPieces(out.rig, kit);
    expect(conflicts(pieces)).toEqual([]);
    const seen = covers(pieces, 0.25);
    // Two hidden squares of 2 by 2 m, each seen from both sides.
    expect(seen.hidden).toBe(4 * 64);
    expect(seen.more).toBe(0);
    // In the angle between two blocks a panel on one face keeps a cell of the other from having one: those cells, and no others, are bare.
    const angles = [8, 8].reduce((n, metres) => n + (metres / 0.5) * 4, 0);
    expect(seen.bare).toBeLessThanOrEqual(angles);
    expect(seen.bare).toBeGreaterThan(0);
  });

  it("overhang: none by default, as far as it says, on a face and on a rail", async () => {
    const kit: Kit = {
      name: "edge",
      pieces: [
        { id: "wall", tags: [], solid: [], sockets: [S.face("f", "face", [0, 0, 0], Z, Y, [4, 2]), S.rail("r", "rail", [0, 5, 0], Z, Y, 4)] },
        { id: "slab", tags: [], solid: [{ center: [0.5, 0.1, 0.05], size: [1.4, 0.6, 0.1] }], sockets: [S.point("back", "back", [0, 0, 0], M(Z), Y)] },
      ],
    };
    const go = async (tag: string, at: RigPlaces, metres?: number, turn = 0): Promise<{ at: number[][]; reasons: string[] }> => {
      const out = await attach({ kit, rules: [{ from: { tag }, at, place: [{ piece: "slab", socket: "back", turns: [turn] }], must: [{ rule: "overhang", ...(metres === undefined ? {} : { metres }) }] }] }, roots([{ type: "wall" }]));
      const reason = out.rejects!.attrs.point.require("reason");
      return { at: readPieces(out.rig, kit).slice(1).map((p) => [p.at, p.atY]), reasons: Array.from({ length: out.rejects!.pointCount }, (_, i) => reason.getString(i)) };
    };
    // From the join it reaches 0.2 left, 1.2 right, 0.2 down and 0.4 up.
    for (const [x, y, ok] of [[0.2, 0.2, true], [0.19, 1, false], [2.8, 1.6, true], [2.81, 1, false], [1, 0.19, false], [1, 1.61, false]] as const) {
      const got = await go("face", [[x, y]]);
      expect(got.at).toHaveLength(ok ? 1 : 0);
      expect(got.reasons).toEqual(ok ? [] : ["overhang"]);
    }
    expect((await go("face", [[0.1, 0.1]], 0.1)).at).toHaveLength(1);
    expect((await go("face", [[0.05, 0.1]], 0.1)).at).toHaveLength(0);
    // Turned a quarter, what reached up reaches left and what reached right reaches up.
    expect((await go("face", [[0.4, 0.2]], 0, 90)).at).toHaveLength(1);
    expect((await go("face", [[0.39, 0.2]], 0, 90)).at).toHaveLength(0);
    expect((await go("face", [[1, 0.81]], 0, 90)).at).toHaveLength(0);
    // A rail has ends and no edges.
    expect((await go("rail", [0.2])).at).toHaveLength(1);
    expect((await go("rail", [0.1])).reasons).toEqual(["overhang"]);
  });

  it("moves nothing when the points come in another order, or another pass is added after", async () => {
    const kit: Kit = { name: "order", pieces: [block("b", [3, 2, 2]), panel("one", [0.5, 0.5], 1, 1), panel("two", [0.5, 0.5], 2, 1)] };
    const start = roots([0, 1, 2, 3].map((i) => ({ type: "b", at: [i * 3, (i % 2) * 2, 0] as Vec3 })));
    const rules = CLAD(0.5, [{ piece: "two", socket: "back", turns: TURNS }]);
    const one = await attach({ kit, rules }, start, 4, false);
    const other = await attach({ kit, rules }, reorder(start, shuffled(4, rng(2))), 4, false);
    const rows = byId(one.rig);
    const strip = (m: Map<string, string>): string[] => [...m].map(([id, row]) => `${id} ${row.replace(/group(Index)?=-?\d+/g, "")}`).sort();
    expect(strip(byId(other.rig))).toEqual(strip(rows));
    const more = await attach({ kit, rules: CLAD(0.5, [{ piece: "one", socket: "back" }]), pass: "fill" }, one.rig, 5, false);
    const after = byId(more.rig);
    expect(more.rig.pointCount).toBeGreaterThan(one.rig.pointCount);
    for (const [id, row] of rows) expect(after.get(id)).toBe(row);
  });

  it("numbers the panels of a face line by line from below, one group a face", async () => {
    const kit: Kit = { name: "rows", pieces: [block("b", [3, 2, 2]), panel("one", [1, 1], 1, 1)] };
    const r = rng(8);
    const out = await attach({ kit, rules: CLAD(1, [{ piece: "one", socket: "back" }]) }, roots([{ type: "b", at: [3, 100, 7], rot: randomQuat(r) }]), 1, false);
    const [group, index] = ["group", "groupIndex"].map((n) => out.rig.attrs.point.require(n).data);
    const pieces = readPieces(out.rig, kit).slice(1);
    for (const face of kit.pieces[0].sockets) {
      const on = pieces.filter((p) => p.parentSocket === face.id);
      expect(new Set(on.map((p) => group[p.index])).size).toBe(1);
      const wide = face.size![0];
      for (const p of on) expect(index[p.index]).toBe(Math.floor(p.atY) * wide + Math.floor(p.at));
    }
    expect(new Set(pieces.map((p) => group[p.index])).size).toBe(6);
  });
});

describe("faces and the rest of the rig", () => {
  it("rigGrow builds block on block, each on a face of the last", async () => {
    const kit: Kit = {
      name: "pile",
      pieces: [
        { ...block("b", [4, 2, 4]), sockets: [...faces([4, 2, 4]), S.point("foot", "foot", [0, -1, 0], M(Y), Z)] },
        { ...block("s", [2, 1, 2]), sockets: [...faces([2, 1, 2]), S.point("foot", "foot", [0, -0.5, 0], M(Y), Z)] },
      ],
    };
    const rules: RigRule[] = [{ from: { socket: ["py", "px"] }, at: { random: 6 }, place: [{ piece: "b", socket: "foot", turns: TURNS }, { piece: "s", socket: "foot", turns: [0, 45] }], maxDepth: 6 }];
    const out = await grow({ kit, rules, limits: [{ max: 60 }] }, roots([{ type: "b" }]), 2, false);
    const pieces = readPieces(out.rig, kit);
    expect(pieces).toHaveLength(60);
    expect(conflicts(pieces)).toEqual([]);
    expect(Math.max(...pieces.map((p) => p.depth))).toBeGreaterThan(2);
  });

  it("a panel hung by a joint opens clear of the wall and of its neighbours", async () => {
    const flap: PieceType = {
      id: "flap",
      tags: ["panel"],
      // Hinged along its upper edge; it swings off the wall and never into it.
      solid: [{ center: [0, -0.48, 0.03], size: [0.94, 0.94, 0.05] }],
      sockets: [S.point("hinge", "hinge", [0, 0, 0], M(Z), Y, { joint: { type: "hinge", axis: X, min: 0, max: 50, keepOut: 0.06 } })],
    };
    const kit: Kit = { name: "flaps", pieces: [block("b", [6, 4, 6]), flap, panel("one", [1, 1], 1, 1)] };
    const rules: RigRule[] = [{ from: { socket: ["px", "pz", "nx", "nz"] }, at: { every: [1, 1] }, place: [{ piece: "flap", socket: "hinge" }], must: [{ rule: "overhang" }] }];
    const out = await attach({ kit, rules }, roots([{ type: "b" }]), 1);
    const bodies = readBodyRows(out.bodies);
    const flaps = readPieces(out.rig, kit).slice(1);
    expect(flaps.length).toBeGreaterThan(20);
    expect(bodies).toHaveLength(flaps.length + 1);
    // Everything half open, fully open and shut, by the tests' own kinematics.
    const row = out.rig.attrs.point.require("bodyIndex").data;
    const wallBox = worldBox(readPieces(out.rig, kit)[0].pose, kit.pieces[0].solid[0]);
    for (const open of [0, 0.5, 1]) {
      const q = new Float64Array(bodies.length * 3);
      bodies.forEach((b, i) => (q[i * 3] = b.max * open));
      const poses = posesOf(bodies, q);
      let farthest = 0;
      for (const p of flaps) {
        const box = worldBox(p.pose, p.type.solid[0]);
        const centre = moved(poses, row[p.index], box.c);
        farthest = Math.max(farthest, Math.max(...[0, 1, 2].map((a) => Math.abs(centre[a]) - wallBox.half[a])));
      }
      // The middle of a 0.94 m flap is lifted by its half height times the sine.
      expect(farthest).toBeCloseTo(0.03 * Math.cos((open * 50 * Math.PI) / 180) + 0.48 * Math.sin((open * 50 * Math.PI) / 180), 3);
    }
  });

  it("a hatch lying flush on a wall opens, however long it is, and one that would turn into it is refused", async () => {
    const placed = async (tall: number, gap: number, min: number, max: number): Promise<number> => {
      const hatch: PieceType = {
        id: "hatch",
        tags: [],
        solid: [{ center: [0, -tall / 2, gap + 0.02], size: [1, tall, 0.04] }],
        sockets: [S.point("hinge", "hinge", [0, 0, 0], M(Z), Y, { joint: { type: "hinge", axis: X, min, max } })],
      };
      const kit: Kit = { name: "hatch", pieces: [block("b", [20, 20, 1]), hatch] };
      const rules: RigRule[] = [{ from: { socket: "pz" }, place: [{ piece: "hatch", socket: "hinge" }] }];
      return (await attach({ kit, rules }, roots([{ type: "b", rot: [0.18257418583505536, 0.3651483716701107, 0.5477225575051661, 0.7302967433402214] }]), 1)).rig.pointCount - 1;
    };
    // A box is square to its joint only up to rounding, so flush is a hair off the wall here.
    for (const tall of [0.3, 1, 4]) for (const gap of [1e-6, 0.003]) expect(await placed(tall, gap, 0, 85), `${tall} m, ${gap} m off`).toBe(1);
    for (const tall of [0.3, 1, 4]) expect(await placed(tall, 0.003, -1, 85), `${tall} m, one degree inwards`).toBe(0);
  });

  it("numbers panels by where they join, not by where their own origins are", async () => {
    const off: PieceType = { id: "off", tags: ["panel"], solid: [{ center: [0, 0, 0.03], size: [0.9, 0.4, 0.05] }], sockets: [S.point("back", "back", [-0.25, 0.1, 0], M(Z), Y)] };
    const kit: Kit = { name: "off", pieces: [block("b", [8, 5, 1]), off] };
    const out = await attach({ kit, rules: [{ from: { socket: "pz" }, at: { every: [2, 1] }, place: [{ piece: "off", socket: "back", turns: TURNS }] }] }, roots([{ type: "b" }]), 1);
    const at = out.rig.attrs.point.require("socketAt").data;
    const index = out.rig.attrs.point.require("groupIndex").data;
    const rows = Array.from({ length: out.rig.pointCount - 1 }, (_, i) => i + 1);
    expect(rows.length).toBeGreaterThan(15);
    const byPlace = [...rows].sort((a, b) => at[a * 2 + 1] - at[b * 2 + 1] || at[a * 2] - at[b * 2]);
    expect(byPlace.map((i) => index[i])).toEqual(rows.map((_, i) => i));
  });

  it("cables tie to places on a face", async () => {
    const kit: Kit = { name: "tied", pieces: [block("b", [2, 4, 2])] };
    const start = roots([{ type: "b" }, { type: "b", at: [6, 0, 0] }]);
    const out = await link({ kit, rules: [{ from: { socket: "px" }, to: { socket: "nx" }, at: { cells: 0.5 }, distance: [3, 6], radius: 0.01 }] }, start);
    const links = readLinks(out.rig, readPieces(out.rig, kit));
    expect(links.length).toBeGreaterThan(20);
    for (const l of links) {
      // Its middle is a radius off the face, and it holds the middle of a cell.
      for (const [end, side] of [[l.from, 1.01], [l.to, 4.99]] as const) {
        const near = Math.abs(end[0] - side) < Math.abs(end[0] - (6 - side)) ? side : 6 - side;
        expect(end[0]).toBeCloseTo(near, 4);
        for (const a of [1, 2]) expect(Math.abs(((end[a] * 2 + 100) % 1) - 0.5)).toBeLessThan(1e-3);
      }
    }
  });
});

describe("a face is refused with the place and the way out", () => {
  const kit = dots([S.face("f", "face", [0, 0, 0], Z, Y, [4, 2]), S.rail("r", "rail", [0, 5, 0], Z, Y, 4)]);
  const go = (rule: Partial<RigRule>, more: Kit = kit): Promise<unknown> => attach({ kit: more, rules: [{ from: { tag: "face" }, place: [{ piece: "dot", socket: "m" }], ...rule }] }, roots([{ type: "wall" }]));
  const cases: readonly [string, Partial<RigRule>, RegExp][] = [
    ["plain metres on a face", { at: [1, 2] }, /rules\[0\]\.at\[0\] must be \[x, y\], metres from the corner of the face, got 1/],
    ["a pair on a rail", { from: { tag: "rail" }, at: [[1, 2]] }, /at\[0\] is \[x, y\], a place on a face.*rails, whose places are plain metres/],
    ["three numbers for two ways", { at: { every: [1, 2, 3] } as never }, /at\.every must be a number, or \[along \+X, along \+Y\]/],
    ["a cell of nothing", { at: { cells: [1, 0] } }, /at\.cells\[1\] must be a number of 0\.001 or more/],
    ["a pair of random", { at: { random: [3, 3] } as never }, /at\.random must be a number/],
    ["more places than a rig can hold", { at: { every: 0.001 } }, /rigAttach: rules\[0\]\.at makes 8006001 places on a socket 4 by 2 m; the most is 1048576/],
    ["an overhang below nothing", { must: [{ rule: "overhang", metres: -1 }] }, /must\[0\]\.metres must be a number of 0 or more/],
    ["joining by a face", { place: [{ piece: "wall", socket: "f" }] }, /is "f", a face of piece "wall".*point socket/],
  ];
  for (const [name, rule, message] of cases) it(name, async () => expect(go(rule)).rejects.toThrow(message));
  it("a rule for both kinds may say how many", async () => {
    await expect(go({ from: { tag: ["face", "rail"] }, at: { count: 2 } })).resolves.toBeDefined();
  });
});
