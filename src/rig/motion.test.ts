/**
 * Moving a finished rig, against transforms composed point by point with the
 * suites' own `turnAbout`, and against `linkCurve` for the cables.
 */
import { describe, expect, it } from "vitest";
import { type Geometry, createPointCloud, setPolylineTopology } from "../data/index.js";
import { linkCurve } from "./catenary.js";
import type { Vec3 } from "./kit.js";
import { RigMotion } from "./motion.js";
import { type Quat, add, cross, dot, norm, randomQuat, rng, turn, turnAbout } from "./rig.testsupport.js";

interface Body {
  readonly parent?: number;
  readonly type?: string;
  readonly at?: Vec3;
  readonly rot?: Quat;
  readonly axis?: Vec3;
  readonly min?: number;
  readonly max?: number;
  readonly swing?: number;
  readonly tag?: string;
}

/** Ids are 7i, i, so an index is never mistaken for one. Body 0 is added. */
function bodiesOf(list: readonly Body[], without?: string): Geometry {
  const geo = createPointCloud(list.length + 1);
  const pts = geo.attrs.point;
  const body = pts.add("body", "u32", 2, [0, 0]);
  const parent = pts.add("parentBody", "u32", 2, [0, 0]);
  const type = pts.add("jointType", "string", 1, "fixed");
  const tag = pts.add("jointTag", "string", 1, "");
  const axis = pts.add("jointAxis", "f32", 3, [0, 0, 1]);
  const [min, max, swing] = ["jointMin", "jointMax", "jointSwing"].map((name) => pts.add(name, "f32", 1, 0));
  list.forEach((b, k) => {
    const i = k + 1;
    pts.require("P").setTuple(i, [...(b.at ?? [0, 0, 0])]);
    pts.require("rot").setTuple(i, [...(b.rot ?? [0, 0, 0, 1])]);
    body.setTuple(i, [7 * i, i]);
    parent.setTuple(i, [7 * (b.parent ?? 0), b.parent ?? 0]);
    type.setString(i, b.type ?? "hinge");
    tag.setString(i, b.tag ?? "");
    axis.setTuple(i, [...(b.axis ?? [0, 0, 1])]);
    min.set(i, b.min ?? -180);
    max.set(i, b.max ?? 180);
    swing.set(i, b.swing ?? 0);
  });
  if (without !== undefined) pts.remove(without);
  return geo;
}

interface RigPiece {
  readonly at: Vec3;
  readonly rot?: Quat;
  readonly body: number;
}
interface RigCable {
  readonly a: number;
  readonly b: number;
  readonly rest: number;
  readonly kind?: string;
  readonly anchors?: readonly [Vec3, Vec3];
}

function rigOf(pieces: readonly RigPiece[], cables: readonly RigCable[] = []): Geometry {
  const geo = createPointCloud(pieces.length);
  const index = geo.attrs.point.add("bodyIndex", "i32", 1, 0);
  const id = geo.attrs.point.add("body", "u32", 2, [0, 0]);
  pieces.forEach((p, i) => {
    geo.attrs.point.require("P").setTuple(i, [...p.at]);
    geo.attrs.point.require("rot").setTuple(i, [...(p.rot ?? [0, 0, 0, 1])]);
    index.set(i, p.body);
    // As `bodiesOf` numbers them.
    id.setTuple(i, [7 * Math.max(0, p.body), Math.max(0, p.body)]);
  });
  if (cables.length === 0) return geo;
  setPolylineTopology(geo, cables.flatMap((c) => [c.a, c.b]), cables.map((_, l) => l * 2), cables.map(() => 2));
  const anchor = geo.attrs.vertex.add("anchor", "f32", 3, [0, 0, 0]);
  const prims = geo.attrs.primitive;
  const kind = prims.add("linkKind", "string", 1, "");
  const rest = prims.add("restLength", "f32", 1, 0);
  const radius = prims.add("radius", "f32", 1, 0);
  cables.forEach((c, l) => {
    kind.setString(l, c.kind ?? "cable");
    rest.set(l, c.rest);
    radius.set(l, 0.01 * (l + 1));
    c.anchors?.forEach((v, e) => anchor.setTuple(l * 2 + e, [...v]));
  });
  return geo;
}

const now = (m: RigMotion, i: number, p: Vec3): Vec3 => m.at(i, p, [0, 0, 0]) as unknown as Vec3;
/** The same through the f32 matrix, as a shader reads it. */
const byMatrix = (m: RigMotion, i: number, p: Vec3): Vec3 =>
  [0, 1, 2].map((r) => p[0] * m.matrices[i * 16 + r] + p[1] * m.matrices[i * 16 + 4 + r] + p[2] * m.matrices[i * 16 + 8 + r] + m.matrices[i * 16 + 12 + r]) as unknown as Vec3;

function near(got: Vec3, want: Vec3, by = 1e-9): void {
  expect(norm(add(got, want, -1)), `${got} is not ${want}`).toBeLessThan(by);
}

/** One joint on a point of the resting rig, from its definition. */
type Move = (p: Vec3) => Vec3;
const f32 = (v: Vec3): Vec3 => v.map(Math.fround) as unknown as Vec3;
const about = (pivot: Vec3, axis: Vec3, deg: number): Move => (p) => add(f32(pivot), turnAbout(add(p, f32(pivot), -1), axis, deg));
const unit = (v: Vec3): Vec3 => add([0, 0, 0], v, 1 / norm(v));
const worldAxis = (b: Body): Vec3 => unit(turn((b.rot ?? [0, 0, 0, 1]).map(Math.fround) as unknown as Quat, f32(b.axis ?? [0, 0, 1])));

describe("RigMotion bodies", () => {
  it("is the identity at rest, to the bit, however the joints sit", () => {
    const r = rng(1);
    const list = Array.from({ length: 30 }, (_, i): Body => ({
      parent: Math.floor(r() * (i + 1)),
      type: ["hinge", "slide", "ball", "fixed"][i % 4],
      at: [r() * 50, r() * 50, r() * 50],
      rot: randomQuat(r),
      axis: unit([r() - 0.5, r() - 0.5, r() - 0.5]),
      swing: 30,
    }));
    const m = new RigMotion(bodiesOf(list));
    const same = (): boolean => m.matrices.every((v, k) => Object.is(v, k % 16 % 5 === 0 ? 1 : 0));
    expect(m.count).toBe(31);
    expect(same()).toBe(true);
    for (let i = 1; i < 31; i++) m.set(i, 5);
    m.update();
    expect(same()).toBe(false);
    for (let i = 1; i < 31; i++) m.set(i, i % 2 === 0 ? 0 : -0);
    m.update();
    expect(same()).toBe(true);
  });

  it("turns a hinge by the right hand, about its pivot", () => {
    const m = new RigMotion(bodiesOf([{ at: [1, 2, 3], axis: [0, 0, 1] }]));
    m.set(1, 90);
    m.update();
    // About +Z, +X goes to +Y.
    near(now(m, 1, [2, 2, 3]), [1, 3, 3]);
    near(now(m, 1, [1, 2, 3]), [1, 2, 3]);
    near(byMatrix(m, 1, [2, 2, 3]), [1, 3, 3], 1e-6);
  });

  it("reads the axis in the joint's frame", () => {
    // The frame's +Z is the world's +Y after this turn of -90 about X.
    const rot: Quat = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];
    const m = new RigMotion(bodiesOf([{ rot, axis: [0, 0, 1] }, { rot, axis: [0, 0, 1], type: "slide", max: 5 }]));
    m.set(1, 90);
    m.set(2, 2);
    m.update();
    // About +Y, +Z goes to +X.
    near(now(m, 1, [0, 0, 1]), [1, 0, 0]);
    near(now(m, 2, [4, 4, 4]), [4, 6, 4]);
  });

  it("twists a ball first, then leans it", () => {
    const m = new RigMotion(bodiesOf([{ type: "ball", at: [0, 1, 0], swing: 90 }]));
    m.set(1, 90);
    m.update();
    near(now(m, 1, [1, 1, 0]), [0, 2, 0]);
    m.setSwing(1, 90, 0);
    m.update();
    // The twist takes +X to +Y, which the lean of +Z towards +X leaves alone.
    // The other way round, it would have ended at -Z.
    near(now(m, 1, [1, 1, 0]), [0, 2, 0]);
    near(now(m, 1, [0, 1, 1]), [1, 1, 0]);
    m.set(1, 0);
    m.update();
    near(now(m, 1, [1, 1, 0]), [0, 1, -1]);
  });

  it("leans a ball's axis towards x u + y v, whichever way it points", () => {
    const cases: [Vec3, Vec3, Vec3][] = [
      [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
      [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
      [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
      [[0, 0, -1], [1, 0, 0], [0, -1, 0]],
      // As f32 noise would leave it: the same directions, not mirrored ones.
      [[1, 0, -1e-9], [0, 0, -1], [0, 1, 0]],
      [[1e-7, -1e-7, -1], [1, 0, 0], [0, -1, 0]],
    ];
    for (const [axis, u, v] of cases) {
      const m = new RigMotion(bodiesOf([{ type: "ball", axis, swing: 80 }]));
      near(cross(u, v), unit(axis), 1e-6);
      for (const [x, y] of [[20, 0], [0, 20], [-12, 5], [30, 40]]) {
        m.setSwing(1, x, y);
        for (const twist of [0, 70]) {
          m.set(1, twist);
          m.update();
          const len = Math.hypot(x, y);
          const [c, s] = [Math.cos((len * Math.PI) / 180), Math.sin((len * Math.PI) / 180)];
          const want = add(add(add([0, 0, 0], axis, c), u, (s * x) / len), v, (s * y) / len);
          near(now(m, 1, axis), want, 1e-6);
        }
      }
    }
  });

  it("composes a chain as its joints do one at a time, and moves nothing else", () => {
    const r = rng(7);
    const v3 = (k: number): Vec3 => [(r() - 0.5) * k, (r() - 0.5) * k, (r() - 0.5) * k];
    for (let round = 0; round < 40; round++) {
      const base = (type: string): Body => ({ type, at: v3(40), rot: randomQuat(r), axis: unit(v3(1)), swing: 60, min: -170, max: 170 });
      const list: Body[] = [
        base("hinge"),
        { ...base("ball"), parent: 1 },
        { ...base("slide"), parent: 2 },
        { ...base("hinge"), parent: 3 },
        base("hinge"),
        { ...base("fixed"), parent: 4 },
      ];
      const m = new RigMotion(bodiesOf(list));
      const [h, twist, slide, last] = [r() * 300 - 150, r() * 300 - 150, r() * 6 - 3, r() * 300 - 150];
      const lean = [r() * 60 - 30, r() * 60 - 30];
      m.set(1, h);
      m.set(2, twist);
      m.setSwing(2, lean[0], lean[1]);
      m.set(3, slide);
      m.set(4, last);
      m.update();
      const ball = list[1];
      const axis = worldAxis(ball);
      // The lean's own line, found from where the axis itself went.
      const tipped = add(now(m, 2, add(ball.at!, axis)), now(m, 2, ball.at!), -1);
      const M1 = about(list[0].at!, worldAxis(list[0]), h);
      const back = turnAbout(tipped, worldAxis(list[0]), -h);
      expect(Math.acos(dot(back, axis)) * (180 / Math.PI)).toBeCloseTo(Math.hypot(lean[0], lean[1]), 4);
      const line = unit(cross(axis, back));
      const M2: Move = (p) => about(ball.at!, line, Math.hypot(lean[0], lean[1]))(about(ball.at!, axis, twist)(p));
      const M3: Move = (p) => add(p, worldAxis(list[2]), slide);
      const M4 = about(list[3].at!, worldAxis(list[3]), last);
      for (let k = 0; k < 4; k++) {
        const p = v3(30);
        near(now(m, 1, p), M1(p), 1e-5);
        near(now(m, 2, p), M1(M2(p)), 1e-5);
        near(now(m, 3, p), M1(M2(M3(p))), 1e-5);
        near(now(m, 4, p), M1(M2(M3(M4(p)))), 1e-5);
        near(byMatrix(m, 4, p), now(m, 4, p), 2e-5);
        // A fixed body goes with its parent, and another branch stays.
        expect(now(m, 6, p)).toEqual(now(m, 4, p));
        expect(now(m, 5, p)).toEqual(p);
      }
    }
  });

  it("moves a joint's descendants and leaves every other matrix as it was", () => {
    const m = new RigMotion(bodiesOf([{ at: [1, 0, 0] }, { parent: 1, at: [2, 0, 0] }, { parent: 1, at: [1, 1, 0] }, { parent: 2, at: [3, 0, 0] }, { at: [9, 0, 0] }]));
    for (let i = 1; i < 6; i++) m.set(i, 10 * i);
    m.update();
    const before = m.matrices.slice();
    m.set(2, -40);
    m.update();
    const moved = [0, 1, 2, 3, 4, 5].filter((i) => m.matrices.subarray(i * 16, i * 16 + 16).some((v, k) => v !== before[i * 16 + k]));
    expect(moved).toEqual([2, 4]);
  });

  it("keeps every joint within its limits", () => {
    const list: Body[] = [{ min: -10, max: 30 }, { type: "slide", min: 0, max: 2, axis: [0, 1, 0] }, { type: "ball", min: -5, max: 5, swing: 10 }, { type: "fixed", min: 0, max: 0 }];
    const [over, at] = [new RigMotion(bodiesOf(list)), new RigMotion(bodiesOf(list))];
    const put = (m: RigMotion, values: number[], lean: [number, number]): void => {
      values.forEach((v, k) => m.set(k + 1, v));
      m.setSwing(3, ...lean);
      m.update();
    };
    put(over, [99, 99, 99, 99], [30, 40]);
    put(at, [30, 2, 5, 0], [6, 8]);
    over.matrices.forEach((v, k) => expect(v).toBeCloseTo(at.matrices[k], 6));
    put(over, [-99, -99, -99, -99], [0, -1000]);
    put(at, [-10, 0, -5, 0], [0, -10]);
    expect(over.matrices).toEqual(at.matrices);
    near(now(over, 2, [1, 1, 1]), [1, 1, 1]);
  });

  it("finds a joint by its id and carries its columns", () => {
    const m = new RigMotion(bodiesOf([{ tag: "pan", min: -20, max: 40 }, { type: "ball", swing: 15, tag: "head", parent: 1 }]));
    expect([m.indexOf(0, 0), m.indexOf(7, 1), m.indexOf(14, 2), m.indexOf(1, 7)]).toEqual([0, 1, 2, -1]);
    expect(m.type).toEqual(["fixed", "hinge", "ball"]);
    expect(m.tag).toEqual(["", "pan", "head"]);
    expect([m.min[1], m.max[1], m.swing[2]]).toEqual([-20, 40, 15]);
    expect(m.links.count).toBe(0);
  });
});

/** The curve as a vertex shader makes it: every step rounded to f32, sinh as the doc comment writes it, from exponentials. */
function shaderCurve(m: RigMotion, l: number, points: number): Vec3[] {
  const f = Math.fround;
  const e = Array.from(m.links.ends.subarray(l * 6, l * 6 + 6));
  const [s0, s1, s2, s3] = Array.from(m.links.shape.subarray(l * 4, l * 4 + 4));
  const half = (x: number, sign: number): number => f(f(f(Math.exp(x)) + f(sign * f(Math.exp(-x)))) / 2);
  const sh = (x: number): number => {
    if (Math.abs(x) >= 0.25) return half(x, -1);
    const x2 = f(x * x);
    return f(x * f(1 + f(f(x2 / 6) * f(1 + f(x2 / 20)))));
  };
  const mix = (a: number, b: number, t: number): number => f(f(a * f(1 - t)) + f(b * t));
  return Array.from({ length: points }, (_, i) => {
    const t = f(i / (points - 1));
    const back = f(s1 * f(t - 1));
    const y = s1 === 0 ? mix(e[1], e[4], t) : f(e[1] + f(f(s0 * sh(f(s1 * t))) * f(f(s2 * sh(back)) + f(s3 * half(back, 1)))));
    return [mix(e[0], e[3], t), y, mix(e[2], e[5], t)];
  });
}
const lengthOf = (points: readonly Vec3[]): number => points.slice(1).reduce((sum, p, i) => sum + norm(add(p, points[i], -1)), 0);
const triples = (a: ArrayLike<number>): Vec3[] => Array.from({ length: a.length / 3 }, (_, i) => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]]);
/** A cable between two points of the static body. */
const hung = (a: Vec3, b: Vec3, rest: number, kind = "cable"): RigMotion =>
  new RigMotion(bodiesOf([]), rigOf([{ at: a, body: 0 }, { at: b, body: 0 }], [{ a: 0, b: 1, rest, kind }]));

describe("RigMotion links", () => {
  it("ties each end to its own body", () => {
    const r = rng(3);
    const rots = [randomQuat(r), randomQuat(r)];
    const anchors: [Vec3, Vec3] = [[0.1, 0.2, 0.3], [-0.2, 0, 0.5]];
    const rig = rigOf([{ at: [1, 5, 0], rot: rots[0], body: 1 }, { at: [6, 5, 2], rot: rots[1], body: 2 }], [{ a: 0, b: 1, rest: 9, anchors }]);
    const m = new RigMotion(bodiesOf([{ at: [0, 5, 0] }, { at: [6, 6, 0], axis: [1, 0, 0] }]), rig);
    const rest = [add([1, 5, 0], turn(rots[0], anchors[0])), add([6, 5, 2], turn(rots[1], anchors[1]))];
    const ends = (): Vec3[] => triples(m.links.ends);
    ends().forEach((p, e) => near(p, rest[e], 2e-6));
    const start = m.links.ends.slice();
    m.set(1, 35);
    m.update();
    near(ends()[0], about([0, 5, 0], [0, 0, 1], 35)(rest[0]), 2e-6);
    expect(m.links.ends.slice(3)).toEqual(start.slice(3));
    m.set(2, -50);
    m.update();
    near(ends()[0], about([0, 5, 0], [0, 0, 1], 35)(rest[0]), 2e-6);
    near(ends()[1], about([6, 6, 0], [1, 0, 0], -50)(rest[1]), 2e-6);
    // The curve goes with them.
    const [a, b] = ends();
    triples(linkCurve(a, b, 9, 17)).forEach((p, i) => near(shaderCurve(m, 0, 17)[i], p, 2e-5));
  });

  it("takes the cables and braces, and leaves closures and other primitives out", () => {
    const pieces: RigPiece[] = [{ at: [0, 0, 0], body: 0 }, { at: [3, 0, 0], body: 0 }];
    const rig = rigOf(pieces, ["closure", "brace", "", "cable"].map((kind) => ({ a: 0, b: 1, rest: 4, kind })));
    const { links } = new RigMotion(bodiesOf([]), rig);
    expect(links.count).toBe(2);
    expect(links.kind).toEqual(["brace", "cable"]);
    expect(Array.from(links.primitive)).toEqual([1, 3]);
    expect(Array.from(links.radius)).toEqual([Math.fround(0.02), Math.fround(0.04)]);
    // A brace is stiff: straight even when its ends have come closer.
    expect(Array.from(links.shape.subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(links.shape[5]).toBeGreaterThan(0);
  });

  it("bends a cable in f32 as linkCurve does", () => {
    const shapes: [string, Vec3, Vec3, number][] = [
      ["level", [0, 5, 0], [6, 5, 0], 7],
      ["sloped", [-3, 2, 4], [5, 9, -1], 14],
      ["near straight", [0, 5, 0], [10, 6, 0], Math.hypot(10, 1) * (1 + 1e-6)],
      ["near straight and steep", [0, 0, 0], [0.5, 10, 0], Math.hypot(0.5, 10) * (1 + 1e-5)],
      ["very slack", [0, 5, 0], [0.5, 5.2, 0], 40],
      ["steep and slack", [0, 0, 0], [0.01, 10, 0], 12],
    ];
    const r = rng(11);
    for (let k = 0; k < 400; k++) {
      const a: Vec3 = [r() * 20 - 10, r() * 20 - 10, r() * 20 - 10];
      const tilt = (r() * 2 - 1) * 89.9 * (Math.PI / 180);
      const len = 0.1 + r() * 20;
      const b = add(a, [Math.cos(tilt) * len, Math.sin(tilt) * len, 0]);
      shapes.push([`random ${k}`, a, b, len * (1 + 10 ** (r() * 7 - 6))]);
    }
    let bent = 0;
    for (const [name, a0, b0, rest0] of shapes) {
      const [a, b, rest] = [f32(a0), f32(b0), Math.fround(rest0)];
      const m = hung(a, b, rest);
      if (m.links.shape[1] !== 0) bent++;
      const n = 33;
      const got = shaderCurve(m, 0, n);
      triples(linkCurve(a, b, rest, n)).forEach((p, i) => {
        expect(norm(add(got[i], p, -1)), `${name}: point ${i}`).toBeLessThan(5e-6 * (rest + 10));
      });
    }
    expect(bent).toBeGreaterThan(390);
  });

  it("stays finite and close for a cable all but straight up and down", () => {
    for (const [dx, dy, rest] of [[0, 4, 6], [0, -4, 6], [0, 0, 6], [1e-7, 2, 5], [0, 10, 10.0001], [0, 10, 9], [0, 0, 0]]) {
      const [a, b] = [[1, 3, 2] as Vec3, f32([1 + dx, 3 + dy, 2])];
      const m = hung(a, b, rest);
      const got = shaderCurve(m, 0, 2001);
      expect(got.flat().every(Number.isFinite) && m.links.shape.every(Number.isFinite)).toBe(true);
      near(got[0], a, 1e-6);
      near(got[2000], b, 1e-5 * (1 + rest));
      const low = (points: readonly Vec3[]): number => Math.min(...points.map((p) => p[1]));
      // As deep as the two straight drops of linkCurve, and as long as the cable.
      expect(Math.abs(low(got) - low(triples(linkCurve(a, b, rest, 2001))))).toBeLessThan(1e-3);
      expect(Math.abs(lengthOf(got) - Math.max(rest, norm(add(b, a, -1))))).toBeLessThan(5e-3);
    }
  });

  it("is about as long as the cable", () => {
    for (const [b, rest] of [[[6, 0, 0], 7], [[4, 5, -2], 9], [[0.5, 0, 0], 30], [[3, -8, 1], 8.8]] as [Vec3, number][]) {
      expect(Math.abs(lengthOf(shaderCurve(hung([0, 0, 0], b, rest), 0, 1001)) / rest - 1)).toBeLessThan(1e-3);
    }
  });

  it("goes straight when pulled taut, and gives a pose the same curve whatever came before", () => {
    const rig = rigOf([{ at: [0, 0, 0], body: 0 }, { at: [3, 0, 0], body: 1 }], [{ a: 0, b: 1, rest: 4 }]);
    const m = new RigMotion(bodiesOf([{ type: "slide", axis: [1, 0, 0], min: -3, max: 9 }]), rig);
    const { shape, ends } = m.links;
    const slack = shape.slice();
    expect(slack[1]).toBeGreaterThan(0);
    m.set(1, 5);
    m.update();
    expect(Array.from(shape)).toEqual([0, 0, 0, 0]);
    expect(Array.from(ends)).toEqual([0, 0, 0, 8, 0, 0]);
    m.set(1, -3);
    m.update();
    expect(shape.every(Number.isFinite)).toBe(true);
    m.set(1, 0);
    m.update();
    expect(shape).toEqual(slack);
    expect(m.links.shape).toBe(shape);
  });
});

describe("RigMotion refuses", () => {
  const edit = (geo: Geometry, change: (geo: Geometry) => void): Geometry => (change(geo), geo);

  it("bodies that are not a rig's", () => {
    expect(() => new RigMotion(bodiesOf([{}], "jointTag"))).toThrow('RigMotion: the bodies geometry has no point attribute "jointTag"; connect the `bodies` output of the last rig node');
    expect(() => new RigMotion(createPointCloud(0))).toThrow("has no points");
    expect(() => new RigMotion(edit(bodiesOf([{}], "jointMin"), (g) => g.attrs.point.add("jointMin", "f32", 2)))).toThrow('"jointMin" of the bodies geometry is f32 x2, and must be f32 x1');
    expect(() => new RigMotion(bodiesOf([{ type: "Hinge" }]))).toThrow('body 1 has jointType "Hinge"; it must be one of: fixed, hinge, slide, ball');
    expect(() => new RigMotion(bodiesOf([{ parent: 2 }, {}]))).toThrow("body 1 has parentBody 14,2, which is not the id of a body before it");
    expect(() => new RigMotion(bodiesOf([{ parent: 1 }]))).toThrow("body 1 has parentBody 7,1");
    expect(() => new RigMotion(edit(bodiesOf([]), (g) => g.attrs.point.require("body").setTuple(0, [3, 4])))).toThrow("must be the static body");
    expect(() => new RigMotion(edit(bodiesOf([]), (g) => g.attrs.point.require("jointType").setString(0, "ball")))).toThrow("must be the static body");
    expect(() => new RigMotion(edit(bodiesOf([{}, {}]), (g) => g.attrs.point.require("body").setTuple(2, [7, 1])))).toThrow("bodies 1 and 2 have the same id (7,1)");
    expect(() => new RigMotion(bodiesOf([{ min: 5, tag: "pan" }]))).toThrow('body 1 ("pan") has jointMin 5');
    expect(() => new RigMotion(bodiesOf([{ axis: [0, 0, 0] }]))).toThrow("jointAxis of no direction");
    expect(() => new RigMotion(bodiesOf([{ rot: [0, 0, 0, 0] }]))).toThrow("no rotation");
    expect(() => new RigMotion(bodiesOf([{ type: "ball", swing: -1 }]))).toThrow("jointSwing -1");
  });

  it("a rig from another node", () => {
    const pieces: RigPiece[] = [{ at: [0, 0, 0], body: 0 }, { at: [1, 0, 0], body: 1 }];
    expect(() => new RigMotion(bodiesOf([]), rigOf(pieces))).toThrow("point 1 of the rig geometry has bodyIndex 1, and there are 1 bodies; take `rig` and `bodies` from the same rig node");
    expect(() => new RigMotion(bodiesOf([]), rigOf([{ at: [0, 0, 0], body: -1 }]))).toThrow("bodyIndex -1");
    // Rows that moved after the rig was made.
    expect(() => new RigMotion(bodiesOf([{}, {}]), edit(rigOf(pieces), (g) => g.attrs.point.require("bodyIndex").set(1, 2)))).toThrow("point 1 of the rig geometry is on body 7,1, and its bodyIndex 2 is another");
    expect(() => new RigMotion(bodiesOf([]), createPointCloud(1))).toThrow('no point attribute "bodyIndex"; connect the `rig` output of the last rig node');
    const cables: RigCable[] = [{ a: 0, b: 1, rest: 2 }];
    expect(() => new RigMotion(bodiesOf([{}]), edit(rigOf(pieces, cables), (g) => g.attrs.vertex.remove("anchor")))).toThrow('no vertex attribute "anchor"');
    expect(() => new RigMotion(bodiesOf([{}]), rigOf(pieces, [{ ...cables[0], kind: "rope" }]))).toThrow('linkKind "rope" and 2 vertices; a link has 2 and is one of: cable, brace, closure');
    expect(() => new RigMotion(bodiesOf([{}]), rigOf(pieces, [{ ...cables[0], rest: NaN }]))).toThrow("restLength NaN");
  });

  it("values that would move nothing it should", () => {
    const m = new RigMotion(bodiesOf([{ tag: "pan" }, { type: "ball", swing: 5 }]));
    expect(() => m.set(3, 0)).toThrow("set was given body 3; it must be a whole number from 0 to 2");
    expect(() => m.set(m.indexOf(5, 5), 0)).toThrow("indexOf returns -1");
    expect(() => m.set(1, NaN)).toThrow("set(1) was given NaN");
    expect(() => m.setSwing(1, 0, 0)).toThrow('setSwing(1) is for a ball, and body 1 ("pan") has a "hinge" joint; use set()');
    expect(() => m.setSwing(2, 0, Infinity)).toThrow("must be finite numbers of degrees");
    expect(() => m.at(1.5, [0, 0, 0], [])).toThrow("at was given body 1.5");
  });
});
