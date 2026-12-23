/**
 * LINKS: what runs between two pieces. A cable that sags, a brace that does
 * not, and a closure, which draws nothing and records that two pieces
 * already meet.
 *
 * A link is tested as a chain of capsules along its curve at rest. The curve
 * is worked out from what a rig stores (each end's pose and local anchor, the
 * rest length and the radius, all f32), so the pass that hung a cable and
 * every pass after it meet the same one.
 */
import type { OrientedBoxes } from "../nodes/boxTable.js";
import type { Bodies } from "./bodies.js";
import { BoxIndex, grow } from "./boxIndex.js";
import { Boxes, extent } from "./boxes.js";
import { Catenary } from "./catenary.js";
import { SOLID } from "./kitTable.js";
import { segmentBoxDistance2 } from "./paths.js";
import type { Pieces } from "./pieces.js";
import type { Mover } from "./standing.js";
import { type Run, Sweeps, farthestApart } from "./sweep.js";

export const CABLE = 0;
export const BRACE = 1;
export const CLOSURE = 2;
export type LinkCode = 0 | 1 | 2;
/** `linkKind`, by code. */
export const LINK_KINDS = ["cable", "brace", "closure"] as const;

/** How far a chord of a cable's chain may stray from the curve; what is left is added to its radius. */
const CHORD = 0.005;
export const MOST_CHORDS = 64;

/** Sockets of one piece in a key: a table socket index is far below it. */
const SOCKETS = 1 << 20;

/** The links of a rig, by the pieces they join. */
export class Links {
  count = 0;
  /** Piece indices of the two ends. */
  a = new Int32Array(64);
  b = new Int32Array(64);
  /** Where each end is on its piece, in the piece's space: a then b. */
  anchor = new Float32Array(64 * 6);
  rest = new Float32Array(64);
  radius = new Float32Array(64);
  idHi = new Uint32Array(64);
  idLo = new Uint32Array(64);
  kind = new Uint8Array(64);
  /** 1 for a cable whose room, wherever its ends go, is kept free. */
  sweep = new Uint8Array(64);
  readonly type: string[] = [];
  /** The table sockets of the two ends of a closure read back from a rig. */
  readonly joined = new Map<number, readonly [number, number]>();
  /** Point sockets a closure has joined: no longer open. */
  private readonly closed = new Set<number>();

  push(): number {
    if (this.count === this.kind.length) {
      this.a = grow(this.a);
      this.b = grow(this.b);
      this.anchor = grow(this.anchor);
      this.rest = grow(this.rest);
      this.radius = grow(this.radius);
      this.idHi = grow(this.idHi);
      this.idLo = grow(this.idLo);
      this.kind = grow(this.kind);
      this.sweep = grow(this.sweep);
    }
    return this.count++;
  }

  /** Take the last one off again. */
  pop(): void {
    this.count--;
    this.type.length = Math.min(this.type.length, this.count);
  }

  /** Whether link `a` has a lesser id than `b`. */
  before(a: number, b: number): boolean {
    return this.idHi[a] < this.idHi[b] || (this.idHi[a] === this.idHi[b] && this.idLo[a] < this.idLo[b]);
  }

  close(piece: number, socket: number): void {
    this.closed.add(piece * SOCKETS + socket);
  }

  closes(piece: number, socket: number): boolean {
    return this.closed.size > 0 && this.closed.has(piece * SOCKETS + socket);
  }
}

/** One link in the world: points along it, how far the true curve strays from the chords between them, and the curve. */
export class Chain {
  /** Chords; `points` holds one more than this. */
  n = 0;
  readonly points = new Float64Array((MOST_CHORDS + 1) * 3);
  stray = 0;
  radius = 0;
  readonly curve = new Catenary();
  private readonly end = new Float64Array(6);
  /** The last point worked out. */
  private known = 0;

  /** Everything about link `l`, its points included. */
  set(s: Pieces, links: Links, l: number): void {
    this.begin(s, links, l);
    this.reach(this.n);
  }

  /** The same without the points past the first: a link that is refused seldom needs them all. */
  begin(s: Pieces, links: Links, l: number): void {
    const { end, curve } = this;
    for (let e = 0; e < 2; e++) endAt(s, links, l, e, end);
    // Only a cable sags; the f32 rest length of a brace may round to more than its span.
    curve.set(end[0], end[1], end[2], end[3], end[4], end[5], links.kind[l] === CABLE ? links.rest[l] : 0);
    this.n = curve.chords(CHORD, MOST_CHORDS);
    this.stray = curve.stray(this.n);
    this.radius = links.radius[l];
    this.known = 0;
    curve.at(0, this.points, 0);
  }

  /** Work the points out as far as the `i`th. */
  reach(i: number): void {
    for (; this.known < i; this.known++) this.curve.at((this.known + 1) / this.n, this.points, (this.known + 1) * 3);
  }
}

/** Every link's capsules, indexed. */
export class LinkChains {
  private readonly index = new BoxIndex();
  /** The chain of the link added last. */
  readonly last = new Chain();
  private readonly hits: number[] = [];
  private a = new Float64Array(3 * 256);
  private b = new Float64Array(3 * 256);
  private reach = new Float64Array(256);
  private owner = new Int32Array(256);
  /** Capsules held. */
  count = 0;

  /** Hold link `l`, which is no closure. */
  add(s: Pieces, links: Links, l: number): void {
    const chain = this.last;
    chain.set(s, links, l);
    const { points } = chain;
    const r = chain.radius + chain.stray;
    for (let i = 0; i < chain.n; i++) {
      const c = this.count++;
      if (c === this.owner.length) {
        this.a = grow(this.a);
        this.b = grow(this.b);
        this.reach = grow(this.reach);
        this.owner = grow(this.owner);
      }
      for (let k = 0; k < 3; k++) {
        this.a[c * 3 + k] = points[i * 3 + k];
        this.b[c * 3 + k] = points[i * 3 + 3 + k];
      }
      this.reach[c] = r;
      this.owner[c] = l;
      const [x, y, z] = [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];
      const [u, v, w] = [points[i * 3 + 3], points[i * 3 + 4], points[i * 3 + 5]];
      this.index.add(Math.min(x, u) - r, Math.min(y, v) - r, Math.min(z, w) - r, Math.max(x, u) + r, Math.max(y, v) + r, Math.max(z, w) + r);
    }
  }

  /** The link of least id that box `i` meets, or -1. */
  hitBox(links: Links, boxes: OrientedBoxes, i: number): number {
    const { centre, half, axes } = boxes;
    const [x, y, z] = [centre[i * 3], centre[i * 3 + 1], centre[i * 3 + 2]];
    const [ex, ey, ez] = [extent(axes, half, i, 0), extent(axes, half, i, 1), extent(axes, half, i, 2)];
    this.index.query(x - ex, y - ey, z - ez, x + ex, y + ey, z + ez, this.hits);
    let first = -1;
    for (const c of this.hits) {
      if (first >= 0 && !links.before(this.owner[c], first)) continue;
      if (segmentBoxDistance2(this.a, this.b, c * 3, boxes, i) < this.reach[c] * this.reach[c]) first = this.owner[c];
    }
    return first;
  }

  /** The link of least id that `x` meets as it moves, within the extent given, or -1. A brace that moves itself is left out. */
  hitMoving(s: Pieces, links: Links, bodies: Bodies, x: Mover, lo: Float64Array, hi: Float64Array, all: boolean): number {
    if (this.count === 0) return -1;
    const { sweeps, entry } = x;
    const loose = sweeps.loose[entry] === 1;
    const [endA, endB] = [sweeps.body[entry], sweeps.bodyB[entry]];
    this.index.query(lo[0], lo[1], lo[2], hi[0], hi[1], hi[2], this.hits);
    let first = -1;
    for (const c of this.hits) {
      const l = this.owner[c];
      if (first >= 0 && !links.before(l, first)) continue;
      const [a, b] = [s.body[links.a[l]], s.body[links.b[l]]];
      let by = 0;
      if (loose) {
        if (bodies.tied(endA, endB, a, b)) continue;
      } else {
        by = nearerOf(bodies, x.body, a, b);
        if (by === x.body || (links.kind[l] === BRACE && by !== a)) continue;
      }
      sweeps.seen(bodies, entry, by, false, RUN);
      let meet = false;
      for (let i = RUN.from; i < RUN.to && !meet; i++) meet = segmentBoxDistance2(this.a, this.b, c * 3, sweeps.rows, i) < this.reach[c] * this.reach[c];
      if (!meet) continue;
      if (!all) return l;
      first = l;
    }
    return first;
  }

  /** The link of least id that a chain not yet added meets, or -1. */
  hitChain(links: Links, chain: Chain): number {
    const { points } = chain;
    const r = chain.radius + chain.stray;
    let first = -1;
    for (let i = 0; i < chain.n; i++) {
      const o = i * 3;
      chordNear(this.index, points, o, r, this.hits);
      for (const c of this.hits) {
        if (first >= 0 && !links.before(this.owner[c], first)) continue;
        const least = r + this.reach[c];
        if (segmentDistance2(points, o, points, o + 3, this.a, c * 3, this.b, c * 3) < least * least) first = this.owner[c];
      }
    }
    return first;
  }
}

const RUN: Run = { from: 0, to: 0 };

/**
 * The body a thing on `body` is held against a link from: of the ones it
 * shares with either end, the one nearer to it. A lamp is seen from the truss
 * the cable is tied to, not from what the truss swings on.
 */
export function nearerOf(bodies: Bodies, body: number, endA: number, endB: number): number {
  const a = bodies.meet(body, endA);
  const b = bodies.meet(body, endB);
  return bodies.depth[a] >= bodies.depth[b] ? a : b;
}

/** Where end `e` of a link is tied, as row `e` of `out`, and the piece it is tied to. */
function endAt(s: Pieces, links: Links, l: number, e: number, out: Float64Array): number {
  const p = e === 0 ? links.a[l] : links.b[l];
  const o = l * 6 + e * 3;
  for (let k = 0; k < 3; k++) {
    out[e * 3 + k] = s.P[p * 3 + k] + links.anchor[o] * s.rows[p * 9 + k] + links.anchor[o + 1] * s.rows[p * 9 + 3 + k] + links.anchor[o + 2] * s.rows[p * 9 + 6 + k];
  }
  return p;
}

/** What of `index` may come within `r` of the chord whose ends are points `o` on of `points`. */
export function chordNear(index: BoxIndex, points: Float64Array, o: number, r: number, hits: number[]): void {
  index.query(
    Math.min(points[o], points[o + 3]) - r, Math.min(points[o + 1], points[o + 4]) - r, Math.min(points[o + 2], points[o + 5]) - r,
    Math.max(points[o], points[o + 3]) + r, Math.max(points[o + 1], points[o + 4]) + r, Math.max(points[o + 2], points[o + 5]) + r,
    hits,
  );
}

/** The box of no size at one end of a link, as row `e` of `out`, and the body it moves with. */
function endPoint(s: Pieces, links: Links, l: number, e: number, out: Boxes): number {
  const p = endAt(s, links, l, e, out.centre);
  for (let k = 0; k < 3; k++) out.half[e * 3 + k] = 0;
  for (let k = 0; k < 9; k++) out.axes[e * 9 + k] = k % 4 === 0 ? 1 : 0;
  out.aligned[e] = 1;
  return s.body[p];
}

const ENDS = new Boxes(2);
const TIED = new Sweeps();
/** Degrees of a turn one box of a cable's end covers, and the most boxes. An end is a point, so its boxes are slivers. */
const END_STEP = 3;
const END_MOST = 64;

/** Where one end of a link can be, and which end that is. */
class Reach {
  readonly swept = new Sweeps();
  readonly run: Run = { from: 0, to: 0 };
  boxes: Boxes = ENDS;
  private piece = -1;
  private by = -1;
  private readonly anchor = new Float64Array(3);

  /** Load end `e` of link `l`, seen from body `by`. The same end twice running costs nothing the second time. */
  load(bodies: Bodies, links: Links, l: number, e: number, body: number, by: number): void {
    const piece = e === 0 ? links.a[l] : links.b[l];
    const o = l * 6 + e * 3;
    const { anchor, run } = this;
    if (body === by) {
      this.boxes = ENDS;
      this.piece = -1;
      run.from = e;
      run.to = e + 1;
      return;
    }
    if (this.piece === piece && this.by === by && anchor[0] === links.anchor[o] && anchor[1] === links.anchor[o + 1] && anchor[2] === links.anchor[o + 2]) return;
    this.piece = piece;
    this.by = by;
    for (let k = 0; k < 3; k++) anchor[k] = links.anchor[o + k];
    this.swept.clear();
    this.swept.seen(bodies, this.swept.add(bodies, body, ENDS, e, SOLID, 0, END_STEP, END_MOST), by, false, run);
    this.boxes = this.swept.rows;
  }
}

/** How far apart the ends of links can get. One is for one rig whose pieces stay where they are: it remembers the ends it saw last. */
export class Spans {
  private readonly reach = [new Reach(), new Reach()] as const;

  /**
   * The greatest distance the joints allow between the two ends of link `l`, or
   * a hair more: a cable no shorter than this is never pulled taut. 0 when both
   * ends are on one body, which holds them where they are.
   */
  greatest(bodies: Bodies, s: Pieces, links: Links, l: number): number {
    const a = endPoint(s, links, l, 0, ENDS);
    const b = endPoint(s, links, l, 1, ENDS);
    if (a === b) return 0;
    const by = bodies.meet(a, b);
    const [first, second] = this.reach;
    first.load(bodies, links, l, 0, a, by);
    second.load(bodies, links, l, 1, b, by);
    return farthestApart(first.boxes, first.run, second.boxes, second.run);
  }
}

/** Boxes a cable's room is made of. */
const PARTS = 8;
const ROOM = new Boxes(PARTS);

/**
 * Every position cable `l` can hang in as its ends move, as boxes along the
 * world's axes. A point a fraction of the way along is over the same fraction
 * of the ground between the ends, under the straight line between them, and
 * above the lowest a length L can reach across a sideways gap h: the middle of
 * the two ends' heights, less half of sqrt(L^2 - h^2).
 */
export function cableSweep(bodies: Bodies, s: Pieces, links: Links, l: number): Boxes {
  const at = new Float64Array(12);
  for (let e = 0; e < 2; e++) {
    const body = endPoint(s, links, l, e, ENDS);
    if (body === 0) for (let k = 0; k < 6; k++) at[e * 6 + k] = ENDS.centre[e * 3 + (k % 3)];
    else {
      TIED.clear();
      const entry = TIED.add(bodies, body, ENDS, e, SOLID, 0, END_STEP, END_MOST);
      for (let k = 0; k < 6; k++) at[e * 6 + k] = TIED.span[entry * 6 + k];
    }
  }
  const L = links.rest[l];
  const r = links.radius[l];
  let gap2 = 0;
  for (const k of [0, 2]) {
    const gap = Math.max(0, at[k] - at[9 + k], at[6 + k] - at[3 + k]);
    gap2 += gap * gap;
  }
  const lowest = (at[1] + at[7]) / 2 - Math.sqrt(Math.max(0, L * L - gap2)) / 2;
  ROOM.count = PARTS;
  for (let i = 0; i < PARTS; i++) {
    const [f, g] = [i / PARTS, (i + 1) / PARTS];
    for (let k = 0; k < 3; k++) {
      const [lo, hi] = [k, 3 + k].map((q) => [at[q] + (at[6 + q] - at[q]) * f, at[q] + (at[6 + q] - at[q]) * g]);
      const least = (k === 1 ? Math.min(lowest, lo[0], lo[1]) : Math.min(lo[0], lo[1])) - r;
      const most = Math.max(hi[0], hi[1]) + r;
      ROOM.centre[i * 3 + k] = (least + most) / 2;
      ROOM.half[i * 3 + k] = (most - least) / 2;
    }
    for (let k = 0; k < 9; k++) ROOM.axes[i * 9 + k] = k % 4 === 0 ? 1 : 0;
    ROOM.aligned[i] = 1;
  }
  return ROOM;
}

const clamp01 = (x: number): number => (x > 0 ? (x < 1 ? x : 1) : 0);

/** Squared distance between the segments p-q and u-v, each point three numbers of an array from an offset. */
export function segmentDistance2(
  p: ArrayLike<number>, po: number, q: ArrayLike<number>, qo: number,
  u: ArrayLike<number>, uo: number, v: ArrayLike<number>, vo: number,
): number {
  let a = 0;
  let e = 0;
  let f = 0;
  let c = 0;
  let b = 0;
  for (let k = 0; k < 3; k++) {
    const d1 = q[qo + k] - p[po + k];
    const d2 = v[vo + k] - u[uo + k];
    const r = p[po + k] - u[uo + k];
    a += d1 * d1;
    e += d2 * d2;
    b += d1 * d2;
    c += d1 * r;
    f += d2 * r;
  }
  let s = 0;
  let t = 0;
  if (a > 0 || e > 0) {
    if (!(a > 0)) t = clamp01(f / e);
    else if (!(e > 0)) s = clamp01(-c / a);
    else {
      const den = a * e - b * b;
      // Parallel ones are equally near all along: any point of the first will do to start from.
      s = den > 1e-12 * a * e ? clamp01((b * f - c * e) / den) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (t > 1) {
        t = 1;
        s = clamp01((b - c) / a);
      }
    }
  }
  let sum = 0;
  for (let k = 0; k < 3; k++) {
    const d = p[po + k] + (q[qo + k] - p[po + k]) * s - (u[uo + k] + (v[vo + k] - u[uo + k]) * t);
    sum += d * d;
  }
  return sum;
}
