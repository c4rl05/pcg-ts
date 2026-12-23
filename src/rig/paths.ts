/**
 * The paths a rule keeps clear of: a camera's flight, a walkway. Read once
 * from the polylines on the `avoid` pin and asked two ways, as a tube of a
 * radius (exact) and as a box section carried along each segment.
 */
import type { Geometry } from "../data/index.js";
import { OVERLAP, type OrientedBoxes, boxesMeet } from "../nodes/boxTable.js";
import { requireVec3Position } from "./columns.js";
import { BoxIndex } from "./boxIndex.js";

export class AvoidPaths {
  private readonly index = new BoxIndex();
  private readonly a: Float64Array;
  private readonly b: Float64Array;
  private readonly hits: number[] = [];
  private readonly reach: number;
  private readonly section: OrientedBoxes = {
    centre: new Float64Array(3),
    axes: new Float64Array(9),
    half: new Float64Array(3),
    aligned: new Uint8Array(1),
  };

  private readonly rod: OrientedBoxes = {
    centre: new Float64Array(3),
    axes: new Float64Array(9),
    half: new Float64Array(3),
    aligned: new Uint8Array(1),
  };

  /** `reach` is the widest any rule looks from a path. */
  constructor(node: string, geo: Geometry, reach: number) {
    const P = requireVec3Position(node, "avoid", geo);
    this.reach = reach * (1 + 1e-9);
    const a: number[] = [];
    const b: number[] = [];
    for (let p = 0; p < geo.primitiveCount; p++) {
      const start = geo.primVertexStart[p];
      for (let v = 0; v + 1 < geo.primVertexCount[p]; v++) {
        const i = geo.vertexToPoint[start + v] * 3;
        const j = geo.vertexToPoint[start + v + 1] * 3;
        const n = a.length;
        for (let k = 0; k < 3; k++) {
          a.push(P[i + k]);
          b.push(P[j + k]);
        }
        this.index.add(
          Math.min(a[n], b[n]), Math.min(a[n + 1], b[n + 1]), Math.min(a[n + 2], b[n + 2]),
          Math.max(a[n], b[n]), Math.max(a[n + 1], b[n + 1]), Math.max(a[n + 2], b[n + 2]),
        );
      }
    }
    this.a = Float64Array.from(a);
    this.b = Float64Array.from(b);
  }

  get segments(): number {
    return this.a.length / 3;
  }

  /** Whether a segment thickened by `r`, given as two points of an array, comes nearer than `radius`, or enters the section. */
  meetsSegment(points: Float64Array, o: number, r: number, round: boolean, radius: number, halfW: number, halfH: number): boolean {
    const { rod } = this;
    // As a line for the round test, whose radius then takes the thickness up exactly; as a box for the section.
    rodBox(points, o, round ? 0 : r, rod, 0);
    return round ? this.nearer(rod, 0, radius, r) : this.insideSection(rod, 0, halfW, halfH);
  }

  /** The segments that may come within `reach`, and `r` more, of box `i`. */
  private near(boxes: OrientedBoxes, i: number, r: number): void {
    const { centre, half, axes } = boxes;
    const e = [0, 1, 2].map((k) => {
      const h = Math.abs(axes[i * 9 + k]) * half[i * 3] + Math.abs(axes[i * 9 + 3 + k]) * half[i * 3 + 1] + Math.abs(axes[i * 9 + 6 + k]) * half[i * 3 + 2];
      return Math.max(0, h) + this.reach + r;
    });
    const [x, y, z] = [centre[i * 3], centre[i * 3 + 1], centre[i * 3 + 2]];
    this.index.query(x - e[0], y - e[1], z - e[2], x + e[0], y + e[1], z + e[2], this.hits);
  }

  /** Whether box `i`, or anything within `r` of it, comes nearer than `radius` to any segment. */
  nearer(boxes: OrientedBoxes, i: number, radius: number, r = 0): boolean {
    this.near(boxes, i, r);
    const r2 = (radius + r) * (radius + r);
    for (const s of this.hits) if (segmentBoxDistance2(this.a, this.b, s * 3, boxes, i) < r2) return true;
    return false;
  }

  /**
   * Whether box `i` enters a section `halfW` to each side and `halfH` above
   * and below, carried upright along any segment and past both its ends by
   * `halfW`, so a bend leaves no gap.
   */
  insideSection(boxes: OrientedBoxes, i: number, halfW: number, halfH: number): boolean {
    this.near(boxes, i, 0);
    const { centre, axes, half } = this.section;
    for (const s of this.hits) {
      const o = s * 3;
      let dx = this.b[o] - this.a[o];
      let dy = this.b[o + 1] - this.a[o + 1];
      let dz = this.b[o + 2] - this.a[o + 2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len > 0) {
        dx /= len;
        dy /= len;
        dz /= len;
      } else dz = 1;
      // Side = up x along, or world +X for a path going straight up.
      let sx = dz;
      let sz = -dx;
      const flat = Math.sqrt(sx * sx + sz * sz);
      if (flat > 1e-6) {
        sx /= flat;
        sz /= flat;
      } else {
        sx = 1;
        sz = 0;
      }
      axes.set([sx, 0, sz, dy * sz, dz * sx - dx * sz, -dy * sx, dx, dy, dz]);
      half.set([halfW, halfH, len / 2 + halfW]);
      for (let k = 0; k < 3; k++) centre[k] = (this.a[o + k] + this.b[o + k]) / 2;
      if (boxesMeet(OVERLAP, boxes, boxes.half, i, this.section, 0)) return true;
    }
    return false;
  }
}

/** Write the box round a segment thickened by `r`, given as two points of an array, as row `i` of `out`: its long axis is +Z. */
export function rodBox(points: ArrayLike<number>, o: number, r: number, out: OrientedBoxes, i: number): void {
  let dx = points[o + 3] - points[o];
  let dy = points[o + 4] - points[o + 1];
  let dz = points[o + 5] - points[o + 2];
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len > 0) {
    dx /= len;
    dy /= len;
    dz /= len;
  } else dz = 1;
  let sx = dz;
  let sz = -dx;
  const flat = Math.sqrt(sx * sx + sz * sz);
  if (flat > 1e-6) {
    sx /= flat;
    sz /= flat;
  } else {
    sx = 1;
    sz = 0;
  }
  out.axes.set([sx, 0, sz, dy * sz, dz * sx - dx * sz, -dy * sx, dx, dy, dz], i * 9);
  out.half.set([r, r, len / 2 + r], i * 3);
  for (let k = 0; k < 3; k++) out.centre[i * 3 + k] = (points[o + k] + points[o + 3 + k]) / 2;
  out.aligned[i] = 0;
}

const T = new Float64Array(8);
const AT = new Float64Array(3);
const DIR = new Float64Array(3);

/** Squared distance from the box to the segment's point at `t`, in the frame AT and DIR are in. */
function over2(half: Float64Array, h: number, t: number): number {
  let sum = 0;
  for (let k = 0; k < 3; k++) {
    const over = Math.abs(AT[k] + DIR[k] * t) - half[h + k];
    if (over > 0) sum += over * over;
  }
  return sum;
}

/**
 * Squared distance from a segment to a solid box. In the box's frame the
 * distance to the box is a sum of one term per axis, each quadratic in the
 * position along the segment between the points where the segment crosses
 * that axis' two faces. So the least value is at an end, at a crossing, or at
 * the bottom of one of the parabolas between them, and all are tried.
 */
export function segmentBoxDistance2(a: Float64Array, b: Float64Array, o: number, boxes: OrientedBoxes, i: number): number {
  const { centre, axes, half } = boxes;
  const h = i * 3;
  let n = 2;
  T[0] = 0;
  T[1] = 1;
  for (let k = 0; k < 3; k++) {
    let at = 0;
    let dir = 0;
    for (let c = 0; c < 3; c++) {
      const axis = axes[i * 9 + k * 3 + c];
      at += (a[o + c] - centre[h + c]) * axis;
      dir += (b[o + c] - a[o + c]) * axis;
    }
    AT[k] = at;
    DIR[k] = dir;
    if (dir === 0) continue;
    for (let side = -1; side <= 1; side += 2) {
      const t = (side * half[h + k] - at) / dir;
      if (!(t > 0 && t < 1)) continue;
      // Kept in order as they come: there are eight at most.
      let m = n++;
      for (; T[m - 1] > t; m--) T[m] = T[m - 1];
      T[m] = t;
    }
  }
  let best = Infinity;
  for (let m = 0; m < n; m++) {
    best = Math.min(best, over2(half, h, T[m]));
    if (best === 0 || m + 1 === n) break;
    // Between two crossings each axis is either inside or a fixed side out.
    const mid = (T[m] + T[m + 1]) / 2;
    let slope = 0;
    let curve = 0;
    for (let k = 0; k < 3; k++) {
      const v = AT[k] + DIR[k] * mid;
      if (Math.abs(v) <= half[h + k]) continue;
      slope += (v > 0 ? AT[k] - half[h + k] : AT[k] + half[h + k]) * DIR[k];
      curve += DIR[k] * DIR[k];
    }
    if (curve === 0) continue;
    const t = -slope / curve;
    if (t > T[m] && t < T[m + 1]) best = Math.min(best, over2(half, h, t));
  }
  return best;
}
