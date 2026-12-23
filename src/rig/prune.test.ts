/**
 * `rigPrune`: what is left against a walk over the parents and closures done
 * here from the columns alone, and what is left still a rig, by its joins.
 */
import { describe, expect, it } from "vitest";
import type { Geometry } from "../data/index.js";
import { gatherPoints } from "../nodes/util.js";
import { type Field, attribute } from "../fields/index.js";
import type { Kit, Vec3 } from "./kit.js";
import type { RigRule } from "./rules.js";
import {
  PIPES, PIPE_RULES, type Piece, add, attach, byId, conflicts, dot, grow, kitSocket, link, norm, openSockets, pruneRig, readLinks, readPieces, reserve, rng, roots, shuffled, shuffleRig, socketOf, worldSocket,
} from "./rig.testsupport.js";
import { randomKit, randomRoots, randomRules, readBodyRows } from "./swing.testsupport.js";

const GONE = attribute("gone") as Field;
const CLOSE = [{ kind: "closure" as const, from: { tag: "end" } }];

/** Mark pieces by index in a `gone` column. */
function mark(rig: Geometry, picks: (i: number) => boolean): Geometry {
  const pts = rig.attrs.point;
  if (pts.has("gone")) pts.remove("gone");
  const gone = pts.add("gone", "f32", 1).writable();
  for (let i = 0; i < rig.pointCount; i++) gone[i] = picks(i) ? 1 : 0;
  return rig;
}

/** The ids that should be left: roots not removed, and all joined to them by parents or closures. */
function shouldStay(rig: Geometry, kit: Kit): Set<string> {
  const pieces = readPieces(rig, kit);
  const gone = rig.attrs.point.require("gone").data;
  const here = new Map(pieces.filter((p) => gone[p.index] === 0).map((p) => [p.id, p]));
  const next = new Map<string, string[]>([...here.keys()].map((id) => [id, []]));
  for (const l of readLinks(rig, pieces)) {
    if (l.kind !== "closure" || !here.has(l.a.id) || !here.has(l.b.id)) continue;
    next.get(l.a.id)!.push(l.b.id);
    next.get(l.b.id)!.push(l.a.id);
  }
  for (const p of here.values()) if (here.has(p.parent)) next.get(p.parent)!.push(p.id);
  // Up as well as down, but only within a part a closure reached: a root reaches down, and all it reaches reaches both ways.
  for (const p of here.values()) if (here.has(p.parent)) next.get(p.id)!.push(p.parent);
  const stay = new Set<string>();
  const stack = [...here.values()].filter((p) => p.parent === "0,0").map((p) => p.id);
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (stay.has(id)) continue;
    stay.add(id);
    stack.push(...next.get(id)!);
  }
  return stay;
}

/** Every piece hangs from one that is there, socket on socket, one deeper, and in the end from a root. */
function checkTree(rig: Geometry, kit: Kit): void {
  const pieces = readPieces(rig, kit);
  const find = new Map(pieces.map((p) => [p.id, p]));
  const held = new Set<string>();
  for (const p of pieces) {
    if (p.parent === "0,0") continue;
    const parent = find.get(p.parent)!;
    expect(parent).toBeDefined();
    expect(p.depth).toBe(parent.depth + 1);
    if (p.parentSocket !== "" && p.ownSocket !== "") {
      const [on, own] = [worldSocket(parent.pose, socketOf(parent.type, p.parentSocket), p.at, p.atY), worldSocket(p.pose, socketOf(p.type, p.ownSocket))];
      if (socketOf(p.type, p.ownSocket).kind === "point") expect(norm(add(on.at, own.at, -1))).toBeLessThan(1e-3);
      else expect(Math.abs(dot(add(on.at, own.at, -1), own.out))).toBeLessThan(1e-3);
      if (socketOf(parent.type, p.parentSocket).kind === "point") {
        for (const s of [`${parent.id} ${p.parentSocket} ${p.slot}`, `${p.id} ${p.ownSocket} own`]) {
          expect(held.has(s)).toBe(false);
          held.add(s);
        }
        expect(parent.ownSocket).not.toBe(p.parentSocket);
      }
    }
    let up: Piece | undefined = p;
    for (let n = 0; up !== undefined && up.parent !== "0,0"; n++) {
      expect(n).toBeLessThan(pieces.length);
      up = find.get(up.parent);
    }
  }
}

describe("rigPrune", () => {
  it("removes what it is told to and all that grew from it, and touches nothing else", async () => {
    const r = rng(1);
    for (let seed = 1; seed <= 12; seed++) {
      const grown = (await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 80 }, roots([{ type: "straight" }, { type: "tee", at: [0, 20, 0], seed: 1 }]), seed)).rig;
      const lit = (await attach({ kit: PIPES, rules: [{ from: { tag: "side" }, place: [{ piece: "lamp", socket: "mount" }] }] }, grown, seed)).rig;
      const tied = (await link({ kit: PIPES, rules: [{ from: { tag: "side" }, distance: [1, 5], perPiece: 1, slack: 0.05 }] }, lit, seed)).rig;
      const rig = mark(tied, () => r() < 0.06);
      const want = shouldStay(rig, PIPES);
      const out = await pruneRig({ kit: PIPES, where: GONE }, rig);
      const pieces = readPieces(out.rig, PIPES);
      expect(new Set(pieces.map((p) => p.id))).toEqual(want);
      expect(out.removed).toBe(rig.pointCount - want.size);
      const before = byId(rig);
      for (const [id, row] of byId(out.rig)) expect(row).toBe(before.get(id));
      // The links left are those with both ends left, as they were.
      const row = (l: ReturnType<typeof readLinks>[number]): string => `${l.kind} ${l.a.id} ${l.b.id} ${l.anchors.flat().join()} ${l.rest}`;
      const links = readLinks(rig, readPieces(rig, PIPES)).filter((l) => want.has(l.a.id) && want.has(l.b.id));
      expect(readLinks(out.rig, pieces).map(row)).toEqual(links.map(row));
      checkTree(out.rig, PIPES);
    }
  });

  it("picks by piece, tag and pass, and by a field, all of which must hold", async () => {
    const start = roots([{ type: "straight" }, { type: "straight", at: [0, 0, 9], seed: 1 }]);
    const lamps: RigRule = { from: { tag: "side" }, at: { count: 2 }, place: [{ piece: "lamp", socket: "mount" }] };
    const lit = (await attach({ kit: PIPES, rules: [lamps], pass: "lights" }, start)).rig;
    expect(lit.pointCount).toBe(10);
    const left = async (params: object): Promise<string[]> => readPieces((await pruneRig({ kit: PIPES, ...params }, lit)).rig, PIPES).map((p) => p.type.id);
    expect(await left({ from: { piece: "lamp" } })).toEqual(["straight", "straight"]);
    expect(await left({ from: { pieceTag: "lamp", pass: "lights" } })).toEqual(["straight", "straight"]);
    expect(await left({ from: { piece: "lamp", pass: "other" } })).toHaveLength(10);
    const far = { fn: "gt", args: [{ fn: "component", args: [{ fn: "position" }], index: 2 }, 5] };
    const { fieldFromJson } = await import("../fields/fieldJson.js");
    expect(await left({ from: { piece: "lamp" }, where: fieldFromJson(far as never) })).toHaveLength(6);
    expect(await left({ where: fieldFromJson(far as never) })).toHaveLength(5);
  });

  it("hands on the very same geometry when nothing is picked, and refuses to be told nothing", async () => {
    const rig = mark((await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 5 }, roots([{ type: "straight" }]))).rig, () => false);
    const out = await pruneRig({ kit: PIPES, where: GONE }, rig);
    expect(out.rig).toBe(rig);
    expect(out.removed).toBe(0);
    await expect(pruneRig({ kit: PIPES }, rig)).rejects.toThrow(/^rigPrune: neither `from` nor `where` is set/);
    await expect(pruneRig({ kit: PIPES, from: { piece: "lamps" } }, rig)).rejects.toThrow(/from\.piece names "lamps"/);
    await expect(pruneRig({ kit: PIPES, from: { tag: "end" } as never }, rig)).rejects.toThrow(/from has an unknown key "tag"/);
  });

  it("removes everything when asked to", async () => {
    const rig = (await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 9 }, roots([{ type: "straight" }]))).rig;
    const out = await pruneRig({ kit: PIPES, from: { piece: PIPES.pieces.map((p) => p.id) } }, rig);
    expect([out.rig.pointCount, out.removed, out.bodies.pointCount]).toEqual([0, 10, 1]);
  });

  it("opens the sockets again, for a later pass to build on", async () => {
    const rig = mark((await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 40 }, roots([{ type: "straight" }]), 3)).rig, (i) => i % 9 === 4);
    const out = await pruneRig({ kit: PIPES, where: GONE }, rig);
    expect(out.removed).toBeGreaterThan(3);
    const again = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 40 }, out.rig, 8);
    expect(again.rig.pointCount).toBe(out.rig.pointCount + 40);
    expect(conflicts(readPieces(again.rig, PIPES))).toEqual([]);
  });
});

describe("what a closure holds", () => {
  /** Straights end to end from x = 0; the first grown from the root, the last a root of its own when `closed`. */
  const line = async (n: number, closed: boolean): Promise<Geometry> => {
    const start = roots([{ type: "straight" }, ...(closed ? [{ type: "straight", at: [n * 2 - 2, 0, 0] as Vec3, seed: 1 }] : [])]);
    const rig = (await grow({ kit: PIPES, rules: [{ from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }] }], must: [{ rule: "inside", region: { fn: "sub", args: [n * 2 - (closed ? 1.5 : -0.5), { fn: "component", args: [{ fn: "position" }], index: 0 }] } }] }, start)).rig;
    return (await link({ kit: PIPES, rules: CLOSE }, rig)).rig;
  };

  it("stays, hanging from the other side", async () => {
    const rig = mark(await line(6, true), () => false);
    const pieces = readPieces(rig, PIPES);
    expect(pieces).toHaveLength(6);
    expect(readLinks(rig, pieces)).toHaveLength(1);
    const at = (x: number): Piece => pieces.find((p) => Math.abs(p.pose.p[0] - x) < 0.01)!;
    mark(rig, (i) => i === at(4).index);
    const out = await pruneRig({ kit: PIPES, where: GONE }, rig);
    expect(out.removed).toBe(1);
    const left = new Map(readPieces(out.rig, PIPES).map((p) => [Math.round(p.pose.p[0]), p]));
    expect([...left.keys()].sort((a, b) => a - b)).toEqual([0, 2, 6, 8, 10]);
    // 8 hangs from the root at 10, and 6 from 8, each by the socket that faces it.
    for (const [x, on] of [[8, 10], [6, 8]]) expect(left.get(x)).toMatchObject({ id: at(x).id, parent: at(on).id, parentSocket: "a", ownSocket: "b", slot: 0, at: 0 });
    expect([8, 6].map((x) => [left.get(x)!.depth, left.get(x)!.along])).toEqual([[1, 0], [2, 2]]);
    expect(readLinks(out.rig, [...left.values()])).toHaveLength(0);
    checkTree(out.rig, PIPES);
    // The two cut ends are open, and a straight closes the gap again.
    expect((await openSockets({ kit: PIPES, from: { tag: "end" } }, out.rig)).pointCount).toBe(4);
    const mended = await grow({ kit: PIPES, maxPieces: 1, rules: [{ from: { socket: "a" }, place: [{ piece: "straight", socket: "b" }], maxDepth: 3 }], must: [{ rule: "inside", region: { fn: "sub", args: [{ fn: "component", args: [{ fn: "position" }], index: 0 }, 1] } }] }, out.rig);
    expect(mended.rig.pointCount).toBe(6);
  });

  it("goes when nothing on the other side stays", async () => {
    const rig = await line(6, true);
    const x = rig.attrs.point.require("P").data;
    mark(rig, (i) => Math.abs(x[i * 3] - 4) < 0.01 || Math.abs(x[i * 3] - 10) < 0.01);
    const out = await pruneRig({ kit: PIPES, where: GONE }, rig);
    expect(readPieces(out.rig, PIPES).map((p) => Math.round(p.pose.p[0])).sort()).toEqual([0, 2]);
  });

  it("is what a walk over joins and closures reaches, in rigs full of loops and in any order of points", async () => {
    // A square of pipe runs and tees closes on itself again and again.
    const SQUARE: Kit = {
      name: "test-square",
      pieces: [
        { id: "node", tags: [], solid: [{ center: [0, 0, 0], size: [0.6, 0.6, 0.6] }], sockets: (["+x", "-x", "+z", "-z"] as const).map((id) => {
          const out: Vec3 = [id === "+x" ? 1 : id === "-x" ? -1 : 0, 0, id === "+z" ? 1 : id === "-z" ? -1 : 0];
          return kitSocket.point(id, "end", [out[0] * 0.3, 0, out[2] * 0.3], out, [0, 1, 0]);
        }) },
        { id: "run", tags: [], solid: [{ center: [0.7, 0, 0], size: [1.4, 0.3, 0.3] }], sockets: [kitSocket.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), kitSocket.point("b", "end", [1.4, 0, 0], [1, 0, 0], [0, 1, 0])] },
      ],
    };
    const inside = (axis: number) => ({ rule: "inside" as const, region: { fn: "sub", args: [9, { fn: "abs", args: [{ fn: "component", args: [{ fn: "position" }], index: axis }] }] } as never });
    const rules: RigRule[] = [
      { from: { piece: "node" }, chance: 0.8, place: [{ piece: "run", socket: "a" }], must: [inside(0), inside(2)] },
      { from: { piece: "run" }, place: [{ piece: "node", socket: "-x" }], must: [inside(0), inside(2)] },
    ];
    const r = rng(11);
    let held = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const start = roots([{ type: "node" }, { type: "node", at: [6, 0, 6], seed: 1 }]);
      const grown = (await grow({ kit: SQUARE, rules }, start, seed)).rig;
      const rig = mark((await link({ kit: SQUARE, rules: CLOSE }, grown, seed)).rig, () => r() < 0.12);
      const want = shouldStay(rig, SQUARE);
      const out = await pruneRig({ kit: SQUARE, where: GONE }, rig);
      const pieces = readPieces(out.rig, SQUARE);
      expect(new Set(pieces.map((p) => p.id))).toEqual(want);
      checkTree(out.rig, SQUARE);
      const parents = new Map(readPieces(rig, SQUARE).map((p) => [p.id, p.parent]));
      const turned = pieces.filter((p) => p.parent !== parents.get(p.id)).length;
      held += turned;
      // Each part held uses up one closure, and every other between pieces that stay is still there.
      const between = readLinks(rig, readPieces(rig, SQUARE)).filter((l) => want.has(l.a.id) && want.has(l.b.id)).length;
      const now = readLinks(out.rig, pieces).length;
      expect(now).toBeLessThanOrEqual(between);
      if (turned === 0) expect(now).toBe(between);
      const other = shuffleRig(rig, shuffled(rig.pointCount, r), shuffled(rig.primitiveCount, r));
      expect(byId((await pruneRig({ kit: SQUARE, where: GONE }, other)).rig)).toEqual(byId(out.rig));
      // Pruned again, it is a rig like any other.
      const again = mark(out.rig, () => r() < 0.1);
      const wanted = shouldStay(again, SQUARE);
      const second = await pruneRig({ kit: SQUARE, where: GONE }, again);
      expect(new Set(readPieces(second.rig, SQUARE).map((p) => p.id))).toEqual(wanted);
      checkTree(second.rig, SQUARE);
      const on = await grow({ kit: SQUARE, rules }, second.rig, seed + 100);
      expect(conflicts(readPieces(on.rig, SQUARE))).toEqual([]);
    }
    expect(held).toBeGreaterThan(50);
  });

  it("keeps the rest of a rail open when the join on it is turned round, and can turn it back", async () => {
    // A mast on a base, an arm on the mast's rail, and a post the arm's far end meets.
    const MAST: Kit = {
      name: "test-mast",
      pieces: [
        { id: "base", tags: [], solid: [{ center: [0, 0.5, 0], size: [1, 1, 1] }], sockets: [kitSocket.point("top", "top", [0, 1, 0], [0, 1, 0], [0, 0, 1])] },
        { id: "mast", tags: [], solid: [{ center: [0, 2, 0], size: [0.4, 4, 0.4] }], sockets: [kitSocket.point("foot", "foot", [0, 0, 0], [0, -1, 0], [0, 0, 1]), kitSocket.rail("side", "side", [0.2, 0, 0], [1, 0, 0], [0, 0, 1], 4, { spacing: 0.5 }), kitSocket.point("head", "end", [0, 4, 0], [0, 1, 0], [0, 0, 1])] },
        { id: "lid", tags: [], solid: [{ center: [0, 0.1, 0], size: [1, 0.2, 1] }], sockets: [kitSocket.point("in", "end", [0, 0, 0], [0, -1, 0], [0, 0, 1])] },
        { id: "arm", tags: [], solid: [{ center: [1, 0, 0], size: [2, 0.2, 0.2] }], sockets: [kitSocket.point("in", "in", [0, 0, 0], [-1, 0, 0], [0, 0, 1]), kitSocket.point("tip", "end", [2, 0, 0], [1, 0, 0], [0, 0, 1])] },
        { id: "post", tags: [], solid: [{ center: [0.2, 0, 0], size: [0.4, 3, 0.4] }], sockets: [kitSocket.point("in", "end", [0, 0, 0], [-1, 0, 0], [0, 0, 1])] },
      ],
    };
    const grown = async (list: Parameters<typeof roots>[0]): Promise<Geometry> => {
      const mast = (await grow({ kit: MAST, rules: [{ from: { tag: "top" }, place: [{ piece: "mast", socket: "foot" }] }] }, roots(list))).rig;
      return (await attach({ kit: MAST, rules: [{ from: { tag: "side" }, at: [2.5], place: [{ piece: "arm", socket: "in" }] }] }, mast)).rig;
    };
    // The post is placed by hand where the arm's tip comes to be, then joined by a closure.
    const tip = await openSockets({ kit: MAST, from: { socket: "tip" } }, await grown([{ type: "base" }]));
    const at = tip.attrs.point.require("P").getTuple(0) as unknown as Vec3;
    const armed = await grown([{ type: "base" }, { type: "post", at, seed: 4 }]);
    const closed = (await link({ kit: MAST, rules: CLOSE }, armed)).rig;
    expect(closed.primitiveCount).toBe(1);
    const out = await pruneRig({ kit: MAST, from: { piece: "base" } }, closed);
    const left = new Map(readPieces(out.rig, MAST).map((p) => [p.type.id, p]));
    expect([...left.keys()].sort()).toEqual(["arm", "mast", "post"]);
    expect(left.get("arm")).toMatchObject({ parent: left.get("post")!.id, parentSocket: "in", ownSocket: "tip", depth: 1 });
    expect(left.get("mast")).toMatchObject({ parent: left.get("arm")!.id, parentSocket: "in", ownSocket: "side", depth: 2 });
    // The foot and the head are open, and the rail but where the arm is.
    const open = await openSockets({ kit: MAST, from: { piece: "mast" }, at: [1, 2.2, 2.5, 3.5] }, out.rig);
    expect(Array.from({ length: open.pointCount }, (_, i) => open.attrs.point.require("socket").getString(i))).toEqual(["foot", "side", "side", "head"]);
    const more = await attach({ kit: MAST, rules: [{ from: { tag: "side" }, at: [1, 2.5, 3.5], place: [{ piece: "arm", socket: "in" }] }] }, out.rig);
    expect(more.rig.pointCount).toBe(5);
    expect(conflicts(readPieces(more.rig, MAST))).toEqual([]);

    // Held from both ends, let go of one and then the other: whichever held it first, the mast and the arm change hands.
    const first = new Set<string>();
    for (let seed = 5; seed < 15; seed++) {
      const both = (await link({ kit: MAST, rules: CLOSE }, await grown([{ type: "base" }, { type: "post", at, seed: 4 }, { type: "lid", at: [0, 5, 0], seed }]))).rig;
      expect(both.primitiveCount).toBe(2);
      const once = await pruneRig({ kit: MAST, from: { piece: "base" } }, both);
      expect(once.rig.primitiveCount).toBe(1);
      checkTree(once.rig, MAST);
      const by = readPieces(once.rig, MAST).some((p) => p.type.id === "mast" && p.ownSocket === "head") ? "lid" : "post";
      first.add(by);
      const twice = await pruneRig({ kit: MAST, from: { piece: by } }, once.rig);
      checkTree(twice.rig, MAST);
      const now = new Map(readPieces(twice.rig, MAST).map((p) => [p.type.id, p]));
      expect([...now.keys()].sort()).toEqual(["arm", by === "lid" ? "post" : "lid", "mast"].sort());
      expect(now.get("mast")!.depth + now.get("arm")!.depth).toBe(3);
      if (by === "post") {
        expect(now.get("arm")).toMatchObject({ parent: now.get("mast")!.id, parentSocket: "side", ownSocket: "in" });
        expect(now.get("arm")!.at).toBeCloseTo(2.5, 5);
      }
      await attach({ kit: MAST, rules: [{ from: { tag: "side" }, at: [1], place: [{ piece: "arm", socket: "in" }] }] }, twice.rig);
      await link({ kit: MAST, rules: [{ from: { tag: "side" }, distance: [0.1, 9], sameRun: false }] }, twice.rig);
    }
    expect(first.size).toBe(2);
  });
});

describe("a socket that holds several", () => {
  const HUB: Kit = {
    name: "test-hub",
    pieces: [
      { id: "hub", tags: [], solid: [{ center: [-0.5, 0, 0], size: [1, 1, 1] }], sockets: [kitSocket.point("many", "end", [0, 0, 0], [1, 0, 0], [0, 1, 0], { capacity: 3 })] },
      // Thin and off the axis, so that quarter turns of it stand side by side.
      { id: "rod", tags: [], solid: [{ center: [1, 0.2, 0.2], size: [2, 0.1, 0.1] }], sockets: [kitSocket.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), kitSocket.point("b", "end", [2, 0, 0], [1, 0, 0], [0, 1, 0])] },
      { id: "stand", tags: [], solid: [{ center: [0.5, 0, 0], size: [1, 1, 1] }], sockets: [kitSocket.point("in", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0])] },
    ],
  };

  it("gives a rescued piece a slot no other has", async () => {
    // One rod from the stand to the hub, whose end is only closed there, and one from the hub, which has its first slot.
    const start = roots([{ type: "stand", at: [2, 0, 0] }, { type: "hub", seed: 1 }]);
    const back = (await attach({ kit: HUB, rules: [{ from: { piece: "stand" }, place: [{ piece: "rod", socket: "b" }] }] }, start)).rig;
    const slots = await openSockets({ kit: HUB, from: { piece: "hub" } }, back);
    expect(Array.from(slots.attrs.point.require("socketSlot").data.subarray(0, slots.pointCount))).toEqual([0, 1, 2]);
    const first = gatherPoints(slots, [0]);
    const out = (await attach({ kit: HUB, rules: [{ from: { piece: "hub" }, place: [{ piece: "rod", socket: "a", turns: [180] }] }] }, { rig: back, sockets: first })).rig;
    const rig = (await link({ kit: HUB, rules: CLOSE }, out)).rig;
    expect([rig.pointCount, rig.primitiveCount]).toEqual([4, 1]);
    const left = await pruneRig({ kit: HUB, from: { piece: "stand" } }, rig);
    const held = readPieces(left.rig, HUB).filter((p) => p.type.id === "rod");
    expect(held.map((p) => [p.parentSocket, p.ownSocket, p.slot]).sort()).toEqual([["many", "a", 0], ["many", "a", 1]]);
    // One slot of three is left.
    expect((await openSockets({ kit: HUB, from: { piece: "hub" } }, left.rig)).pointCount).toBe(1);
  });
});

describe("bodies and volumes", () => {
  it("lose those that nothing is left on, and the rest still fit the rig", async () => {
    const r = rng(8);
    let lost = 0;
    for (let k = 0; k < 40; k++) {
      const kit = randomKit(r, { turn: 40 });
      const grown = await grow({ kit, rules: randomRules(r, kit, {}), maxPieces: 40 }, roots(randomRoots(r, 3, 6)), k + 1);
      const kept = await reserve({ kit, rules: [{ box: { center: [0, 0, 0], size: [0.1, 0.1, 0.1] } }] }, { rig: grown.rig, bodies: grown.bodies, volumes: grown.volumes });
      const rig = mark(grown.rig, () => r() < 0.15);
      const out = await pruneRig({ kit, where: GONE }, { rig, bodies: grown.bodies, volumes: kept.volumes });
      const rows = readBodyRows(out.bodies);
      const ids = Array.from({ length: out.bodies.pointCount }, (_, i) => out.bodies.attrs.point.require("body").getTuple(i).join());
      const body = Array.from({ length: out.rig.pointCount }, (_, i) => out.rig.attrs.point.require("body").getTuple(i).join());
      expect(new Set([...body, "0,0"])).toEqual(new Set(ids));
      expect(rows).toHaveLength(ids.length);
      body.forEach((id, i) => expect(ids[out.rig.attrs.point.require("bodyIndex").data[i]]).toBe(id));
      lost += grown.bodies.pointCount - ids.length;
      const owners = Array.from({ length: out.volumes.pointCount }, (_, i) => out.volumes.attrs.point.require("body").getTuple(i).join());
      for (const id of owners) expect(ids).toContain(id);
      const before = Array.from({ length: kept.volumes.pointCount }, (_, i) => kept.volumes.attrs.point.require("body").getTuple(i).join());
      expect(owners).toEqual(before.filter((id) => ids.includes(id)));
      // And the next pass takes all three as they are.
      await grow({ kit, rules: randomRules(r, kit, {}), maxPieces: 10 }, { rig: out.rig, bodies: out.bodies, volumes: out.volumes }, k + 50);
    }
    expect(lost).toBeGreaterThan(20);
  });

  it("go on as they came when no body went", async () => {
    const grown = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 20 }, roots([{ type: "straight" }]));
    const out = await pruneRig({ kit: PIPES, where: GONE }, { rig: mark(grown.rig, (i) => i === 7), bodies: grown.bodies, volumes: grown.volumes });
    expect(out.removed).toBeGreaterThan(0);
    expect(out.bodies).toBe(grown.bodies);
    expect(out.volumes).toBe(grown.volumes);
  });
});

