/** Boxes in the world: the columns the solver keeps them in, and where a piece's own stand. */
import { ROT_ROUNDING } from "../nodes/boxTable.js";
import { f32Ulp } from "../nodes/latticeSnap.js";
import { grow } from "./boxIndex.js";
import type { KitTable } from "./kitTable.js";
import { mulRows } from "./pose.js";

/** World boxes with what they belong to; {@link boxesMeet} reads the first four columns. */
export class Boxes {
  count = 0;
  centre: Float64Array;
  axes: Float64Array;
  half: Float64Array;
  aligned: Uint8Array;
  kind: Uint8Array;
  /** Piece index, or -1 - i for volume i. */
  owner: Int32Array;

  constructor(room: number) {
    this.centre = new Float64Array(room * 3);
    this.axes = new Float64Array(room * 9);
    this.half = new Float64Array(room * 3);
    this.aligned = new Uint8Array(room);
    this.kind = new Uint8Array(room);
    this.owner = new Int32Array(room);
  }

  push(): number {
    if (this.count === this.kind.length) {
      this.centre = grow(this.centre);
      this.axes = grow(this.axes);
      this.half = grow(this.half);
      this.aligned = grow(this.aligned);
      this.kind = grow(this.kind);
      this.owner = grow(this.owner);
    }
    return this.count++;
  }

  copy(from: Boxes, i: number, to: number): void {
    for (let k = 0; k < 3; k++) {
      this.centre[to * 3 + k] = from.centre[i * 3 + k];
      this.half[to * 3 + k] = from.half[i * 3 + k];
    }
    for (let k = 0; k < 9; k++) this.axes[to * 9 + k] = from.axes[i * 9 + k];
    this.aligned[to] = from.aligned[i];
    this.kind[to] = from.kind[i];
    this.owner[to] = from.owner[i];
  }
}

/**
 * The world boxes of a piece, written at `to` onwards. Each is less what
 * f32 storage can hide (as `pruneBoxes` reads its boxes), so two pieces
 * meant to share a face are in contact, not in conflict.
 */
export function placeBoxes(t: KitTable, out: Boxes, to: number, type: number, P: Float32Array, p: number, R: Float64Array, r: number): void {
  const ux = f32Ulp(P[p]);
  const uy = f32Ulp(P[p + 1]);
  const uz = f32Ulp(P[p + 2]);
  for (let b = t.boxStart[type]; b < t.boxStart[type + 1]; b++) {
    const i = to + b - t.boxStart[type];
    const x = t.boxCentre[b * 3];
    const y = t.boxCentre[b * 3 + 1];
    const z = t.boxCentre[b * 3 + 2];
    for (let a = 0; a < 3; a++) out.centre[i * 3 + a] = P[p + a] + x * R[r + a] + y * R[r + 3 + a] + z * R[r + 6 + a];
    const A = out.axes;
    const o = i * 9;
    mulRows(A, o, t.boxRows, b * 9, R, r);
    out.kind[i] = t.boxKind[b];
    // A box square to the world, whichever way round, is kept along the
    // world axes: the exact test, and the cheap one.
    let square = true;
    for (let q = 0; q < 9 && square; q++) square = A[o + q] === 0 || A[o + q] === 1 || A[o + q] === -1;
    const turn = square ? 0 : ROT_ROUNDING * t.boxFar[b];
    if (square) {
      for (let a = 0; a < 3; a++) {
        const h =
          Math.abs(A[o + a]) * t.boxHalf[b * 3] + Math.abs(A[o + 3 + a]) * t.boxHalf[b * 3 + 1] + Math.abs(A[o + 6 + a]) * t.boxHalf[b * 3 + 2];
        out.half[i * 3 + a] = h - (a === 0 ? ux : a === 1 ? uy : uz) - t.boxUlp[b * 3 + a];
      }
      for (let q = 0; q < 9; q++) A[o + q] = q % 4 === 0 ? 1 : 0;
    } else {
      for (let a = 0; a < 3; a++) {
        const place = Math.abs(A[o + a * 3]) * ux + Math.abs(A[o + a * 3 + 1]) * uy + Math.abs(A[o + a * 3 + 2]) * uz;
        out.half[i * 3 + a] = t.boxHalf[b * 3 + a] - place - turn - t.boxUlp[b * 3 + a];
      }
    }
    out.aligned[i] = square ? 1 : 0;
  }
}

/** Half the world extent of box `b` along world axis `a`, never negative, padded past rounding. */
export function extent(axes: Float64Array, half: Float64Array, b: number, a: number): number {
  const h =
    Math.abs(axes[b * 9 + a]) * half[b * 3] +
    Math.abs(axes[b * 9 + 3 + a]) * half[b * 3 + 1] +
    Math.abs(axes[b * 9 + 6 + a]) * half[b * 3 + 2];
  return h > 0 ? h * (1 + 1e-9) : 0;
}

/** Write the eight corners and the middle of box `i` into `P`, from point `n` on. */
export function boxSamples({ centre, half, axes }: Boxes, i: number, P: { [k: number]: number }, n: number): void {
  for (let q = 0; q < 9; q++) {
    const x = q === 8 ? 0 : (q & 1) === 0 ? -half[i * 3] : half[i * 3];
    const y = q === 8 ? 0 : (q & 2) === 0 ? -half[i * 3 + 1] : half[i * 3 + 1];
    const z = q === 8 ? 0 : (q & 4) === 0 ? -half[i * 3 + 2] : half[i * 3 + 2];
    for (let a = 0; a < 3; a++) P[(n + q) * 3 + a] = centre[i * 3 + a] + x * axes[i * 9 + a] + y * axes[i * 9 + 3 + a] + z * axes[i * 9 + 6 + a];
  }
}

/**
 * Pull in the face of box `i` that looks most nearly along (x, y, z) by
 * `depth`. False when nothing of the box is left.
 */
export function drawBack(boxes: Boxes, i: number, x: number, y: number, z: number, depth: number): boolean {
  if (depth <= 0) return true;
  const A = boxes.axes;
  let face = 0;
  let most = 0;
  let sign = 1;
  for (let k = 0; k < 3; k++) {
    const d = A[i * 9 + k * 3] * x + A[i * 9 + k * 3 + 1] * y + A[i * 9 + k * 3 + 2] * z;
    if (Math.abs(d) > most + 1e-9) {
      most = Math.abs(d);
      face = k;
      sign = d > 0 ? 1 : -1;
    }
  }
  const half = boxes.half[i * 3 + face] - depth / 2;
  if (!(half > 0)) return false;
  boxes.half[i * 3 + face] = half;
  for (let a = 0; a < 3; a++) boxes.centre[i * 3 + a] -= sign * (depth / 2) * A[i * 9 + face * 3 + a];
  return true;
}
