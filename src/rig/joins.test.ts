/**
 * Runs that meet, and regions read at points of the piece's own: each held to
 * a reading of the rig made here.
 */
import { describe, expect, it } from "vitest";
import type { Geometry } from "../data/index.js";
import type { Kit, Vec3 } from "./kit.js";
import type { RigMust, RigRule } from "./rules.js";
import {
  type Piece,
  add,
  attach,
  byId,
  conflicts,
  dot,
  grow,
  kitSocket,
  linkRows,
  norm,
  openSockets,
  pointIn,
  ports,
  readLinks,
  readPieces,
  reorder,
  rng,
  roots,
  shuffled,
  worldSocket,
} from "./rig.testsupport.js";

const S = kitSocket;
const TURNS = [0, 90, 180, 270];
const W = 0.3;
/** Pieces of a grid of 2 m: a hub at the middle of a cell, half a metre to each side, and a bar of 1 m from one cell to the next. */
const GRID: Kit = {
  name: "grid-pipes",
  pieces: [
    { id: "bar", tags: ["bar"], solid: [{ center: [0.5, 0, 0], size: [0.998, W, W] }], sockets: [S.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), S.point("b", "end", [1, 0, 0], [1, 0, 0], [0, 1, 0])] },
    { id: "through", tags: ["hub"], solid: [{ center: [0, 0, 0], size: [0.998, W, W] }], sockets: [S.point("a", "hub", [-0.5, 0, 0], [-1, 0, 0], [0, 1, 0]), S.point("b", "hub", [0.5, 0, 0], [1, 0, 0], [0, 1, 0])] },
    {
      id: "corner",
      tags: ["hub"],
      solid: [{ center: [-0.175, 0, 0], size: [0.648, W, W] }, { center: [0, 0, 0.3245], size: [W, W, 0.349] }],
      sockets: [S.point("a", "hub", [-0.5, 0, 0], [-1, 0, 0], [0, 1, 0]), S.point("b", "hub", [0, 0, 0.5], [0, 0, 1], [0, 1, 0])],
    },
    { id: "cap", tags: ["cap"], solid: [{ center: [0.05, 0, 0], size: [0.09, 0.1, 0.1] }], sockets: [S.point("m", "m", [0, 0, 0], [-1, 0, 0], [0, 1, 0])] },
  ],
};
const HUBS = [{ piece: "through", socket: "a" }, { piece: "corner", socket: "a", turns: TURNS }];
const BOTH = ["end", "hub"];
const rules = (o: Partial<RigRule>): RigRule[] => [
  { from: { tag: "end" }, place: HUBS, ...o },
  { from: { tag: "hub" }, priority: 1, place: [{ piece: "bar", socket: "a" }], ...o },
];
const axis = (index: number): object => ({ fn: "component", args: [{ fn: "position" }], index });
/** Inside a cube of `n` cells. */
const hall = (n: number): RigMust[] => [0, 1, 2].flatMap((a) => [{ rule: "inside", region: { fn: "add", args: [axis(a), 0.01] } }, { rule: "outside", region: { fn: "sub", args: [axis(a), n * 2 + 0.01] } }] as unknown as RigMust[]);
/** Hubs in cells of their own. */
function scatter(n: number, many: number, seed: number): Geometry {
  const cells = shuffled(n ** 3, rng(seed)).slice(0, many);
  return roots(cells.map((c, i) => ({ type: i % 2 === 0 ? "corner" : "through", seed: i, at: [c % n, Math.floor(c / n) % n, Math.floor(c / n / n)].map((v) => v * 2 + 1) as unknown as Vec3 })));
}

interface End {
  readonly piece: Piece;
  readonly socket: string;
  readonly at: Vec3;
  readonly out: Vec3;
}
/** Every point socket nothing is joined by, closures not asked. */
function looseEnds(pieces: readonly Piece[]): End[] {
  const taken = new Set(pieces.flatMap((p) => [`${p.id} ${p.ownSocket}`, `${p.parent} ${p.parentSocket}`]));
  return pieces.flatMap((piece) => piece.type.sockets.filter((s) => !taken.has(`${piece.id} ${s.id}`)).map((s) => ({ piece, socket: s.id, ...worldSocket(piece.pose, s) })));
}
const meet = (a: End, b: End): boolean => a.piece !== b.piece && norm(add(a.at, b.at, -1)) < 1e-3 && dot(a.out, b.out) < -0.999;
const key = (e: End): string => `${e.piece.id} ${e.socket}`;

/** The closures as pairs of loose ends, every one checked to stand where its two pieces meet. */
function closed(rig: Geometry, ends: readonly End[], pieces: readonly Piece[]): string[] {
  return readLinks(rig, pieces).map((l) => {
    expect(l.kind).toBe("closure");
    expect(norm(add(l.from, l.to, -1))).toBeLessThan(1e-3);
    const pair = [l.a, l.b].map((piece, e) => ends.find((x) => x.piece.id === piece.id && norm(add(x.at, e === 0 ? l.from : l.to, -1)) < 1e-3)!);
    expect(pair.every((x) => x !== undefined), "a closure on a socket something is joined to").toBe(true);
    expect(meet(pair[0], pair[1])).toBe(true);
    return pair.map(key).sort().join(" | ");
  });
}

describe("joins", () => {
  // Two hubs with one cell between them, in line.
  const facing = roots([{ type: "through", at: [0, 0, 0], seed: 1 }, { type: "through", at: [4, 0, 0], seed: 2 }]);

  it("closes the gap between two runs, and leaves both ends open without it", async () => {
    for (const joins of [undefined, BOTH]) {
      const { rig } = await grow({ kit: GRID, ...(joins && { joins }), rules: rules({ maxDepth: 2 }) }, facing, 3);
      const pieces = readPieces(rig, GRID);
      const pairs = looseEnds(pieces).flatMap((a, i, all) => all.slice(i + 1).filter((b) => meet(a, b)));
      if (joins !== undefined) expect(pairs).toHaveLength(1);
      expect(readLinks(rig, pieces)).toHaveLength(joins === undefined ? 0 : 1);
    }
  });

  it("takes a piece that joins two ends before any other, whatever the weights", async () => {
    const place = [{ piece: "through", socket: "a", weight: 1e-6 }, { piece: "corner", socket: "a", turns: TURNS, weight: 1000 }];
    for (let seed = 0; seed < 20; seed++) {
      const { rig } = await grow({ kit: GRID, rules: [{ from: { tag: "end" }, place, maxDepth: 2 }, { from: { tag: "hub" }, place: [{ piece: "bar", socket: "a" }], maxDepth: 2 }], joins: BOTH }, facing, seed);
      const middle = readPieces(rig, GRID).filter((p) => norm(add(p.pose.p, [2, 0, 0], -1)) < 1e-3);
      expect(middle.map((p) => p.type.id)).toEqual(["through"]);
    }
  });

  it("joins two ends only when it names the tags of both", async () => {
    // A hub's socket on a bar's end is what closes here.
    for (const [joins, n] of [[["end"], 0], [["hub"], 0], [["m"], 0], [BOTH, 1]] as const) {
      expect((await grow({ kit: GRID, joins, rules: rules({ maxDepth: 2 }) }, facing, 3)).rig.primitiveCount).toBe(n);
    }
  });

  it("in a crowded hall with retreats: every closure is two ends that meet, none that meet is missed, and nothing overlaps", async () => {
    let made = 0;
    let [loose, before] = [0, 0];
    for (let seed = 0; seed < 25; seed++) {
      const from = scatter(5, 10, seed);
      const must = hall(5);
      const { rig } = await grow({ kit: GRID, must, joins: BOTH, rules: rules({ retreat: seed % 3 }) }, from, seed);
      const pieces = readPieces(rig, GRID);
      const ends = looseEnds(pieces);
      const pairs = closed(rig, ends, pieces);
      expect(new Set(pairs.flatMap((p) => p.split(" | "))).size).toBe(pairs.length * 2);
      const all = ends.flatMap((a, i) => ends.slice(i + 1).filter((b) => meet(a, b)).map((b) => [key(a), key(b)].sort().join(" | ")));
      expect([...pairs].sort()).toEqual(all.sort());
      expect(conflicts(pieces)).toEqual([]);
      made += pairs.length;
      loose += ends.length - pairs.length * 2;
      before += looseEnds(readPieces((await grow({ kit: GRID, must, rules: rules({ retreat: seed % 3 }) }, from, seed)).rig, GRID)).length;
    }
    expect(made).toBeGreaterThan(50);
    expect(loose).toBeLessThan(before * 0.75);
  });

  it("does not depend on the order of the input", async () => {
    for (let seed = 0; seed < 8; seed++) {
      const from = scatter(5, 10, seed);
      const run = async (geo: Geometry) => {
        const { rig } = await grow({ kit: GRID, must: hall(5), joins: BOTH, rules: rules({ retreat: 1 }) }, geo, seed);
        return { pieces: [...byId(rig)].sort(), links: linkRows(readLinks(rig, readPieces(rig, GRID))).sort() };
      };
      expect(await run(reorder(from, shuffled(10, rng(seed + 99))))).toEqual(await run(from));
    }
  });

  it("leaves nothing for a later pass to put on ends that met", async () => {
    const { rig, bodies, volumes } = await grow({ kit: GRID, must: hall(4), joins: BOTH, rules: rules({ retreat: 1 }) }, scatter(4, 6, 2), 2);
    const pieces = readPieces(rig, GRID);
    const pairs = closed(rig, looseEnds(pieces), pieces);
    expect(pairs.length).toBeGreaterThan(0);
    const open = await openSockets({ kit: GRID, from: { tag: BOTH } }, { rig });
    expect(open.pointCount).toBe(looseEnds(pieces).length - pairs.length * 2);
    const capped = await attach({ kit: GRID, rules: [{ from: { tag: BOTH }, place: [{ piece: "cap", socket: "m" }] }] }, { rig, bodies, volumes } as never, 1);
    expect(capped.rig.pointCount - rig.pointCount).toBeLessThanOrEqual(open.pointCount);
  });

  /** A stub to grow from, and ways of reaching another end from it. */
  const box = (at: Vec3): { center: Vec3; size: Vec3 } => ({ center: at, size: [0.1, 0.1, 0.1] });
  const e = (id: string, at: Vec3, out: Vec3): Kit["pieces"][number]["sockets"][number] => S.point(id, "e", at, out, [0, 1, 0]);
  const ENDS: Kit = {
    name: "ends",
    pieces: [
      { id: "m", tags: [], solid: [box([-0.5, 0, 0])], sockets: [e("o", [0, 0, 0], [1, 0, 0])] },
      { id: "up", tags: [], solid: [box([0.5, 1, 0])], sockets: [e("o", [0, 0, 0], [-1, 0, 0])] },
      { id: "dn", tags: [], solid: [box([0.5, -1, 0])], sockets: [e("o", [0, 0, 0], [-1, 0, 0])] },
      { id: "mount", tags: [], solid: [], sockets: [S.point("o", "mount", [0, 0, 0], [1, 0, 0], [0, 1, 0])] },
      { id: "wall", tags: [], solid: [], sockets: [S.face("f", "wall", [0, -0.5, 0.5], [1, 0, 0], [0, 1, 0], [1, 1])] },
      { id: "long", tags: [], solid: [box([0.5, 0, 0])], sockets: [S.point("a", "s", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), e("b", [1, 0, 0], [1, 0, 0])] },
      { id: "short", tags: [], solid: [box([0.25, 0, 0])], sockets: [S.point("a", "s", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), e("b", [0.5, 0, 0], [1, 0, 0])] },
      { id: "twin", tags: [], solid: [], sockets: [e("p", [0, 0, 0], [1, 0, 0]), e("q", [0, 0, 1], [1, 0, 0])] },
      { id: "back", tags: [], solid: [box([0.5, 0, 0.5])], sockets: [e("a", [0, 0, 0], [-1, 0, 0]), e("b", [0, 0, 1], [-1, 0, 0])] },
      { id: "stop", tags: [], solid: [box([0.25, 0, 0])], sockets: [e("a", [0, 0, 0], [-1, 0, 0])] },
    ],
  };
  const uneven = (a: string, b: string, socket = "a"): RigRule["place"] => [{ piece: a, socket, weight: 1e-3 }, { piece: b, socket, weight: 1000 }];

  it("of three ends at one spot joins the same two, whatever order they came in", async () => {
    const three = roots(["m", "up", "dn"].map((type, i) => ({ type, seed: i + 1 })));
    const joined = new Set<string>();
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const { rig } = await grow({ kit: ENDS, joins: ["e"], rules: [{ from: { tag: "mount" }, place: [{ piece: "stop", socket: "a" }] }] }, reorder(three, order), 1);
      const links = readLinks(rig, readPieces(rig, ENDS));
      expect(links).toHaveLength(1);
      joined.add([links[0].a.type.id, links[0].b.type.id].sort().join());
    }
    expect([...joined]).toHaveLength(1);
  });

  it("tries what reaches an end first from any socket: one that may not meet itself, a face, and back to the piece it is on", async () => {
    for (let seed = 0; seed < 10; seed++) {
      for (const from of ["mount", "wall"]) {
        const { rig } = await grow({ kit: ENDS, joins: ["e"], rules: [{ from: { tag: from }, place: uneven("long", "short") }] }, roots([{ type: from }, { type: "up", at: [1, 0, 0], seed: 1 }]), seed);
        expect(rig.primitiveCount, from).toBe(1);
      }
      const { rig } = await grow({ kit: ENDS, joins: ["e"], rules: [{ from: { socket: "p" }, place: uneven("back", "stop") }] }, roots([{ type: "twin" }]), seed);
      expect(rig.primitiveCount, "back").toBe(1);
    }
  });

  it("has converged when all that is left has met", async () => {
    const run = (o: object) => grow({ kit: ENDS, joins: ["e"], rules: [{ from: { tag: ["mount", "e"] }, place: [{ piece: "long", socket: "a" }] }], ...o }, roots([{ type: "mount" }, { type: "up", at: [1, 0, 0], seed: 1 }]), 1);
    const free = await run({ rules: [{ from: { tag: "mount" }, place: [{ piece: "long", socket: "a" }] }] });
    expect(free.converged).toBe(1);
    const capped = await run({ rules: [{ from: { piece: ["mount", "long"] }, place: [{ piece: "long", socket: "a" }] }], maxWaves: 1 });
    expect([capped.converged, capped.rig.primitiveCount]).toEqual([1, 1]);
  });

  it("never tries an option of no weight, a region being read or not", async () => {
    const swing = { type: "hinge" as const, axis: [0, 0, 1] as Vec3, min: -10, max: 10 };
    const jointed: Kit = {
      name: "jointed",
      pieces: [
        { id: "root", tags: [], solid: [], sockets: [S.point("o", "e", [0, 0, 0], [1, 0, 0], [0, 1, 0], { joint: swing } as never)] },
        { id: "never", tags: [], solid: [], sockets: [S.point("a", "s", [0, 0, 0], [-1, 0, 0], [0, 1, 0], { joint: swing } as never)] },
        ...ENDS.pieces.filter((p) => p.id === "long" || p.id === "short"),
      ],
    };
    const place = [{ piece: "long", socket: "a", weight: 1000 }, { piece: "short", socket: "a", weight: 1e-3 }, { piece: "never", socket: "a", weight: 0 }];
    const must = [{ rule: "outside", region: { fn: "sub", args: [axis(0), 0.6] }, at: [[0.9, 0, 0], [0.4, 0, 0]] }] as unknown as RigMust[];
    await expect(grow({ kit: jointed, joins: ["e"], must, rules: [{ from: { piece: "root" }, place }] }, roots([{ type: "root" }]), 1)).resolves.toBeDefined();
  });

  it("names the tags there are when it is given another", async () => {
    await expect(grow({ kit: GRID, joins: ["hubs"], rules: rules({}) }, facing)).rejects.toThrow(/param "joins" names "hubs".*did you mean "hub"/);
  });
});

describe("a region read at points of the piece", () => {
  const region = { fn: "sub", args: [axis(0), 3.2] };
  const grown = async (must: unknown[]): Promise<Piece[]> => readPieces((await grow({ kit: GRID, rules: [{ from: { socket: "b" }, place: [{ piece: "through", socket: "a" }, { piece: "bar", socket: "a" }], must: must as RigMust[], maxDepth: 6 }] }, roots([{ type: "through", at: [0, 0, 0] }]), 4)).rig, GRID);

  it("asks at those points and nowhere else", async () => {
    // Whatever stands must have the point on the right side; the next piece did not.
    const at: Vec3 = [0.25, 0, 0];
    const pieces = await grown([{ rule: "outside", region, at: [at] }]);
    const far = Math.max(...pieces.map((p) => pointIn(p.pose, at)[0]));
    expect(pieces.length).toBeGreaterThan(2);
    expect(far).toBeLessThanOrEqual(3.2);
    // Its box is past the line, which is what the corners would have refused.
    const box = await grown([{ rule: "outside", region }]);
    expect(box.length).toBeLessThan(pieces.length);
  });

  it("reads each region of a rule at its own points", async () => {
    const both = await grown([{ rule: "outside", region, at: [[0.25, 0, 0]] }, { rule: "outside", region }, { rule: "inside", region: 1, at: [[9, 9, 9]] }]);
    expect(both.length).toBe((await grown([{ rule: "outside", region }])).length);
  });

  it("holds for a port on both of its sides", async () => {
    // The middle of the cell on each side: a crossing needs both open.
    const at: Vec3[] = [[0.5, 0, 0], [-0.5, 0, 0]];
    const run = (must: unknown[]) => ports({ kit: GRID, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8], must, rules: [{ at: { cells: 2 }, place: [{ piece: "cap", socket: "m" }] }] } as never);
    const z = { fn: "sub", args: [axis(2), 4] };
    const [all, some] = [await run([]), await run([{ rule: "inside", region: z, at }])];
    const count = (g: Geometry): number => g.pointCount;
    expect(count(some.rig)).toBeGreaterThan(0);
    expect(count(some.rig)).toBeLessThan(count(all.rig));
    for (const p of readPieces(some.rig, GRID)) expect(pointIn(p.pose, at[0])[2]).toBeGreaterThan(4);
  });

  it("refuses points it cannot read", async () => {
    for (const at of [[], [[0, 0]], [0, 0, 0], "middle"]) await expect(grown([{ rule: "inside", region: 1, at }])).rejects.toThrow(/must\[0\]\.at.*\[x, y, z\]/);
  });
});
