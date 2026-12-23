/**
 * What a rule decides: the draw, its order, the conditions a piece must meet
 * and the budgets, each against a count or a measurement made here.
 */
import { describe, expect, it, vi } from "vitest";
import type { Geometry } from "../data/index.js";
import type { Kit, Vec3 } from "./kit.js";
import { SampleGeometry } from "./places.js";
import type { RigMust, RigRule } from "./rules.js";
import {
  type Piece,
  type Pose,
  PIPES,
  PIPE_RULES,
  type RunResult,
  add,
  attach,
  boxesOf,
  byId,
  dot,
  grow,
  joinedPose,
  kitSocket,
  norm,
  path,
  penetration,
  pointIn,
  randomQuat,
  readPieces,
  rng,
  roots,
  socketOf,
  worldSocket,
} from "./rig.testsupport.js";

const S = kitSocket;
const post = (id: string, tags: string[] = [], size: Vec3 = [0.1, 0.1, 0.1], cost?: number): Kit["pieces"][number] => ({
  id,
  tags,
  solid: [{ center: [0, 0, 0.05 - size[2] / 2 - 0.05], size }],
  sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0])],
  ...(cost === undefined ? {} : { cost }),
});
/** Pegs with a socket up and one down, and things to put on them. */
const PEGS: Kit = {
  name: "pegs",
  pieces: [
    { id: "peg", tags: ["peg"], solid: [], sockets: [S.point("p", "open", [0, 0, 0], [0, 0, 1], [0, 1, 0]), S.point("q", "other", [0, 0, -1], [0, 0, -1], [0, 1, 0])] },
    post("a", ["letter", "a"]),
    post("b", ["letter"], undefined, 2.5),
    post("c", ["letter"]),
    post("huge", [], [50, 50, 1]),
  ],
};
const pegs = (n: number, gap = 1): Geometry => roots(Array.from({ length: n }, (_, i) => ({ type: "peg", at: [i * gap, 0, 0] as Vec3 })));
const open: RigRule["from"] = { tag: "open" };
const tally = (rig: Geometry, kit = PEGS): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const p of readPieces(rig, kit)) if (p.type.id !== "peg") out[p.type.id] = (out[p.type.id] ?? 0) + 1;
  return out;
};
const reasons = (r: RunResult): string[] => Array.from({ length: r.rejects!.pointCount }, (_, i) => r.rejects!.attrs.point.require("reason").getString(i));
/** |observed - n p| in standard deviations. */
const sigmas = (observed: number, n: number, p: number): number => Math.abs(observed - n * p) / Math.sqrt(n * p * (1 - p));
const X = { fn: "component", args: [{ fn: "position" }], index: 0 };
const Y = { fn: "component", args: [{ fn: "position" }], index: 1 };

describe("the draw", () => {
  const N = 6000;
  it("follows the weights, a weight being shared by its turns", async () => {
    const { rig } = await attach(
      { kit: PEGS, rules: [{ from: open, place: [{ piece: "a", socket: "m", weight: 5, turns: [0, 90, 180, 270] }, { piece: "b", socket: "m", weight: 3 }, { piece: "c", socket: "m", weight: 2 }] }] },
      pegs(N), 3, false,
    );
    const n = tally(rig);
    expect(n.a + n.b + n.c).toBe(N);
    expect(sigmas(n.a, N, 0.5)).toBeLessThan(4);
    expect(sigmas(n.b, N, 0.3)).toBeLessThan(4);
    expect(sigmas(n.c, N, 0.2)).toBeLessThan(4);
    expect(sigmas(n.a, N, 0.4)).toBeGreaterThan(4);
    const turns = [0, 0, 0, 0];
    for (const p of readPieces(rig, PEGS)) if (p.type.id === "a") turns[Math.round((Math.atan2(p.pose.y[0], p.pose.y[1]) / Math.PI) * 2 + 4) % 4]++;
    for (const t of turns) expect(sigmas(t, n.a, 0.25)).toBeLessThan(4);
  });

  it("keeps the shares of what fits when something heavier does not", async () => {
    const { rig } = await attach(
      { kit: PEGS, rules: [{ from: open, place: [{ piece: "huge", socket: "m", weight: 90 }, { piece: "a", socket: "m", weight: 3 }, { piece: "b", socket: "m", weight: 1 }], must: [{ rule: "inside", region: { fn: "sub", args: [1, { fn: "abs", args: [Y] }] } }] }] },
      pegs(N), 4, false,
    );
    const n = tally(rig);
    expect(n.huge).toBeUndefined();
    expect(n.a + n.b).toBe(N);
    expect(sigmas(n.a, N, 0.75)).toBeLessThan(4);
  });

  it("never takes a weight of 0, and reads a weight field at the socket", async () => {
    const { rig } = await attach(
      { kit: PEGS, rules: [{ from: open, place: [{ piece: "a", socket: "m", weight: { fn: "sub", args: [X, 9.5] } }, { piece: "b", socket: "m", weight: { fn: "sub", args: [9.5, X] } }, { piece: "c", socket: "m", weight: 0 }] }] },
      pegs(20),
    );
    for (const p of readPieces(rig, PEGS)) if (p.type.id !== "peg") expect(p.type.id).toBe(p.pose.p[0] > 9.5 ? "a" : "b");
    expect(tally(rig)).toEqual({ a: 10, b: 10 });
  });

  it("fields in later waves read that wave's own sockets: P, depth, along and socketAt", async () => {
    const line = (chance: unknown): Promise<RunResult> =>
      grow({ kit: PIPES, rules: [{ from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }], chance: chance as number }], maxPieces: 50 }, roots([{ type: "straight" }]));
    const less = (name: string, than: number): unknown => ({ fn: "gt", args: [than, name === "socketAt" ? { fn: "component", args: [{ fn: "attribute", name, tupleSize: 2 }], index: 0 } : { fn: "attribute", name }] });
    // Sockets lie at x = 2, 4, 6, ... and the piece placed at the n-th has depth n.
    expect((await line({ fn: "gt", args: [9, X] })).rig.pointCount).toBe(5);
    expect((await line(less("depth", 5))).rig.pointCount).toBe(5);
    const { rig } = await attach(
      { kit: PIPES, rules: [{ from: { tag: "side" }, at: { every: 0.45 }, chance: less("socketAt", 0.8) as number, place: [{ piece: "lamp", socket: "mount" }] }] },
      roots([{ type: "straight" }]),
    );
    for (const p of readPieces(rig, PIPES).slice(1)) expect(p.at).toBeLessThan(0.8);
  });

  it("`along` at a socket is the metres from the root to that socket, as the piece placed there records it", async () => {
    // Sockets at 2, 4, 6, 8, 10 m: a chance that ends at 9 lets four pieces on.
    const { rig } = await grow(
      { kit: PIPES, rules: [{ from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }], chance: { fn: "gt", args: [9, { fn: "attribute", name: "along" }] } }], maxPieces: 50 },
      roots([{ type: "straight" }]),
    );
    expect(Math.max(...readPieces(rig, PIPES).map((p) => p.along))).toBe(8);
  });

  it("chance is how often a place is used, a number or a field", async () => {
    const rule: RigRule = { from: open, place: [{ piece: "a", socket: "m" }] };
    const half = tally((await attach({ kit: PEGS, rules: [{ ...rule, chance: 0.3 }] }, pegs(N), 5, false)).rig);
    expect(sigmas(half.a, N, 0.3)).toBeLessThan(4);
    const none = await attach({ kit: PEGS, rules: [{ ...rule, chance: 0 }] }, pegs(50));
    expect(tally(none.rig)).toEqual({});
    const field = await attach({ kit: PEGS, rules: [{ ...rule, chance: { fn: "gt", args: [X, 9.5] } }] }, pegs(20));
    expect(tally(field.rig)).toEqual({ a: 10 });
  });

  it("`pick: best` takes the heaviest that fits, and turns do not make an option lighter", async () => {
    const go = async (place: RigRule["place"]): Promise<Record<string, number>> => tally((await attach({ kit: PEGS, rules: [{ from: open, pick: "best", place }] }, pegs(1))).rig);
    expect(await go([{ piece: "a", socket: "m", weight: 1 }, { piece: "b", socket: "m", weight: 3 }])).toEqual({ b: 1 });
    expect(await go([{ piece: "a", socket: "m", weight: 2 }, { piece: "b", socket: "m", weight: 3, turns: [0, 90, 180, 270] }])).toEqual({ b: 1 });
  });

  it("`pick: best` falls to the next heaviest when the heaviest does not fit", async () => {
    const { rig } = await attach(
      { kit: PEGS, rules: [{ from: open, pick: "best", place: [{ piece: "a", socket: "m", weight: 1 }, { piece: "b", socket: "m", weight: 2 }, { piece: "huge", socket: "m", weight: 3 }], must: [{ rule: "minDistance", tag: "letter", distance: 0.5 }] }] },
      pegs(1),
    );
    expect(tally(rig)).toEqual({ huge: 1 });
    const limited = await attach({ kit: PEGS, limits: [{ tag: "letter", max: 0 }], rules: [{ from: open, pick: "best", place: [{ piece: "a", socket: "m", weight: 5 }, { piece: "huge", socket: "m", weight: 3 }] }] }, pegs(1));
    expect(tally(limited.rig)).toEqual({ huge: 1 });
  });

  it("`else` is placed only where nothing in `place` fits", async () => {
    const { rig, open: left } = await attach(
      { kit: PEGS, rules: [{ from: open, place: [{ piece: "a", socket: "m" }], else: { piece: "c", socket: "m" } }], limits: [{ tag: "a", max: 4 }] },
      pegs(10),
    );
    expect(tally(rig)).toEqual({ a: 4, c: 6 });
    expect(left).toBe(0);
    const only = await attach({ kit: PEGS, rules: [{ from: open, place: [], else: { piece: "c", socket: "m" } }] }, pegs(3));
    expect(tally(only.rig)).toEqual({ c: 3 });
  });

  it("the higher priority goes first, so it has the last of a budget", async () => {
    const rules = (pa: number, pb: number): RigRule[] => [
      { from: { tag: "open" }, priority: pa, place: [{ piece: "a", socket: "m" }] },
      { from: { tag: "other" }, priority: pb, place: [{ piece: "b", socket: "m" }] },
    ];
    for (const n of [10, 100]) {
      expect(tally((await attach({ kit: PEGS, rules: rules(1, 0), limits: [{ tag: "letter", max: n }] }, pegs(n))).rig)).toEqual({ a: n });
      expect(tally((await attach({ kit: PEGS, rules: rules(0, 1), limits: [{ tag: "letter", max: n }] }, pegs(n))).rig)).toEqual({ b: n });
    }
  });

  it("one priority: the places are taken in the order of their ids, in long waves as in short", async () => {
    for (const n of [20, 300]) {
      const { rig } = await attach({ kit: PEGS, rules: [{ from: open, place: [{ piece: "a", socket: "m" }] }] }, pegs(n), 1, false);
      const ids = readPieces(rig, PEGS).filter((p) => p.type.id === "a").sort((p, q) => p.order - q.order).map((p) => p.id.split(",").map(Number));
      for (let i = 1; i < ids.length; i++) expect(ids[i][0] - ids[i - 1][0] || ids[i][1] - ids[i - 1][1]).toBeGreaterThan(0);
    }
  });

  it("the first rule that matches has the socket, and each `from` filter narrows", async () => {
    const place = (piece: string): RigRule["place"] => [{ piece, socket: "m" }];
    expect(tally((await attach({ kit: PEGS, rules: [{ from: open, place: place("a") }, { from: { piece: "peg" }, place: place("b") }] }, pegs(5))).rig)).toEqual({ a: 5, b: 5 });
    expect(tally((await attach({ kit: PEGS, rules: [{ from: { socket: ["q"] }, place: place("a") }] }, pegs(5))).rig)).toEqual({ a: 5 });
    expect(tally((await attach({ kit: PEGS, rules: [{ from: { pieceTag: "letter" }, place: place("a") }] }, pegs(5))).rig)).toEqual({});
    expect(tally((await attach({ kit: PEGS, rules: [{ from: { tag: ["open", "other"], pieceTag: ["peg", "letter"] }, place: place("a") }] }, pegs(5))).rig)).toEqual({ a: 10 });
  });

  it("`from.pass` keeps to the pieces of one pass", async () => {
    const straight: RigRule = { from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }] };
    const first = await grow({ kit: PIPES, pass: "one", rules: [{ ...straight, maxDepth: 2 }] }, roots([{ type: "straight" }]));
    const lamp: RigRule = { from: { tag: "side", pass: "one" }, place: [{ piece: "lamp", socket: "mount" }] };
    const second = await attach({ kit: PIPES, pass: "two", rules: [lamp] }, first.rig);
    const pieces = readPieces(second.rig, PIPES);
    const lamps = pieces.filter((p) => p.type.id === "lamp");
    expect(lamps).toHaveLength(4);
    for (const l of lamps) {
      expect(l.pass).toBe("two");
      expect(pieces.find((p) => p.id === l.parent)!.pass).toBe("one");
    }
  });

  it("maxDepth counts joins from the root, and depth and along say where a piece is", async () => {
    const { rig, converged } = await grow({ kit: PIPES, rules: [{ ...PIPE_RULES[0], maxDepth: 5 }] }, roots([{ type: "straight" }]), 2);
    const pieces = readPieces(rig, PIPES);
    const ids = new Map(pieces.map((p) => [p.id, p]));
    expect(Math.max(...pieces.map((p) => p.depth))).toBe(5);
    expect(converged).toBe(1);
    for (const p of pieces) {
      const parent = ids.get(p.parent);
      if (parent === undefined) continue;
      expect(p.depth).toBe(parent.depth + 1);
      const from = parent.depth === 0 ? parent.pose.p : worldSocket(parent.pose, socketOf(parent.type, parent.ownSocket)).at;
      const to = worldSocket(parent.pose, socketOf(parent.type, p.parentSocket), p.at).at;
      expect(p.along - parent.along).toBeCloseTo(norm(add(to, from, -1)), 4);
    }
  });
});

describe("conditions a piece must meet", () => {
  /** Lamps tried all over a tangle of pipes, with and without the condition. */
  const lamps = async (must: RigMust[], avoid?: Geometry): Promise<{ with: Piece[]; without: Piece[]; run: RunResult }> => {
    const r = rng(31);
    const start = roots(Array.from({ length: 30 }, (_, i) => ({ type: "straight", at: [(i % 6) * 4 - 10, Math.floor(i / 6) * 4 - 8, 0] as Vec3, rot: randomQuat(r) })));
    const rule: RigRule = { from: { tag: "side" }, at: { every: 0.6 }, place: [{ piece: "lamp", socket: "mount" }] };
    const isLamp = (p: Piece): boolean => p.type.id === "lamp";
    const run = await attach({ kit: PIPES, rules: [rule], must }, { rig: start, avoid });
    return { run, with: readPieces(run.rig, PIPES).filter(isLamp), without: readPieces((await attach({ kit: PIPES, rules: [rule] }, start)).rig, PIPES).filter(isLamp) };
  };
  /** The condition holds of every lamp it let on, and only of those: what it turned away breaks it. */
  const exact = async (must: RigMust[], holds: (p: Piece) => boolean, avoid?: Geometry): Promise<RunResult> => {
    const got = await lamps(must, avoid);
    const kept = new Set(got.with.map((p) => p.id));
    expect(got.with.length).toBeGreaterThan(3);
    expect(got.with.length).toBeLessThan(got.without.length);
    for (const p of got.with) expect(holds(p)).toBe(true);
    for (const p of got.without) if (!kept.has(p.id)) expect(holds(p)).toBe(false);
    return got.run;
  };
  const corners = (p: Piece): Vec3[] => {
    const out: Vec3[] = [];
    for (const x of [-0.08, 0.08]) for (const y of [-0.08, 0.08]) for (const z of [-0.3, 0]) out.push(pointIn(p.pose, [x, y, z]));
    return [...out, pointIn(p.pose, [0, 0, -0.15])];
  };
  /** Least distance from a segment to the lamp's solid box, by dense sampling refined round the best. */
  const distance = (p: Piece, a: Vec3, b: Vec3): number => {
    const box = boxesOf("", p.type, p.pose)[0].box;
    const at = (t: number): number => {
      const d = add(add(a, add(b, a, -1), t), box.c, -1);
      return norm(box.axes.map((ax, k) => Math.max(0, Math.abs(dot(d, ax)) - box.half[k])) as unknown as Vec3);
    };
    let [best, where] = [Infinity, 0];
    for (let i = 0; i <= 2000; i++) if (at(i / 2000) < best) [best, where] = [at(i / 2000), i / 2000];
    for (let i = -200; i <= 200; i++) best = Math.min(best, at(Math.min(1, Math.max(0, where + i / 400000))));
    return best;
  };

  it("upright: the piece's axis within an angle of the world's up", async () => {
    const deg = (v: Vec3): number => (Math.acos(Math.min(1, Math.max(-1, v[1]))) * 180) / Math.PI;
    await exact([{ rule: "upright", within: 50, axis: [0, 0, 1] }], (p) => deg(p.pose.z) <= 50);
    await exact([{ rule: "upright", within: 80 }], (p) => deg(p.pose.y) <= 80);
  });

  it("inside and outside: the eight corners and the centre of the solids' box", async () => {
    const region = { fn: "sub", args: [X, 1] };
    await exact([{ rule: "inside", region }], (p) => corners(p).every((c) => c[0] > 1));
    await exact([{ rule: "outside", region }], (p) => corners(p).every((c) => c[0] <= 1));
    await exact([{ rule: "inside", region }, { rule: "outside", region: { fn: "sub", args: [Y, 1] } }], (p) => corners(p).every((c) => c[0] > 1 && c[1] <= 1));
  });

  it("a region no corner reaches is still seen at the centre of the box", async () => {
    // A ball of 5 cm round the middle of what the peg at the origin holds.
    const off = { fn: "length", args: [{ fn: "sub", args: [{ fn: "position" }, [0, 0, 0.05]] }] };
    const ball = { fn: "sub", args: [0.05, off] };
    const go = async (rule: "inside" | "outside"): Promise<string[]> => reasons(await attach({ kit: PEGS, rules: [{ from: open, place: [{ piece: "a", socket: "m" }], must: [{ rule, region: ball }] }] }, pegs(2)));
    expect(await go("outside")).toEqual(["outside"]);
    expect(await go("inside")).toEqual(["inside", "inside"]);
  });

  it("conditions together, over turns and an else: a turn that meets all of them is found wherever there is one", async () => {
    const r = rng(6);
    const start = roots(Array.from({ length: 80 }, (_, i) => ({ type: "straight", at: [(i % 9) * 5 - 20, Math.floor(i / 9) * 5 - 20, 0] as Vec3, rot: randomQuat(r) })));
    const turns = [0, 70, 140];
    const holds = (m: Pose): boolean =>
      m.y[1] >= Math.cos((60 * Math.PI) / 180) && [-0.08, 0.08].every((x) => [-0.08, 0.08].every((y) => [-0.3, 0].every((z) => pointIn(m, [x, y, z])[0] > 0.05)));
    const got = await attach(
      {
        kit: PIPES,
        must: [{ rule: "upright", within: 60 }, { rule: "inside", region: { fn: "sub", args: [X, 0.05] } }],
        rules: [{ from: { socket: "under" }, place: [{ piece: "lamp", socket: "mount", turns }], else: { piece: "lamp", socket: "mount", turns: [250] } }],
      },
      start,
    );
    const pieces = readPieces(got.rig, PIPES);
    const mount = socketOf(PIPES.pieces.find((t) => t.id === "lamp")!, "mount");
    const seen = { place: 0, else: 0, none: 0 };
    for (const p of pieces.slice(0, 80)) {
      const lamp = pieces.find((q) => q.parent === p.id);
      const open = worldSocket(p.pose, socketOf(p.type, "under"), 0.9);
      const fits = turns.filter((deg) => holds(joinedPose(open, mount, deg)));
      const other = holds(joinedPose(open, mount, 250));
      if (lamp === undefined) {
        expect([fits, other]).toEqual([[], false]);
        seen.none++;
        continue;
      }
      expect(holds(lamp.pose)).toBe(true);
      const turn = [...turns, 250].find((deg) => norm(add(joinedPose(open, mount, deg).y, lamp.pose.y, -1)) < 1e-3)!;
      expect(turn === 250).toBe(fits.length === 0);
      seen[turn === 250 ? "else" : "place"]++;
    }
    expect(Math.min(seen.place, seen.else, seen.none)).toBeGreaterThan(0);
  });

  it("a wave far larger than one reading of the regions keeps exactly the places inside", async () => {
    // Two pegs in three hold a piece: x runs 0 to 5999, and cos(2 pi x / 3) is 1, -0.5, -0.5.
    const wave = { fn: "cos", args: [{ fn: "mul", args: [X, (2 * Math.PI) / 3] }] };
    const got = await attach({ kit: PEGS, rules: [{ from: open, place: [{ piece: "a", socket: "m" }], must: [{ rule: "outside", region: wave }] }], maxPieces: 9000 }, pegs(6000));
    const at = readPieces(got.rig, PEGS).filter((p) => p.type.id === "a").map((p) => Math.round(p.pose.p[0])).sort((x, y) => x - y);
    expect(at).toEqual(Array.from({ length: 6000 }, (_, i) => i).filter((i) => i % 3 !== 0));
  });

  it("regions are read as the wave reaches its places, not for all a full budget leaves", async () => {
    const add = vi.spyOn(SampleGeometry.prototype, "add");
    try {
      const go = async (max: number): Promise<number> => {
        add.mockClear();
        const got = await attach({ kit: PEGS, limits: [{ tag: "a", max }], rules: [{ from: open, place: [{ piece: "a", socket: "m" }], must: [{ rule: "inside", region: 1 }] }] }, pegs(6000));
        expect(tally(got.rig)).toEqual(max === 0 ? {} : { a: max });
        return add.mock.calls.length;
      };
      expect(await go(0)).toBe(0);
      expect(await go(20)).toBeLessThan(600);
    } finally {
      add.mockRestore();
    }
  });

  it("a region that cannot be read is an error even when no place gets as far as reading it", async () => {
    const go = (region: unknown): Promise<unknown> =>
      attach({ kit: PEGS, limits: [{ tag: "a", max: 0 }], rules: [{ from: open, place: [{ piece: "a", socket: "m" }], must: [{ rule: "inside", region }] as RigMust[] }] }, pegs(3));
    await expect(go({ fn: "attribute", name: "nope" })).rejects.toThrow(/nope/);
    await expect(go({ fn: "position" })).rejects.toThrow(/region/);
  });

  it("each region refusal names the region that refused it", async () => {
    const got = await attach(
      { kit: PEGS, rules: [{ from: open, place: [{ piece: "a", socket: "m" }], must: [{ rule: "inside", region: 1 }, { rule: "outside", region: 1 }] }] },
      pegs(1),
    );
    expect(reasons(got)).toEqual(["outside"]);
  });

  it("clearOfPath with a radius: the distance to every segment", async () => {
    const points: Vec3[] = [[-12, -9, 1], [0, 0, 0.5], [4, 3, -0.5], [12, 9, 0]];
    const least = (p: Piece): number => Math.min(...points.slice(1).map((b, i) => distance(p, points[i], b)));
    await exact([{ rule: "clearOfPath", radius: 1.5 }], (p) => least(p) >= 1.5 - 1e-5, path(...points));
  });

  it("clearOfPath with a section: an upright box carried along each segment and past its ends", async () => {
    const points: Vec3[] = [[-12, -8, 1], [0, 0, 0], [12, 2, -1]];
    const enters = (p: Piece): boolean => points.slice(1).some((b, i) => {
      const a = points[i];
      const d = add(b, a, -1);
      const len = norm(d);
      const z: Vec3 = [d[0] / len, d[1] / len, d[2] / len];
      const flat = Math.hypot(z[0], z[2]);
      const x: Vec3 = [z[2] / flat, 0, -z[0] / flat];
      const y: Vec3 = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
      expect(y[1]).toBeGreaterThan(0);
      const c: Vec3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
      return penetration({ c, axes: [x, y, z], half: [1.5, 0.75, len / 2 + 1.5] }, boxesOf("", p.type, p.pose)[0].box) > 1e-5;
    });
    await exact([{ rule: "clearOfPath", width: 3, height: 1.5 }], (p) => !enters(p), path(...points));
  });

  it("minDistance: origin to origin, from the tagged pieces and no others", async () => {
    const got = await lamps([{ rule: "minDistance", tag: "lamp", distance: 1.1 }]);
    const gap = (a: Piece, b: Piece): number => norm(add(a.pose.p, b.pose.p, -1));
    expect(got.with.length).toBeLessThan(got.without.length);
    for (const a of got.with) for (const b of got.with) if (a !== b) expect(gap(a, b)).toBeGreaterThanOrEqual(1.1 - 1e-5);
    // Every one turned away is near one that stayed, and `rejects` says which.
    const pts = got.run.rejects!.attrs.point;
    let n = 0;
    reasons(got.run).forEach((why, i) => {
      if (why !== "minDistance") return;
      n++;
      const id = pts.require("hitId").data.subarray(i * 2, i * 2 + 2).join(",");
      const P = pts.require("P").data.subarray(i * 3, i * 3 + 3);
      const hit = got.with.find((p) => p.id === id)!;
      expect(norm(add([P[0], P[1], P[2]], hit.pose.p, -1))).toBeLessThan(1.1);
    });
    expect(n).toBeGreaterThan(10);
  });

  it("maxRun: metres of structure since the last piece with the tag", async () => {
    // Straights are 2 m; a tee, 1 m through, is what carries them.
    const { rig } = await grow(
      {
        kit: PIPES,
        maxPieces: 40,
        rules: [{ from: { socket: "b" }, pick: "best", place: [{ piece: "straight", socket: "a", weight: 2 }, { piece: "bend", socket: "a", weight: 1, turns: [0] }], must: [{ rule: "maxRun", tag: "turning", metres: 9 }] }],
      },
      roots([{ type: "straight" }]),
    );
    const pieces = readPieces(rig, PIPES);
    const runs: number[] = [];
    let run = 0;
    for (const p of pieces) {
      if (p.type.id === "bend") {
        runs.push(run);
        run = Math.hypot(0.5, 0.7);
      } else run += 2;
      expect(run).toBeLessThanOrEqual(9);
    }
    // As long as allowed: 4 from the root, then 4 after each bend's own 0.86 m.
    expect(runs.length).toBeGreaterThan(1);
    for (const r of runs) expect(r).toBeGreaterThan(7);
  });
});

describe("budgets", () => {
  it("count: at most N per tag, what is already there included, and as many as allowed", async () => {
    const rules: RigRule[] = [{ from: { tag: ["open", "other"] }, place: [{ piece: "a", socket: "m" }, { piece: "b", socket: "m" }] }];
    const first = await attach({ kit: PEGS, rules, limits: [{ tag: "letter", max: 7 }] }, pegs(10));
    expect((tally(first.rig).a ?? 0) + (tally(first.rig).b ?? 0)).toBe(7);
    expect(new Set(reasons(first))).toEqual(new Set(["limit letter"]));
    expect(first.open).toBe(13);
    const second = await attach({ kit: PEGS, rules, limits: [{ tag: "letter", max: 9 }] }, first.rig, 2);
    expect(second.rig.pointCount).toBe(19);
    const all = await attach({ kit: PEGS, rules, limits: [{ max: 12 }] }, pegs(10));
    expect(all.rig.pointCount).toBe(12);
  });

  it("cost: the sum of the pieces' own cost, 1 where a piece has none", async () => {
    const { rig } = await attach(
      { kit: PEGS, rules: [{ from: { tag: ["open", "other"] }, place: [{ piece: "a", socket: "m" }, { piece: "b", socket: "m" }] }], limits: [{ tag: "letter", max: 12, by: "cost" }] },
      pegs(20),
    );
    const n = tally(rig);
    const cost = n.a + n.b * 2.5;
    expect(cost).toBeLessThanOrEqual(12);
    expect(cost).toBeGreaterThan(11);
  });

  it("cost: fractions add up to the budget they were written against", async () => {
    const kit: Kit = { ...PEGS, pieces: PEGS.pieces.map((p) => (p.id === "a" ? { ...p, cost: 0.1 } : p)) };
    const go = async (max: number): Promise<number> =>
      tally((await attach({ kit, rules: [{ from: open, place: [{ piece: "a", socket: "m" }] }], limits: [{ tag: "a", max, by: "cost" }] }, pegs(20))).rig).a;
    // 0.1 + 0.1 + 0.1 is a hair above 0.3 in floating point.
    expect(await go(0.3)).toBe(3);
    expect(await go(1)).toBe(10);
  });

  it("maxPieces and maxWaves stop growth and say so", async () => {
    const line: RigRule[] = [{ from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }] }];
    const a = await grow({ kit: PIPES, rules: line, maxPieces: 6 }, roots([{ type: "straight" }]));
    expect([a.rig.pointCount, a.converged, a.open]).toEqual([7, 0, 1]);
    const b = await grow({ kit: PIPES, rules: line, maxWaves: 4 }, roots([{ type: "straight" }]));
    expect([b.rig.pointCount, b.converged, b.waves, b.open]).toEqual([5, 0, 4, 1]);
    const c = await grow({ kit: PIPES, rules: [{ ...line[0], maxDepth: 3 }], maxPieces: 6 }, roots([{ type: "straight" }]));
    expect([c.rig.pointCount, c.converged, c.open]).toEqual([4, 1, 0]);
  });

  it("the ids of what a rule places do not depend on the budget", async () => {
    const line: RigRule[] = [{ from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }] }];
    const long = byId((await grow({ kit: PIPES, rules: line, maxPieces: 9 }, roots([{ type: "straight" }]))).rig);
    const short = byId((await grow({ kit: PIPES, rules: line, maxPieces: 4 }, roots([{ type: "straight" }]))).rig);
    for (const id of short.keys()) expect(long.has(id)).toBe(true);
  });
});
