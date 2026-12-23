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
    out.half[b * 3 + k] = (HI[k] - LO[k]) / 2;
  }
  for (let a = 0; a < 3; a++) {
    let c = pivot[p + a];
    for (let k = 0; k < 3; k++) c += ((HI[k] + LO[k]) / 2) * out.axes[b * 9 + k * 3 + a];
    out.centre[b * 3 + a] = c;
  }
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
  const turns = type[j] === HINGE || step > 0;
  for (let s = 0; s < n; s++) {
    // An odd number of steps over an even range has one that is not turned at all.
    const mid = min + (s + 0.5) * step;
    const at = sinCosDeg(mid);
    for (let i = i0; i < i1; i++) {
      if (turns) turned(from, i, P, p, world, p, rest.sin, rest.cos);
      else turned(from, i, P, p, world, p, 0, 1);
      pushTurned(out, from, i, P, p, world, p, at.sin, at.cos);
    }
  }
  if (!(swing > 0)) return;
  const { sin, cos } = sinCosDeg(swing);
  // A cone is narrow at the pivot and one box over all of it is not, so a long box is cut along its length first.
  for (let b = first, n = out.count, cuts = Math.floor(most / (n - first)); b < n; b++) slice(out, b, Math.min(CUTS, cuts));
  for (let b = first; b < out.count; b++) {
    leaned(out, b, P, p, sin, cos);
    // Written over itself: the axes stay, so nothing it still reads has changed.
    for (let a = 0; a < 3; a++) {
      let c = P[p + a];
      for (let k = 0; k < 3; k++) c += ((HI[k] + LO[k]) / 2) * out.axes[b * 9 + k * 3 + a];
      out.centre[b * 3 + a] = c;
    }
    for (let k = 0; k < 3; k++) out.half[b * 3 + k] = (HI[k] - LO[k]) / 2;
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
  /** The extent of the last run, that the world sees, 6 per entry: least then most. */
  span = new Float64Array(64 * 6);
  private readonly cut = new Boxes(8);

  clear(): void {
    this.count = 0;
    this.used = 0;
    this.rows.count = 0;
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
    const keepOut = bodies.limits[body * 4 + 3];
    if (keepOut > 0) {
      cut.count = 0;
      // What a slide moves leaves the ball, so nothing of it is let off.
      if (bodies.type[body] === SLIDE) cut.copy(from, i, cut.push());
      else cutBall(from, i, bodies.P, body * 3, keepOut, cut);
      for (let c = 0; c < cut.count; c++) sweepJoint(cut, c, c + 1, bodies, body, rows, step, most);
    }
    this.ends[this.used++] = rows.count;
    return e;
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
}

const SWEEP_COLUMNS = ["body", "bodyB", "loose", "kind", "owner", "first", "span"] as const;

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
