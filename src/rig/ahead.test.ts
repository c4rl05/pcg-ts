/** Looking ahead: every hub held to a reading, made here, of what stood when it was placed. */
import { describe, expect, it } from "vitest";
import type { Geometry } from "../data/index.js";
import type { Kit, Vec3 } from "./kit.js";
import type { RigMust, RigRule } from "./rules.js";
import { type Piece, type VolumeBox, add, attach, conflicts, dot, grow, kitSocket, link, norm, penetration, poseOf, ports, readPieces, rng, roots, shuffled, volumeBox, volumeCloud, worldBox, worldSocket } from "./rig.testsupport.js";

const S = kitSocket;
const TURNS = [0, 90, 180, 270];
const W = 0.3;
/** A grid of 2 m: a hub reaches half a metre from the middle of its cell, and a bar spans the metre to the next. */
const GRID: Kit = {
  name: "ahead-pipes",
  pieces: [
    { id: "bar", tags: ["bar"], solid: [{ center: [0.5, 0, 0], size: [0.998, W, W] }], sockets: [S.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), S.point("b", "end", [1, 0, 0], [1, 0, 0], [0, 1, 0])] },
    { id: "through", tags: ["hub"], solid: [{ center: [0, 0, 0], size: [0.998, W, W] }], sockets: [S.point("a", "hub", [-0.5, 0, 0], [-1, 0, 0], [0, 1, 0]), S.point("b", "hub", [0.5, 0, 0], [1, 0, 0], [0, 1, 0])] },
    {
      id: "corner",
      tags: ["hub"],
      solid: [{ center: [-0.175, 0, 0], size: [0.648, W, W] }, { center: [0, 0, 0.3245], size: [W, W, 0.349] }],
      sockets: [S.point("a", "hub", [-0.5, 0, 0], [-1, 0, 0], [0, 1, 0]), S.point("b", "hub", [0, 0, 0.5], [0, 0, 1], [0, 1, 0])],
    },
  ],
};
/** From a hub's socket to the middle of the next cell. */
const NEXT = 1.5;
const LOOK: RigMust = { rule: "ahead", metres: NEXT };
const HUBS = [{ piece: "through", socket: "a" }, { piece: "corner", socket: "a", turns: TURNS }];
const rules = (hub: Partial<RigRule>, bar: Partial<RigRule> = {}): RigRule[] => [
  { from: { tag: "end" }, place: HUBS, ...hub },
  { from: { tag: "hub" }, priority: 1, place: [{ piece: "bar", socket: "a" }], ...bar },
];
const axis = (index: number): object => ({ fn: "component", args: [{ fn: "position" }], index });
const past = (index: number, at: number): object => ({ fn: "sub", args: [axis(index), at] });
/** Six slabs a cell thick round a cube of `n` cells. */
const walls = (n: number): VolumeBox[] => [0, 1, 2].flatMap((a) => [-1, n * 2 + 1].map((v) => ({ at: [0, 1, 2].map((q) => (q === a ? v : n)) as unknown as Vec3, size: [0, 1, 2].map((q) => (q === a ? 1.9 : n * 2 + 4)) as unknown as Vec3 })));
function scatter(n: number, many: number, seed: number): Geometry {
  return roots(shuffled(n ** 3, rng(seed)).slice(0, many).map((c, i) => ({ type: i % 2 === 0 ? "corner" : "through", seed: i, at: [c % n, Math.floor(c / n) % n, Math.floor(c / n / n)].map((v) => v * 2 + 1) as unknown as Vec3 })));
}
interface End { readonly piece: Piece; readonly at: Vec3; readonly out: Vec3 }
function looseEnds(pieces: readonly Piece[]): End[] {
  const taken = new Set(pieces.flatMap((p) => [`${p.id} ${p.ownSocket}`, `${p.parent} ${p.parentSocket}`]));
  return pieces.flatMap((piece) => piece.type.sockets.filter((s) => !taken.has(`${piece.id} ${s.id}`)).map((s) => ({ piece, ...worldSocket(piece.pose, s) })));
}
const hubs = (pieces: readonly Piece[]): Piece[] => pieces.filter((p) => p.type.id !== "bar" && p.ownSocket !== "");
const exitsOf = (p: Piece) => p.type.sockets.filter((s) => s.id !== p.ownSocket).map((s) => worldSocket(p.pose, s));

describe("ahead", () => {
  it("in a crowded hall: every hub placed led to a free cell, or to an end that may join it", async () => {
    let [seen, answered] = [0, 0];
    const size = { looking: 0, plain: 0 };
    for (let seed = 0; seed < 20; seed++) {
      const from = scatter(5, 8, seed);
      const slabs = walls(5);
      const joins = seed % 2 === 0 ? { joins: ["end", "hub"] } : {};
      const inputs = { rig: from, volumes: volumeCloud(slabs) };
      const looking = (await grow({ kit: GRID, ...joins, rules: rules({ must: [LOOK] }) }, inputs, seed)).rig;
      const pieces = readPieces(looking, GRID);
      const plain = (await grow({ kit: GRID, ...joins, rules: rules({}) }, inputs, seed)).rig;
      expect(conflicts(pieces)).toEqual([]);
      for (const p of hubs(pieces)) {
        const earlier = pieces.filter((q) => q.order < p.order);
        const open = looseEnds(earlier).filter((e) => e.piece.id !== p.parent || e.piece.type.id !== "bar");
        for (const e of exitsOf(p)) {
          seen++;
          const cube = worldBox(poseOf(add(e.at, e.out, NEXT), [0, 0, 0, 1]), { center: [0, 0, 0], size: [0.1, 0.1, 0.1] });
          const blocked = [...earlier.flatMap((q) => q.type.solid!.map((b) => worldBox(q.pose, b))), ...slabs.map(volumeBox)].some((b) => penetration(cube, b) > 1e-3);
          if (!blocked) continue;
          const facing = open.some((o) => {
            const d = add(o.at, e.at, -1);
            const along = dot(d, e.out);
            return dot(o.out, e.out) < -0.999 && along > -1e-3 && along < NEXT + 1e-3 && norm(add(d, e.out, -along)) < 1e-3;
          });
          expect(facing && seed % 2 === 0, `hub ${p.id} leads into something`).toBe(true);
          answered++;
        }
      }
      size.looking += looking.pointCount;
      size.plain += plain.pointCount;
    }
    expect(seen).toBeGreaterThan(300);
    expect(answered).toBeGreaterThan(5);
    // Runs that see where they are going get farther before they stop.
    expect(size.looking, JSON.stringify(size)).toBeGreaterThan(size.plain * 2);
  });

  it("does not turn towards a closed region, which the point past the socket is read in", async () => {
    let [over, crossed] = [0, 0];
    for (let seed = 0; seed < 12; seed++) {
      const run = async (must: RigMust[]): Promise<Piece[]> => readPieces((await grow({ kit: GRID, rules: rules({ must, maxDepth: 9 }, { maxDepth: 9 }) }, scatter(3, 3, seed), seed)).rig, GRID);
      const region = past(0, 6) as never;
      for (const p of hubs(await run([{ rule: "outside", region, ahead: NEXT }]))) for (const e of exitsOf(p)) if (add(e.at, e.out, NEXT)[0] > 6) over++;
      for (const p of hubs(await run([]))) for (const e of exitsOf(p)) if (add(e.at, e.out, NEXT)[0] > 6) crossed++;
    }
    expect(over).toBe(0);
    expect(crossed).toBeGreaterThan(5);
  });

  it("looks at reserved room and the border of a block, and no farther than its metres", async () => {
    const from = roots([{ type: "bar", at: [0, 0, 0] }]);
    const only = [{ piece: "through", socket: "a" }];
    // The bar ends at 1, so the hub's far socket is at 2 and the next cell's middle at 3.5.
    const count = async (o: Partial<VolumeBox> | undefined, must: RigMust): Promise<number> =>
      readPieces((await grow({ kit: GRID, rules: [{ from: { socket: "b" }, place: only, must: [must], maxDepth: 2 }] }, { rig: from, ...(o && { volumes: volumeCloud([{ at: [3.5, 0, 0], size: [0.2, 0.2, 0.2], ...o }]) }) }, 1)).rig, GRID).length;
    expect(await count(undefined, LOOK)).toBe(3);
    expect(await count({}, LOOK)).toBe(1);
    expect(await count({ kind: "reserved" }, LOOK)).toBe(1);
    expect(await count({}, { rule: "ahead", metres: 1.2 })).toBe(3);
    expect(await count({}, { rule: "ahead", metres: 1.2, size: 0.6 })).toBe(1);
  });

  it("asks nothing of a piece as deep as growth goes", async () => {
    const from = roots([{ type: "bar", at: [0, 0, 0] }]);
    for (const must of [LOOK, { rule: "outside", region: 1, ahead: NEXT }] as RigMust[]) {
      for (const [maxDepth, n] of [[1, 2], [2, 1]]) {
        const { rig } = await grow({ kit: GRID, rules: [{ from: { socket: "b" }, place: [{ piece: "through", socket: "a" }], must: [must], maxDepth }] }, { rig: from, volumes: volumeCloud([{ at: [3.5, 0, 0], size: [0.2, 0.2, 0.2] }]) }, 1);
        expect(rig.pointCount).toBe(n);
      }
    }
  });

  it("takes no end for room that a piece on a joint could not join", async () => {
    // Ends at 1 and 2.8 face each other, with the cube looked in inside the second bar.
    const from = roots([{ type: "bar", at: [0, 0, 0], seed: 1 }, { type: "bar", at: [2.8, 0, 0], seed: 2 }]);
    for (const [joint, n] of [[undefined, 3], [{ type: "hinge", axis: [0, 0, 1], min: -1, max: 1 }, 2]] as const) {
      const kit = { ...GRID, name: `ahead-${n}`, pieces: GRID.pieces.map((p) => (p.id === "through" && joint !== undefined ? { ...p, sockets: [{ ...p.sockets[0], joint }, p.sockets[1]] } : p)) } as unknown as Kit;
      const { rig } = await grow({ kit, joins: ["end", "hub"], rules: [{ from: { socket: "b", piece: "bar" }, place: [{ piece: "through", socket: "a" }], must: [LOOK] }, { from: { tag: "hub" }, place: [{ piece: "bar", socket: "a" }], chance: 0 }] }, from, 1);
      expect(readPieces(rig, kit).filter((p) => p.type.id === "through" && p.pose.p[0] < 2).length).toBe(n - 2);
    }
  });

  it("gives the same rig again, retreats and all", async () => {
    const run = async () => readPieces((await grow({ kit: GRID, joins: ["end", "hub"], rules: rules({ must: [LOOK], retreat: 1 }) }, { rig: scatter(4, 6, 3), volumes: volumeCloud(walls(4)) }, 5)).rig, GRID).map((p) => `${p.id} ${p.type.id} ${p.pose.p.join()}`);
    expect(await run()).toEqual(await run());
  });

  it("is refused where nothing grows on, and where it cannot be read", async () => {
    const from = scatter(2, 1, 1);
    const one = (must: unknown) => grow({ kit: GRID, rules: rules({ must: [must as RigMust] }) }, from, 1);
    await expect(one({ rule: "ahead" })).rejects.toThrow(/must\[0\]\.metres/);
    await expect(one({ rule: "ahead", metres: 0 })).rejects.toThrow(/above 0/);
    await expect(one({ rule: "inside", region: 1, at: [[0, 0, 0]], ahead: 1 })).rejects.toThrow(/both "at" and "ahead"/);
    for (const must of [LOOK, { rule: "inside", region: 1, ahead: 1 }] as RigMust[]) {
      await expect(attach({ kit: GRID, rules: rules({ must: [must] }) }, from, 1)).rejects.toThrow(/It is for rigGrow/);
      await expect(link({ kit: GRID, rules: [{ from: { tag: "hub" }, distance: [1, 3], must: [must] }] } as never, from, 1)).rejects.toThrow(/ahead/);
      await expect(ports({ kit: GRID, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8], must: [must], rules: [{ at: { cells: 2 }, place: [{ piece: "through", socket: "a" }] }] } as never)).rejects.toThrow(/ahead/);
    }
  });
});
