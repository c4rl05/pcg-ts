/**
 * Bodies, joints and the room moving pieces are kept. The rigs here are small
 * enough to say what must happen; the wide net is `swing.test.ts`.
 */
import { describe, expect, it } from "vitest";
import type { Geometry } from "../data/index.js";
import type { Joint, Kit, KitBox, PieceType, Socket, Vec3 } from "./kit.js";
import type { RigRule } from "./rules.js";
import { type RunResult, attach, grow, link, roots } from "./rig.testsupport.js";

const box = (center: Vec3, size: Vec3): KitBox => ({ center, size });
const point = (id: string, at: Vec3, out: Vec3, up: Vec3, more: Partial<Socket> = {}): Socket => ({ id, kind: "point", tag: id, frame: { at, out, up }, ...more });
const X: Vec3 = [1, 0, 0];
const Y: Vec3 = [0, 1, 0];
const Z: Vec3 = [0, 0, 1];

/** A post with a joint on its side, and an arm 2 m long that joins there and lies along +X. */
function arms(joint: Joint | undefined, more: readonly PieceType[] = [], ownJoint?: Joint): Kit {
  return {
    name: "arms",
    pieces: [
      {
        id: "post",
        tags: ["post"],
        solid: [box([0, 0, 0], [0.2, 2, 0.2])],
        // Out is +X and up +Z, so the socket's own +X is Z x X = +Y.
        sockets: [point("pin", [0.1, 0, 0], X, Z, joint === undefined ? {} : { joint })],
      },
      {
        id: "arm",
        tags: ["arm"],
        solid: [box([1, 0, 0], [2, 0.2, 0.2])],
        sockets: [
          point("root", [0, 0, 0], [-1, 0, 0], Z, ownJoint === undefined ? {} : { joint: ownJoint }),
          point("tip", [2, 0, 0], X, Z),
          { id: "over", kind: "rail", tag: "over", frame: { at: [0.2, 0.1, 0], out: Y, up: [0, 0, -1] }, length: 1.6 },
        ],
      },
      { id: "wall", tags: ["wall"], solid: [box([0, 0, 0], [0.2, 0.2, 0.2])], sockets: [] },
      ...more,
    ],
  };
}
const HINGE: Joint = { type: "hinge", axis: [1, 0, 0], min: -30, max: 30, keepOut: 0.25 };
const SWING: RigRule = { name: "swing", from: { tag: "pin" }, place: [{ piece: "arm", socket: "root" }] };
const col = (geo: Geometry, name: string, i: number): number[] => {
  const a = geo.attrs.point.require(name);
  return Array.from(a.data.subarray(i * a.tupleSize, (i + 1) * a.tupleSize));
};
const text = (geo: Geometry, name: string, i: number): string => geo.attrs.point.require(name).getString(i);
const run = (kit: Kit, rig: Geometry, rule: Partial<RigRule> = {}): Promise<RunResult> => attach({ kit, rules: [{ ...SWING, ...rule }] }, roots0(rig));
const roots0 = (rig: Geometry): { rig: Geometry } => ({ rig });

describe("bodies", () => {
  it("a piece on a joint begins a body named by its own id, and what grows on it is part of it", async () => {
    const kit = arms(HINGE);
    const r = await grow({ kit, rules: [SWING, { from: { tag: "tip" }, place: [{ piece: "arm", socket: "root" }], maxDepth: 2 }] }, roots([{ type: "post" }]));
    expect(r.rig.pointCount).toBe(3);
    expect(r.bodies.pointCount).toBe(2);
    const id = col(r.rig, "pieceId", 1);
    expect(col(r.bodies, "body", 1)).toEqual(id);
    expect(col(r.bodies, "parentBody", 1)).toEqual([0, 0]);
    expect([0, 1, 2].map((i) => col(r.rig, "body", i))).toEqual([[0, 0], id, id]);
    expect([0, 1, 2].map((i) => col(r.rig, "bodyIndex", i)[0])).toEqual([0, 1, 1]);
    expect([text(r.bodies, "jointType", 0), text(r.bodies, "jointType", 1), text(r.bodies, "jointTag", 1)]).toEqual(["fixed", "hinge", "pin"]);
    expect(["jointMin", "jointMax", "jointSwing", "jointKeepOut", "depth"].map((n) => col(r.bodies, n, 1)[0])).toEqual([-30, 30, 0, 0.25, 1]);
    // The pivot is the socket, in the world.
    expect(col(r.bodies, "P", 1)).toEqual([Math.fround(0.1), 0, 0]);
  });

  it("a joint on the joining piece's own socket moves it just the same", async () => {
    const a = await run(arms(HINGE), roots([{ type: "post" }]));
    // Seen from the arm's socket, whose out is -X and up +Z, +X is -Y.
    const b = await run(arms(undefined, [], { ...HINGE, axis: [-1, 0, 0] }), roots([{ type: "post" }]));
    expect(b.bodies.pointCount).toBe(2);
    expect(col(b.bodies, "P", 1)).toEqual(col(a.bodies, "P", 1));
    expect(col(b.rig, "P", 1)).toEqual(col(a.rig, "P", 1));
  });

  it("two joints at one join are refused, naming both sockets", async () => {
    await expect(run(arms(HINGE, [], HINGE), roots([{ type: "post" }]))).rejects.toThrow(/rules\[0\] joins socket "root" of "arm" to socket "pin" of "post", and both have a joint/);
  });

  it("bodies hang from bodies, parents first, over passes", async () => {
    const kit = arms(HINGE, [{ id: "knee", tags: [], solid: [box([0.1, 0, 0], [0.2, 0.2, 0.2])], sockets: [point("in", [0, 0, 0], [-1, 0, 0], Z), point("pin", [0.2, 0, 0], X, Z, { joint: HINGE })] }]);
    const one = await run(kit, roots([{ type: "post" }]));
    const two = await grow({ kit, rules: [{ from: { tag: "tip" }, place: [{ piece: "knee", socket: "in" }] }, { from: { piece: "knee", tag: "pin" }, place: [{ piece: "arm", socket: "root" }] }], maxPieces: 2, pass: "two" }, { rig: one.rig, bodies: one.bodies });
    expect(two.bodies.pointCount).toBe(3);
    expect(col(two.bodies, "parentBody", 2)).toEqual(col(two.bodies, "body", 1));
    expect(col(two.bodies, "depth", 2)).toEqual([2]);
    expect([0, 1, 2, 3].map((i) => col(two.rig, "bodyIndex", i)[0])).toEqual([0, 1, 1, 2]);
    await expect(grow({ kit, rules: [SWING] }, { rig: one.rig })).rejects.toThrow(/part of moving body .* which pin "bodies" does not have/);
  });

  it("a pass that begins no body hands the bodies on as they came", async () => {
    const kit = arms(HINGE);
    const one = await run(kit, roots([{ type: "post" }]));
    const two = await grow({ kit, rules: [{ from: { tag: "tip" }, place: [{ piece: "arm", socket: "root" }] }], maxPieces: 1 }, { rig: one.rig, bodies: one.bodies });
    expect(two.rig.pointCount).toBe(3);
    expect(two.bodies).toBe(one.bodies);
  });
});

describe("room to move", () => {
  // The arm turns 30 degrees either way about Z: its tip, 2.1 m out, goes a metre up and down.
  const at = async (wall: Vec3, joint: Joint = HINGE, rule: Partial<RigRule> = {}): Promise<{ placed: boolean; reason?: string; r: RunResult }> => {
    const r = await run(arms(joint), roots([{ type: "post" }, { type: "wall", at: wall }]), rule);
    return { placed: r.rig.pointCount === 3, reason: r.rejects!.pointCount > 0 ? text(r.rejects!, "reason", 0) : undefined, r };
  };
  const ABOUT_Z: Joint = { ...HINGE, axis: [0, 1, 0] };

  it("what the arm would swing into refuses it, and what it clears does not", async () => {
    // In the way at 25 degrees.
    const wall: Vec3 = [1.8, 0.8, 0];
    expect(await at(wall, ABOUT_Z)).toMatchObject({ placed: false, reason: "sweep" });
    expect((await at(wall, { ...ABOUT_Z, max: 5 })).placed).toBe(true);
    expect((await at([1.8, 1.7, 0], ABOUT_Z)).placed).toBe(true);
    // To its side, where a turn about the other axis goes.
    expect((await at(wall, HINGE)).placed).toBe(true);
    expect((await at([1.8, 0, 0.8], HINGE)).placed).toBe(false);
  });

  it("names what it would hit", async () => {
    const { r } = await at([1.8, 0.8, 0], ABOUT_Z);
    expect(text(r.rejects!, "hitKind", 0)).toBe("piece");
    expect(col(r.rejects!, "hitId", 0)).toEqual(col(r.rig, "pieceId", 1));
  });

  it("sweep: false keeps clear at rest alone, and later passes see it so", async () => {
    const { placed, r } = await at([1.8, 0.8, 0], ABOUT_Z, { sweep: false });
    expect(placed).toBe(true);
    expect(col(r.rig, "sweep", 2)).toEqual([0]);
    expect(col(r.rig, "sweep", 0)).toEqual([1]);
  });

  it("keepOut lets the two meet round the pivot and nowhere else", async () => {
    expect((await at([9, 9, 9], { ...HINGE, keepOut: 0 })).placed).toBe(false);
    expect((await at([9, 9, 9], HINGE)).placed).toBe(true);
    // Folded back on itself the arm lies along the post, well past the ball.
    expect((await at([9, 9, 9], { ...ABOUT_Z, min: -120, max: 120 })).placed).toBe(false);
  });

  it("a later pass keeps out of the room, and may stand on what moves", async () => {
    const kit = arms(ABOUT_Z, [
      { id: "stand", tags: ["stand"], solid: [box([0, 0, 0], [0.1, 0.1, 0.1])], sockets: [{ id: "up", kind: "rail", tag: "up", frame: { at: [0, 0.05, 0], out: Y, up: [0, 0, -1] }, length: 3 }] },
      { id: "peg", tags: ["peg"], solid: [box([0, 0.2, 0], [0.1, 0.4, 0.1])], sockets: [point("foot", [0, 0, 0], [0, -1, 0], Z)] },
    ]);
    const one = await run(kit, roots([{ type: "post" }, { type: "stand", at: [0, -1.35, 0] }]));
    expect(one.rig.pointCount).toBe(3);
    const peg = (tag: string, at: number[]): Promise<RunResult> => attach({ kit, rules: [{ from: { tag }, at, place: [{ piece: "peg", socket: "foot" }] }], pass: "pegs" }, { rig: one.rig, bodies: one.bodies });
    const low = await peg("up", [0.3, 1.5]);
    // The arm comes down to it at the far end; near the post there is room under.
    expect(low.rig.pointCount).toBe(4);
    expect(text(low.rejects!, "reason", 0)).toBe("sweep");
    expect((await peg("over", [0.5, 1.5])).rig.pointCount).toBe(5);
  });

  it("a slide keeps its whole way free", async () => {
    const slide: Joint = { type: "slide", axis: [0, 0, 1], min: 0, max: 1 };
    expect((await at([2.8, 0, 0], slide)).placed).toBe(false);
    expect((await at([3.3, 0, 0], slide)).placed).toBe(true);
  });

  it("a ball keeps a cone free", async () => {
    const ball: Joint = { type: "ball", axis: [0, 0, 1], swing: 20, keepOut: 0.3 };
    for (const w of [[1.9, 0.6, 0], [1.9, 0, 0.6], [1.85, -0.45, -0.45]] as Vec3[]) expect((await at(w, ball)).placed, w.join()).toBe(false);
    for (const w of [[1.9, 1.3, 0], [1.9, 0, -1.3]] as Vec3[]) expect((await at(w, ball)).placed, w.join()).toBe(true);
  });

  it("two that move with one body are held to how they move against each other", async () => {
    // A frame swings widely; the two arms on it hardly move, and come close to one another.
    const frame: PieceType = {
      id: "frame",
      tags: ["frame"],
      solid: [box([0.1, 0, 0], [0.2, 0.1, 1])],
      sockets: [point("root", [0, 0, 0], [-1, 0, 0], Z), ...[-0.3, 0.3].map((z, i) => point(`pin${i}`, [0.2, 0, z], X, Z, { tag: "arm", joint: { ...HINGE, min: -2, max: 2, keepOut: 0.2 } }))],
    };
    const kit = arms({ ...HINGE, axis: [0, 1, 0], min: -60, max: 60, keepOut: 0.3 }, [frame]);
    const r = await grow({ kit, rules: [{ from: { tag: "pin" }, place: [{ piece: "frame", socket: "root" }] }, { from: { tag: "arm" }, place: [{ piece: "arm", socket: "root" }] }] }, roots([{ type: "post" }]));
    expect(r.rig.pointCount).toBe(4);
    expect(r.bodies.pointCount).toBe(4);
  });

  it("clearOfPath and regions hold for the whole of its way", async () => {
    const kit = arms(ABOUT_Z);
    const inside = (y: number): Partial<RigRule> => ({ must: [{ rule: "inside", region: { fn: "sub", args: [y, { fn: "component", args: [{ fn: "attribute", name: "P" }], index: 1 }] } as never }] });
    expect((await run(kit, roots([{ type: "post" }]), inside(0.5))).rig.pointCount).toBe(1);
    expect((await run(kit, roots([{ type: "post" }]), inside(1.6))).rig.pointCount).toBe(2);
    expect((await run(kit, roots([{ type: "post" }]), { ...inside(0.5), sweep: false })).rig.pointCount).toBe(2);
  });
});

describe("links on what moves", () => {
  const ABOUT_Z: Joint = { ...HINGE, axis: [0, 1, 0] };
  const hook: PieceType = { id: "hook", tags: [], solid: [box([0, 0.05, 0], [0.1, 0.1, 0.1])], sockets: [point("eye", [0, 0, 0], [0, -1, 0], Z)] };
  const swung = async (): Promise<RunResult & { kit: Kit }> => {
    const kit = arms(ABOUT_Z, [hook]);
    return { ...(await run(kit, roots([{ type: "post" }, { type: "hook", at: [4.1, 1.5, 0] }]))), kit };
  };

  it("a cable is refused unless it is long enough for every pose", async () => {
    const { kit, rig, bodies } = await swung();
    const tie = async (slack: number): Promise<number> => {
      const r = await link({ kit, rules: [{ from: { socket: "eye" }, to: { socket: "tip" }, distance: [0.5, 4], slack }] }, { rig, bodies });
      if (r.rig.primitiveCount === 0) expect(text(r.rejects, "reason", 0)).toBe("stretch");
      return r.rig.primitiveCount;
    };
    // 2.5 m at rest, about 3.4 m with the arm down.
    expect(await tie(0.1)).toBe(0);
    expect(await tie(0.4)).toBe(1);
  });

  it("a brace rides with its body, and regions hold for all its way", async () => {
    const kit = arms(ABOUT_Z, [
      { id: "peg", tags: ["peg"], solid: [box([0, 0.2, 0], [0.1, 0.4, 0.1])], sockets: [point("foot", [0, 0, 0], [0, -1, 0], Z), point("east", [0.05, 0.35, 0], X, Y), point("west", [-0.05, 0.35, 0], [-1, 0, 0], Y)] },
    ]);
    const one = await grow({ kit, rules: [SWING, { from: { tag: "tip" }, place: [{ piece: "arm", socket: "root" }] }], maxPieces: 2 }, roots([{ type: "post" }]));
    const two = await attach({ kit, rules: [{ from: { tag: "over" }, place: [{ piece: "peg", socket: "foot" }] }] }, { rig: one.rig, bodies: one.bodies });
    expect(two.rig.pointCount).toBe(5);
    // From x = 1.1 to 3.1, on the one body: level at rest, and 1.3 m down at its far end.
    const tie = async (low: number): Promise<number> => {
      const region = { fn: "sub", args: [{ fn: "component", args: [{ fn: "attribute", name: "P" }], index: 1 }, low] } as never;
      const r = await link({ kit, rules: [{ kind: "brace", from: { tag: "east" }, to: { tag: "west" }, distance: [1, 3], must: [{ rule: "inside", region }] }] }, { rig: two.rig, bodies: two.bodies });
      return r.rig.primitiveCount;
    };
    expect(await tie(-1)).toBe(0);
    expect(await tie(-2.2)).toBe(1);
  });
});
