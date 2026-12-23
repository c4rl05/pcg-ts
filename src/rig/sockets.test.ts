/**
 * `rigSockets` and the `sockets` pin: the points against the kit's own frames,
 * and a pass given them against the same pass left to find its own places.
 */
import { describe, expect, it } from "vitest";
import { type Geometry, createPointCloud } from "../data/index.js";
import { gatherPoints } from "../nodes/util.js";
import type { RigPlaces, RigRule } from "./rules.js";
import {
  PIPES, PIPE_RULES, type Piece, type Quat, add, attach, byId, columnsOf, conflicts, dot, grow, kitSocket, link, norm, openSockets, poseOf, readPieces, rng, roots, shuffled, worldSocket,
} from "./rig.testsupport.js";
import type { Kit, Vec3 } from "./kit.js";

const tuple = (geo: Geometry, name: string, i: number): number[] => geo.attrs.point.require(name).getTuple(i) as number[];
const text = (geo: Geometry, name: string, i: number): string => geo.attrs.point.require(name).getString(i);
const all = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const grown = async (seed: number, maxPieces = 60): Promise<Geometry> => (await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces }, roots([{ type: "straight" }]), seed)).rig;
const LAMPS: RigRule = { from: { tag: "side" }, place: [{ piece: "lamp", socket: "mount" }] };
/** Every joined socket, as piece and socket. */
const taken = (pieces: readonly Piece[]): Set<string> => new Set(pieces.flatMap((p) => [...(p.ownSocket === "" ? [] : [`${p.id} ${p.ownSocket}`]), ...(p.parentSocket === "" ? [] : [`${p.parent} ${p.parentSocket}`])]));

describe("rigSockets", () => {
  it("lists every point socket nothing is joined to, where the kit puts it, and no other", async () => {
    for (let seed = 1; seed <= 5; seed++) {
      const rig = await grown(seed);
      const pieces = readPieces(rig, PIPES);
      const geo = await openSockets({ kit: PIPES, from: { tag: "end" } }, rig);
      const joined = taken(pieces);
      const want = pieces.flatMap((p) => p.type.sockets.filter((s) => s.tag === "end" && !joined.has(`${p.id} ${s.id}`)).map((s) => `${p.id} ${s.id}`));
      expect(want.length).toBeGreaterThan(2);
      const got = all(geo.pointCount).map((i) => `${tuple(geo, "pieceId", i).join()} ${text(geo, "socket", i)}`);
      expect([...got].sort()).toEqual([...want].sort());
      got.forEach((name, i) => {
        const piece = pieces.find((p) => p.id === name.split(" ")[0])!;
        const frame = worldSocket(piece.pose, piece.type.sockets.find((s) => s.id === text(geo, "socket", i))!);
        const m = poseOf(tuple(geo, "P", i) as unknown as Vec3, tuple(geo, "rot", i) as unknown as Quat);
        expect(norm(add(m.p, frame.at, -1))).toBeLessThan(1e-5);
        expect(dot(m.z, frame.out)).toBeGreaterThan(1 - 1e-6);
        expect(dot(m.y, frame.up)).toBeGreaterThan(1 - 1e-6);
        expect(text(geo, "pieceType", i)).toBe(piece.type.id);
        expect(tuple(geo, "depth", i)[0]).toBe(piece.depth + 1);
        expect(text(geo, "pass", i)).toBe(piece.pass);
      });
      expect(new Set(geo.attrs.point.require("seed").data.subarray(0, geo.pointCount)).size).toBe(geo.pointCount);
    }
  });

  it("leaves out places on a rail that spacing has filled, and sockets a closure joined", async () => {
    const rig = roots([{ type: "straight" }, { type: "straight", at: [2, 0, 0], seed: 1 }]);
    const lit = (await attach({ kit: PIPES, rules: [{ ...LAMPS, from: { socket: "under" }, at: [0.9] }] }, rig)).rig;
    const places = await openSockets({ kit: PIPES, from: { socket: "under", piece: "straight" }, at: [0.1, 0.65, 0.9, 1.21] }, lit);
    expect(all(places.pointCount).map((i) => Number(tuple(places, "socketAt", i)[0].toFixed(2)))).toEqual([0.1, 1.21, 0.1, 1.21]);
    const closed = (await link({ kit: PIPES, rules: [{ kind: "closure", from: { tag: "end" } }] }, rig)).rig;
    expect((await openSockets({ kit: PIPES, from: { tag: "end" } }, rig)).pointCount).toBe(4);
    expect((await openSockets({ kit: PIPES, from: { tag: "end" } }, closed)).pointCount).toBe(2);
  });
});

describe("the sockets pin", () => {
  it("given all of them, places what the rule would have by itself", async () => {
    const ats: RigPlaces[] = [{ every: 0.45 }, { cells: 0.6 }, { count: 3 }, [0.2, 0.7, 1.55]];
    for (const [k, at] of ats.entries()) {
      const rig = await grown(k + 1);
      const own = await attach({ kit: PIPES, rules: [{ ...LAMPS, at }] }, rig, 9);
      const sockets = await openSockets({ kit: PIPES, from: { tag: "side" }, at }, rig, 3);
      const out = await attach({ kit: PIPES, rules: [LAMPS] }, { rig, sockets }, 9);
      const [a, b] = [readPieces(own.rig, PIPES), readPieces(out.rig, PIPES)];
      expect(b.length).toBeGreaterThan(rig.pointCount + 10);
      expect(b.map((p) => [p.id, p.parent, p.parentSocket])).toEqual(a.map((p) => [p.id, p.parent, p.parentSocket]));
      b.forEach((p, i) => expect(norm(add(p.pose.p, a[i].pose.p, -1))).toBeLessThan(1e-5));
      expect(out.open).toBe(own.open);
    }
  });

  it("fills a rail with pieces that touch, though a point holds their places in f32", async () => {
    for (const cell of [0.1, 0.3, 0.7, 0.9]) for (const nx of [3, 8, 20]) {
      const width = cell * nx;
      const kit: Kit = {
        name: "tiles",
        pieces: [
          { id: "wall", tags: [], solid: [{ center: [0, 0, 0], size: [width, 0.2, 0.2] }], sockets: [kitSocket.rail("f", "f", [-width / 2, 0, 0.1], [0, 0, 1], [0, 1, 0], width)] },
          { id: "tile", tags: [], solid: [{ center: [0, 0, 0.03], size: [cell, cell, 0.05] }], sockets: [kitSocket.point("b", "b", [0, 0, 0], [0, 0, -1], [0, 1, 0])] },
        ],
      };
      const rig = roots([{ type: "wall" }]);
      const sockets = await openSockets({ kit, at: { cells: cell }, from: { tag: "f" } }, rig);
      const out = await attach({ kit, rules: [{ from: { tag: "f" }, place: [{ piece: "tile", socket: "b" }] }] }, { rig, sockets });
      expect(out.rig.pointCount).toBe(nx + 1);
    }
  });

  it("does not hear the order of the points, nor a point there twice", async () => {
    const rig = await grown(2);
    const sockets = await openSockets({ kit: PIPES, from: { tag: ["side", "end"] }, at: { every: 0.5 } }, rig);
    const rules: RigRule[] = [LAMPS, { from: { tag: "end" }, place: [{ piece: "cap", socket: "a" }] }];
    const n = sockets.pointCount;
    const want = await attach({ kit: PIPES, rules }, { rig, sockets });
    for (const order of [shuffled(n, rng(5)), [...all(n), ...all(n)]]) {
      const got = await attach({ kit: PIPES, rules }, { rig, sockets: gatherPoints(sockets, order) });
      expect(columnsOf(got.rig)).toBe(columnsOf(want.rig));
      expect(got.open).toBe(want.open);
    }
  });

  it("begins from no other place, and from none when there are no points", async () => {
    const rig = await grown(3);
    const sockets = await openSockets({ kit: PIPES, from: { tag: "side" }, at: { every: 0.5 } }, rig);
    const some = gatherPoints(sockets, all(sockets.pointCount).filter((i) => i % 5 === 0));
    const allowed = new Set(all(some.pointCount).map((i) => `${tuple(some, "pieceId", i).join()} ${text(some, "socket", i)} ${tuple(some, "socketAt", i)[0]}`));
    const out = await attach({ kit: PIPES, rules: [LAMPS] }, { rig, sockets: some });
    const lamps = readPieces(out.rig, PIPES).slice(rig.pointCount);
    expect(lamps.length).toBeGreaterThan(5);
    for (const l of lamps) expect(allowed.has(`${l.parent} ${l.parentSocket} ${l.at}`)).toBe(true);
    expect(lamps.length + out.open).toBe(some.pointCount);
    expect(conflicts(readPieces(out.rig, PIPES))).toEqual([]);
    for (const none of [gatherPoints(sockets, []), createPointCloud(0)]) expect((await attach({ kit: PIPES, rules: [LAMPS] }, { rig, sockets: none })).rig.pointCount).toBe(rig.pointCount);
  });

  it("lets chance and weight read what is written on the points, and all that grows from one", async () => {
    const rig = roots([{ type: "straight" }, { type: "straight", at: [0, 0, 30], seed: 1 }]);
    const sockets = await openSockets({ kit: PIPES, from: { socket: "b" } }, rig);
    expect(sockets.pointCount).toBe(2);
    const bendy = sockets.attrs.point.add("bendy", "f32", 1).writable();
    bendy[1] = 1;
    const read = { fn: "attribute", name: "bendy" } as const;
    const rules: RigRule[] = [{ from: { tag: "end" }, maxDepth: 5, place: [{ piece: "straight", socket: "a", weight: { fn: "sub", args: [1, read] } }, { piece: "bend", socket: "a", turns: [0, 90, 180, 270], weight: read }] }];
    const out = readPieces((await grow({ kit: PIPES, rules }, { rig, sockets })).rig, PIPES).slice(2);
    const near = out.filter((p) => p.pose.p[2] < 15);
    const far = out.filter((p) => p.pose.p[2] >= 15);
    expect(near.map((p) => p.type.id)).toEqual(Array(5).fill("straight"));
    expect(far.length).toBeGreaterThan(1);
    expect(new Set(far.map((p) => p.type.id))).toEqual(new Set(["bend"]));
    const only = await attach({ kit: PIPES, rules: [{ from: { tag: "end" }, chance: read, place: [{ piece: "cap", socket: "a" }] }] }, { rig, sockets });
    expect(readPieces(only.rig, PIPES).slice(2).map((p) => Math.round(p.pose.p[2]))).toEqual([30]);
    await expect(attach({ kit: PIPES, rules: [{ from: { tag: "end" }, chance: read, place: [{ piece: "cap", socket: "a" }] }] }, rig)).rejects.toThrow(/rules\[0\]\.chance.*bendy/);
  });

  it("skips a socket that has been filled since, and changes nothing that stood", async () => {
    const rig = await grown(4, 20);
    const sockets = await openSockets({ kit: PIPES, from: { tag: "end" } }, rig);
    const cap: RigRule[] = [{ from: { tag: "end" }, place: [{ piece: "cap", socket: "a" }] }];
    const once = await attach({ kit: PIPES, rules: cap }, { rig, sockets });
    const twice = await attach({ kit: PIPES, rules: cap }, { rig: once.rig, sockets }, 2);
    expect(twice.rig.pointCount).toBeLessThanOrEqual(once.rig.pointCount + once.open);
    expect(conflicts(readPieces(twice.rig, PIPES))).toEqual([]);
    const [before, after] = [byId(once.rig), byId(twice.rig)];
    for (const [id, row] of before) expect(after.get(id)).toBe(row);
  });

  it("refuses points that name no socket of the rig", async () => {
    const rig = roots([{ type: "straight" }]);
    const run = (change: (geo: Geometry) => void) => async (): Promise<unknown> => {
      const sockets = await openSockets({ kit: PIPES, from: { socket: "under" } }, rig);
      change(sockets);
      return attach({ kit: PIPES, rules: [LAMPS] }, { rig, sockets });
    };
    const refuses = (message: string | RegExp, change: (geo: Geometry) => void): Promise<void> => expect(run(change)()).rejects.toThrow(message);
    await refuses('the points on pin "sockets" have no "pieceId"', (g) => g.attrs.point.remove("pieceId"));
    await refuses('have no "socket"', (g) => g.attrs.point.remove("socket"));
    await refuses(/point 0 on pin "sockets" is a socket of piece 1,2, which is not on pin "rig"/, (g) => g.attrs.point.require("pieceId").setTuple(0, [1, 2]));
    await refuses('is of socket "over", which piece "straight" does not have; its sockets: a, b, under, front', (g) => g.attrs.point.require("socket").setString(0, "over"));
    await refuses(/has socketAt 5 along its \+X.*from 0 to 1\.8 m/, (g) => g.attrs.point.require("socketAt").setTuple(0, [5, 0]));
    await refuses('which has several places, and carries no "socketAt" to say which', (g) => g.attrs.point.remove("socketAt"));
    await refuses(/has socketAt NaN/, (g) => g.attrs.point.require("socketAt").setTuple(0, [Number.NaN, 0]));
    await refuses('point attribute "socketAt" on pin "sockets" is i32 x1', (g) => {
      g.attrs.point.remove("socketAt");
      g.attrs.point.add("socketAt", "i32", 1);
    });
    await refuses('has socketSlot 3, and socket "a" of piece "straight" holds 1', (g) => {
      g.attrs.point.require("socket").setString(0, "a");
      g.attrs.point.require("socketSlot").set(0, 3);
    });
  });

  it("refuses a selector or places that say nothing", async () => {
    const rig = roots([{ type: "straight" }]);
    await expect(openSockets({ kit: PIPES, from: { tag: "nothing" } }, rig)).rejects.toThrow(/^rigSockets: from\.tag names "nothing"/);
    await expect(openSockets({ kit: PIPES, at: { every: 0 } }, rig)).rejects.toThrow(/^rigSockets: at\.every must be a number of 0\.001 or more/);
  });
});
