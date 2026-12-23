/**
 * SWEEPS: the room a box takes as the joints above it move, as boxes that
 * hold every position it can reach.
 *
 * What matters between two things is how they move RELATIVE to each other, so
 * a box is swept once for each body above it: through its own joint only (as
 * its parent sees it), through that and the one above, and so on up to the
 * world. Two things are then compared as the nearest body they both hang from
 * sees them. Every range of a joint holds 0, so a sweep always holds the box at
 * rest, and the one the world sees holds all the others.
 *
 * A turn is cut into steps, and each step's box is the box itself, turned to
 * the step's middle and let out by exactly what the rest of the step needs.
 * Everything is `+ - * /` and `sqrt`, as every decision in the solver is.
 *
 * A step's box is roomy: a hatch lying on a wall turns away from it, and the
 * box round its first 15 degrees reaches into the wall. So where one hinge is
 * all that moves the two, a step that meets something is looked at again
 * ({@link Sweeps.closer}): first whether every corner stays on the outer side
 * of one face of the thing met, which is exact and is what a wall needs, then
 * by halves of the step, and halves of those, before the answer is that they meet.
 */
import { type OrientedBoxes, OVERLAP, boxesMeet } from "../nodes/boxTable.js";
import type { Bodies } from "./bodies.js";
import { BoxIndex, grow } from "./boxIndex.js";
import { BALL, HINGE, SLIDE } from "./kitTable.js";
import { sinCosDeg } from "./pose.js";
import { Boxes, extent } from "./boxes.js";

/** Degrees of a turn one box covers, while there are boxes to spare. */
const STEP = 15;
/** The most boxes one box's sweep is made of. Past it the steps are wider, and hold more room than is used. */
const MOST = 48;

/** Degrees a turn is halved down to before what it still meets counts as met. A metre from the hinge that is a millimetre. */
const FINEST = STEP / 128;
/** The same where both turn, and there is far more to look through. */
const FINEST_PAIR = STEP / 16;
/** The most halves looked at. Past it the answer is that they meet, which is always safe. */
const MOST_LOOKS = 256;

/** What each corner of box `i` of `from` reaches along the box's own axes, for a turn of up to a half angle either way. */
function turned(from: OrientedBoxes, i: number, pivot: ArrayLike<number>, p: number, axis: ArrayLike<number>, w: number, sin: number, cos: number): void {
  const { centre, axes, half } = from;
  LO.fill(Infinity);
  HI.fill(-Infinity);
  for (let q = 0; q < 8; q++) {
    corner(centre, axes, half, i, q, pivot, p);
    // Part along the axis stays; the rest goes round as flat * cos + side * sin.
    const along = V[0] * axis[w] + V[1] * axis[w + 1] + V[2] * axis[w + 2];
    for (let a = 0; a < 3; a++) FLAT[a] = V[a] - along * axis[w + a];
    SIDE[0] = axis[w + 1] * V[2] - axis[w + 2] * V[1];
    SIDE[1] = axis[w + 2] * V[0] - axis[w] * V[2];
    SIDE[2] = axis[w] * V[1] - axis[w + 1] * V[0];
    for (let k = 0; k < 3; k++) {
      const o = i * 9 + k * 3;
      const c = along * (axis[w] * axes[o] + axis[w + 1] * axes[o + 1] + axis[w + 2] * axes[o + 2]);
      const f = FLAT[0] * axes[o] + FLAT[1] * axes[o + 1] + FLAT[2] * axes[o + 2];
      const s = Math.abs(SIDE[0] * axes[o] + SIDE[1] * axes[o + 1] + SIDE[2] * axes[o + 2]);
      const r = Math.sqrt(f * f + s * s);
      // The most of f cos + s sin: at its peak when the turn reaches that, or at the end.
      HI[k] = Math.max(HI[k], c + (f >= cos * r ? r : f * cos + s * sin));
      LO[k] = Math.min(LO[k], c - (-f >= cos * r ? r : -f * cos + s * sin));
    }
  }
}

/** The same for a lean of up to a half angle about any axis at all: never less than what a lean off one axis needs. */
function leaned(from: OrientedBoxes, i: number, pivot: ArrayLike<number>, p: number, sin: number, cos: number): void {
  const { centre, axes, half } = from;
  LO.fill(Infinity);
  HI.fill(-Infinity);
  for (let q = 0; q < 8; q++) {
    corner(centre, axes, half, i, q, pivot, p);
    const r2 = V[0] * V[0] + V[1] * V[1] + V[2] * V[2];
    const r = Math.sqrt(r2);
    for (let k = 0; k < 3; k++) {
      const o = i * 9 + k * 3;
      const f = V[0] * axes[o] + V[1] * axes[o + 1] + V[2] * axes[o + 2];
      const s = Math.sqrt(Math.max(0, r2 - f * f));
      HI[k] = Math.max(HI[k], f >= cos * r ? r : f * cos + s * sin);
      LO[k] = Math.min(LO[k], -f >= cos * r ? -r : f * cos - s * sin);
    }
  }
}

/** LO and HI of each box a joint is sweeping, 6 numbers a box. */
let LET_OUT = new Float64Array(6 * 64);
const LO = new Float64Array(3);
const HI = new Float64Array(3);
const V = new Float64Array(3);
const FLAT = new Float64Array(3);
const SIDE = new Float64Array(3);

/** Corner `q` of a box, from the pivot, into V. */
function corner(centre: ArrayLike<number>, axes: ArrayLike<number>, half: ArrayLike<number>, i: number, q: number, pivot: ArrayLike<number>, p: number): void {
  const x = (q & 1) === 0 ? half[i * 3] : -half[i * 3];
  const y = (q & 2) === 0 ? half[i * 3 + 1] : -half[i * 3 + 1];
  const z = (q & 4) === 0 ? half[i * 3 + 2] : -half[i * 3 + 2];
  for (let a = 0; a < 3; a++) V[a] = centre[i * 3 + a] - pivot[p + a] + x * axes[i * 9 + a] + y * axes[i * 9 + 3 + a] + z * axes[i * 9 + 6 + a];
}

/** Make box `b` the one over LO and HI from the pivot, along the axes it has. */
function fitBox(out: Boxes, b: number, pivot: ArrayLike<number>, p: number): void {
  for (let a = 0; a < 3; a++) {
    let c = pivot[p + a];
    for (let k = 0; k < 3; k++) c += ((HI[k] + LO[k]) / 2) * out.axes[b * 9 + k * 3 + a];
    out.centre[b * 3 + a] = c;
  }
  for (let k = 0; k < 3; k++) out.half[b * 3 + k] = (HI[k] - LO[k]) / 2;
}

/** Write a box over LO and HI along the axes of `from`'s box `i`, about the pivot, then turned about the axis. */
function pushTurned(out: Boxes, from: OrientedBoxes, i: number, pivot: ArrayLike<number>, p: number, axis: ArrayLike<number>, w: number, sin: number, cos: number): void {
  const b = out.push();
  const A = from.axes;
  const o = i * 9;
  const still = sin === 0 && cos === 1;
  for (let k = 0; k < 3; k++) {
    // Rodrigues' formula; no turn at all copies the axes to the bit.
    const [x, y, z] = [A[o + k * 3], A[o + k * 3 + 1], A[o + k * 3 + 2]];
    if (still) {
      out.axes[b * 9 + k * 3] = x;
      out.axes[b * 9 + k * 3 + 1] = y;
      out.axes[b * 9 + k * 3 + 2] = z;
    } else {
      const [u, v, n] = [axis[w], axis[w + 1], axis[w + 2]];
      const d = (u * x + v * y + n * z) * (1 - cos);
      out.axes[b * 9 + k * 3] = x * cos + (v * z - n * y) * sin + u * d;
      out.axes[b * 9 + k * 3 + 1] = y * cos + (n * x - u * z) * sin + v * d;
      out.axes[b * 9 + k * 3 + 2] = z * cos + (u * y - v * x) * sin + n * d;
    }
  }
  fitBox(out, b, pivot, p);
  out.aligned[b] = still ? from.aligned[i] : 0;
}

/**
 * Append to `out` the boxes that hold boxes `i0` up to `i1` of `from` in every
 * position joint `j` can put them in. `finest` is the widest a turn's step may be, in degrees.
 */
function sweepJoint(from: Boxes, i0: number, i1: number, bodies: Bodies, j: number, out: Boxes, finest: number, most: number): void {
  const { P, world, limits, type } = bodies;
  const p = j * 3;
  const min = limits[j * 4];
  const max = limits[j * 4 + 1];
  const room = Math.max(1, Math.floor(most / (i1 - i0)));
  if (type[j] === SLIDE) {
    for (let i = i0; i < i1; i++) slide(from, i, world, p, min, max, room, out);
    return;
  }
  const swing = type[j] === BALL ? limits[j * 4 + 2] : 0;
  const n = Math.min(room, Math.max(1, Math.ceil((max - min) / finest)));
  const step = (max - min) / n;
  const rest = sinCosDeg(step / 2);
  const first = out.count;
  // What a box is let out by is the same at every step, so it is worked out once.
  while (LET_OUT.length < (i1 - i0) * 6) LET_OUT = grow(LET_OUT);
  for (let i = i0; i < i1; i++) {
    turned(from, i, P, p, world, p, rest.sin, rest.cos);
    LET_OUT.set(LO, (i - i0) * 6);
    LET_OUT.set(HI, (i - i0) * 6 + 3);
  }
  for (let s = 0; s < n; s++) {
    // An odd number of steps over an even range has one that is not turned at all.
    const mid = min + (s + 0.5) * step;
    const at = sinCosDeg(mid);
    for (let i = i0; i < i1; i++) {
      for (let k = 0; k < 3; k++) {
        LO[k] = LET_OUT[(i - i0) * 6 + k];
        HI[k] = LET_OUT[(i - i0) * 6 + 3 + k];
      }
      pushTurned(out, from, i, P, p, world, p, at.sin, at.cos);
    }
  }
  if (!(swing > 0)) return;
  const { sin, cos } = sinCosDeg(swing);
  // A cone is narrow at the pivot and one box over all of it is not, so a long box is cut along its length first.
  for (let b = first, n = out.count, cuts = Math.floor(most / (n - first)); b < n; b++) slice(out, b, Math.min(CUTS, cuts));
  for (let b = first; b < out.count; b++) {
    leaned(out, b, P, p, sin, cos);
    fitBox(out, b, P, p);
  }
}

/** The most lengths a box is cut into before a ball leans it. */
const CUTS = 5;

/** Cut box `b` across its longest axis into up to `most` equal lengths, none much shorter than it is thick: the first in its place, the others at the end. */
function slice(boxes: Boxes, b: number, most: number): void {
  const [x, y, z] = [boxes.half[b * 3], boxes.half[b * 3 + 1], boxes.half[b * 3 + 2]];
  const k = x >= y && x >= z ? 0 : y >= z ? 1 : 2;
  const long = boxes.half[b * 3 + k];
  const thick = Math.max(k === 0 ? 0 : x, k === 1 ? 0 : y, k === 2 ? 0 : z);
  if (!(long > thick)) return;
  const n = Math.min(most, thick > 0 ? Math.ceil(long / thick) : most);
  if (n < 2) return;
  const half = long / n;
  for (let s = n - 1; s >= 0; s--) {
    const to = s === 0 ? b : boxes.push();
    if (s > 0) boxes.copy(boxes, b, to);
    const off = (2 * s + 1) * half - long;
    for (let a = 0; a < 3; a++) boxes.centre[to * 3 + a] += off * boxes.axes[b * 9 + k * 3 + a];
    // A hair over, so rounding leaves no gap between two lengths.
    boxes.half[to * 3 + k] = half * (1 + 1e-9);
  }
}

/** A box moved along a line. Along one of its own axes one box is exact; else it is cut where it has moved its own size. */
function slide(from: Boxes, i: number, axis: Float64Array, w: number, min: number, max: number, room: number, out: Boxes): void {
  const { axes, half, centre } = from;
  let most = 0;
  for (let k = 0; k < 3; k++) {
    D[k] = axis[w] * axes[i * 9 + k * 3] + axis[w + 1] * axes[i * 9 + k * 3 + 1] + axis[w + 2] * axes[i * 9 + k * 3 + 2];
    most = Math.max(most, Math.abs(D[k]));
  }
  const least = Math.min(half[i * 3], half[i * 3 + 1], half[i * 3 + 2]) * 2;
  const n = most > 1 - 1e-9 || !(least > 0) ? 1 : Math.min(room, 16, Math.max(1, Math.ceil((max - min) / least)));
  const step = (max - min) / n;
  for (let s = 0; s < n; s++) {
    const b = out.push();
    const mid = min + (s + 0.5) * step;
    for (let k = 0; k < 9; k++) out.axes[b * 9 + k] = axes[i * 9 + k];
    for (let k = 0; k < 3; k++) {
      out.half[b * 3 + k] = half[i * 3 + k] + (Math.abs(D[k]) * step) / 2;
      out.centre[b * 3 + k] = centre[i * 3 + k] + axis[w + k] * mid;
    }
    out.aligned[b] = from.aligned[i];
  }
}

const D = new Float64Array(3);

/**
 * Append to `out` what is left of box `i` once the room within `radius` of a
 * point is taken out of it. What goes is the largest box, square to this one,
 * that the ball holds, so nothing outside the ball ever goes with it.
 */
export function cutBall(from: Boxes, i: number, at: ArrayLike<number>, o: number, radius: number, out: Boxes): void {
  const { centre, axes, half } = from;
  for (let k = 0; k < 3; k++) {
    let q = 0;
    for (let a = 0; a < 3; a++) q += (at[o + a] - centre[i * 3 + a]) * axes[i * 9 + k * 3 + a];
    MID[k] = q;
    BOX_LO[k] = -half[i * 3 + k];
    BOX_HI[k] = half[i * 3 + k];
    // As far as the box goes from there: no use taking more.
    REACH[k] = Math.abs(q) + half[i * 3 + k];
  }
  let left = radius * radius;
  // The axes the box is slim along first, so what they do not need goes to its length.
  const order = REACH[0] <= REACH[1] ? (REACH[1] <= REACH[2] ? [0, 1, 2] : REACH[0] <= REACH[2] ? [0, 2, 1] : [2, 0, 1]) : REACH[0] <= REACH[2] ? [1, 0, 2] : REACH[1] <= REACH[2] ? [1, 2, 0] : [2, 1, 0];
  let clear = false;
  for (let n = 0; n < 3; n++) {
    const k = order[n];
    const e = Math.min(REACH[k], Math.sqrt(left / (3 - n)));
    left = Math.max(0, left - e * e);
    CUT[k] = e;
    if (MID[k] - e >= BOX_HI[k] || MID[k] + e <= BOX_LO[k]) clear = true;
  }
  if (clear) {
    out.copy(from, i, out.push());
    return;
  }
  for (let k = 0; k < 3; k++) {
    const lo = MID[k] - CUT[k];
    const hi = MID[k] + CUT[k];
    if (lo > BOX_LO[k]) piece(out, from, i, k, BOX_LO[k], lo);
    if (hi < BOX_HI[k]) piece(out, from, i, k, hi, BOX_HI[k]);
    BOX_LO[k] = Math.max(BOX_LO[k], lo);
    BOX_HI[k] = Math.min(BOX_HI[k], hi);
  }
}

const MID = new Float64Array(3);
const REACH = new Float64Array(3);
const CUT = new Float64Array(3);
const BOX_LO = new Float64Array(3);
const BOX_HI = new Float64Array(3);

/** The slab of the box being cut from `lo` to `hi` along its axis `k`. */
function piece(out: Boxes, from: Boxes, i: number, k: number, lo: number, hi: number): void {
  const b = out.push();
  out.copy(from, i, b);
  const { centre, half, axes } = out;
  for (let j = 0; j < 3; j++) {
    const a = j === k ? lo : BOX_LO[j];
    const z = j === k ? hi : BOX_HI[j];
    half[b * 3 + j] = (z - a) / 2;
    for (let c = 0; c < 3; c++) centre[b * 3 + c] += ((a + z) / 2) * axes[b * 9 + j * 3 + c];
  }
}

/**
 * Things that move, each with its boxes as every body above it sees them.
 * An entry's boxes are in runs: run 0 as its parent body sees it, the next as
 * that one's parent does, and so on to the world, then one more, its run 0 with the room
 * its joint's `keepOut` takes out cut away.
 */
export class Sweeps {
  count = 0;
  readonly rows = new Boxes(64);
  /** The body the entry is part of. For a cable that sweeps, the bodies of its two ends. */
  body = new Int32Array(64);
  bodyB = new Int32Array(64);
  /** 1 for a cable that sweeps: one run, as the world sees it. */
  loose = new Uint8Array(64);
  /** SOLID or CLEARANCE. */
  kind = new Uint8Array(64);
  owner = new Int32Array(64);
  /** Where in `ends` the entry's runs start; each run ends where the next begins. */
  first = new Int32Array(64);
  private ends = new Int32Array(512);
  private used = 0;
  /** Each entry's box at rest, then what its joint's `keepOut` leaves of it, from `rest[e]` up to `restEnd[e]`. */
  private readonly still = new Boxes(64);
  private rest = new Int32Array(64);
  private restEnd = new Int32Array(64);
  /** The extent of the last run, that the world sees, 6 per entry: least then most. */
  span = new Float64Array(64 * 6);
  private readonly cut = new Boxes(8);

  clear(): void {
    this.count = 0;
    this.used = 0;
    this.rows.count = 0;
    this.still.count = 0;
  }

  private entry(body: number, bodyB: number, kind: number, owner: number, runs: number): number {
    if (this.count === this.kind.length) for (const k of SWEEP_COLUMNS) (this as unknown as Record<string, unknown>)[k] = grow(this[k]);
    while (this.used + runs + 1 > this.ends.length) this.ends = grow(this.ends);
    const e = this.count++;
    this.body[e] = body;
    this.bodyB[e] = bodyB;
    this.loose[e] = 0;
    this.kind[e] = kind;
    this.owner[e] = owner;
    this.first[e] = this.used;
    this.ends[this.used++] = this.rows.count;
    return e;
  }

  /** Sweep box `i` of `from`, part of a body that moves. `step` is the widest turn one box may cover. */
  add(bodies: Bodies, body: number, from: Boxes, i: number, kind: number, owner: number, step = STEP, most = MOST): number {
    const { rows, cut } = this;
    const e = this.entry(body, body, kind, owner, bodies.depth[body] + 1);
    let [b0, b1] = [0, 0];
    for (let j = body; j !== 0; j = bodies.parent[j]) {
      const start = rows.count;
      if (j === body) sweepJoint(from, i, i + 1, bodies, j, rows, step, most);
      else sweepJoint(rows, b0, b1, bodies, j, rows, step, most);
      [b0, b1] = [start, rows.count];
      this.ends[this.used++] = b1;
    }
    this.measure(e, b0, b1);
    const { still } = this;
    this.rest[e] = still.count;
    still.copy(from, i, still.push());
    const keepOut = bodies.limits[body * 4 + 3];
    if (keepOut > 0) {
      cut.count = 0;
      // What a slide moves leaves the ball, so nothing of it is let off.
      if (bodies.type[body] === SLIDE) cut.copy(from, i, cut.push());
      else cutBall(from, i, bodies.P, body * 3, keepOut, cut);
      for (let c = 0; c < cut.count; c++) {
        still.copy(cut, c, still.push());
        sweepJoint(cut, c, c + 1, bodies, body, rows, step, most);
      }
    }
    this.restEnd[e] = still.count;
    this.ends[this.used++] = rows.count;
    return e;
  }

  /** The same as `add` of what entry `e` of `from` was made of, copied and not worked out again. */
  take(from: Sweeps, e: number, owner: number): number {
    const f = from.first[e];
    const runs = (e + 1 < from.count ? from.first[e + 1] : from.used) - f - 1;
    const to = this.entry(from.body[e], from.bodyB[e], from.kind[e], owner, runs);
    const first = from.ends[f];
    const shift = this.rows.count - first;
    for (let b = first; b < from.ends[f + runs]; b++) this.rows.copy(from.rows, b, this.rows.push());
    for (let r = 1; r <= runs; r++) this.ends[this.used++] = from.ends[f + r] + shift;
    for (let a = 0; a < 6; a++) this.span[to * 6 + a] = from.span[e * 6 + a];
    this.rest[to] = this.still.count;
    for (let b = from.rest[e]; b < from.restEnd[e]; b++) this.still.copy(from.still, b, this.still.push());
    this.restEnd[to] = this.still.count;
    return to;
  }

  /** Boxes already swept, as the world sees them, for a cable tied to two bodies. */
  addLoose(bodyA: number, bodyB: number, from: Boxes, kind: number, owner: number): number {
    const { rows } = this;
    const e = this.entry(bodyA, bodyB, kind, owner, 1);
    this.loose[e] = 1;
    const b0 = rows.count;
    for (let i = 0; i < from.count; i++) rows.copy(from, i, rows.push());
    this.ends[this.used++] = rows.count;
    this.measure(e, b0, rows.count);
    return e;
  }

  private measure(e: number, b0: number, b1: number): void {
    const { rows, span } = this;
    for (let a = 0; a < 3; a++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let b = b0; b < b1; b++) {
        const h = extent(rows.axes, rows.half, b, a);
        lo = Math.min(lo, rows.centre[b * 3 + a] - h);
        hi = Math.max(hi, rows.centre[b * 3 + a] + h);
      }
      span[e * 6 + a] = lo;
      span[e * 6 + 3 + a] = hi;
    }
  }

  /** Point `run` at entry `e` as `seen` sees it, a body above its own. `near`: with its own joint's keepOut cut away. */
  seen(bodies: Bodies, e: number, by: number, near: boolean, run: Run): void {
    const own = this.body[e];
    const f = this.first[e];
    let r = 0;
    if (this.loose[e] === 0) {
      const levels = bodies.depth[own];
      r = near && bodies.limits[own * 4 + 3] > 0 ? levels : levels - 1 - bodies.depth[by];
    }
    run.from = this.ends[f + r];
    run.to = this.ends[f + r + 1];
  }

  /**
   * Whether entry `e`, which has met some of `run` of `other` as the body it
   * is jointed to sees it, still does when looked at closely. Anything but a
   * hinge is taken at its word. `near`: with its keepOut cut away.
   */
  closer(bodies: Bodies, e: number, near: boolean, other: Boxes, run: Run): boolean {
    const j = this.body[e];
    if (this.loose[e] === 1 || bodies.type[j] !== HINGE) return true;
    const cut = near && bodies.limits[j * 4 + 3] > 0;
    const [from, to] = cut ? [this.rest[e] + 1, this.restEnd[e]] : [this.rest[e], this.rest[e] + 1];
    for (let i = from; i < to; i++) {
      TURN_A.begin(this.still, i, bodies, j);
      LOOKS.length = 0;
      LOOKS.push(TURN_A.min, 0);
      for (let looks = 0; LOOKS.length > 0; looks++) {
        if (looks === MOST_LOOKS) return true;
        const level = LOOKS.pop()!;
        const min = LOOKS.pop()!;
        const box = TURN_A.hold(min, level);
        let meets = false;
        for (let q = run.from; q < run.to && !meets; q++) meets = boxesMeet(OVERLAP, box, box.half, 0, other, q) && !TURN_A.staysOutside(min, level, other, q);
        if (!meets) continue;
        const width = TURN_A.width(level);
        if (width <= FINEST) return true;
        const mid = min + width / 2;
        // The half nearer rest last, so it is looked at first: what rests close is what meets.
        if (mid > 0) LOOKS.push(mid, level + 1, min, level + 1);
        else LOOKS.push(min, level + 1, mid, level + 1);
      }
    }
    return false;
  }

  /** The same for two that are jointed to one body and both turn. */
  closerPair(bodies: Bodies, e: number, other: Sweeps, y: number): boolean {
    const [a, b] = [this.body[e], other.body[y]];
    if (this.loose[e] === 1 || other.loose[y] === 1 || bodies.type[a] !== HINGE || bodies.type[b] !== HINGE) return true;
    TURN_A.begin(this.still, this.rest[e], bodies, a);
    TURN_B.begin(other.still, other.rest[y], bodies, b);
    LOOKS.length = 0;
    LOOKS.push(TURN_A.min, 0, TURN_B.min, 0);
    for (let looks = 0; LOOKS.length > 0; looks++) {
      if (looks === MOST_LOOKS) return true;
      const levelB = LOOKS.pop()!;
      const minB = LOOKS.pop()!;
      const levelA = LOOKS.pop()!;
      const minA = LOOKS.pop()!;
      const box = TURN_A.hold(minA, levelA);
      if (!boxesMeet(OVERLAP, box, box.half, 0, TURN_B.hold(minB, levelB), 0)) continue;
      const [wide, high] = [TURN_A.width(levelA), TURN_B.width(levelB)];
      if (Math.max(wide, high) <= FINEST_PAIR) return true;
      if (wide >= high) LOOKS.push(minA, levelA + 1, minB, levelB, minA + wide / 2, levelA + 1, minB, levelB);
      else LOOKS.push(minA, levelA, minB, levelB + 1, minA, levelA, minB + high / 2, levelB + 1);
    }
    return false;
  }
}

/** One box carried round by one hinge, a part of its turn at a time: level 0 is all of it, and each level halves the one before. */
class Turn {
  min = 0;
  private range = 0;
  private from!: Boxes;
  private i = 0;
  private bodies!: Bodies;
  private joint = 0;
  private levels = 0;
  /** What the box is let out to at each level, 6 numbers each. It is the same wherever in the turn the part is. */
  private readonly out = new Float64Array(6 * 32);
  private readonly box = new Boxes(1);

  begin(from: Boxes, i: number, bodies: Bodies, joint: number): void {
    this.from = from;
    this.i = i;
    this.bodies = bodies;
    this.joint = joint;
    this.min = bodies.limits[joint * 4];
    this.range = bodies.limits[joint * 4 + 1] - this.min;
    this.levels = 0;
  }

  width(level: number): number {
    return this.range / 2 ** level;
  }

  /**
   * Whether one face of box `q` of `other` has it on the outer side all through
   * a part of the turn. A corner's distance from a plane goes as A cos + B sin,
   * so the least of it is known and nothing is let out.
   */
  staysOutside(min: number, level: number, other: OrientedBoxes, q: number): boolean {
    const width = this.width(level);
    // A half circle or less has at most one lowest point inside it.
    if (width > 180) return false;
    const { from, i, bodies } = this;
    const { P, world } = bodies;
    const p = this.joint * 3;
    const a = sinCosDeg(min);
    const b = sinCosDeg(min + width);
    for (let k = 0; k < 3; k++) {
      const o = q * 9 + k * 3;
      const [x, y, z] = [other.axes[o], other.axes[o + 1], other.axes[o + 2]];
      const nw = x * world[p] + y * world[p + 1] + z * world[p + 2];
      // From the plane through the pivot to the middle of the box.
      const mid = x * (other.centre[q * 3] - P[p]) + y * (other.centre[q * 3 + 1] - P[p + 1]) + z * (other.centre[q * 3 + 2] - P[p + 2]);
      let over = Infinity;
      let under = -Infinity;
      for (let c = 0; c < 8; c++) {
        corner(from.centre, from.axes, from.half, i, c, P, p);
        const along = V[0] * world[p] + V[1] * world[p + 1] + V[2] * world[p + 2];
        const A = V[0] * x + V[1] * y + V[2] * z - along * nw;
        const B =
          (world[p + 1] * V[2] - world[p + 2] * V[1]) * x + (world[p + 2] * V[0] - world[p] * V[2]) * y + (world[p] * V[1] - world[p + 1] * V[0]) * z;
        const [first, last] = [A * a.cos + B * a.sin, A * b.cos + B * b.sin];
        const [rise, fall] = [B * a.cos - A * a.sin, B * b.cos - A * b.sin];
        const r = Math.sqrt(A * A + B * B);
        over = Math.min(over, along * nw + (rise <= 0 && fall >= 0 ? -r : Math.min(first, last)));
        under = Math.max(under, along * nw + (rise >= 0 && fall <= 0 ? r : Math.max(first, last)));
      }
      const h = other.half[q * 3 + k];
      const tol = ROUNDING * (Math.abs(P[p]) + Math.abs(P[p + 1]) + Math.abs(P[p + 2]) + Math.abs(mid) + h + Math.abs(over) + Math.abs(under));
      if (over >= mid + h - tol || under <= mid - h + tol) return true;
    }
    return false;
  }

  /** The box that holds it through the part of the turn that starts at `min` degrees. */
  hold(min: number, level: number): Boxes {
    const { from, i, bodies, out, box } = this;
    const p = this.joint * 3;
    for (; this.levels <= level; this.levels++) {
      const half = sinCosDeg(this.width(this.levels) / 2);
      turned(from, i, bodies.P, p, bodies.world, p, half.sin, half.cos);
      out.set(LO, this.levels * 6);
      out.set(HI, this.levels * 6 + 3);
    }
    for (let k = 0; k < 3; k++) {
      LO[k] = out[level * 6 + k];
      HI[k] = out[level * 6 + 3 + k];
    }
    const at = sinCosDeg(min + this.width(level) / 2);
    box.count = 0;
    pushTurned(box, from, i, bodies.P, p, bodies.world, p, at.sin, at.cos);
    return box;
  }
}

/** What sums of numbers this large may be out by, as a share of them: things that touch do not meet. */
const ROUNDING = 1e-12;

const TURN_A = new Turn();
const TURN_B = new Turn();
/** What is left to look at: where each part of a turn starts, and its level. */
const LOOKS: number[] = [];

const SWEEP_COLUMNS = ["body", "bodyB", "loose", "kind", "owner", "first", "span", "rest", "restEnd"] as const;

/** Rows `from` up to `to` of some boxes. */
export interface Run {
  from: number;
  to: number;
}

/** Whether any of one run of boxes meets any of another. */
export function runsMeet(a: Boxes, ra: Run, b: Boxes, rb: Run): boolean {
  for (let i = ra.from; i < ra.to; i++) for (let j = rb.from; j < rb.to; j++) if (boxesMeet(OVERLAP, a, a.half, i, b, j)) return true;
  return false;
}

/** The moving things of a rig, by the room the world sees them take. */
export class Moving {
  readonly sweeps = new Sweeps();
  readonly index = new BoxIndex();

  /** Put the entry just added to `sweeps` in the index. */
  settle(e: number): void {
    const s = this.sweeps.span;
    const id = this.index.add(s[e * 6], s[e * 6 + 1], s[e * 6 + 2], s[e * 6 + 3], s[e * 6 + 4], s[e * 6 + 5]);
    if (id !== e) throw new Error(`rig: moving entry ${id} is ${e}`);
  }
}

/** Reach between two sweeps of points: no less than the greatest distance the joints allow between them. */
export function farthestApart(a: Boxes, ra: Run, b: Boxes, rb: Run): number {
  let most = 0;
  for (let i = ra.from; i < ra.to; i++) {
    for (let j = rb.from; j < rb.to; j++) {
      let d2 = 0;
      for (let k = 0; k < 3; k++) {
        D[k] = b.centre[j * 3 + k] - a.centre[i * 3 + k];
        d2 += D[k] * D[k];
      }
      const d = Math.sqrt(d2);
      // Along the line between the middles both boxes add their reach; across it, their whole half diagonals.
      let along = 0;
      let across = 0;
      for (const [box, q] of [[a, i], [b, j]] as const) {
        let r2 = 0;
        for (let k = 0; k < 3; k++) {
          const h = box.half[q * 3 + k];
          r2 += h * h;
          if (d > 0) along += (Math.abs(D[0] * box.axes[q * 9 + k * 3] + D[1] * box.axes[q * 9 + k * 3 + 1] + D[2] * box.axes[q * 9 + k * 3 + 2]) / d) * h;
        }
        across += Math.sqrt(r2);
      }
      if (!(d > 0)) along = across;
      most = Math.max(most, Math.sqrt((d + along) * (d + along) + across * across));
    }
  }
  return most;
}
