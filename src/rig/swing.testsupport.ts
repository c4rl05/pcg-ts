/**
 * An INDEPENDENT reading of a rig that moves, for `swing.test.ts`: kinematics
 * from the `bodies` columns, boxes from the kit, a separating-axis test, and
 * a search that turns the joints to drive two boxes together. Nothing here
 * calls the solver's own body, sweep or motion code.
 *
 * What a finished rig is held to, for every value its joints can take:
 *
 * - Two boxes of different bodies do not overlap, but within `keepOut` of the
 *   joint that carries the one on the body of the other. Two overlapping boxes
 *   are let off only when their WHOLE common part is in that ball. The part is
 *   convex, so it is in the ball exactly when each of its corners is.
 * - A piece and what it joined are first drawn back by the contact depths.
 * - A piece whose `sweep` is 0 promises nothing once anything moves.
 *
 * Boxes are drawn in by {@link SHRINK} and what f32 hides where they are, so
 * a pair that only touches never counts.
 */
import type { Geometry } from "../data/index.js";
import type { Joint, Kit, KitBox, PieceType, Socket, Vec3 } from "./kit.js";
import type { RigLinkRule } from "./linkRules.js";
import type { RigRule } from "./rules.js";
import {
  type Link,
  type Piece,
  type Quat,
  type Root,
  type WorldBox,
  boxesOf,
  curveCurve,
  drawnBack,
  hang,
  randomQuat,
  readLinks,
  readPieces,
  socketOf,
  turn,
  worldSocket,
} from "./rig.testsupport.js";

export const SHRINK = 1e-4;
const RAD = Math.PI / 180;

// ---- bodies

export interface Body {
  readonly id: string;
  readonly parent: number;
  readonly type: string;
  readonly pivot: Vec3;
  readonly axis: Vec3;
  /** Two directions square to the axis: how `RigMotion.setSwing` documents its own u and v. */
  readonly u: Vec3;
  readonly v: Vec3;
  readonly min: number;
  readonly max: number;
  readonly swing: number;
  readonly keepOut: number;
  readonly depth: number;
}

export function readBodyRows(geo: Geometry): Body[] {
  const pts = geo.attrs.point;
  const at = (name: string, i: number): number[] => {
    const a = pts.require(name);
    return Array.from(a.data.subarray(i * a.tupleSize, (i + 1) * a.tupleSize));
  };
  const ids = new Map<string, number>();
  return Array.from({ length: geo.pointCount }, (_, i) => {
    const id = at("body", i).join();
    const parent = i === 0 ? -1 : (ids.get(at("parentBody", i).join()) ?? -2);
    ids.set(id, i);
    const rot = at("rot", i) as unknown as Quat;
    const [x, y, z] = at("jointAxis", i);
    const len = Math.hypot(x, y, z);
    const k: Vec3 = [x / len, y / len, z / len];
    // The shortest turn from +Z to the axis, as a quaternion: (Z x k, 1 + Z . k).
    const carry: Quat = k[2] < -0.999999 ? [1, 0, 0, 0] : [-k[1], k[0], 0, 1 + k[2]];
    return {
      id,
      parent,
      type: pts.require("jointType").getString(i),
      pivot: at("P", i) as unknown as Vec3,
      axis: turn(rot, k),
      u: turn(rot, turn(carry, [1, 0, 0])),
      v: turn(rot, turn(carry, [0, 1, 0])),
      min: at("jointMin", i)[0],
      max: at("jointMax", i)[0],
      swing: at("jointSwing", i)[0],
      keepOut: at("jointKeepOut", i)[0],
      depth: at("depth", i)[0],
    };
  });
}

/** The nearest body both hang from, either included. */
export function meetOf(bodies: readonly Body[], a: number, b: number): number {
  const above = new Set<number>();
  for (let x = a; x >= 0; x = bodies[x].parent) above.add(x);
  let y = b;
  while (!above.has(y)) y = bodies[y].parent;
  return y;
}

/** The body directly on `top` that `b` hangs from. */
export function branchOf(bodies: readonly Body[], top: number, b: number): number {
  while (bodies[b].parent !== top) b = bodies[b].parent;
  return b;
}

/** 3 numbers per body: its value, how far it leans in degrees, and which way in radians from u towards v. */
export type Joints = Float64Array;

const rodrigues = (m: Float64Array, k: Vec3, rad: number): void => {
  const [x, y, z] = k;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const t = 1 - c;
  // Rows.
  m[0] = c + t * x * x;
  m[1] = t * x * y - s * z;
  m[2] = t * x * z + s * y;
  m[3] = t * x * y + s * z;
  m[4] = c + t * y * y;
  m[5] = t * y * z - s * x;
  m[6] = t * x * z - s * y;
  m[7] = t * y * z + s * x;
  m[8] = c + t * z * z;
};
const A = new Float64Array(9);
const B = new Float64Array(9);
const C = new Float64Array(9);
const mul = (out: Float64Array, a: ArrayLike<number>, ao: number, b: ArrayLike<number>): void => {
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[r * 3 + c] = a[ao + r * 3] * b[c] + a[ao + r * 3 + 1] * b[3 + c] + a[ao + r * 3 + 2] * b[6 + c];
};

/** 12 per body: the rotation in rows, then the offset; from where the body rests in the world to where it is. */
export function posesOf(bodies: readonly Body[], q: Joints, out = new Float64Array(bodies.length * 12)): Float64Array {
  out.fill(0, 0, 12);
  out[0] = out[4] = out[8] = 1;
  for (let i = 1; i < bodies.length; i++) {
    const b = bodies[i];
    let slide = 0;
    if (b.type === "slide") {
      rodrigues(A, b.axis, 0);
      slide = q[i * 3];
    } else {
      rodrigues(A, b.axis, q[i * 3] * RAD);
      if (b.type === "ball" && q[i * 3 + 1] !== 0) {
        // Leaning towards w is a turn about axis x w; it comes after the twist.
        const [c, s] = [Math.cos(q[i * 3 + 2]), Math.sin(q[i * 3 + 2])];
        const about = [0, 1, 2].map((k) => c * b.v[k] - s * b.u[k]) as unknown as Vec3;
        rodrigues(B, about, q[i * 3 + 1] * RAD);
        mul(C, B, 0, A);
        A.set(C);
      }
    }
    const up = b.parent * 12;
    const o = i * 12;
    const t = [0, 1, 2].map((r) => b.pivot[r] - (A[r * 3] * b.pivot[0] + A[r * 3 + 1] * b.pivot[1] + A[r * 3 + 2] * b.pivot[2]) + slide * b.axis[r]);
    mul(C, out, up, A);
    out.set(C, o);
    for (let r = 0; r < 3; r++) out[o + 9 + r] = out[up + r * 3] * t[0] + out[up + r * 3 + 1] * t[1] + out[up + r * 3 + 2] * t[2] + out[up + 9 + r];
  }
  return out;
}

export const moved = (poses: Float64Array, body: number, p: Vec3): Vec3 => {
  const o = body * 12;
  return [0, 1, 2].map((r) => poses[o + r * 3] * p[0] + poses[o + r * 3 + 1] * p[1] + poses[o + r * 3 + 2] * p[2] + poses[o + 9 + r]) as unknown as Vec3;
};

/** Joint values: every one at its least, at its most, or drawn between. */
export function sampleJoints(bodies: readonly Body[], r: () => number, how: "least" | "most" | "ends" | "any" | "rest"): Joints {
  const q = new Float64Array(bodies.length * 3);
  if (how === "rest") return q;
  bodies.forEach((b, i) => {
    if (i === 0) return;
    const f = how === "least" ? 0 : how === "most" ? 1 : how === "ends" ? Math.floor(r() * 3) / 2 : r();
    q[i * 3] = b.min + (b.max - b.min) * f;
    if (b.type === "ball") {
      q[i * 3 + 1] = b.swing * (how === "any" ? Math.sqrt(r()) : 1);
      q[i * 3 + 2] = r() * 2 * Math.PI;
    }
  });
  return q;
}

/**
 * Turn the named joints to make `score` as large as it gets, from `start`: a
 * search along one joint at a time, its steps halved each round.
 */
export function climb(bodies: readonly Body[], joints: readonly number[], start: Joints, score: (q: Joints) => number, rounds = 7): { q: Joints; best: number } {
  const q = start.slice();
  let best = score(q);
  const dims: { at: number; lo: number; hi: number; round: boolean }[] = [];
  for (const j of joints) {
    const b = bodies[j];
    if (b.max > b.min) dims.push({ at: j * 3, lo: b.min, hi: b.max, round: false });
    if (b.type === "ball" && b.swing > 0) dims.push({ at: j * 3 + 1, lo: 0, hi: b.swing, round: false }, { at: j * 3 + 2, lo: 0, hi: 2 * Math.PI, round: true });
  }
  for (let n = 0, f = 0.35; n < rounds; n++, f *= 0.45) {
    let better = true;
    for (let again = 0; again < 3 && better; again++) {
      better = false;
      for (const d of dims) {
        for (const way of [1, -1]) {
          const was = q[d.at];
          const to = was + way * f * (d.hi - d.lo);
          q[d.at] = d.round ? to : Math.min(d.hi, Math.max(d.lo, to));
          const got = score(q);
          if (got > best) {
            best = got;
            better = true;
          } else q[d.at] = was;
        }
      }
    }
  }
  return { q, best };
}

// ---- boxes

interface Rest {
  readonly piece: number;
  readonly body: number;
  readonly kind: string;
  readonly box: WorldBox;
}

/** How deep two boxes go into each other over all 15 axes; below 0, less than the gap between them. Written out for speed. */
export function depthOf(a: WorldBox, b: WorldBox, stopBelow = -Infinity): number {
  const d = [b.c[0] - a.c[0], b.c[1] - a.c[1], b.c[2] - a.c[2]];
  let least = Infinity;
  const test = (x: number, y: number, z: number): boolean => {
    const len = Math.sqrt(x * x + y * y + z * z);
    if (len < 1e-6) return false;
    let reach = -Math.abs(d[0] * x + d[1] * y + d[2] * z);
    for (let k = 0; k < 3; k++) {
      const [u, v] = [a.axes[k], b.axes[k]];
      reach += Math.abs(u[0] * x + u[1] * y + u[2] * z) * a.half[k] + Math.abs(v[0] * x + v[1] * y + v[2] * z) * b.half[k];
    }
    if (reach / len < least) least = reach / len;
    return least < stopBelow;
  };
  for (const u of a.axes) if (test(u[0], u[1], u[2])) return least;
  for (const u of b.axes) if (test(u[0], u[1], u[2])) return least;
  for (const u of a.axes) for (const v of b.axes) if (test(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])) return least;
  return least;
}

/** The farthest from `p` that the common part of two boxes reaches, -Infinity when there is none: every corner of it is on a face of one of them. */
export function commonReach(a: WorldBox, b: WorldBox, p: Vec3): number {
  let far = -Infinity;
  for (const [m, n] of [[a, b], [b, a]] as const) {
    for (let k = 0; k < 3; k++) {
      for (const side of [1, -1]) {
        const [u, v] = [(k + 1) % 3, (k + 2) % 3];
        let poly: Vec3[] = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(
          ([s, t]) => [0, 1, 2].map((i) => m.c[i] + side * m.half[k] * m.axes[k][i] + s * m.half[u] * m.axes[u][i] + t * m.half[v] * m.axes[v][i]) as unknown as Vec3,
        );
        for (let j = 0; j < 3 && poly.length > 0; j++) {
          for (const way of [1, -1]) {
            const over = (x: Vec3): number => way * ((x[0] - n.c[0]) * n.axes[j][0] + (x[1] - n.c[1]) * n.axes[j][1] + (x[2] - n.c[2]) * n.axes[j][2]) - n.half[j];
            const next: Vec3[] = [];
            poly.forEach((x, i) => {
              const y = poly[(i + 1) % poly.length];
              const [f, g] = [over(x), over(y)];
              if (f <= 0) next.push(x);
              if (f < 0 !== g < 0 && f !== g) next.push([0, 1, 2].map((c) => x[c] + ((y[c] - x[c]) * f) / (f - g)) as unknown as Vec3);
            });
            poly = next;
          }
        }
        for (const x of poly) far = Math.max(far, Math.hypot(x[0] - p[0], x[1] - p[1], x[2] - p[2]));
      }
    }
  }
  return far;
}

const carried = (poses: Float64Array, body: number, w: WorldBox): WorldBox => {
  if (body === 0) return w;
  const o = body * 12;
  const d = (v: Vec3): Vec3 => [
    poses[o] * v[0] + poses[o + 1] * v[1] + poses[o + 2] * v[2],
    poses[o + 3] * v[0] + poses[o + 4] * v[1] + poses[o + 5] * v[2],
    poses[o + 6] * v[0] + poses[o + 7] * v[1] + poses[o + 8] * v[2],
  ];
  const c = d(w.c);
  return { c: [c[0] + poses[o + 9], c[1] + poses[o + 10], c[2] + poses[o + 11]], axes: [d(w.axes[0]), d(w.axes[1]), d(w.axes[2])], half: w.half };
};

const drawnIn = (b: WorldBox, by: number): WorldBox | undefined => (b.half.some((h) => h <= by) ? undefined : { ...b, half: [b.half[0] - by, b.half[1] - by, b.half[2] - by] });

/** What f32 hides at a place: 4 units in the last place of the farthest coordinate. */
const hidden = (p: Vec3): number => Math.max(...p.map(Math.abs)) * 2 ** -21;

export interface Pair {
  readonly a: number;
  readonly b: number;
  /** The body whose joint carries one on the other, and its keepOut; -1 for none. */
  readonly joint: number;
  readonly radius: number;
  /** The body the pivot rides on. */
  readonly on: number;
  /** The joints that move one against the other. */
  readonly between: readonly number[];
}

/** A rig read back to be moved. */
export class Mechanism {
  readonly bodies: Body[];
  readonly pieces: Piece[];
  readonly links: Link[];
  readonly bodyOf: number[];
  readonly sweeps: boolean[];
  readonly rest: Rest[] = [];
  readonly pairs: Pair[] = [];

  constructor(rig: Geometry, bodies: Geometry, kit: Kit, readonly o: { shareClearance?: boolean; skipSweepFlag?: boolean; shrink?: number; only?: ReadonlySet<string> } = {}) {
    this.bodies = readBodyRows(bodies);
    this.pieces = readPieces(rig, kit);
    this.links = readLinks(rig, this.pieces);
    const body = rig.attrs.point.require("body").data;
    const row = new Map(this.bodies.map((b, i) => [b.id, i]));
    this.bodyOf = this.pieces.map((_, i) => row.get(`${body[i * 2]},${body[i * 2 + 1]}`) ?? -1);
    const sweep = rig.attrs.point.require("sweep").data;
    this.sweeps = this.pieces.map((_, i) => o.skipSweepFlag === true || sweep[i] !== 0);
    this.build();
  }

  /** The joints between a body and one above it, itself first. */
  chain(from: number, to: number): number[] {
    const out: number[] = [];
    for (let b = from; b !== to; b = this.bodies[b].parent) out.push(b);
    return out;
  }

  private build(): void {
    const { pieces, bodyOf, bodies, rest } = this;
    const { only } = this.o;
    const put = (piece: number, kind: string, box: WorldBox | undefined): number => {
      const small = box === undefined ? undefined : drawnIn(box, (this.o.shrink ?? SHRINK) + hidden(box.c));
      if (small === undefined) return -1;
      return rest.push({ piece, body: bodyOf[piece], kind, box: small }) - 1;
    };
    const plain = pieces.map((p, i) => boxesOf(p.id, p.type, p.pose).map((b) => put(i, b.kind, b.box)));
    for (let i = 0; i < pieces.length; i++) {
      for (let j = i + 1; j < pieces.length; j++) {
        const [a, b] = [bodyOf[i], bodyOf[j]];
        if (a === b || !this.sweeps[i] || !this.sweeps[j]) continue;
        if (only !== undefined && !only.has(pieces[i].id) && !only.has(pieces[j].id)) continue;
        const top = meetOf(bodies, a, b);
        const joint = top === a ? branchOf(bodies, a, b) : top === b ? branchOf(bodies, b, a) : -1;
        const between = [...this.chain(a, top), ...this.chain(b, top)];
        const child = pieces[j].parent === pieces[i].id ? j : pieces[i].parent === pieces[j].id ? i : -1;
        let [one, two] = [plain[i], plain[j]];
        if (child >= 0) {
          const parent = child === j ? i : j;
          const [p, c] = [pieces[parent], pieces[child]];
          const open = socketOf(p.type, c.parentSocket);
          const own = socketOf(c.type, c.ownSocket);
          if ((open.contact ?? 0) + (own.contact ?? 0) > 0) {
            const out = worldSocket(p.pose, open, c.at).out;
            const back: Vec3 = [-out[0], -out[1], -out[2]];
            const mine = boxesOf(c.id, c.type, c.pose).map((x) => put(child, x.kind, drawnBack(x.box, back, own.contact ?? 0)));
            const theirs = boxesOf(p.id, p.type, p.pose).map((x) => put(parent, x.kind, drawnBack(x.box, out, open.contact ?? 0)));
            [one, two] = child === j ? [theirs, mine] : [mine, theirs];
          }
        }
        for (const x of one) {
          for (const y of two) {
            if (x < 0 || y < 0) continue;
            if (this.o.shareClearance === true && rest[x].kind === "clearance" && rest[y].kind === "clearance") continue;
            this.pairs.push({ a: x, b: y, joint, radius: joint < 0 ? 0 : bodies[joint].keepOut, on: top, between });
          }
        }
      }
    }
  }

  /**
   * How badly a pair meets: above 0 for a conflict, and below 0 how far from
   * one it is. A pair that meets only within the ball counts for how near the
   * common part comes to leaving it.
   */
  badness(k: number, poses: Float64Array, quick = false): number {
    const p = this.pairs[k];
    const [x, y] = [this.rest[p.a], this.rest[p.b]];
    if (quick) {
      const reach = Math.hypot(...x.box.half) + Math.hypot(...y.box.half);
      const [c, d] = [moved(poses, x.body, x.box.c), moved(poses, y.body, y.box.c)];
      if (Math.hypot(c[0] - d[0], c[1] - d[1], c[2] - d[2]) > reach + 0.3) return -Infinity;
    }
    const [a, b] = [carried(poses, x.body, x.box), carried(poses, y.body, y.box)];
    const deep = depthOf(a, b);
    if (deep <= 0 || !(p.radius > 0)) return deep;
    const out = commonReach(a, b, moved(poses, p.on, this.bodies[p.joint].pivot)) - p.radius - SHRINK;
    return out > 0 ? Math.min(deep, out) : Math.max(out, -deep);
  }

  describe(k: number, q: Joints, deep: number): string {
    const p = this.pairs[k];
    const name = (r: Rest): string => `${this.pieces[r.piece].type.id}#${r.piece}(body ${r.body}, ${r.kind})`;
    const at = p.between.map((j) => `${this.bodies[j].type}${j}=${[q[j * 3], q[j * 3 + 1], q[j * 3 + 2]].map((v) => v.toFixed(3)).join("/")}`);
    return `${name(this.rest[p.a])} meets ${name(this.rest[p.b])} by ${deep.toFixed(5)} m at ${at.join(" ")}`;
  }

  /** Conflicts found over `samples` joint vectors, then by driving the `searches` nearest pairs together. */
  meetings(r: () => number, samples: number, searches: number): string[] {
    const { pairs, bodies } = this;
    if (bodies.length < 2 || pairs.length === 0) return [];
    const best = new Float64Array(pairs.length).fill(-Infinity);
    const at: (Joints | undefined)[] = new Array(pairs.length);
    const poses = new Float64Array(bodies.length * 12);
    for (let n = 0; n < samples; n++) {
      const q = sampleJoints(bodies, r, n === 0 ? "least" : n === 1 ? "most" : n % 2 === 0 ? "ends" : "any");
      posesOf(bodies, q, poses);
      for (let k = 0; k < pairs.length; k++) {
        const bad = this.badness(k, poses, true);
        if (bad > best[k]) {
          best[k] = bad;
          at[k] = q;
        }
      }
    }
    const order = pairs.map((_, k) => k).filter((k) => at[k] !== undefined).sort((a, b) => best[b] - best[a]);
    for (const k of order.slice(0, searches)) {
      if (best[k] > 0) continue;
      const got = climb(bodies, pairs[k].between, at[k]!, (q) => this.badness(k, posesOf(bodies, q, poses)));
      best[k] = got.best;
      at[k] = got.q;
    }
    return order.filter((k) => best[k] > 0).map((k) => this.describe(k, at[k]!, best[k]));
  }

  // ---- links

  /** Where a link's two ends are. */
  ends(l: Link, poses: Float64Array): [Vec3, Vec3] {
    return [moved(poses, this.bodyOf[l.a.index], l.from), moved(poses, this.bodyOf[l.b.index], l.to)];
  }

  /** The most a cable's ends get apart, by search, over its rest length. */
  stretch(l: Link, r: () => number, starts = 12): { most: number; q: Joints } {
    const { bodies } = this;
    const [a, b] = [this.bodyOf[l.a.index], this.bodyOf[l.b.index]];
    const top = meetOf(bodies, a, b);
    const joints = [...this.chain(a, top), ...this.chain(b, top)];
    const poses = new Float64Array(bodies.length * 12);
    const span = (q: Joints): number => {
      const [x, y] = this.ends(l, posesOf(bodies, q, poses));
      return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
    };
    let most = 0;
    let at = sampleJoints(bodies, r, "rest");
    for (let n = 0; n < starts; n++) {
      const got = climb(bodies, joints, sampleJoints(bodies, r, n === 0 ? "rest" : n === 1 ? "least" : n === 2 ? "most" : n % 2 === 0 ? "ends" : "any"), span, 9);
      if (got.best > most) [most, at] = [got.best, got.q];
    }
    return { most, q: at };
  }

  /** Whether two bodies have a moving one in common to hang from. */
  related(a: number, b: number): boolean {
    return a !== 0 && b !== 0 && meetOf(this.bodies, a, b) !== 0;
  }

  /**
   * What links meet as the rig moves, by sampling and by search:
   * a cable where it hangs at rest, against each piece as the nearest body it
   * shares with an end sees it; a brace carried by its body, against pieces
   * and resting cables; a cable that sweeps, where it hangs in each pose.
   */
  linkMeetings(r: () => number, samples: number): string[] {
    const { bodies, links, bodyOf, pieces } = this;
    if (bodies.length < 2) return [];
    const boxes = pieces.map((p) => boxesOf(p.id, p.type, p.pose));
    const poses = new Float64Array(bodies.length * 12);
    const out: string[] = [];
    const slack = 3e-4;
    const curve = (a: Vec3, b: Vec3, l: Link): Vec3[] => {
      const h = hang(a, b, l.kind === "cable" ? l.rest : 0);
      const n = Math.max(1, Math.ceil(h.length / 0.05));
      return Array.from({ length: n + 1 }, (_, i) => h.along((i / n) * h.length));
    };
    links.forEach((l) => {
      if (l.kind === "closure") return;
      const [a, b] = [bodyOf[l.a.index], bodyOf[l.b.index]];
      const free = this.linkSweeps[l.prim] === 1;
      pieces.forEach((p, i) => {
        if (!this.sweeps[i]) return;
        const body = bodyOf[i];
        const [ma, mb] = [meetOf(bodies, a, body), meetOf(bodies, b, body)];
        const frame = bodies[ma].depth >= bodies[mb].depth ? ma : mb;
        const rides = l.kind === "brace";
        // What a cable at rest is held to, or, for a brace, two rigid things on two bodies.
        const still = l.kind === "cable";
        const wide = free && !this.related(a, body) && !this.related(b, body) && p !== l.a && p !== l.b;
        const checks: { joints: number[]; near: (q: Joints) => number; what: string }[] = [];
        const reach = boxes[i];
        if (reach.length === 0) return;
        const nearest = (points: Vec3[], pose: Float64Array, onBody: number, clear?: { at: Vec3; radius: number }): number => {
          let best = Infinity;
          for (const { box } of reach) {
            const w = carried(pose, onBody, box);
            const far = Math.hypot(...w.half) + 0.5;
            for (const x of points) {
              if (clear !== undefined && Math.hypot(x[0] - clear.at[0], x[1] - clear.at[1], x[2] - clear.at[2]) <= clear.radius) continue;
              const d: Vec3 = [x[0] - w.c[0], x[1] - w.c[1], x[2] - w.c[2]];
              if (Math.hypot(...d) > far) continue;
              best = Math.min(best, Math.hypot(...w.axes.map((u, k) => Math.max(0, Math.abs(d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) - w.half[k]))));
            }
          }
          return best;
        };
        if (still && frame !== body) {
          const points = curve(l.from, l.to, l);
          checks.push({
            joints: this.chain(body, frame),
            near: (q) => {
              // Only the joints between the frame and the piece: everything else stays where it rests.
              const only = new Float64Array(q.length);
              for (const j of this.chain(body, frame)) only.set(q.subarray(j * 3, j * 3 + 3), j * 3);
              return nearest(points, posesOf(bodies, only, poses), body);
            },
            what: "at rest",
          });
        }
        if (rides && a !== body) {
          const top = meetOf(bodies, a, body);
          // `keepOut` lets off all that is on the two bodies, a brace too: the kit's own words are "the body it moves on".
          const joint = top === a ? branchOf(bodies, a, body) : top === body ? branchOf(bodies, body, a) : -1;
          checks.push({
            joints: [...this.chain(a, top), ...this.chain(body, top)],
            near: (q) => {
              posesOf(bodies, q, poses);
              const ball = joint < 0 || bodies[joint].keepOut === 0 ? undefined : { at: moved(poses, top, bodies[joint].pivot), radius: bodies[joint].keepOut + l.radius };
              return nearest(curve(...this.ends(l, poses), l), poses, body, ball);
            },
            what: "carried",
          });
        }
        if (still && wide && (a !== 0 || b !== 0)) {
          checks.push({
            joints: [...this.chain(a, 0), ...this.chain(b, 0), ...this.chain(body, 0)],
            near: (q) => {
              posesOf(bodies, q, poses);
              return nearest(curve(...this.ends(l, poses), l), poses, body);
            },
            what: "swept",
          });
        }
        for (const c of checks) {
          let best = Infinity;
          let at: Joints | undefined;
          for (let n = 0; n < samples; n++) {
            const q = sampleJoints(bodies, r, n === 0 ? "least" : n === 1 ? "most" : n % 2 === 0 ? "ends" : "any");
            const d = c.near(q);
            if (d < best) [best, at] = [d, q];
          }
          if (at === undefined || best > 0.4) continue;
          if (best > 0) ({ q: at, best } = ((g) => ({ q: g.q, best: -g.best }))(climb(bodies, [...new Set(c.joints)], at, (q) => -c.near(q), 5)));
          if (best < l.radius - slack - hidden(l.from)) {
            out.push(
              `${l.kind}${free ? "(sweep)" : ""} ${l.a.type.id}#${l.a.index}(body ${a})-${l.b.type.id}#${l.b.index}(body ${b}) ${c.what} is ${best.toFixed(5)} from ${p.type.id}#${i}(body ${body}), radius ${l.radius.toFixed(3)}`,
            );
          }
        }
      });
    });
    return out;
  }

  /**
   * The same for link against link: a brace carried by its body, a cable where
   * it rests as the nearest body it shares with the other sees it, a cable
   * that sweeps where it hangs. Two resting cables are never compared in motion.
   */
  linkLinkMeetings(r: () => number, samples: number): string[] {
    const { bodies, bodyOf } = this;
    const links = this.links.filter((l) => l.kind !== "closure");
    const poses = new Float64Array(bodies.length * 12);
    const out: string[] = [];
    const line = (a: Vec3, b: Vec3, l: Link): Vec3[] => {
      const h = hang(a, b, l.kind === "cable" ? l.rest : 0);
      const n = Math.max(1, Math.ceil(h.length / 0.08));
      return Array.from({ length: n + 1 }, (_, i) => h.along((i / n) * h.length));
    };
    links.forEach((l, i) => {
      for (const m of links.slice(i + 1)) {
        const on = [l, m].map((k) => [bodyOf[k.a.index], bodyOf[k.b.index]]);
        const free = [l, m].map((k) => k.kind === "cable" && this.linkSweeps[k.prim] === 1 && (bodyOf[k.a.index] !== 0 || bodyOf[k.b.index] !== 0));
        const brace = [l, m].map((k) => k.kind === "brace");
        let near: (q: Joints) => number;
        const gap = (a: Vec3[], b: Vec3[]): number => curveCurve(a, b, 0.3);
        const world = (k: Link, q: Joints): Vec3[] => line(...this.ends(k, posesOf(bodies, q, poses)), k);
        if (free[0] || free[1]) {
          if (on[0].some((a) => on[1].some((b) => this.related(a, b)))) continue;
          near = (q) => gap(...([l, m].map((k, e) => (free[e] || brace[e] ? world(k, q) : line(k.from, k.to, k))) as [Vec3[], Vec3[]]));
        } else if (brace[0] && brace[1]) {
          if (on[0][0] === on[1][0]) continue;
          near = (q) => gap(world(l, q), world(m, q));
        } else if (brace[0] || brace[1]) {
          const [b, c] = brace[0] ? [0, 1] : [1, 0];
          const body = on[b][0];
          const [x, y] = on[c].map((e) => meetOf(bodies, body, e));
          const frame = bodies[x].depth >= bodies[y].depth ? x : y;
          if (frame === body) continue;
          const [rod, rope] = [[l, m][b], [l, m][c]];
          const still = line(rope.from, rope.to, rope);
          near = (q) => {
            const only = new Float64Array(q.length);
            for (const j of this.chain(body, frame)) only.set(q.subarray(j * 3, j * 3 + 3), j * 3);
            return gap(world(rod, only), still);
          };
        } else continue;
        let best = Infinity;
        for (let n = 0; n < samples; n++) best = Math.min(best, near(sampleJoints(bodies, r, n === 0 ? "least" : n === 1 ? "most" : n % 2 === 0 ? "ends" : "any")));
        // Points 8 cm apart on a cable leave the curve by well under a millimetre at these lengths.
        if (best < l.radius + m.radius - 1.5e-3 - hidden(l.from)) out.push(`${l.kind}${free[0] ? "(sweep)" : ""} on ${on[0].join()} is ${best.toFixed(5)} from ${m.kind}${free[1] ? "(sweep)" : ""} on ${on[1].join()}, radii ${l.radius.toFixed(3)} and ${m.radius.toFixed(3)}`);
      }
    });
    return out;
  }

  /** The `sweep` column of the links, by primitive; set by {@link mechanism}. */
  linkSweeps: ArrayLike<number> = [];
}

export function mechanism(rig: Geometry, bodies: Geometry, kit: Kit, o: ConstructorParameters<typeof Mechanism>[3] = {}): Mechanism {
  const m = new Mechanism(rig, bodies, kit, o);
  m.linkSweeps = rig.attrs.primitive.get("sweep")?.data ?? [];
  return m;
}

// ---- random kits

export interface KitStyle {
  /** The widest a turn goes either way, in degrees. */
  readonly turn: number;
  readonly keepOut?: number;
  /** Drop every joint, or keep each with no room to move. */
  readonly joints?: "none" | "frozen";
  readonly clearances?: boolean;
}

const X: Vec3 = [1, 0, 0];
const Y: Vec3 = [0, 1, 0];
const Z: Vec3 = [0, 0, 1];
const M = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];
const between = (r: () => number, lo: number, hi: number): number => lo + (hi - lo) * r();
const unitOf = (r: () => number): Vec3 => turn(randomQuat(r), X);

function randomJoint(r: () => number, style: KitStyle): Joint | undefined {
  const axis = r() < 0.5 ? ([X, Y, Z][Math.floor(r() * 3)] as Vec3) : unitOf(r);
  const kind = r();
  const keepOut = r() < 0.45 ? 0 : between(r, 0.05, style.keepOut ?? 0.4);
  const angle = (): number => (r() < 0.15 ? 0 : between(r, style.turn / 5, style.turn));
  const joint: Joint =
    kind < 0.6
      ? { type: "hinge", axis, min: -angle(), max: angle(), keepOut }
      : kind < 0.75
        ? { type: "slide", axis, min: -between(r, 0, 0.3), max: between(r, 0, 0.5), keepOut }
        : { type: "ball", axis, ...(r() < 0.5 ? { min: -angle(), max: angle() } : {}), swing: Math.min(180, angle()), keepOut };
  if (style.joints === "none") return undefined;
  if (style.joints === "frozen") return { type: joint.type, axis, min: 0, max: 0, ...(joint.type === "ball" ? { swing: 0 } : {}), keepOut: 0 };
  return joint;
}

const withJoint = (j: Joint | undefined): Partial<Socket> => (j === undefined ? {} : { joint: j });
const place = (id: string, tag: string, at: Vec3, out: Vec3, up: Vec3, more: Partial<Socket> = {}): Socket => ({ id, kind: "point", tag, frame: { at, out, up }, ...more });

/**
 * A kit of arms. Sockets tagged `move` have a joint and `fix` have none; an
 * arm named `own...` has the joint on its own socket, so it joins `fix` alone.
 * `tie` sockets are for links.
 */
export function randomKit(r: () => number, style: KitStyle): Kit {
  const box = (center: Vec3, size: Vec3, turned = false): KitBox => {
    if (!turned) return { center, size };
    const q = randomQuat(r);
    return { center, size, out: turn(q, Z), up: turn(q, Y) };
  };
  const contact = (): Partial<Socket> => (r() < 0.4 ? { contact: between(r, 0.005, 0.05) } : {});
  const open = (id: string, at: Vec3, out: Vec3, up: Vec3): Socket => {
    const moving = r() < 0.55;
    const joint = moving ? randomJoint(r, style) : undefined;
    return place(id, moving ? "move" : "fix", at, out, up, { ...withJoint(joint), ...contact(), ...(r() < 0.25 ? { capacity: 2 } : {}) });
  };
  const pieces: PieceType[] = [
    {
      id: "base",
      tags: ["base"],
      solid: [box([0, 0, 0], [0.5, 0.5, 0.5])],
      sockets: [
        open("e", [0.25, 0, 0], X, Y),
        open("w", [-0.25, 0, 0], M(X), Y),
        open("n", [0, 0.25, 0], Y, Z),
        open("s", [0, -0.25, 0], M(Y), Z),
        place("t0", "tie", [0.2, 0.2, 0.25], Z, Y),
        place("t1", "tie", [0, 0, -0.25], M(Z), Y, { capacity: 2 }),
      ],
    },
  ];
  for (let n = 0; n < 5; n++) {
    const own = n >= 3;
    const L = between(r, 0.35, 1.5);
    const W = between(r, 0.06, 0.18);
    const gap = r() < 0.3 ? 0 : between(r, 0.02, 0.25);
    const mouth = gap === 0 ? contact() : {};
    const from = gap === 0 ? -(mouth.contact ?? 0) : gap;
    const solid = [box([(from + L) / 2, 0, 0], [L - from, W, W])];
    if (r() < 0.4) solid.push(box([between(r, 0.5, 1) * L, between(r, -0.2, 0.2), between(r, -0.2, 0.2)], [between(r, 0.06, 0.3), between(r, 0.06, 0.3), between(r, 0.06, 0.3)], r() < 0.7));
    const sockets: Socket[] = [
      place("in", own ? "own" : "in", [0, 0, 0], M(X), r() < 0.5 ? Y : Z, { ...mouth, ...withJoint(own ? randomJoint(r, style) : undefined) }),
      open("end", [L, 0, 0], X, Y),
      place("t0", "tie", [L * 0.8, 0, -W / 2], M(Z), Y),
    ];
    if (r() < 0.5) sockets.push(open("side", [L * between(r, 0.4, 0.9), 0, W / 2], Z, Y));
    if (r() < 0.6) {
      const moving = r() < 0.6;
      const joint = moving ? randomJoint(r, style) : undefined;
      sockets.push({ id: "rail", kind: "rail", tag: moving ? "move" : "fix", frame: { at: [from + 0.1, W / 2, 0], out: Y, up: M(Z) }, length: Math.max(0.1, L - from - 0.2), spacing: 0.15, ...withJoint(joint), ...contact() });
    }
    pieces.push({
      id: `${own ? "own" : "arm"}${n}`,
      tags: ["arm"],
      solid,
      ...(style.clearances !== false && r() < 0.3 ? { clearance: [box([L * between(r, 0.6, 1), 0, between(r, 0.1, 0.3)], [0.2, 0.2, 0.3], r() < 0.5)] } : {}),
      sockets,
    });
  }
  return { name: "swing", pieces };
}

/** Rules that grow a {@link randomKit}. */
export function randomRules(r: () => number, kit: Kit, o: { readonly shareClearance?: boolean; readonly still?: number; readonly depth?: number }): RigRule[] {
  const arms = kit.pieces.filter((p) => p.id !== "base");
  const offer = (own: boolean): RigRule["place"] =>
    arms.filter((p) => own || !p.id.startsWith("own")).map((p) => ({ piece: p.id, socket: "in", turns: [0, 90, between(r, 0, 360), between(r, 0, 360)], weight: between(r, 0.5, 2) }));
  const more = (): Partial<RigRule> => ({
    maxDepth: o.depth ?? 6,
    chance: between(r, 0.7, 1),
    at: r() < 0.5 ? { count: 1 + Math.floor(r() * 3) } : { random: 2 },
    ...(o.shareClearance === true ? { shareClearance: true } : {}),
    ...(r() < 0.3 ? { retreat: 1 + Math.floor(r() * 2) } : {}),
    ...(r() < (o.still ?? 0) ? { sweep: false } : {}),
  });
  return [
    { name: "on joints", from: { tag: "move" }, place: offer(false), ...more() },
    { name: "rigid", from: { tag: "fix" }, place: offer(true), ...more() },
  ];
}

export function randomRoots(r: () => number, n: number, far: number): Root[] {
  const at = [between(r, -far, far), between(r, -far, far), between(r, -far, far)];
  return Array.from({ length: n }, (_, i): Root => ({
    type: "base",
    at: [at[0] + (i % 2) * between(r, 1.2, 2), at[1] + (i >> 1) * between(r, 1.2, 2), at[2] + between(r, -0.5, 0.5)],
    rot: r() < 0.3 ? [0, 0, 0, 1] : randomQuat(r),
    seed: i,
  }));
}

export function randomLinkRules(r: () => number): RigLinkRule[] {
  const cable = (sweep: boolean): RigLinkRule => ({ from: { tag: "tie" }, distance: [0.3, 4], slack: [0.05, between(r, 0.3, 1.5)], radius: between(r, 0.005, 0.03), max: 5, tries: 40, chance: 0.6, pick: "random", ...(sweep ? { sweep: true } : {}) });
  return [
    { ...cable(false), type: "rest" },
    { kind: "brace", from: { tag: "tie" }, distance: [0.2, 3], radius: between(r, 0.005, 0.03), max: 4, tries: 40 },
    { ...cable(true), type: "wide" },
  ];
}
