/**
 * Nothing overlaps, joins meet, and what is left empty had to be: the three
 * promises about WHERE pieces are, each worked out again from the rig's own
 * columns by brute force (see `rig.testsupport.ts`).
 */
import { describe, expect, it } from "vitest";
import { type Kit, type Vec3 } from "./kit.js";
import type { RigRule } from "./rules.js";
import {
  bodyCloud,
  type Piece,
  PIPES,
  PIPE_RULES,
  type Quat,
  RODS,
  ROD_RULES,
  type RunResult,
  add,
  attach,
  axisQuats,
  boxesOf,
  conflicts,
  dot,
  grow,
  joinPenetration,
  joinedPose,
  kitSocket,
  mayNotMeet,
  norm,
  penetration,
  poseOf,
  randomQuat,
  readPieces,
  rng,
  roots,
  socketOf,
  volumeCloud,
  type VolumeBox,
  volumeBox,
  worldSocket,
} from "./rig.testsupport.js";

const pipeRoots = (seed: number, turned: boolean): ReturnType<typeof roots> => {
  const r = rng(seed);
  return roots(Array.from({ length: 5 }, (_, i) => ({
    type: "straight",
    at: [(i % 3) * 5, r() * 2, Math.floor(i / 3) * 5] as Vec3,
    rot: turned ? randomQuat(r) : undefined,
  })));
};

describe("the brute-force check itself", () => {
  it("sees a pair pushed together, and a pair turned into each other", async () => {
    const { rig } = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 40 }, pipeRoots(1, true));
    expect(conflicts(readPieces(rig, PIPES))).toEqual([]);
    const P = rig.attrs.point.require("P").writable();
    const child = readPieces(rig, PIPES).findIndex((p) => p.type.id === "straight" && p.parent !== "0,0");
    const kept = P[child * 3];
    P[child * 3] += 0.01;
    P[child * 3 + 1] += 0.01;
    P[child * 3 + 2] += 0.01;
    const moved = conflicts(readPieces(rig, PIPES)).length;
    P[child * 3] = kept - 0.01;
    P[child * 3 + 1] -= 0.02;
    P[child * 3 + 2] -= 0.02;
    // One way or the other goes into the parent.
    expect(moved + conflicts(readPieces(rig, PIPES)).length).toBeGreaterThan(0);
  });
});

describe("no overlap", () => {
  for (const seed of [1, 2, 3, 4]) {
    for (const turned of [false, true]) {
      it(`pipes with lamps, seed ${seed}, roots ${turned ? "turned freely" : "square"}`, async () => {
        const a = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 150 }, pipeRoots(seed, turned), seed, false);
        const b = await attach(
          { kit: PIPES, rules: [{ from: { tag: "side" }, at: { every: 0.45 }, place: [{ piece: "lamp", socket: "mount", turns: [0, 30] }] }] },
          a.rig,
          seed + 100,
          false,
        );
        const pieces = readPieces(b.rig, PIPES);
        expect(pieces.length).toBeGreaterThan(100);
        expect(pieces.some((p) => p.type.id === "lamp")).toBe(true);
        expect(conflicts(pieces)).toEqual([]);
      });
    }
  }

  it("rods joined askew, with contact depths, never square to the world", async () => {
    const r = rng(9);
    const start = roots([{ type: "hub", rot: randomQuat(r) }, { type: "hub", at: [6, 1, 2], rot: randomQuat(r) }]);
    const { rig } = await grow({ kit: RODS, rules: ROD_RULES, maxPieces: 250 }, start, 5, false);
    const pieces = readPieces(rig, RODS);
    expect(pieces.length).toBeGreaterThan(200);
    expect(conflicts(pieces)).toEqual([]);
  });

  it("holds far from the origin, where positions are coarse", async () => {
    const r = rng(4);
    const start = roots([{ type: "straight", at: [20000, 300, -15000], rot: randomQuat(r) }]);
    const { rig } = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 80 }, start, 5, false);
    const pieces = readPieces(rig, PIPES);
    expect(pieces.length).toBe(81);
    expect(conflicts(pieces, { tolerance: 0.02 })).toEqual([]);
  });
});

describe("the conflict table", () => {
  const S = kitSocket;
  const kit: Kit = {
    name: "table",
    pieces: [
      { id: "beam", tags: ["beam"], solid: [{ center: [0, 0, 0], size: [10, 0.2, 0.2] }], sockets: [S.rail("under", "side", [-5, -0.1, 0], [0, -1, 0], [0, 0, 1], 10)] },
      { id: "wall", tags: [], solid: [{ center: [0, 0, 0], size: [1, 1, 1] }], sockets: [] },
      { id: "room", tags: [], solid: [], clearance: [{ center: [0, 0, 0], size: [1, 1, 1] }], sockets: [] },
      { id: "solid", tags: [], solid: [{ center: [0, 0, -0.5], size: [0.2, 0.2, 1] }], sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0])] },
      { id: "clear", tags: [], solid: [], clearance: [{ center: [0, 0, -0.5], size: [0.2, 0.2, 1] }], sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0])] },
    ],
  };
  // The candidate fills x, z within 0.1 of 0 and y from -1.1 to -0.1; what it may meet sits at y = -1.
  const put = async (piece: string, other: { piece?: string; volume?: Partial<VolumeBox>; body?: readonly [number, number] }, share = false, claims: string[] = []): Promise<RunResult> => {
    const list = [{ type: "beam", at: [0, 0, 0] as Vec3 }];
    if (other.piece !== undefined) list.push({ type: other.piece, at: [0, -1.4, 0] });
    const volumes = other.volume === undefined ? undefined : volumeCloud([{ at: [0, -1.4, 0], size: [1, 1, 1], ...other.volume }]);
    const rig = roots(list);
    if (other.body !== undefined) rig.attrs.point.add("body", "u32", 2, [...other.body]);
    return attach(
      { kit, claims, rules: [{ name: "it", from: { tag: "side" }, place: [{ piece, socket: "m" }], shareClearance: share }] },
      { rig, bodies: other.body && bodyCloud([other.body]), volumes },
    );
  };
  const cases: [string, Parameters<typeof put>, boolean, string?][] = [
    ["solid against solid", ["solid", { piece: "wall" }], false, "piece"],
    ["solid against clearance", ["solid", { piece: "room" }], false, "piece"],
    ["solid against clearance, sharing", ["solid", { piece: "room" }, true], false, "piece"],
    ["solid against a reservation", ["solid", { volume: { tag: "stage" } }], false, "reserved"],
    ["solid against a claimed reservation", ["solid", { volume: { tag: "stage" } }, false, ["stage"]], true],
    ["solid against a reservation when another tag is claimed", ["solid", { volume: { tag: "stage" } }, false, ["door"]], false, "reserved"],
    ["solid against another body's sweep", ["solid", { volume: { kind: "sweep", body: [7, 9] } }], false, "sweep"],
    ["solid against its own body's sweep", ["solid", { volume: { kind: "sweep", body: [7, 9] }, body: [7, 9] }], true],
    // 0,0 is the body that never moves, so a sweep of it is one nobody named a body for.
    ["solid against a sweep that names no body", ["solid", { volume: { kind: "sweep", body: [0, 0] } }], false, "sweep"],
    ["clearance against solid", ["clear", { piece: "wall" }], false, "piece"],
    ["clearance against clearance", ["clear", { piece: "room" }], false, "piece"],
    ["clearance against clearance, sharing", ["clear", { piece: "room" }, true], true],
    ["clearance against a reservation", ["clear", { volume: { tag: "stage" } }], true],
    ["clearance against another body's sweep", ["clear", { volume: { kind: "sweep", body: [7, 9] } }], false, "sweep"],
  ];
  for (const [name, args, fits, kind] of cases) {
    it(`${name}: ${fits ? "fits" : "refused"}`, async () => {
      const out = await put(...args);
      expect(out.rig.pointCount - (args[1].piece === undefined ? 1 : 2)).toBe(fits ? 1 : 0);
      expect(out.open).toBe(fits ? 0 : 1);
      const rejects = out.rejects!;
      expect(rejects.pointCount).toBe(fits ? 0 : 1);
      if (fits) return;
      expect(rejects.attrs.point.require("reason").getString(0)).toBe("overlap");
      expect(rejects.attrs.point.require("hitKind").getString(0)).toBe(kind);
      const hit = Array.from(rejects.attrs.point.require("hitId").data.subarray(0, 2));
      expect(hit).toEqual(kind === "piece" ? Array.from(out.rig.attrs.point.require("pieceId").data.subarray(2, 4)) : [0, 0]);
    });
  }

  it("keeps one far-off reservation from shrinking the others", async () => {
    // The wall-sized box is entered by 5 mm. A second reservation 100 km away has nothing to do with it.
    const near: VolumeBox = { at: [0, -1.595, 0], size: [1, 1, 1] };
    const go = (list: VolumeBox[]) =>
      attach({ kit, rules: [{ from: { tag: "side" }, place: [{ piece: "solid", socket: "m" }] }] }, { rig: roots([{ type: "beam" }]), volumes: volumeCloud(list) });
    expect((await go([near])).rig.pointCount).toBe(1);
    expect((await go([near, { at: [100000, 0, 0], size: [1, 1, 1] }])).rig.pointCount).toBe(1);
  });
});

describe("contact depths", () => {
  const S = kitSocket;
  // The plug's box goes `deep` metres past its own socket, into whatever it joins.
  const plug = async (deep: number, mine: number, theirs: number): Promise<RunResult> => {
    const kit: Kit = {
      name: "plugs",
      pieces: [
        { id: "beam", tags: [], solid: [{ center: [0, 0, 0], size: [4, 0.4, 0.4] }], sockets: [S.point("s", "side", [0, 0.2, 0], [0, 1, 0], [0, 0, 1], { contact: theirs })] },
        { id: "plug", tags: [], solid: [{ center: [0, 0, (deep - 1) / 2], size: [0.1, 0.1, 1 + deep] }], sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0], { contact: mine })] },
      ],
    };
    return attach({ kit, rules: [{ from: { tag: "side" }, place: [{ piece: "plug", socket: "m" }] }] }, roots([{ type: "beam" }]));
  };
  it("let two pieces enter each other by the sum of the two, and no deeper", async () => {
    for (const [deep, mine, theirs, fits] of [
      [0, 0, 0, true], [0.01, 0, 0, false], [0.03, 0.02, 0.02, true], [0.05, 0.02, 0.02, false], [0.03, 0.04, 0, true], [0.03, 0, 0.04, true], [0.05, 0, 0.04, false],
    ] as const) {
      expect((await plug(deep, mine, theirs)).rig.pointCount).toBe(fits ? 2 : 1);
    }
  });
  it("speak for the pair that joins and for nobody else", async () => {
    const wide = async (at: number): Promise<number> => {
      const kit: Kit = {
        name: "neighbours",
        pieces: [
          { id: "beam", tags: [], solid: [{ center: [0, 0, 0], size: [4, 0.4, 0.4] }], sockets: [S.point("s", "side", [0, 0.2, 0], [0, 1, 0], [0, 0, 1], { contact: 0.05 })] },
          { id: "wide", tags: [], solid: [{ center: [0, 0, -0.48], size: [1, 1, 1.04] }], sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0])] },
        ],
      };
      return (await attach({ kit, maxPieces: 1, rules: [{ from: { tag: "side" }, place: [{ piece: "wide", socket: "m" }] }] }, roots([{ type: "beam" }, { type: "beam", at: [0, at, 0.45] }]))).rig.pointCount;
    };
    // The neighbour's top 0.1 below the join: out of reach. Level with it: entered by 4 cm, and refused.
    expect(await wide(-0.1)).toBe(3);
    expect(await wide(0)).toBe(2);
  });
});

describe("joins", () => {
  const checkJoins = (pieces: readonly Piece[], turnsOf: (p: Piece) => readonly number[], eps = 2e-5): number => {
    const ids = new Map(pieces.map((p) => [p.id, p]));
    let n = 0;
    for (const p of pieces) {
      const parent = ids.get(p.parent);
      if (parent === undefined) continue;
      n++;
      const open = worldSocket(parent.pose, socketOf(parent.type, p.parentSocket), p.at);
      const own = worldSocket(p.pose, socketOf(p.type, p.ownSocket));
      expect(norm(add(open.at, own.at, -1))).toBeLessThan(eps);
      expect(dot(open.out, own.out)).toBeCloseTo(-1, 9);
      // Turns are right-handed about the open socket's out.
      const err = Math.min(...turnsOf(p).map((deg) => norm(add(joinedPose(open, socketOf(p.type, p.ownSocket), deg).y, p.pose.y, -1))));
      expect(err).toBeLessThan(2e-6);
    }
    return n;
  };

  it("meet face to face in all 24 square orientations, at every quarter turn", async () => {
    const quats = axisQuats();
    expect(quats).toHaveLength(24);
    for (const rot of quats) {
      for (const deg of [0, 90, 180, 270]) {
        const { rig } = await grow(
          { kit: PIPES, rules: [{ from: { tag: "end", socket: "b" }, maxDepth: 1, place: [{ piece: "bend", socket: "a", turns: [deg] }] }] },
          roots([{ type: "straight", at: [1.5, -2, 3.25], rot }]),
          1,
          false,
        );
        const pieces = readPieces(rig, PIPES);
        expect(checkJoins(pieces, () => [deg])).toBe(1);
        // Square in, square out: exactly.
        const q = pieces[1].pose;
        for (const c of [...q.x, ...q.y, ...q.z]) expect(Math.min(Math.abs(c), Math.abs(Math.abs(c) - 1))).toBeLessThan(1e-7);
      }
    }
  });

  it("meet at free rotations and free turns, on points and along rails", async () => {
    const r = rng(77);
    for (let k = 0; k < 40; k++) {
      const deg = r() * 720 - 360;
      const at = r() * 1.8;
      const { rig } = await attach(
        {
          kit: PIPES,
          rules: [
            { from: { tag: "side" }, at: [at], place: [{ piece: "lamp", socket: "mount", turns: [deg] }] },
            { from: { tag: "end" }, place: [{ piece: "skew", socket: "b", turns: [deg] }] },
          ],
        },
        roots([{ type: "straight", at: [r() * 50, r() * 50, r() * 50], rot: randomQuat(r) }]),
        k,
        false,
      );
      const pieces = readPieces(rig, PIPES);
      expect(checkJoins(pieces, () => [deg])).toBeGreaterThanOrEqual(3);
      for (const p of pieces) if (p.type.id === "lamp") expect(Math.abs(p.at - at)).toBeLessThanOrEqual(1 / 2048 + 1e-9);
    }
  });

  it("two pieces meant to share a face never refuse each other, wherever they are", async () => {
    const r = rng(5);
    for (let k = 0; k < 150; k++) {
      const far = 10 ** (r() * 5);
      const { rig } = await grow(
        { kit: PIPES, rules: [{ from: { socket: "b" }, maxDepth: 6, place: [{ piece: r() < 0.5 ? "straight" : "skew", socket: "a", turns: [r() * 360] }] }] },
        roots([{ type: "straight", at: [far, -far * r(), far * r()], rot: randomQuat(r) }]),
        k,
      );
      if (rig.pointCount !== 7) {
        // Only a real clash further back may stop it: none can happen to a straight run.
        expect(readPieces(rig, PIPES)[1]?.type.id).toBe("skew");
      }
      expect(rig.pointCount).toBeGreaterThan(2);
    }
  });
});

describe("places along a rail", () => {
  const S = kitSocket;
  const make = (length: number, spacing?: number, capacity?: number): Kit => ({
    name: "rails",
    pieces: [
      { id: "beam", tags: [], solid: [], sockets: [S.rail("r", "side", [-length / 2, 0, 0], [0, -1, 0], [0, 0, 1], length, { ...(spacing === undefined ? {} : { spacing }), ...(capacity === undefined ? {} : { capacity }) })] },
      { id: "dot", tags: ["dot"], solid: [], sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0])] },
    ],
  });
  const at = async (kit: Kit, places: RigRule["at"], seed = 1): Promise<number[]> => {
    const { rig } = await attach({ kit, rules: [{ from: { tag: "side" }, at: places, place: [{ piece: "dot", socket: "m" }] }] }, roots([{ type: "beam" }]), seed, false);
    const pieces = readPieces(rig, kit).filter((p) => p.type.id === "dot");
    for (const p of pieces) expect(Math.abs(p.pose.p[0])).toBeCloseTo(Math.abs(p.at - kit.pieces[0].sockets[0].length! / 2), 5);
    return pieces.map((p) => p.at).sort((a, b) => a - b);
  };
  const near = (got: readonly number[], want: readonly number[]): void => {
    expect(got).toHaveLength(want.length);
    got.forEach((v, i) => expect(Math.abs(v - want[i])).toBeLessThanOrEqual(1 / 2048 + 1e-6));
  };

  it("every: as many as fit a full step apart, centred", async () => {
    near(await at(make(4), { every: 1 }), [0, 1, 2, 3, 4]);
    near(await at(make(4.5), { every: 1 }), [0.25, 1.25, 2.25, 3.25, 4.25]);
    near(await at(make(0.5), { every: 1 }), [0.25]);
  });
  it("count: spread evenly, one in the middle by default", async () => {
    near(await at(make(4), { count: 4 }), [0.5, 1.5, 2.5, 3.5]);
    near(await at(make(4), undefined), [2]);
  });
  it("a list, less what lies past the end", async () => {
    near(await at(make(4), [0, 0.7, 4, 4.1]), [0, 0.7, 4]);
  });
  it("random: on the rail, spread over it, another for another seed", async () => {
    const all: number[] = [];
    for (let s = 0; s < 40; s++) all.push(...(await at(make(4), { random: 5 }, s)));
    expect(all.length).toBeGreaterThan(195);
    expect(Math.min(...all)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...all)).toBeLessThanOrEqual(4);
    expect(new Set(all).size).toBeGreaterThan(150);
    for (let q = 0; q < 4; q++) expect(all.filter((v) => v >= q && v < q + 1).length).toBeGreaterThan(25);
    expect(await at(make(4), { random: 5 }, 3)).toEqual(await at(make(4), { random: 5 }, 3));
  });
  it("spacing keeps children apart and capacity caps them", async () => {
    for (let s = 0; s < 20; s++) {
      const got = await at(make(4, 0.37), { random: 30 }, s);
      expect(got.length).toBeGreaterThan(4);
      for (let i = 1; i < got.length; i++) expect(got[i] - got[i - 1]).toBeGreaterThanOrEqual(0.37 - 1 / 1024);
    }
    expect(await at(make(4, undefined, 3), { every: 0.5 })).toHaveLength(3);
  });
  it("a later pass keeps its distance from what an earlier one put on the rail", async () => {
    const kit = make(4, 0.5, 4);
    const pass = async (rig: ReturnType<typeof roots>, places: RigRule["at"], seed: number): Promise<RunResult> =>
      attach({ kit, rules: [{ from: { tag: "side" }, at: places, place: [{ piece: "dot", socket: "m" }] }] }, rig, seed);
    const first = await pass(roots([{ type: "beam" }]), [1, 3], 1);
    const second = await pass(first.rig, [0.25, 0.75, 1.25, 2.75, 3.25, 3.75], 2);
    expect(readPieces(second.rig, kit).slice(1).map((p) => p.at).sort()).toEqual([0.25, 1, 3, 3.75]);
    expect(second.open).toBe(4);
    // Four is all the rail takes.
    expect((await pass(second.rig, [2], 3)).rig.pointCount).toBe(5);
  });
  it("a step equal to the rail's spacing fills the rail, whatever the number", async () => {
    const short: string[] = [];
    for (const step of [0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.6, 0.7, 0.8, 0.9]) {
      const got = await at(make(10, step), { every: step });
      const want = Math.floor(10 / step + 1e-9) + 1;
      if (got.length !== want) short.push(`${step}: ${got.length} of ${want}`);
    }
    expect(short).toEqual([]);
  });
  it("a point socket takes `capacity` pieces, told apart by slot", async () => {
    const kit: Kit = {
      name: "slots",
      pieces: [
        { id: "post", tags: [], solid: [], sockets: [S.point("p", "p", [0, 0, 0], [0, 0, 1], [0, 1, 0], { capacity: 3 })] },
        { id: "dot", tags: [], solid: [], sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0])] },
      ],
    };
    const { rig } = await attach({ kit, rules: [{ from: { tag: "p" }, place: [{ piece: "dot", socket: "m" }] }] }, roots([{ type: "post" }]));
    const dots = readPieces(rig, kit).slice(1);
    expect(dots.map((d) => d.slot).sort()).toEqual([0, 1, 2]);
    expect(new Set(dots.map((d) => d.id)).size).toBe(3);
    // Full: a second pass finds nothing open.
    expect((await attach({ kit, rules: [{ from: { tag: "p" }, place: [{ piece: "dot", socket: "m" }] }] }, rig, 9)).rig.pointCount).toBe(4);
  });
});

describe("completeness", () => {
  /** Every candidate of a rule's `place` at an open socket, tested against the whole rig. */
  const fitting = (pieces: readonly Piece[], parent: Piece, socket: string, at: number, rule: RigRule, kit: Kit, volumes: readonly VolumeBox[] = []): string[] => {
    const open = socketOf(parent.type, socket);
    const frame = worldSocket(parent.pose, open, at);
    const out: string[] = [];
    for (const o of rule.place) {
      const type = kit.pieces.find((t) => t.id === o.piece)!;
      const own = socketOf(type, o.socket);
      for (const deg of o.turns ?? [0]) {
        const mine = boxesOf("candidate", type, joinedPose(frame, own, deg));
        let deepest = -Infinity;
        for (const p of pieces) for (const b of boxesOf(p.id, p.type, p.pose)) for (const a of mine) {
          if (!mayNotMeet(a, b, false, [])) continue;
          deepest = Math.max(deepest, p === parent ? joinPenetration(a.box, b.box, frame.out, own.contact ?? 0, open.contact ?? 0) : penetration(a.box, b.box));
        }
        for (const v of volumes) for (const a of mine) if (a.kind === "solid") deepest = Math.max(deepest, penetration(a.box, volumeBox(v)));
        if (deepest <= 0) out.push(`${o.piece} at ${deg}`);
      }
    }
    return out;
  };

  it("an end left open has no piece that fits it, and the check can tell", async () => {
    const r = rng(12);
    // A box of walls, so ends do run out of room.
    const volumes: VolumeBox[] = [
      { at: [0, 4, 0], size: [9, 1, 9] }, { at: [0, -4, 0], size: [9, 1, 9] },
      { at: [4, 0, 0], size: [1, 9, 9] }, { at: [-4, 0, 0], size: [1, 9, 9] },
      { at: [0, 0, 4], size: [9, 9, 1] }, { at: [0, 0, -4], size: [9, 9, 1] },
    ];
    for (const rot of [undefined, randomQuat(r), randomQuat(r)] as (Quat | undefined)[]) {
      const got = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 400 }, { rig: roots([{ type: "straight", at: [-1, 0, 0], rot }]), volumes: volumeCloud(volumes) }, 3);
      const pieces = readPieces(got.rig, PIPES);
      expect(got.converged).toBe(1);
      expect(conflicts(pieces, { volumes })).toEqual([]);
      const taken = new Set(pieces.map((p) => `${p.parent}/${p.parentSocket}`));
      let empty = 0;
      for (const p of pieces) {
        for (const s of p.type.sockets) {
          if (s.tag !== "end" || s.id === p.ownSocket || taken.has(`${p.id}/${s.id}`)) continue;
          empty++;
          expect(fitting(pieces, p, s.id, 0, PIPE_RULES[0], PIPES, volumes)).toEqual([]);
        }
      }
      expect(empty).toBe(got.open);
      expect(empty).toBeGreaterThan(0);
      // Take away a leaf: its own place must be found to fit again.
      const leaf = pieces.filter((p) => p.depth > 0 && !pieces.some((q) => q.parent === p.id)).at(-1)!;
      const rest = pieces.filter((p) => p !== leaf);
      expect(fitting(rest, rest.find((p) => p.id === leaf.parent)!, leaf.parentSocket, 0, PIPE_RULES[0], PIPES, volumes).length).toBeGreaterThan(0);
    }
  });

  it("each overlap in `rejects` names a piece the refused one really meets", async () => {
    const got = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 120 }, pipeRoots(2, true), 8);
    const pieces = readPieces(got.rig, PIPES);
    const ids = new Map(pieces.map((p) => [p.id, p]));
    const pts = got.rejects!.attrs.point;
    let n = 0;
    for (let i = 0; i < got.rejects!.pointCount; i++) {
      if (pts.require("reason").getString(i) !== "overlap") continue;
      n++;
      const id = (name: string): string => pts.require(name).data.subarray(i * 2, i * 2 + 2).join(",");
      const hit = ids.get(id("hitId"))!;
      const parent = ids.get(id("parentId"))!;
      const type = PIPES.pieces.find((t) => t.id === pts.require("pieceType").getString(i))!;
      const q = pts.require("rot").data.subarray(i * 4, i * 4 + 4) as unknown as Quat;
      const P = pts.require("P").data.subarray(i * 3, i * 3 + 3) as unknown as Vec3;
      const mine = boxesOf("refused", type, poseOf([P[0], P[1], P[2]], [q[0], q[1], q[2], q[3]]));
      const out = worldSocket(parent.pose, socketOf(parent.type, pts.require("parentSocket").getString(i))).out;
      let deepest = -Infinity;
      for (const a of mine) for (const b of boxesOf(hit.id, hit.type, hit.pose)) {
        deepest = Math.max(deepest, hit === parent ? joinPenetration(a.box, b.box, out, 0, 0) : penetration(a.box, b.box));
      }
      expect(deepest).toBeGreaterThan(0);
    }
    expect(n).toBeGreaterThan(10);
  });
});
