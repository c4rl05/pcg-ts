/**
 * BODIES: the parts of a rig that move as one. A body is every piece with no
 * moving joint between it and the others of its body; bodies form a tree, each
 * hanging from its parent by one joint. Body 0 never moves.
 *
 * A body is named by the id of its first piece, the one the joint carries.
 */
import { grow } from "./boxIndex.js";
import { FIXED } from "./kitTable.js";
import { matrixFromQuat } from "./pose.js";

export class Bodies {
  /** Rows in use. The row after the last is free to try a body in before it is one. */
  count = 1;
  hi = new Uint32Array(16);
  lo = new Uint32Array(16);
  /** Row of the parent, always a lower one; -1 for body 0. */
  parent = new Int32Array(16).fill(-1);
  /** Joints between it and body 0. */
  depth = new Int32Array(16);
  /** A JointCode. */
  type = new Uint8Array(16);
  /** The joint's pivot and frame at rest, in the world, as a rig stores them. */
  P = new Float32Array(16 * 3);
  quat = new Float32Array(16 * 4);
  /** The joint's axis, in its frame. */
  axis = new Float32Array(16 * 3);
  /** Least, most, swing and keepOut, 4 per body. */
  limits = new Float32Array(16 * 4);
  /** The axis at rest, in the world. */
  world = new Float64Array(16 * 3);
  /** 0 once the piece that began it was undone. */
  alive = new Uint8Array(16).fill(1);
  /** The tag of the socket its joint is on. */
  readonly tag: string[] = [""];
  /** Rows by the first word of their id, as far as `listed`. */
  private readonly rows = new Map<number, number[]>();
  private listed = 0;

  constructor() {
    this.quat[3] = 1;
  }

  /** Make sure there is a free row after the last, and return it. */
  free(): number {
    if (this.count === this.type.length) {
      for (const k of COLUMNS) (this as unknown as Record<string, unknown>)[k] = grow(this[k]);
    }
    return this.count;
  }

  /** Work out what follows from row `b`'s stored columns, once they are written. */
  settle(b: number): void {
    const { quat, axis, world } = this;
    if (!matrixFromQuat(R, 0, quat[b * 4], quat[b * 4 + 1], quat[b * 4 + 2], quat[b * 4 + 3])) throw new Error(`rig: body ${b} has a rotation that is none`);
    const [x, y, z] = [axis[b * 3], axis[b * 3 + 1], axis[b * 3 + 2]];
    let sum = 0;
    for (let a = 0; a < 3; a++) {
      const v = x * R[a] + y * R[3 + a] + z * R[6 + a];
      world[b * 3 + a] = v;
      sum += v * v;
    }
    const len = Math.sqrt(sum);
    for (let a = 0; a < 3; a++) world[b * 3 + a] = this.type[b] === FIXED ? 0 : world[b * 3 + a] / len;
    this.depth[b] = this.parent[b] < 0 ? 0 : this.depth[this.parent[b]] + 1;
    this.alive[b] = 1;
  }

  /** The row of the body with that id, or -1. */
  find(hi: number, lo: number): number {
    const { rows } = this;
    // Rows are only ever added while a rig is read, which is when this is asked, once a piece.
    for (; this.listed < this.count; this.listed++) {
      const key = this.hi[this.listed];
      const same = rows.get(key);
      if (same === undefined) rows.set(key, [this.listed]);
      else same.push(this.listed);
    }
    for (const b of rows.get(hi) ?? NONE) if (this.lo[b] === lo) return b;
    return -1;
  }

  /** The nearest body both `a` and `b` hang from, either of them included. */
  meet(a: number, b: number): number {
    const { parent, depth } = this;
    while (depth[a] > depth[b]) a = parent[a];
    while (depth[b] > depth[a]) b = parent[b];
    while (a !== b) {
      a = parent[a];
      b = parent[b];
    }
    return a;
  }

  /** The body directly on `above` that `b`, somewhere below it, hangs from. */
  under(above: number, b: number): number {
    while (this.parent[b] !== above) b = this.parent[b];
    return b;
  }

  /** Whether the two have a moving body in common to hang from. */
  related(a: number, b: number): boolean {
    return a !== 0 && b !== 0 && this.meet(a, b) !== 0;
  }

  /** Whether either of `a` and `b`, the two ends of one link, is related to either of `c` and `d`. */
  tied(a: number, b: number, c: number, d: number): boolean {
    return this.related(a, c) || this.related(b, c) || this.related(a, d) || this.related(b, d);
  }
}

const R = new Float64Array(9);
const NONE: readonly number[] = [];
const COLUMNS = ["hi", "lo", "parent", "depth", "type", "P", "quat", "axis", "limits", "world", "alive"] as const;
