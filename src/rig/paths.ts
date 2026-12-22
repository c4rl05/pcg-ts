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

  private near(boxes: OrientedBoxes, i: number): void {
    const { centre, half, axes } = boxes;
    const e = [0, 1, 2].map((k) => {
      const h = Math.abs(axes[i * 9 + k]) * half[i * 3] + Math.abs(axes[i * 9 + 3 + k]) * half[i * 3 + 1] + Math.abs(axes[i * 9 + 6 + k]) * half[i * 3 + 2];
      return Math.max(0, h) + this.reach;
    });
    const [x, y, z] = [centre[i * 3], centre[i * 3 + 1], centre[i * 3 + 2]];
    this.index.query(x - e[0], y - e[1], z - e[2], x + e[0], y + e[1], z + e[2], this.hits);
  }

  /** Whether box `i` comes nearer than `radius` to any segment. */
  nearer(boxes: OrientedBoxes, i: number, radius: number): boolean {
    this.near(boxes, i);
    const r2 = radius * radius;
    for (const s of this.hits) if (segmentBoxDistance2(this.a, this.b, s * 3, boxes, i) < r2) return true;
    return false;
  }

  /**
   * Whether box `i` enters a section `halfW` to each side and `halfH` above
   * and below, carried upright along any segment and past both its ends by
   * `halfW`, so a bend leaves no gap.
   */
  insideSection(boxes: OrientedBoxes, i: number, halfW: number, halfH: number): boolean {
    this.near(boxes, i);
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

const T = new Float64Array(8);

/**
 * Squared distance from a segment to a solid box. In the box's frame the
 * distance to the box is a sum of one term per axis, each quadratic in the
 * position along the segment between the points where the segment crosses
 * that axis' two faces. So the least value is at an end, at a crossing, or at
 * the bottom of one of the parabolas between them, and all are tried.
 */
export function segmentBoxDistance2(a: Float64Array, b: Float64Array, o: number, boxes: OrientedBoxes, i: number): number {
  const { centre, axes, half } = boxes;
  const p = [0, 0, 0];
  const d = [0, 0, 0];
  let n = 0;
  T[n++] = 0;
  T[n++] = 1;
  for (let k = 0; k < 3; k++) {
    for (let c = 0; c < 3; c++) {
      const axis = axes[i * 9 + k * 3 + c];
      p[k] += (a[o + c] - centre[i * 3 + c]) * axis;
      d[k] += (b[o + c] - a[o + c]) * axis;
    }
    if (d[k] === 0) continue;
    for (const side of [-1, 1]) {
      const t = (side * half[i * 3 + k] - p[k]) / d[k];
      if (t > 0 && t < 1) T[n++] = t;
    }
  }
  const ts = T.subarray(0, n).sort();
  let best = Infinity;
  const at = (t: number): number => {
    let sum = 0;
    for (let k = 0; k < 3; k++) {
      const over = Math.abs(p[k] + d[k] * t) - half[i * 3 + k];
      if (over > 0) sum += over * over;
    }
    return sum;
  };
  for (let m = 0; m < n; m++) {
    best = Math.min(best, at(ts[m]));
    if (m + 1 === n) break;
    // Between two crossings each axis is either inside or a fixed side out.
    const mid = (ts[m] + ts[m + 1]) / 2;
    let slope = 0;
    let curve = 0;
    for (let k = 0; k < 3; k++) {
      const v = p[k] + d[k] * mid;
      if (Math.abs(v) <= half[i * 3 + k]) continue;
      const over = v > 0 ? p[k] - half[i * 3 + k] : p[k] + half[i * 3 + k];
      slope += over * d[k];
      curve += d[k] * d[k];
    }
    if (curve === 0) continue;
    const t = -slope / curve;
    if (t > ts[m] && t < ts[m + 1]) best = Math.min(best, at(t));
  }
  return best;
}
