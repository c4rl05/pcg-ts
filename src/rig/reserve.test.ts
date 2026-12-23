/**
 * `rigReserve`: boxes set out as points or fixed to pieces, read back from
 * the `volumes` columns by the tests' own arithmetic.
 */
import { describe, expect, it } from "vitest";
import { type Geometry, createPointCloud } from "../data/index.js";
import type { KitBox, Vec3 } from "./kit.js";
import type { RigReserveRule } from "./reserve.js";
import {
  bodyCloud,
  PIPES,
  PIPE_RULES,
  type Quat,
  RODS,
  ROD_RULES,
  type WorldBox,
  add,
  attach,
  axisQuats,
  columnsOf,
  conflicts,
  dot,
  grow,
  link,
  linkConflicts,
  norm,
  poseOf,
  randomQuat,
  readLinks,
  readPieces,
  reserve,
  rng,
  roots,
  shuffled,
  shuffleRig,
  volumeBox,
  volumeCloud,
  worldBox,
} from "./rig.testsupport.js";

const tuple = (geo: Geometry, name: string, i: number): number[] => {
  const a = geo.attrs.point.require(name);
  return Array.from(a.data.subarray(i * a.tupleSize, (i + 1) * a.tupleSize));
};
const text = (geo: Geometry, name: string, i: number): string => geo.attrs.point.require(name).getString(i);

/** A stored volume in the world: P + rot * (scale * x) over its bounds. */
function stored(geo: Geometry, i: number): WorldBox {
  const [lo, hi, scale] = ["boundsMin", "boundsMax", "scale"].map((n) => tuple(geo, n, i));
  const center = [0, 1, 2].map((k) => ((lo[k] + hi[k]) / 2) * scale[k]) as unknown as Vec3;
  const size = [0, 1, 2].map((k) => (hi[k] - lo[k]) * Math.abs(scale[k])) as unknown as Vec3;
  return worldBox(poseOf(tuple(geo, "P", i) as unknown as Vec3, tuple(geo, "rot", i) as unknown as Quat), { center, size });
}

/** How far the corners of one box are from the nearest corner of the other. */
function apart(a: WorldBox, b: WorldBox): number {
  const corners = (w: WorldBox): Vec3[] =>
    Array.from({ length: 8 }, (_, q) => [0, 1, 2].reduce<Vec3>((p, k) => add(p, w.axes[k], ((q >> k) & 1 ? 1 : -1) * w.half[k]), w.c));
  return Math.max(...corners(a).map((p) => Math.min(...corners(b).map((q) => norm(add(p, q, -1))))));
}

/** Points with bounds, turned and scaled, off centre. */
function markers(list: readonly { at: Vec3; rot?: Quat; scale?: Vec3; lo: Vec3; hi: Vec3 }[]): Geometry {
  const geo = createPointCloud(list.length);
  const pts = geo.attrs.point;
  list.forEach((m, i) => {
    pts.require("P").setTuple(i, [...m.at]);
    pts.require("rot").setTuple(i, [...(m.rot ?? [0, 0, 0, 1])]);
    pts.require("scale").setTuple(i, [...(m.scale ?? [1, 1, 1])]);
    pts.require("boundsMin").setTuple(i, [...m.lo]);
    pts.require("boundsMax").setTuple(i, [...m.hi]);
  });
  return geo;
}

describe("points on `in`", () => {
  it("each reserves its own bounds, turned, scaled and off its centre", async () => {
    const r = rng(1);
    const list = Array.from({ length: 30 }, () => {
      const lo: Vec3 = [-r() * 2, -r(), r() * 0.5];
      return { at: [r() * 40, r() * 40, -r() * 40] as Vec3, rot: randomQuat(r), scale: [0.5 + r(), 1 + r() * 2, 0.2 + r()] as Vec3, lo, hi: [lo[0] + 0.5 + r(), lo[1] + 0.3, lo[2] + 1] as Vec3 };
    });
    const { volumes, rig } = await reserve({ tag: "stage" }, { in: markers(list) });
    expect(rig).toBeUndefined();
    expect(volumes.pointCount).toBe(30);
    list.forEach((m, i) => {
      const center = [0, 1, 2].map((k) => ((m.lo[k] + m.hi[k]) / 2) * m.scale[k]) as unknown as Vec3;
      const size = [0, 1, 2].map((k) => (m.hi[k] - m.lo[k]) * m.scale[k]) as unknown as Vec3;
      expect(apart(stored(volumes, i), worldBox(poseOf(m.at, m.rot), { center, size }))).toBeLessThan(2e-5);
      expect([text(volumes, "kind", i), text(volumes, "tag", i), tuple(volumes, "body", i)]).toEqual(["reserved", "stage", [0, 0]]);
    });
  });

  it("the tag is \"reserved\" when none is given, and a later pass claims it by name", async () => {
    const start = roots([{ type: "straight" }]);
    const at = markers([{ at: [2, 0, 0], lo: [0.2, -1, -1], hi: [1, 1, 1] }]);
    const rules = [{ from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }], maxDepth: 1 }];
    const plain = (await reserve({}, { in: at })).volumes;
    expect(text(plain, "tag", 0)).toBe("reserved");
    const stage = (await reserve({ tag: "stage" }, { in: at })).volumes;
    const count = async (volumes: Geometry, claims: string[]): Promise<number> => (await grow({ kit: PIPES, rules, claims }, { rig: start, volumes })).rig.pointCount;
    expect(await count(plain, [])).toBe(1);
    expect(await count(plain, ["reserved"])).toBe(2);
    expect(await count(stage, [])).toBe(1);
    expect(await count(stage, ["reserved"])).toBe(1);
    expect(await count(stage, ["stage"])).toBe(2);
  });

  it("growth and links keep out of what is reserved", async () => {
    const r = rng(7);
    const boxes = markers(Array.from({ length: 6 }, (_, i) => ({ at: [3 + (i % 3) * 3, i < 3 ? 0 : 2, 3] as Vec3, rot: randomQuat(r), scale: [1.5, 1, 1] as Vec3, lo: [-0.5, -0.5, -0.5] as Vec3, hi: [0.5, 0.7, 0.5] as Vec3 })));
    const start = roots(Array.from({ length: 4 }, (_, i) => ({ type: "straight", at: [i * 3, 0, 0] as Vec3, rot: randomQuat(r), seed: i })));
    const { volumes, rig } = await reserve({}, { in: boxes, rig: start });
    const grown = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 60 }, { rig: rig!, volumes });
    const linked = await link({ kit: PIPES, rules: [{ from: { tag: ["side", "end"] }, distance: [0.5, 5] }] }, { rig: grown.rig, volumes: grown.volumes });
    const pieces = readPieces(linked.rig, PIPES);
    const kept = Array.from({ length: 6 }, (_, i) => {
      const w = stored(volumes, i);
      return { at: w.c, size: w.half.map((h) => h * 2) as unknown as Vec3, rot: tuple(volumes, "rot", i) as unknown as Quat };
    });
    expect(readLinks(linked.rig, pieces).length).toBeGreaterThan(5);
    // The roots stand where they were put, reserved or not.
    const hits = (vs: typeof kept): string[] => conflicts(pieces, { volumes: vs }).filter((c) => c.kinds.includes("reserved") && pieces.find((p) => p.id === c.a)!.depth > 0).map((c) => c.a);
    expect(hits(kept)).toEqual([]);
    expect(linkConflicts(readLinks(linked.rig, pieces), pieces, { volumes: kept })).toEqual([]);
    // Grown without them, some would stand in the way.
    const free = readPieces((await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 60 }, start)).rig, PIPES);
    expect(conflicts(free, { volumes: kept }).filter((c) => c.kinds.includes("reserved")).length).toBeGreaterThan(0);
  });

  it("is refused without a size, or with one that is no box", async () => {
    const go = (m: Partial<{ at: Vec3; rot: Quat; scale: Vec3; lo: Vec3; hi: Vec3 }>): Promise<unknown> => reserve({}, { in: markers([{ at: [0, 0, 0], lo: [0, 0, 0], hi: [1, 1, 1] }, { at: [0, 0, 0], lo: [0, 0, 0], hi: [1, 1, 1], ...m }]) });
    await expect(go({ hi: [1, 0, 1] })).rejects.toThrow(/^rigReserve: point 1 on pin "in" has no size.*boundsMin and boundsMax/);
    await expect(go({ scale: [1, 0, 1] })).rejects.toThrow(/^rigReserve: point 1 on pin "in" has no size/);
    await expect(go({ hi: [1, -1, 1] })).rejects.toThrow(/^rigReserve: point 1 on pin "in" has an inside-out box/);
    await expect(go({ hi: [1, NaN, 1] })).rejects.toThrow(/^rigReserve: point 1 on pin "in"/);
    await expect(go({ at: [0, NaN, 0] })).rejects.toThrow(/^rigReserve: point 1 on pin "in"/);
    await expect(go({ at: [0, 2e9, 0] })).rejects.toThrow(/^rigReserve: point 1 on pin "in"/);
    await expect(go({ rot: [NaN, 0, 0, 1] })).rejects.toThrow(/^rigReserve: point 1 on pin "in"/);
    const bare = createPointCloud(1);
    await expect(reserve({}, { in: bare })).rejects.toThrow(/^rigReserve: point 0 on pin "in" has no size/);
  });
});

describe("rules", () => {
  const BOX: KitBox = { center: [0.3, -0.5, 0.8], size: [0.4, 0.6, 1.2] };
  const S = Math.SQRT1_2;
  const TILTED: KitBox = { center: [0.1, 0.4, -0.2], size: [0.3, 0.8, 1.4], out: [S, 0, S], up: [0, 1, 0] };
  const SKEW: KitBox = { center: [1, 0, 0], size: [0.3, 0.8, 1.4], out: [0.6, 0, 0.8], up: [0.8 * S, S, -0.6 * S] };

  it("fix a box to each piece they pick, in the piece's own space", async () => {
    const r = rng(2);
    const rig = (await grow({ kit: PIPES, rules: [{ ...PIPE_RULES[0], maxDepth: 3 }] }, roots([...axisQuats(), randomQuat(r), randomQuat(r)].map((rot, i) => ({ type: "straight", at: [(i % 6) * 9, 0, Math.floor(i / 6) * 9] as Vec3, rot, seed: i }))), 4)).rig;
    const pieces = readPieces(rig, PIPES);
    expect(pieces.length).toBeGreaterThan(60);
    for (const box of [BOX, TILTED, SKEW]) {
      const { volumes, rig: out } = await reserve({ kit: PIPES, rules: [{ box }] }, { rig });
      expect(volumes.pointCount).toBe(pieces.length);
      const left = new Set(pieces.map((_, i) => i));
      for (let i = 0; i < volumes.pointCount; i++) {
        const w = stored(volumes, i);
        const match = [...left].find((p) => norm(add(worldBox(pieces[p].pose, box).c, w.c, -1)) < 1e-3 && apart(w, worldBox(pieces[p].pose, box)) < 1e-4);
        expect(match, `volume ${i} is on no piece`).toBeDefined();
        left.delete(match!);
      }
      expect(columnsOf(out!)).toBe(columnsOf(rig));
    }
  });

  it("pick by piece, tag and pass, all of which must hold; the tag is the rule's own or the node's", async () => {
    const one = (await grow({ kit: PIPES, rules: [{ ...PIPE_RULES[0], maxDepth: 4 }], pass: "first" }, roots([{ type: "straight" }]), 3)).rig;
    const rig = (await attach({ kit: PIPES, rules: [{ from: { tag: "side" }, place: [{ piece: "lamp", socket: "mount" }] }], pass: "lamps" }, one, 4)).rig;
    const pieces = readPieces(rig, PIPES);
    const count = async (from: RigReserveRule["from"]): Promise<number> => (await reserve({ kit: PIPES, rules: [{ from, box: BOX }] }, { rig })).volumes.pointCount;
    const want = (f: (p: (typeof pieces)[number]) => boolean): number => pieces.filter(f).length;
    expect(want((p) => p.type.id === "lamp")).toBeGreaterThan(1);
    expect(await count({ piece: "lamp" })).toBe(want((p) => p.type.id === "lamp"));
    expect(await count({ piece: ["bend", "skew"] })).toBe(want((p) => ["bend", "skew"].includes(p.type.id)));
    expect(await count({ pieceTag: "pipe" })).toBe(want((p) => p.type.tags.includes("pipe")));
    expect(await count({ pass: "first" })).toBe(want((p) => p.pass === "first"));
    expect(await count({ pass: ["first", "lamps"] })).toBe(want((p) => p.pass !== ""));
    expect(await count({ pieceTag: "pipe", pass: "lamps" })).toBe(0);
    expect(await count({ pieceTag: "turning", pass: "first", piece: "bend" })).toBe(want((p) => p.type.id === "bend"));
    const { volumes } = await reserve({ kit: PIPES, tag: "node", rules: [{ from: { piece: "lamp" }, box: BOX, tag: "beam" }, { from: { pass: "" }, box: BOX }] }, { rig, in: markers([{ at: [0, 50, 0], lo: [0, 0, 0], hi: [1, 1, 1] }]) });
    const tags = Array.from({ length: volumes.pointCount }, (_, i) => text(volumes, "tag", i)).sort();
    expect(tags).toEqual([...Array(want((p) => p.type.id === "lamp")).fill("beam"), "node", "node"]);
  });

  it("give the box to the piece's body", async () => {
    const rig = roots([{ type: "straight" }, { type: "straight", at: [5, 0, 0] }]);
    rig.attrs.point.add("body", "u32", 2, [0, 0]).setTuple(1, [7, 9]);
    const { volumes } = await reserve({ kit: PIPES, rules: [{ box: BOX }] }, { rig, bodies: bodyCloud([[7, 9]]) });
    const bodies = [0, 1].map((i) => [tuple(volumes, "P", i)[0] > 4, tuple(volumes, "body", i).join()]);
    expect(new Set(bodies.map((b) => b.join(" ")))).toEqual(new Set(["false 0,0", "true 7,9"]));
  });

  it("read a rig with links on it, and leave them there", async () => {
    const rig = (await grow({ kit: RODS, rules: ROD_RULES, maxPieces: 12 }, roots([{ type: "hub", rot: randomQuat(rng(3)) }]), 2)).rig;
    const linked = (await link({ kit: RODS, rules: [{ from: { tag: "end" }, distance: [0.3, 4], slack: 0.02 }] }, rig)).rig;
    expect(linked.primitiveCount).toBeGreaterThan(0);
    const order = shuffled(linked.pointCount, rng(5));
    const at = async (geo: Geometry): Promise<string[]> => {
      const { volumes, rig: out } = await reserve({ kit: RODS, rules: [{ from: { piece: "hub" }, box: TILTED }] }, { rig: geo });
      expect(out!.primitiveCount).toBe(linked.primitiveCount);
      return Array.from({ length: volumes.pointCount }, (_, i) => ["P", "rot", "boundsMin", "boundsMax"].map((n) => tuple(volumes, n, i).join()).join(" ")).sort();
    };
    expect(await at(shuffleRig(linked, order, shuffled(linked.primitiveCount, rng(6))))).toEqual(await at(linked));
  });

  const start = roots([{ type: "straight" }]);
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["rules that are no list", { rules: { box: BOX } }, /param "rules" must be a list/],
    ["no box", { rules: [{ from: { piece: "lamp" } }] }, /rules\[0\] box must be a box \{ center, size \}/],
    ["a misspelt key", { rules: [{ box: BOX, tga: "x" }] }, /rules\[0\] has an unknown key "tga".*tag/],
    ["a box key", { rules: [{ box: { ...BOX, centre: [0, 0, 0] } }] }, /rules\[0\] box has an unknown key "centre".*center/],
    ["a flat box", { rules: [{ box: BOX }, { box: { center: [0, 0, 0], size: [1, 0, 1] } }] }, /rules\[1\] box size must be above 0/],
    ["a size that is NaN", { rules: [{ box: { center: [0, 0, 0], size: [1, NaN, 1] } }] }, /rules\[0\] box size must be three finite numbers/],
    ["out without up", { rules: [{ box: { ...BOX, out: [1, 0, 0] } }] }, /rules\[0\] box sets only one of "out" and "up"/],
    ["axes askew", { rules: [{ box: { ...BOX, out: [1, 0, 0], up: [1, 1, 0] } }] }, /rules\[0\] box has out .* not square/],
    ["a piece the kit lacks", { rules: [{ from: { piece: "lmap" }, box: BOX }] }, /rules\[0\]\.from\.piece names "lmap".*lamp/],
    ["sockets, which it does not pick by", { rules: [{ from: { socket: "a" }, box: BOX }] }, /rules\[0\]\.from has an unknown key "socket"/],
    ["a tag that is none", { rules: [{ box: BOX, tag: 3 }] }, /rules\[0\]\.tag must be a string/],
    ["no kit", { kit: "", rules: [{ box: BOX }] }, /param "kit" must be/],
  ];
  for (const [name, params, message] of cases) {
    it(name, async () => {
      const go = reserve({ kit: PIPES, ...params } as never, { rig: start });
      await expect(go).rejects.toThrow(message);
      await expect(go).rejects.toThrow(/^rigReserve: /);
    });
  }

  it("no rig to fix boxes to", async () => {
    await expect(reserve({ kit: PIPES, rules: [{ box: BOX }] }, {})).rejects.toThrow(/^rigReserve: .*nothing is connected to the "rig" pin/);
  });

  it("a box the next pass could not read is refused here", async () => {
    // Past 1e9 m every pass refuses a volume; a size past about 1e15 m never ends there.
    for (const box of [{ center: [1e10, 0, 0], size: [1, 1, 1] }, { center: [0, 0, 0], size: [1, 1e30, 1] }, { center: [0, 0, 0], size: [1e39, 1, 1] }] as KitBox[]) {
      await expect(reserve({ kit: PIPES, rules: [{ box }] }, { rig: start }), JSON.stringify(box)).rejects.toThrow(/^rigReserve: /);
    }
  });

  it("a point whose box is out of the world is refused here", async () => {
    await expect(reserve({}, { in: markers([{ at: [0, 0, 0], lo: [-1e20, 0, 0], hi: [1e20, 1, 1] }]) })).rejects.toThrow(/^rigReserve: /);
  });
});

describe("volumes already there", () => {
  it("come first and keep every column; what is added has the defaults", async () => {
    const before = volumeCloud([{ at: [1, 2, 3], size: [1, 2, 3], tag: "old" }, { at: [9, 0, 0], size: [1, 1, 1], kind: "sweep", body: [3, 4] }]);
    before.attrs.point.add("note", "string", 1, "none").setString(0, "keep");
    before.attrs.point.add("heat", "f32", 1, 0.5).set(1, 7);
    const own = columnsOf(before);
    const { volumes } = await reserve({ tag: "new" }, { volumes: before, in: markers([{ at: [5, 5, 5], lo: [0, 0, 0], hi: [1, 1, 1] }]) });
    expect(volumes.pointCount).toBe(3);
    expect(columnsOf(volumes, 2)).toBe(own);
    expect([text(volumes, "tag", 2), text(volumes, "kind", 2), text(volumes, "note", 2), tuple(volumes, "heat", 2)[0], tuple(volumes, "body", 2)]).toEqual(["new", "reserved", "none", 0.5, [0, 0]]);
    expect(before.pointCount).toBe(2);
    expect(columnsOf(before)).toBe(own);
    // And again, on top.
    const twice = await reserve({ kit: PIPES, rules: [{ box: { center: [0, 0, 0], size: [1, 1, 1] } }] }, { volumes, rig: roots([{ type: "straight" }]) });
    expect(columnsOf(twice.volumes, 3)).toBe(columnsOf(volumes));
    expect(twice.volumes.pointCount).toBe(4);
  });

  it("go through untouched when there is nothing to add", async () => {
    const volumes = volumeCloud([{ at: [0, 0, 0], size: [1, 1, 1] }]);
    const rig = roots([{ type: "straight" }]);
    const r = await reserve({}, { volumes, rig });
    expect(r.volumes).toBe(volumes);
    expect(r.rig).toBe(rig);
    const none = await reserve({ kit: PIPES, rules: [{ from: { piece: "lamp" }, box: { center: [0, 0, 0], size: [1, 1, 1] } }] }, { volumes, rig, in: createPointCloud(0) });
    expect(none.volumes).toBe(volumes);
    const empty = await reserve({}, {});
    expect([empty.volumes.pointCount, empty.bodies.pointCount]).toEqual([0, 1]);
    expect(empty.volumes.attrs.point.names()).toEqual(expect.arrayContaining(["kind", "tag", "body"]));
  });

  it("a column of the wrong shape is refused by name", async () => {
    const volumes = createPointCloud(1);
    volumes.attrs.point.add("tag", "i32", 1);
    await expect(reserve({}, { volumes, in: markers([{ at: [0, 0, 0], lo: [0, 0, 0], hi: [1, 1, 1] }]) })).rejects.toThrow(/^rigReserve: point attribute "tag" on pin "volumes" is i32 x1.*string x1/);
  });
});

describe("the check", () => {
  it("can fail: a box moved, turned or resized by a millimetre is told apart", () => {
    const at = volumeBox({ at: [1, 2, 3], size: [1, 1, 2] });
    expect(apart(at, at)).toBe(0);
    expect(apart(at, volumeBox({ at: [1, 2.001, 3], size: [1, 1, 2] }))).toBeGreaterThan(9e-4);
    expect(apart(at, volumeBox({ at: [1, 2, 3], size: [1, 1, 2.002] }))).toBeGreaterThan(9e-4);
    expect(apart(at, volumeBox({ at: [1, 2, 3], size: [1, 1, 2], rot: [0, 0.01, 0, 1] }))).toBeGreaterThan(9e-3);
    expect(dot(at.axes[0], at.axes[1])).toBe(0);
  });
});
