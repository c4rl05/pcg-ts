/**
 * Poses, as rotation matrices in rows: row k is where the piece's own axis k
 * lands in the world, so world = p + x * row0 + y * row1 + z * row2.
 *
 * Everything here is `+ - * /` and `sqrt`, which IEEE fixes to the last bit
 * on every engine. `Math.sin` and its relatives are not fixed, and one
 * accepted piece that another engine refuses changes everything grown after
 * it, so angles go through {@link sinCosDeg}.
 */
import { quatFromBasis } from "../nodes/util.js";

/** How near 0 or +-1 every entry of a matrix must be to be read as a quarter turn. */
const SNAP = 1e-6;

/** Sine and cosine of an angle in degrees: exact at quarter turns, and the same bits on every engine. */
export function sinCosDeg(deg: number): { sin: number; cos: number } {
  let a = deg % 360;
  if (a < 0) a += 360;
  const quarter = Math.floor((a + 45) / 90);
  // Within 45 degrees of a quarter turn, where both series settle well
  // inside their terms.
  const x = ((a - quarter * 90) * Math.PI) / 180;
  const x2 = x * x;
  let s = 0;
  let c = 0;
  for (let k = 10; k >= 1; k--) {
    s = (-x2 / (2 * k * (2 * k + 1))) * (1 + s);
    c = (-x2 / ((2 * k - 1) * (2 * k))) * (1 + c);
  }
  const sin = x * (1 + s);
  const cos = 1 + c;
  // `+ 0` turns a -0 into 0.
  switch (quarter % 4) {
    case 0:
      return { sin: sin + 0, cos };
    case 1:
      return { sin: cos, cos: 0 - sin };
    case 2:
      return { sin: 0 - sin, cos: 0 - cos };
    default:
      return { sin: 0 - cos, cos: sin + 0 };
  }
}

/** If the 9 numbers at `o` are a quarter-turn rotation but for rounding, make them exactly that. */
export function snapMatrix(m: Float64Array, o: number): boolean {
  for (let k = 0; k < 9; k++) {
    const a = Math.abs(m[o + k]);
    if (a > SNAP && Math.abs(a - 1) > SNAP) return false;
  }
  for (let k = 0; k < 9; k++) {
    const v = m[o + k];
    m[o + k] = v > 0.5 ? 1 : v < -0.5 ? -1 : 0;
  }
  return true;
}

/** Rows of the rotation of a quaternion, normalized first and snapped. False when it has no direction or is not finite. */
export function matrixFromQuat(out: Float64Array, o: number, qx: number, qy: number, qz: number, qw: number): boolean {
  const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
  if (!(len > 0) || len === Infinity) return false;
  const x = qx / len;
  const y = qy / len;
  const z = qz / len;
  const w = qw / len;
  out[o] = 1 - 2 * (y * y + z * z);
  out[o + 1] = 2 * (x * y + w * z);
  out[o + 2] = 2 * (x * z - w * y);
  out[o + 3] = 2 * (x * y - w * z);
  out[o + 4] = 1 - 2 * (x * x + z * z);
  out[o + 5] = 2 * (y * z + w * x);
  out[o + 6] = 2 * (x * z + w * y);
  out[o + 7] = 2 * (y * z - w * x);
  out[o + 8] = 1 - 2 * (x * x + y * y);
  snapMatrix(out, o);
  return true;
}

const Q: number[] = [0, 0, 0, 1];

/**
 * Round a rotation to what a rig STORES, an f32 quaternion, writing it to
 * `quat` and reading the matrix back from it. The solver tests that matrix,
 * never the unrounded one, so the pose a pass tested is the pose the next
 * pass rebuilds from the rig, bit for bit.
 */
export function storeRotation(m: Float64Array, o: number, quat: Float32Array, qo: number): void {
  snapMatrix(m, o);
  quatFromBasis(Q, m[o], m[o + 1], m[o + 2], m[o + 3], m[o + 4], m[o + 5], m[o + 6], m[o + 7], m[o + 8]);
  quat[qo] = Q[0];
  quat[qo + 1] = Q[1];
  quat[qo + 2] = Q[2];
  quat[qo + 3] = Q[3];
  matrixFromQuat(m, o, quat[qo], quat[qo + 1], quat[qo + 2], quat[qo + 3]);
}

/** Rows of `a` then `b`: the pose of something posed `a` inside a frame posed `b`. */
export function mulRows(out: Float64Array, o: number, a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number): void {
  for (let r = 0; r < 3; r++) {
    const x = a[ao + r * 3];
    const y = a[ao + r * 3 + 1];
    const z = a[ao + r * 3 + 2];
    out[o + r * 3] = x * b[bo] + y * b[bo + 3] + z * b[bo + 6];
    out[o + r * 3 + 1] = x * b[bo + 1] + y * b[bo + 4] + z * b[bo + 7];
    out[o + r * 3 + 2] = x * b[bo + 2] + y * b[bo + 5] + z * b[bo + 8];
  }
}
