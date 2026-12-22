/**
 * WHAT IS STANDING: every box and every link of a rig, in a live index that
 * each decision reads and adds to. The solver grows pieces into it and
 * `rigLink` runs cables through it, so both are held to one set of boxes.
 */
import { ROT_ROUNDING } from "../nodes/boxTable.js";
import { f32Ulp } from "../nodes/latticeSnap.js";
import { BoxIndex, grow } from "./boxIndex.js";
import type { KitTable } from "./kitTable.js";
import { LinkChains, type Links } from "./links.js";
import { mulRows } from "./pose.js";
import type { Pieces } from "./solver.js";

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

/** Reserved and swept boxes from the `volumes` pin. */
export interface Volumes {
  readonly count: number;
  readonly centre: Float64Array;
  readonly axes: Float64Array;
  readonly half: Float64Array;
  readonly aligned: Uint8Array;
  /** RESERVED or SWEEP. */
  readonly kind: Uint8Array;
  readonly bodyHi: Uint32Array;
  readonly bodyLo: Uint32Array;
  /** 1 where this pass claimed the volume's tag, so it may build inside. */
  readonly claimed: Uint8Array;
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

/** The boxes and links of a rig, indexed. */
export class Standing {
  readonly boxes = new Boxes(1024);
  /** Filled together with `boxes`, so one id serves both. */
  readonly index = new BoxIndex();
  readonly chains: LinkChains;

  /** Starts with the volumes; pieces join one at a time, links once every piece they hang from has. */
  constructor(
    readonly table: KitTable,
    readonly volumes: Volumes,
  ) {
    this.chains = new LinkChains();
    const { boxes } = this;
    const v = volumes;
    for (let i = 0; i < v.count; i++) {
      const b = boxes.push();
      boxes.centre.set(v.centre.subarray(i * 3, i * 3 + 3), b * 3);
      boxes.half.set(v.half.subarray(i * 3, i * 3 + 3), b * 3);
      boxes.axes.set(v.axes.subarray(i * 9, i * 9 + 9), b * 9);
      boxes.aligned[b] = v.aligned[i];
      boxes.kind[b] = v.kind[i];
      boxes.owner[b] = -1 - i;
      this.indexBox(b);
    }
  }

  /** Put piece `p`, whose type and pose are known, in place. */
  add(s: Pieces, p: number): void {
    const { table: t, boxes } = this;
    const type = s.type[p];
    const n = t.boxStart[type + 1] - t.boxStart[type];
    s.firstBox[p] = boxes.count;
    for (let b = 0; b < n; b++) boxes.push();
    placeBoxes(t, boxes, s.firstBox[p], type, s.P, p * 3, s.rows, p * 9);
    for (let b = 0; b < n; b++) {
      boxes.owner[s.firstBox[p] + b] = p;
      this.indexBox(s.firstBox[p] + b);
    }
  }

  remove(s: Pieces, p: number): void {
    const t = this.table;
    const n = t.boxStart[s.type[p] + 1] - t.boxStart[s.type[p]];
    for (let b = 0; b < n; b++) this.index.remove(s.firstBox[p] + b);
  }

  addLinks(s: Pieces, links: Links): void {
    for (let l = 0; l < links.count; l++) this.chains.add(s, links, l);
  }

  private indexBox(b: number): void {
    const { centre, half, axes } = this.boxes;
    const ex = extent(axes, half, b, 0);
    const ey = extent(axes, half, b, 1);
    const ez = extent(axes, half, b, 2);
    const id = this.index.add(centre[b * 3] - ex, centre[b * 3 + 1] - ey, centre[b * 3 + 2] - ez, centre[b * 3] + ex, centre[b * 3 + 1] + ey, centre[b * 3 + 2] + ez);
    if (id !== b) throw new Error(`rig: index box ${id} is box ${b}`);
  }
}
