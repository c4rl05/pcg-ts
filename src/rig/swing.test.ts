/**
 * Moving joints, held to brute force: random kits grown into random rigs, their
 * joints then turned every way by kinematics of the tests' own, looking for
 * two things that meet, a cable pulled taut, or a piece that moves with the
 * wrong body. `swing.testsupport.ts` says what counts as a meeting.
 *
 * Every rig here is drawn from a seed, so a failure names one that repeats.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "./index.js";
import type { Geometry } from "../data/index.js";
import { type SerializedGraph, cook, deserializeGraph } from "../index.js";
import { outputsDiff } from "../runtime/runtime.testsupport.js";
import { CookWorkerPool } from "../worker/pool.js";
import { type BundledEntry, bundleWorkerEntry } from "../worker/worker.testsupport.js";
import type { Joint, Kit, KitBox, PieceType, Socket, Vec3 } from "./kit.js";
import { RigMotion } from "./motion.js";
import {
  type RunResult,
  type VolumeBox,
  attach,
  byId,
  columnsOf,
  conflicts,
  grow,
  hang,
  link,
  linkConflicts,
  linkRows,
  randomQuat,
  readLinks,
  readPieces,
  reorder,
  rng,
  roots,
  shuffleRig,
  shuffled,
  volumeCloud,
} from "./rig.testsupport.js";
import { type KitStyle, Mechanism, mechanism, posesOf, randomKit, randomLinkRules, randomRoots, randomRules, sampleJoints } from "./swing.testsupport.js";

interface Rig {
  readonly rig: Geometry;
  readonly bodies: Geometry;
}

/** Three passes with links run before the last, so a piece meets links and a link meets pieces. */
async function randomRig(seed: number, style: KitStyle, o: { roots?: number; far?: number; pieces?: number; dense?: boolean; share?: boolean; still?: number } = {}): Promise<Rig & { kit: Kit; r: () => number }> {
  const r = rng(seed);
  const kit = randomKit(r, style);
  const rules = (): ReturnType<typeof randomRules> => randomRules(r, kit, { shareClearance: o.share, still: o.still, depth: o.dense === true ? 3 : 6 });
  const far = o.far ?? 3;
  const start = o.dense === true
    ? roots(Array.from({ length: 8 }, (_, i) => ({ type: "base", at: [(i & 1) * 1.3 + far, ((i >> 1) & 1) * 1.3, (i >> 2) * 1.3 - far] as Vec3, rot: randomQuat(r), seed: i })))
    : roots(randomRoots(r, o.roots ?? 1 + (seed % 4), far));
  const n = o.pieces ?? 13;
  const a = await grow({ kit, rules: rules(), maxPieces: n, pass: "a" }, { rig: start }, seed, false);
  const b = await grow({ kit, rules: rules(), maxPieces: n, pass: "b" }, { rig: a.rig, bodies: a.bodies }, seed + 1, false);
  const l = await link({ kit, rules: randomLinkRules(r) }, { rig: b.rig, bodies: b.bodies }, seed, false);
  const c = await grow({ kit, rules: rules(), maxPieces: n, pass: "c" }, { rig: l.rig, bodies: l.bodies }, seed + 2, false);
  return { rig: c.rig, bodies: c.bodies, kit, r };
}

/** Everything wrong with a rig, at rest and moving. */
function faults(m: Mechanism, r: () => number, far: number, share = false): string[] {
  const f32 = far > 100 ? 2e-3 : 0;
  return [
    ...conflicts(m.pieces, { shareClearance: share, tolerance: 1e-4 + f32 }).map((c) => `at rest ${JSON.stringify(c)}`),
    ...linkConflicts(m.links, m.pieces, { tolerance: 1.5e-3 + f32 }).map((c) => `link at rest ${JSON.stringify(c)}`),
    ...m.meetings(r, 30, 20),
    ...m.linkMeetings(r, 8),
    ...m.linkLinkMeetings(r, 8),
    ...m.links.filter((l) => l.kind === "cable").flatMap((l) => {
      const { most } = m.stretch(l, r, 5);
      return most > l.rest * (1 + 1e-5) + 1e-5 + f32 ? [`a cable of ${l.rest} m has its ends ${most} m apart`] : [];
    }),
  ];
}

describe("random rigs, their joints turned every way", () => {
  const sweep = async (seeds: number, style: KitStyle, o: Parameters<typeof randomRig>[2] = {}): Promise<{ bodies: number; links: number; deepest: number }> => {
    const sum = { bodies: 0, links: 0, deepest: 0 };
    for (let seed = 1; seed <= seeds; seed++) {
      const { rig, bodies, kit, r } = await randomRig(seed, style, o);
      const m = mechanism(rig, bodies, kit, { shareClearance: o.share });
      expect(faults(m, r, o.far ?? 3, o.share), `seed ${seed}`).toEqual([]);
      sum.bodies += m.bodies.length - 1;
      sum.links += m.links.length;
      sum.deepest = Math.max(sum.deepest, ...m.bodies.map((b) => b.depth));
    }
    return sum;
  };

  it("nothing meets and no cable is pulled taut, with turns of up to 45 degrees", async () => {
    const got = await sweep(40, { turn: 45 });
    expect(got.bodies).toBeGreaterThan(200);
    expect(got.links).toBeGreaterThan(50);
    expect(got.deepest).toBeGreaterThanOrEqual(4);
  });

  it("nor with turns of up to half a circle either way", async () => {
    expect((await sweep(25, { turn: 180 })).bodies).toBeGreaterThan(60);
  });

  it("nor crowded together, kilometres from the origin", async () => {
    expect((await sweep(6, { turn: 45 }, { dense: true, far: 4000, pieces: 25 })).bodies).toBeGreaterThan(60);
  });

  it("nor with clearances shared and pieces that gave up their room, which promise nothing", async () => {
    await sweep(15, { turn: 45 }, { share: true, still: 0.4 });
  });

  it("the search finds what is there: joints let 5 degrees past their limits meet things", async () => {
    let found = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const { rig, bodies, kit, r } = await randomRig(seed, { turn: 45 }, { dense: true, pieces: 25 });
      const m = mechanism(rig, bodies, kit);
      for (const b of m.bodies as { type: string; min: number; max: number }[]) {
        if (b.type !== "hinge") continue;
        b.min -= 5;
        b.max += 5;
      }
      if (m.meetings(r, 20, 10).length > 0) found++;
    }
    expect(found).toBeGreaterThanOrEqual(3);
  });
});

describe("a rig as it stands and as it moves", () => {
  it("with joints that cannot move it is the rig there would be without them", async () => {
    // A joint of no range still begins a body, and a body ends a row, so `group` is apart as `body` is.
    const apart = ["body=", "bodyIndex=", "kit=", "group=", "groupIndex="];
    const rows = (geo: Geometry): string[] => [...byId(geo)].map(([id, row]) => `${id} ${row.split(" ").filter((c) => !apart.some((a) => c.startsWith(a))).join(" ")}`);
    let bodies = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const one = async (joints: "none" | "frozen"): Promise<RunResult> => {
        const kit = randomKit(rng(seed), { turn: 45, joints });
        const start = roots(randomRoots(rng(seed), 1 + (seed % 3), seed % 3 === 0 ? 4000 : 3));
        const a = await grow({ kit, rules: randomRules(rng(seed + 1), kit, {}), maxPieces: 20 }, { rig: start }, seed, false);
        return grow({ kit, rules: randomRules(rng(seed + 2), kit, {}), maxPieces: 15, pass: "b" }, { rig: a.rig, bodies: a.bodies }, seed + 1, false);
      };
      const [frozen, none] = [await one("frozen"), await one("none")];
      bodies += frozen.bodies.pointCount - none.bodies.pointCount;
      expect(rows(frozen.rig), `seed ${seed}`).toEqual(rows(none.rig));
    }
    expect(bodies).toBeGreaterThan(100);
  });

  it("RigMotion puts every body and every link where these kinematics do, and moves only what hangs from a joint", async () => {
    let links = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const { rig, bodies, kit, r } = await randomRig(seed, { turn: seed % 2 === 0 ? 180 : 45 });
      const m = mechanism(rig, bodies, kit);
      const motion = new RigMotion(bodies, rig);
      const drawn = m.links.filter((l) => l.kind !== "closure");
      const pose = (q: Float64Array): Float64Array => {
        m.bodies.forEach((b, i) => {
          if (i === 0) return;
          motion.set(i, q[i * 3]);
          if (b.type === "ball") motion.setSwing(i, q[i * 3 + 1] * Math.cos(q[i * 3 + 2]), q[i * 3 + 1] * Math.sin(q[i * 3 + 2]));
        });
        motion.update();
        return posesOf(m.bodies, q);
      };
      for (const how of ["least", "ends", "any"] as const) {
        const at = pose(sampleJoints(m.bodies, r, how));
        let off = 0;
        m.bodies.forEach((_, i) => {
          for (let a = 0; a < 3; a++) for (let b = 0; b < 4; b++) off = Math.max(off, Math.abs(motion.matrices[i * 16 + b * 4 + a] - at[i * 12 + (b < 3 ? a * 3 + b : 9 + a)]));
        });
        expect(off, `seed ${seed} ${how}`).toBeLessThan(1e-5);
        drawn.forEach((l, i) => {
          const [a, b] = m.ends(l, at);
          const e = motion.links.ends.subarray(i * 6, i * 6 + 6);
          expect(Math.max(...[...a, ...b].map((v, k) => Math.abs(v - e[k])))).toBeLessThan(1e-5);
          const over = Math.hypot(b[0] - a[0], b[2] - a[2]);
          // Over the ground there is nothing to compare in a cable that hangs nearly plumb.
          if (over < 0.05 * l.rest) return;
          const [c, u, ch, sh] = motion.links.shape.subarray(i * 4, i * 4 + 4);
          const true_ = hang(a, b, l.kind === "cable" ? l.rest : 0);
          for (const f of [0.1, 0.35, 0.6, 0.85]) {
            const y = u === 0 ? a[1] + (b[1] - a[1]) * f : a[1] + c * Math.sinh(u * f) * (ch * Math.sinh(u * (f - 1)) + sh * Math.cosh(u * (f - 1)));
            expect(Math.abs(y - true_.over(f)[1])).toBeLessThan(1e-4);
          }
          links++;
        });
      }
      // One joint alone.
      const j = 1 + Math.floor(r() * (m.bodies.length - 1));
      const q = sampleJoints(m.bodies, r, "rest");
      const all = sampleJoints(m.bodies, r, "ends");
      q.set(all.subarray(j * 3, j * 3 + 3), j * 3);
      pose(q);
      m.bodies.forEach((_, i) => {
        const still = Array.from(motion.matrices.subarray(i * 16, i * 16 + 16)).every((v, k) => v === (k % 5 === 0 ? 1 : 0));
        let below = false;
        for (let b = i; b > 0; b = m.bodies[b].parent) below ||= b === j;
        if (!below) expect(still, `seed ${seed}: body ${i} moves with joint ${j}`).toBe(true);
      });
    }
    expect(links).toBeGreaterThan(80);
  });

  it("no order of points or links changes it, nor asking why pieces were refused; the same pass again finds no room", async () => {
    for (let seed = 1; seed <= 9; seed++) {
      const r = rng(seed);
      const kit = randomKit(r, { turn: 45 });
      const volumes = volumeCloud([0, 1, 2].map((i): VolumeBox => ({ at: [r() * 6 - 3, r() * 6 - 3, r() * 6 - 3], size: [0.4, 0.4, 0.4], kind: i === 0 ? "reserved" : "sweep" })));
      const start = roots(randomRoots(r, 2, 1));
      const rules = [1, 2].map(() => randomRules(r, kit, {}));
      const run = async (mix: boolean, explain: boolean): Promise<Rig> => {
        const stir = (g: Geometry): Geometry => {
          const o = rng(seed * 7 + g.pointCount);
          return mix ? shuffleRig(g, shuffled(g.pointCount, o), shuffled(g.primitiveCount, o)) : g;
        };
        const a = await grow({ kit, rules: rules[0], maxPieces: 15, pass: "a" }, { rig: stir(start), volumes }, seed, explain);
        const l = await link({ kit, rules: randomLinkRules(rng(seed)) }, { rig: stir(a.rig), bodies: a.bodies, volumes }, seed, explain);
        return grow({ kit, rules: rules[1], maxPieces: 15, pass: "b" }, { rig: stir(l.rig), bodies: l.bodies, volumes }, seed + 1, explain);
      };
      const [plain, again, mixed] = [await run(false, false), await run(false, true), await run(true, false)];
      expect(columnsOf(again.rig), `seed ${seed}`).toBe(columnsOf(plain.rig));
      expect(columnsOf(again.bodies)).toBe(columnsOf(plain.bodies));
      const rows = (x: Rig): string[] => [...byId(x.rig)].map((e) => e.join(" ")).sort();
      const ties = (x: Rig): string[] => linkRows(readLinks(x.rig, readPieces(x.rig, kit))).sort();
      expect(rows(mixed)).toEqual(rows(plain));
      expect(ties(mixed)).toEqual(ties(plain));
      expect(columnsOf(mixed.bodies)).toBe(columnsOf(plain.bodies));
      // Rebuilt from the columns, the room is the room it was: what was refused is refused.
      const last = { kit, rules: rules[1].map((x) => ({ ...x, retreat: 0, maxDepth: 3 })), maxPieces: 400, pass: "z" };
      const full = await grow(last, { rig: plain.rig, bodies: plain.bodies }, 77, false);
      expect(full.converged).toBe(1);
      const more = await grow(last, { rig: full.rig, bodies: full.bodies }, 77, false);
      expect(columnsOf(more.rig)).toBe(columnsOf(full.rig));
      expect(more.bodies).toBe(full.bodies);
    }
  });

  it("retreats leave no body behind, and every piece is on the body it hangs from or begins one", async () => {
    let retreated = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const r = rng(seed);
      const kit = randomKit(r, { turn: 45 });
      const rules = randomRules(r, kit, {});
      const run = (retreat: number): Promise<RunResult> =>
        grow({ kit, rules: rules.map((x) => ({ ...x, retreat, chance: 1, maxDepth: 5 })), maxPieces: 24, maxRetreats: 40 }, roots([{ type: "base" }, { type: "base", at: [1.1, 0, 0] }]), seed, false);
      const [x, y] = [await run(2), await run(0)];
      if (columnsOf(x.rig) !== columnsOf(y.rig)) retreated++;
      const m = mechanism(x.rig, x.bodies, kit);
      const index = x.rig.attrs.point.require("bodyIndex").data;
      const row = new Map(m.pieces.map((p) => [p.id, p.index]));
      m.bodies.forEach((b, i) => {
        if (i === 0) return;
        expect(row.has(b.id), `seed ${seed}: body ${i} has no first piece`).toBe(true);
        expect(b.parent >= 0 && b.parent < i && b.depth === m.bodies[b.parent].depth + 1).toBe(true);
      });
      m.pieces.forEach((p, i) => {
        expect(index[i]).toBe(m.bodyOf[i]);
        const on = row.has(p.parent) ? m.bodyOf[row.get(p.parent)!] : 0;
        const own = m.bodies[m.bodyOf[i]];
        expect(own.id === p.id ? own.parent : m.bodyOf[i]).toBe(on);
      });
    }
    expect(retreated).toBeGreaterThan(6);
  });
});

// ---- small rigs, for what the wide net caught

const X: Vec3 = [1, 0, 0];
const Y: Vec3 = [0, 1, 0];
const Z: Vec3 = [0, 0, 1];
const box = (center: Vec3, size: Vec3): KitBox => ({ center, size });
const point = (id: string, tag: string, at: Vec3, out: Vec3, up: Vec3, more: Partial<Socket> = {}): Socket => ({ id, kind: "point", tag, frame: { at, out, up }, ...more });

/** A post, an arm of 2 m on its joint that lies along +X, a hook in the air, and a peg that stands on a foot. */
const small = (joint: Joint): Kit => {
  const pieces: PieceType[] = [
    { id: "post", tags: [], solid: [box([0, 0, 0], [0.2, 0.2, 0.2])], sockets: [point("pin", "pin", [0.1, 0, 0], X, Y, { joint })] },
    {
      id: "arm",
      tags: [],
      solid: [box([1.05, 0, 0], [1.9, 0.1, 0.1])],
      sockets: [point("in", "in", [0, 0, 0], [-1, 0, 0], Y), point("tip", "tip", [2, 0, 0], X, Y), point("t0", "brace", [0.4, 0.05, 0], Y, Z), point("mid", "stand", [1, 0.05, 0], Y, Z)],
    },
    { id: "mast", tags: [], solid: [box([0, 0.5, 0], [0.05, 1, 0.05])], sockets: [point("in", "foot", [0, 0, 0], [0, -1, 0], Z), point("top", "brace", [-0.025, 0.9, 0], [-1, 0, 0], Y)] },
    { id: "hook", tags: [], solid: [], sockets: [point("eye", "eye", [0, 0, 0], [0, -1, 0], Z)] },
    { id: "wall", tags: [], solid: [box([0, 0, 0], [0.1, 0.1, 0.1])], sockets: [] },
    { id: "foot", tags: [], solid: [], sockets: [point("up", "up", [0, 0, 0], Y, Z)] },
    { id: "peg", tags: [], solid: [box([0, 0.1, 0], [0.1, 0.2, 0.1])], sockets: [point("in", "peg", [0, 0, 0], [0, -1, 0], Z)] },
  ];
  return { name: "small", pieces };
};
const HINGE: Joint = { type: "hinge", axis: [1, 0, 0], min: -20, max: 20 };
const ARM = { from: { tag: "pin" }, place: [{ piece: "arm", socket: "in" }] };
const PEG = { from: { tag: "up" }, place: [{ piece: "peg", socket: "in" }] };
/** Far from everything: it only takes the first of the numbers that name a volume or a link. */
const ELSEWHERE = volumeCloud([{ at: [90, 90, 90], size: [1, 1, 1] }]);

describe("the first link of a rig", () => {
  /*
   * Found by the random rigs. A link's hit number is -1 - volumes - l
   * (`Standing.linkHit`), so with nothing on the `volumes` pin link 0 is -1,
   * which was also `Mover.except`'s "no piece": what link 0 swept was then
   * skipped for every piece grown later. A volume anywhere hid it, so each
   * test runs with one and without.
   */
  const pegs = async (withVolume: boolean, kind: "cable" | "brace"): Promise<{ made: number; pegs: number; faults: string[] }> => {
    const kit = small(HINGE);
    const volumes = withVolume ? ELSEWHERE : undefined;
    // The peg stands where the link is not at rest, but comes to as the arm turns.
    const foot: Vec3 = kind === "cable" ? [2.35, -0.9, 0] : [0.76, 0.42, -0.24];
    const joint: Joint = kind === "cable" ? HINGE : { type: "hinge", axis: [0, 1, 0], min: 0, max: 40 };
    const use = kind === "cable" ? kit : small(joint);
    let c: Rig = await attach({ kit: use, rules: [ARM] }, { rig: roots([{ type: "post" }, { type: "hook", at: [3, 1.6, 0] }, { type: "foot", at: foot }]), volumes });
    if (kind === "brace") c = await attach({ kit: use, rules: [{ from: { socket: "mid" }, place: [{ piece: "mast", socket: "in" }] }], pass: "mast" }, { ...c, volumes });
    const rule = kind === "cable" ? { from: { tag: "eye" }, to: { tag: "tip" }, distance: [0.5, 4] as const, slack: 0.6, sweep: true } : { kind: "brace" as const, from: { tag: "brace" }, distance: [0.5, 4] as const };
    const l = await link({ kit: use, rules: [rule] }, { rig: c.rig, bodies: c.bodies, volumes });
    const p = await attach({ kit: use, rules: [PEG], pass: "peg" }, { rig: l.rig, bodies: l.bodies, volumes });
    const m = mechanism(p.rig, p.bodies, use);
    return { made: l.rig.primitiveCount, pegs: p.rig.pointCount - l.rig.pointCount, faults: m.linkMeetings(rng(1), 60) };
  };

  for (const kind of ["cable", "brace"] as const) {
    it(`keeps its room when it is a ${kind === "cable" ? "cable that sweeps" : "brace on what moves"}`, async () => {
      expect(await pegs(true, kind)).toEqual({ made: 1, pegs: 0, faults: [] });
      expect(await pegs(false, kind)).toEqual({ made: 1, pegs: 0, faults: [] });
    });
  }
});

describe("what a later pass is given", () => {
  const grown = async (): Promise<Rig & { kit: Kit; m: Mechanism }> => {
    const r = rng(5);
    const kit = randomKit(r, { turn: 45 });
    const c = await grow({ kit, rules: randomRules(r, kit, {}), maxPieces: 20 }, { rig: roots(randomRoots(r, 2, 1)) }, 1, false);
    return { rig: c.rig, bodies: c.bodies, kit, m: mechanism(c.rig, c.bodies, kit) };
  };

  it("bodies that are missing, filtered or sorted are refused by name, with the fix", async () => {
    const { rig, bodies, kit, m } = await grown();
    const all = m.bodies.map((_, i) => i);
    const parent = m.bodies.find((b) => b.depth === 2)!.parent;
    const wrong: [Geometry | undefined, RegExp][] = [
      [undefined, /pin "bodies" does not have; connect the `bodies` output/],
      [reorder(bodies, all.slice(0, -1)), /pin "bodies" does not have; connect the `bodies` output/],
      [reorder(bodies, all.slice(1)), /point 0 on pin "bodies" .* neither filtered nor sorted/],
      [reorder(bodies, all.filter((i) => i !== parent)), /on pin "bodies" .* neither filtered nor sorted/],
      [reorder(bodies, [0, ...all.slice(1).reverse()]), /on pin "bodies" .* comes before the body it hangs from; .* neither filtered nor sorted/],
    ];
    for (const [given, message] of wrong) {
      await expect(grow({ kit, rules: randomRules(rng(1), kit, {}) }, { rig, bodies: given })).rejects.toThrow(message);
      await expect(link({ kit, rules: randomLinkRules(rng(1)) }, { rig, bodies: given })).rejects.toThrow(message);
      await expect(link({ kit, rules: randomLinkRules(rng(1)) }, { rig, bodies: given })).rejects.toThrow(/^rigLink: /);
    }
  });

  /*
   * `bodyIndex` of the pieces already there was once handed on as it came, and
   * then named other rows than `body` does: the host moved those pieces, and
   * the links on them, with the wrong joint.
   */
  it("bodies sorted with parents still first are refused, or bodyIndex follows them", async () => {
    const { rig, bodies, kit, m } = await grown();
    const order = m.bodies.map((_, i) => i);
    const i = order.findIndex((b) => b > 0 && b + 1 < order.length && m.bodies[b + 1].parent !== b);
    [order[i], order[i + 1]] = [order[i + 1], order[i]];
    const given = reorder(bodies, order);
    let out: Rig;
    try {
      out = await grow({ kit, rules: randomRules(rng(1), kit, {}), maxPieces: 3, pass: "b" }, { rig, bodies: given });
    } catch (e) {
      expect((e as Error).message).toMatch(/pin "bodies"/);
      return;
    }
    expect(Array.from(out.rig.attrs.point.require("bodyIndex").data.subarray(0, out.rig.pointCount))).toEqual(mechanism(out.rig, out.bodies, kit).bodyOf);
  });

  it("a brace or a closure never joins two bodies, however the rule is written", async () => {
    const kit = small(HINGE);
    // A hook whose eye is where the arm's tip is, and turned to face it.
    const c = await attach({ kit, rules: [ARM] }, roots([{ type: "post" }, { type: "hook", at: [2.1, 0, 0], rot: [0, 0, -Math.SQRT1_2, Math.SQRT1_2] }]));
    const none = async (rule: object): Promise<number> => (await link({ kit, rules: [rule] }, { rig: c.rig, bodies: c.bodies })).rig.primitiveCount;
    expect(await none({ kind: "closure", from: { tag: "eye" }, to: { tag: "tip" } })).toBe(0);
    expect(await none({ kind: "brace", from: { tag: "eye" }, to: { tag: "tip" }, distance: [0, 3] })).toBe(0);
    await expect(none({ kind: "brace", from: { tag: "eye" }, to: { tag: "tip" }, distance: [0, 3], sameBody: false })).rejects.toThrow(/rules\[0\]\.sameBody/);
  });
});

describe("how much room is asked for past what is used", () => {
  /** The least height over the arm, to a centimetre, at which a 10 cm cube `out` metres along lets the arm be placed; and the least that is truly clear. */
  const heights = async (joint: Joint, out: number): Promise<{ wants: number; needs: number }> => {
    const kit = small(joint);
    const least = async (clear: (y: number) => Promise<boolean>): Promise<number> => {
      let [lo, hi] = [0.1, 3];
      while (hi - lo > 0.01) {
        const y = (lo + hi) / 2;
        if (await clear(y)) hi = y;
        else lo = y;
      }
      return hi;
    };
    const run = (y: number, sweep: boolean): Promise<RunResult> => attach({ kit, rules: [{ ...ARM, sweep }] }, { rig: roots([{ type: "post" }, { type: "wall", at: [0.1 + out, y, 0] }]) }, 1, false);
    return {
      wants: await least(async (y) => (await run(y, true)).rig.pointCount === 3),
      needs: await least(async (y) => {
        const c = await run(y, false);
        return c.rig.pointCount === 3 && new Mechanism(c.rig, c.bodies, kit, { skipSweepFlag: true }).meetings(rng(3), 60, 5).length === 0;
      }),
    };
  };

  it("a hinge asks for no more than a fifth of a metre too much, 2 m out and near the post alike", async () => {
    for (const out of [0.4, 1.2, 1.8]) {
      const { wants, needs } = await heights(HINGE, out);
      expect(wants).toBeGreaterThan(needs - 0.03);
      expect(wants).toBeLessThan(needs + 0.2);
    }
  });

  /*
   * A ball's cone was one box as wide as its far end all the way to the pivot,
   * and asked for 0.51 m too much here. A long box is now cut along its length
   * before it leans (`slice` in `sweep.ts`).
   */
  it("a ball asks for little more near the pivot than its cone is wide there", async () => {
    const ball: Joint = { type: "ball", axis: [0, 0, 1], swing: 20 };
    const near = await heights(ball, 0.4);
    const far = await heights(ball, 1.8);
    expect(near.wants).toBeGreaterThan(near.needs - 0.03);
    expect(near.wants).toBeLessThan(near.needs + 0.2);
    expect(far.wants).toBeLessThan(far.needs + 0.03);
  });
});

describe("on a cook worker", () => {
  let entry: BundledEntry;
  beforeAll(async () => {
    entry = await bundleWorkerEntry();
  });
  afterAll(() => entry.cleanup());

  it("a rig that moves is byte-identical to the main thread's: pieces, bodies and links", async () => {
    const r = rng(9);
    const kit = randomKit(r, { turn: 45 });
    const [a, b] = [randomRules(r, kit, {}), randomRules(r, kit, {})];
    const node = (id: string, type: string, params: object): object => ({ id, type, params });
    const wires = [["feet", "out", "start", "in"], ["start", "out", "one", "rig"], ...[["one", "ties"], ["ties", "two"]].flatMap(([p, q]) => ["rig", "bodies", "volumes"].map((pin) => [p, pin, q, pin]))];
    const graph = {
      formatVersion: 1,
      seed: 7,
      nodes: [
        node("feet", "pointList", { positions: [0, 0, 0, 1.6, 0.2, 0] }),
        node("start", "setAttribute", { name: "pieceType", domain: "point", type: "string", stringValue: "base" }),
        node("one", "rigGrow", { kit, rules: a, maxPieces: 40 }),
        node("ties", "rigLink", { kit, rules: randomLinkRules(r) }),
        node("two", "rigGrow", { kit, rules: b, maxPieces: 20 }),
      ],
      connections: wires.map(([p, pin, q, to]) => ({ from: [p, pin], to: [q, to] })),
      outputs: [{ id: "two", pin: "rig", name: "rig" }, { id: "two", pin: "bodies", name: "bodies" }, { id: "ties", pin: "curves", name: "curves" }, { id: "two", pin: "rejects", name: "rejects" }],
    } as unknown as SerializedGraph;
    const pool = new CookWorkerPool({ workers: 1, createWorker: entry.createWorker });
    try {
      const local = (await cook(deserializeGraph(graph))).outputs;
      const remote = await pool.cook({ graph });
      expect(outputsDiff(local, remote.outputs)).toBeNull();
      const bodies = local.bodies![0];
      expect(bodies.kind === "geometry" && bodies.geo.pointCount).toBeGreaterThan(10);
    } finally {
      await pool.close();
    }
  });
});
