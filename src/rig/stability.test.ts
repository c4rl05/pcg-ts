/**
 * What may not change: earlier passes, other branches, and the whole rig when
 * only the order of its points does. And retreat, the one step that takes
 * something back.
 */
import { describe, expect, it } from "vitest";
import { STANDARD_POINT_ATTRS, setPolylineTopology } from "../data/index.js";
import { hashCombine } from "../random/index.js";
import { prepareKit } from "./kit.js";
import type { Kit, Vec3 } from "./kit.js";
import type { RigRule } from "./rules.js";
import {
  type Piece,
  PIPES,
  PIPE_RULES,
  type RunResult,
  type VolumeBox,
  attach,
  byId,
  columnsOf,
  conflicts,
  grow,
  kitSocket,
  randomQuat,
  readPieces,
  reorder,
  rng,
  roots,
  shuffled,
  volumeCloud,
} from "./rig.testsupport.js";

const LAMPS: readonly RigRule[] = [{ from: { tag: "side" }, at: { random: 3 }, chance: 0.7, place: [{ piece: "lamp", socket: "mount" }] }];
const start = (n = 8): ReturnType<typeof roots> => {
  const r = rng(21);
  return roots(Array.from({ length: n }, (_, i) => ({ type: "straight", at: [(i % 4) * 4, 0, Math.floor(i / 4) * 4] as Vec3, rot: randomQuat(r), seed: i % 3 })));
};
const deep: readonly RigRule[] = [{ ...PIPE_RULES[0], maxDepth: 7 }];

describe("stability", () => {
  it("shuffling the input points changes no piece, id or column", async () => {
    const r = rng(3);
    const once = await grow({ kit: PIPES, rules: deep }, start(), 11, false);
    const twice = await attach({ kit: PIPES, rules: LAMPS }, once.rig, 12, false);
    expect(once.rig.pointCount).toBeGreaterThan(80);
    expect(twice.rig.pointCount).toBeGreaterThan(once.rig.pointCount + 50);
    for (let k = 0; k < 3; k++) {
      expect(byId((await grow({ kit: PIPES, rules: deep }, reorder(start(), shuffled(8, r)), 11, false)).rig)).toEqual(byId(once.rig));
      expect(byId((await attach({ kit: PIPES, rules: LAMPS }, reorder(once.rig, shuffled(once.rig.pointCount, r)), 12, false)).rig)).toEqual(byId(twice.rig));
    }
    // Nor what was refused, or which piece is named for it.
    const refused = (r: RunResult): string[] => {
      const pts = r.rejects!.attrs.point;
      return Array.from({ length: r.rejects!.pointCount }, (_, i) =>
        pts.names().map((n) => (pts.require(n).type === "string" ? pts.require(n).getString(i) : pts.require(n).data.subarray(i * pts.require(n).tupleSize, (i + 1) * pts.require(n).tupleSize).join())).join(" ")).sort();
    };
    const why = refused(await grow({ kit: PIPES, rules: deep }, start(), 11));
    expect(why.length).toBeGreaterThan(10);
    expect(refused(await grow({ kit: PIPES, rules: deep }, reorder(start(), shuffled(8, r)), 11))).toEqual(why);
    // The comparison can fail: another seed is another rig.
    expect(byId((await grow({ kit: PIPES, rules: deep }, start(), 13, false)).rig)).not.toEqual(byId(once.rig));
  });

  it("the same seed gives the same bytes, whether or not `rejects` is read", async () => {
    const go = async (seed: number, rejects: boolean): Promise<string> => columnsOf((await grow({ kit: PIPES, rules: deep }, start(), seed, rejects)).rig);
    const a = await go(5, true);
    expect(await go(5, true)).toBe(a);
    expect(await go(5, false)).toBe(a);
    expect(await go(6, false)).not.toBe(a);
  });

  it("a later pass leaves every byte of the earlier ones, and does not touch its input", async () => {
    const first = (await grow({ kit: PIPES, rules: deep }, start(), 5, false)).rig;
    const before = columnsOf(first);
    for (const chance of [0.2, 1]) {
      const later = (await attach({ kit: PIPES, rules: [{ ...LAMPS[0], chance }] }, first, 6, false)).rig;
      expect(later.pointCount).toBeGreaterThan(first.pointCount);
      expect(columnsOf(later, first.pointCount)).toBe(before);
    }
    expect(columnsOf(first)).toBe(before);
  });

  it("growth cut in two passes meets the same boxes and ends as the same rig", async () => {
    for (const seed of [1, 2, 3]) {
      const rules = (maxDepth: number): RigRule[] => [{ ...PIPE_RULES[0], maxDepth }];
      const whole = await grow({ kit: PIPES, rules: rules(8) }, start(4), seed, false);
      const half = await grow({ kit: PIPES, rules: rules(3) }, start(4), seed, false);
      const rest = await grow({ kit: PIPES, rules: rules(8) }, reorder(half.rig, shuffled(half.rig.pointCount, rng(seed))), seed, false);
      const poses = (r: RunResult): unknown => new Map(readPieces(r.rig, PIPES).map((p) => [p.id, [p.type.id, p.pose, p.parent, p.along, p.depth]]));
      expect(rest.rig.pointCount).toBeGreaterThan(half.rig.pointCount);
      expect(poses(rest)).toEqual(poses(whole));
    }
  });

  it("links on the input are carried through, on the same points", async () => {
    const first = (await grow({ kit: PIPES, rules: deep }, start(2), 5, false)).rig;
    setPolylineTopology(first, [0, 3, 1, 2], [0, 2], [2, 2]);
    first.attrs.primitive.add("restLength", "f32", 1, 4.5);
    const later = (await attach({ kit: PIPES, rules: LAMPS }, first, 6, false)).rig;
    expect(later.primitiveCount).toBe(2);
    expect(Array.from(later.vertexToPoint)).toEqual([0, 3, 1, 2]);
    expect(later.attrs.primitive.require("restLength").data[1]).toBe(4.5);
  });

  it("every column of the design is written from the first pass, and says what it should", async () => {
    const { rig, bodies, volumes } = await grow({ kit: PIPES, rules: deep, pass: "trunk" }, start(2), 5, false);
    const pts = rig.attrs.point;
    const shape = (name: string): string => `${pts.require(name).type}${pts.require(name).tupleSize}`;
    const want: Record<string, string> = {
      pieceType: "string1", pieceId: "u322", parentId: "u322", parentSocket: "string1", socketAt: "f322", socketSlot: "i321", kit: "string1",
      pinned: "bool1", body: "u322", depth: "i321", along: "f321", order: "i321", pass: "string1", group: "i321", groupIndex: "i321", side: "i321",
    };
    for (const [name, s] of Object.entries(want)) expect(`${name} ${shape(name)}`).toBe(`${name} ${s}`);
    for (const a of STANDARD_POINT_ATTRS) expect(pts.has(a.name)).toBe(true);
    for (const n of ["body", "parentBody", "jointType", "jointAxis", "depth"]) expect(bodies.attrs.point.has(n)).toBe(true);
    for (const n of ["kind", "tag", "body"]) expect(volumes.attrs.point.has(n)).toBe(true);
    expect([bodies.pointCount, volumes.pointCount]).toEqual([1, 0]);
    const id = pts.require("pieceId").data;
    const key = `${PIPES.name}@${prepareKit(PIPES).hash}`;
    for (let i = 0; i < rig.pointCount; i++) {
      expect(pts.require("kit").getString(i)).toBe(key);
      expect(pts.require("pinned").data[i]).toBe(i < 2 ? 1 : 0);
      if (i >= 2) expect(pts.require("seed").data[i]).toBe(hashCombine(id[i * 2], id[i * 2 + 1]));
      if (i >= 2) expect([pts.require("order").data[i], pts.require("pass").getString(i)]).toEqual([i - 2, "trunk"]);
      const boxes = PIPES.pieces.find((t) => t.id === pts.require("pieceType").getString(i))!;
      if (boxes.id === "bend") {
        expect(Array.from(pts.require("boundsMin").data.subarray(i * 3, i * 3 + 3)).map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0, -0.2, -0.2]);
        expect(Array.from(pts.require("boundsMax").data.subarray(i * 3, i * 3 + 3)).map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0.7, 0.2, 0.7]);
      }
    }
  });

  it("pieces of one straight stretch share a group, counted along it, and so do lamps on one side of it", async () => {
    const line = await grow({ kit: PIPES, rules: [{ from: { socket: "b" }, maxDepth: 4, place: [{ piece: "straight", socket: "a" }] }] }, roots([{ type: "straight" }]), 1, false);
    const got = (await attach({ kit: PIPES, rules: [{ from: { tag: "side" }, at: { count: 2 }, place: [{ piece: "lamp", socket: "mount" }] }] }, line.rig, 2, false)).rig;
    const rows = new Map<number, [number, number][]>();
    for (const p of readPieces(got, PIPES).filter((q) => q.type.id === "lamp")) {
      const g = got.attrs.point.require("group").data[p.index];
      rows.set(g, [...(rows.get(g) ?? []), [got.attrs.point.require("groupIndex").data[p.index], p.pose.p[0]]]);
    }
    expect(rows.size).toBe(2);
    for (const row of rows.values()) {
      row.sort((a, b) => a[0] - b[0]);
      expect(row.map((r) => r[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const xs = row.map((r) => r[1]);
      expect([...xs].sort((a, b) => a - b).join() === xs.join() || [...xs].sort((a, b) => b - a).join() === xs.join()).toBe(true);
    }
  });
});

/** A corridor along +X, 2 m square, closed at x = 6.5. `gap` leaves its far side open between x = 4 and 5.2. */
const corridor = (gap: boolean): VolumeBox[] => [
  { at: [2.5, 1.5, 0], size: [10, 1, 4] },
  { at: [2.5, -1.5, 0], size: [10, 1, 4] },
  { at: [2.5, 0, -1.5], size: [10, 2, 1] },
  { at: [7, 0, 0], size: [1, 2, 4] },
  { at: [-1.5, 0, 0], size: [1, 2, 4] },
  ...(gap ? [{ at: [1.4, 0, 1.5] as Vec3, size: [5, 2, 1] as Vec3 }, { at: [6.2, 0, 1.5] as Vec3, size: [2, 2, 1] as Vec3 }] : [{ at: [2.5, 0, 1.5] as Vec3, size: [10, 2, 1] as Vec3 }]),
];
/** Straight on whenever it can be; a bend, toward the gap, when it cannot. */
const forward: RigRule = { name: "forward", from: { socket: "b" }, pick: "best", maxDepth: 8, place: [{ piece: "straight", socket: "a", weight: 2 }, { piece: "bend", socket: "a", weight: 1 }] };
const oneRoot = roots([{ type: "straight", at: [0, 0, 0] }]);
const sequence = (pieces: readonly Piece[]): string => [...pieces].sort((a, b) => a.depth - b.depth).map((p) => p.type.id).join(" ");

describe("retreat", () => {
  const volumes = corridor(true);
  const input = { rig: oneRoot, volumes: volumeCloud(volumes) };

  it("without it the corridor is a dead end, left open", async () => {
    const got = await grow({ kit: PIPES, rules: [forward] }, input);
    expect(sequence(readPieces(got.rig, PIPES))).toBe("straight straight straight");
    expect([got.open, got.converged]).toEqual([1, 1]);
  });

  it("finds the one way out of a corridor", async () => {
    for (const turns of [[0], [90, 0], [180, 270, 90, 0]]) {
      const got = await grow({ kit: PIPES, rules: [{ ...forward, retreat: 1, place: [{ piece: "straight", socket: "a", weight: 8 }, { piece: "bend", socket: "a", weight: 1, turns }] }] }, input);
      const pieces = readPieces(got.rig, PIPES);
      expect(got.converged).toBe(1);
      expect(got.open).toBe(0);
      expect(Math.max(...pieces.map((p) => p.depth))).toBe(8);
      expect(Math.max(...pieces.map((p) => p.pose.p[2]))).toBeGreaterThan(3);
      expect(conflicts(pieces, { volumes })).toEqual([]);
    }
  });

  it("gives back the budget and the room of what it undid", async () => {
    // 9 pieces are needed and 9 allowed, and the bend stands exactly where the straight it replaces began.
    const got = await grow(
      { kit: PIPES, rules: [{ ...forward, retreat: 1 }], limits: [{ tag: "pipe", max: 9 }, { tag: "pipe", max: 20, by: "cost" }], must: [{ rule: "minDistance", tag: "pipe", distance: 0.8 }] },
      input,
    );
    expect(sequence(readPieces(got.rig, PIPES))).toBe(`straight straight bend${" straight".repeat(6)}`);
    expect([got.open, got.converged]).toEqual([0, 1]);
  });

  it("a sealed corridor ends, and says it did not get out", async () => {
    const sealed = corridor(false);
    for (const retreat of [1, 2, 5]) {
      const got = await grow({ kit: PIPES, rules: [{ ...forward, retreat }] }, { rig: oneRoot, volumes: volumeCloud(sealed) });
      expect(got.converged).toBe(0);
      expect(conflicts(readPieces(got.rig, PIPES), { volumes: sealed })).toEqual([]);
      expect(got.open).toBe(1);
    }
  });

  it("frees the place on a rail it takes a branch off", async () => {
    // The long arm fits but leads nowhere; the short one, put where it stood, has the room it needs.
    const S = kitSocket;
    const arm = (id: string, length: number): Kit["pieces"][number] => ({
      id,
      tags: [],
      solid: [{ center: [0, 0, -length / 2], size: [0.2, 0.2, length] }],
      sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0]), S.point("tip", "tip", [0, 0, -length], [0, 0, -1], [0, 1, 0])],
    });
    const kit: Kit = {
      name: "arms",
      pieces: [
        { id: "beam", tags: [], solid: [], sockets: [S.rail("r", "side", [0, 0, 0], [0, -1, 0], [0, 0, 1], 4, { spacing: 1, capacity: 1 })] },
        arm("long", 2),
        arm("short", 1),
        { id: "foot", tags: [], solid: [{ center: [0, 0, -0.4], size: [1, 1, 0.8] }], sockets: [S.point("m", "m", [0, 0, 0], [0, 0, 1], [0, 1, 0])] },
      ],
    };
    const floor: VolumeBox = { at: [0, -2.5, 0], size: [20, 1, 20] };
    const got = await grow(
      {
        kit,
        rules: [
          { from: { tag: "side" }, pick: "best", place: [{ piece: "long", socket: "m", weight: 2 }, { piece: "short", socket: "m", weight: 1 }] },
          { from: { tag: "tip" }, retreat: 1, place: [{ piece: "foot", socket: "m" }] },
        ],
      },
      { rig: roots([{ type: "beam" }]), volumes: volumeCloud([floor]) },
    );
    expect(sequence(readPieces(got.rig, kit))).toBe("beam short foot");
    expect([got.open, got.converged]).toEqual([0, 1]);
  });

  it("stops at either bound, and says so", async () => {
    for (const bound of [{ maxRetreats: 0 }, { maxRetreatsTotal: 0 }]) {
      const got = await grow({ kit: PIPES, rules: [{ ...forward, retreat: 1 }], ...bound }, input);
      expect([got.converged, got.open, got.rig.pointCount]).toEqual([0, 1, 3]);
    }
  });

  it("a used-up budget is not a dead end: it undoes nothing", async () => {
    const got = await grow({ kit: PIPES, rules: [{ from: { socket: "b" }, retreat: 1, place: [{ piece: "straight", socket: "a" }, { piece: "tee", socket: "a" }] }], limits: [{ tag: "pipe", max: 12 }], maxRetreats: 40 }, oneRoot);
    expect(got.rig.pointCount).toBe(12);
    // Both go straight on and nothing is in the way, so no choice made here was wrong: 11 waves that place, one that cannot.
    expect([got.converged, got.waves, got.open]).toEqual([1, 12, 1]);
  });

  /** Answers for the side arm of a tee, fits nothing there and undoes nothing. */
  const NEVER: RigRule = { from: { socket: "c" }, place: [{ piece: "cap", socket: "a" }], must: [{ rule: "inside", region: 0 }] };
  const tangle = async (seed: number, retreat: number, dead = false): Promise<{ got: RunResult; walls: VolumeBox[] }> => {
    const walls: VolumeBox[] = [
      { at: [0, 5, 0], size: [11, 1, 11] }, { at: [0, -5, 0], size: [11, 1, 11] },
      { at: [5, 0, 0], size: [1, 11, 11] }, { at: [-5, 0, 0], size: [1, 11, 11] },
      { at: [0, 0, 5], size: [11, 11, 1] }, { at: [0, 0, -5], size: [11, 11, 1] },
    ];
    const rig = roots([{ type: "straight", at: [-1, 0, 0] }, { type: "straight", at: [0, 2, 1] }, { type: "straight", at: [0, -2, -1] }]);
    return { walls, got: await grow({ kit: PIPES, rules: [...(dead ? [NEVER] : []), { ...PIPE_RULES[0], retreat }], maxRetreats: 30, maxPieces: 400 }, { rig, volumes: volumeCloud(walls) }, seed) };
  };

  it("leaves a whole rig: no overlap, no orphan, depths that count, one child a socket", async () => {
    let undone = 0;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const { got, walls } = await tangle(seed, 2);
      const pieces = readPieces(got.rig, PIPES);
      const ids = new Map(pieces.map((p) => [p.id, p]));
      expect(ids.size).toBe(pieces.length);
      expect(conflicts(pieces, { volumes: walls })).toEqual([]);
      const taken = new Set<string>();
      for (const p of pieces) {
        if (p.parent === "0,0") continue;
        expect(ids.get(p.parent)?.depth).toBe(p.depth - 1);
        expect(taken.has(`${p.parent}/${p.parentSocket}`)).toBe(false);
        taken.add(`${p.parent}/${p.parentSocket}`);
      }
      // A refused piece whose parent is gone was on a branch that was undone.
      const parents = got.rejects!.attrs.point.require("parentId").data;
      for (let i = 0; i < got.rejects!.pointCount; i++) if (!ids.has(`${parents[i * 2]},${parents[i * 2 + 1]}`)) undone++;
    }
    expect(undone).toBeGreaterThan(20);
  });

  it("`open` counts the places left empty on the rig that is returned, not on pieces since undone", async () => {
    const wrong: string[] = [];
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const { got } = await tangle(seed, 2, true);
      const pieces = readPieces(got.rig, PIPES);
      const taken = new Set(pieces.map((p) => `${p.parent}/${p.parentSocket}`));
      let empty = 0;
      for (const p of pieces) for (const s of p.type.sockets) if (s.tag === "end" && s.id !== p.ownSocket && !taken.has(`${p.id}/${s.id}`)) empty++;
      if (empty !== got.open) wrong.push(`seed ${seed}: open ${got.open}, empty ${empty}`);
    }
    expect(wrong).toEqual([]);
  });

  it("is as stable as the rest: the order of the roots changes nothing", async () => {
    const rig = roots([{ type: "straight", at: [-1, 0, 0] }, { type: "straight", at: [0, 2, 1] }, { type: "straight", at: [0, -2, -1] }]);
    const go = async (order: number[]) => byId((await grow({ kit: PIPES, rules: [{ ...PIPE_RULES[0], retreat: 2, maxDepth: 9 }], maxRetreats: 30 }, reorder(rig, order), 4, false)).rig);
    expect(await go([2, 0, 1])).toEqual(await go([0, 1, 2]));
  });
});
