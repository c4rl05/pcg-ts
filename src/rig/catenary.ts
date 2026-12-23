/**
 * The curve a cable hangs in, from its two ends and its length.
 *
 * Everything is `+ - * /` and `sqrt`: the solver refuses cables by this
 * curve, and `Math.sinh` may differ between engines in its last bits. World
 * up is +Y. A cable no longer than the distance between its ends is straight.
 */

/** Longer than this many times its sideways span (the vertical taken out), a cable is two straight drops. */
export const STEEPEST = 1e6;
/**
 * Slack under this fraction is none. A length kept as f32 is out by up to 6e-8
 * of itself and so are the ends, and a brace must not sag by the rounding: over
 * 10 m that alone would be 1.5 mm.
 */
export const STRAIGHT = 2.5e-7;

/** Hyperbolic sine and cosine, the same bits on every engine. For |x| up to 700. */
export function sinhCosh(x: number): { sinh: number; cosh: number } {
  if (Math.abs(x) <= 1) {
    const x2 = x * x;
    let s = 0;
    let c = 0;
    for (let k = 10; k >= 1; k--) {
      s = (x2 / (2 * k * (2 * k + 1))) * (1 + s);
      c = (x2 / ((2 * k - 1) * (2 * k))) * (1 + c);
    }
    return { sinh: x * (1 + s), cosh: 1 + c };
  }
  let halvings = 0;
  let y = Math.abs(x);
  while (y > 0.5) {
    y /= 2;
    halvings++;
  }
  let e = 0;
  for (let k = 14; k >= 1; k--) e = (y / k) * (1 + e);
  e += 1;
  for (let k = 0; k < halvings; k++) e *= e;
  const sinh = (e - 1 / e) / 2;
  return { sinh: x < 0 ? -sinh : sinh, cosh: (e + 1 / e) / 2 };
}

/** The u above 0 with sinh(u) / u = ratio, for a ratio above 1. */
function solve(ratio: number): number {
  // sinh(u) - ratio * u curves upwards, so Newton's method from above the
  // root only ever steps down towards it.
  let u = 1;
  while (sinhCosh(u).sinh < ratio * u) u *= 2;
  // Near 1 the root goes as sqrt(6 (ratio - 1)), and never passes it.
  u = Math.min(u, Math.sqrt(6 * (ratio - 1)) * (1 + 1e-9));
  for (let i = 0; i < 80; i++) {
    const { sinh, cosh } = sinhCosh(u);
    const next = u - (sinh - ratio * u) / (cosh - ratio);
    if (!(next < u) || next <= 0) break;
    u = next;
  }
  return u;
}

const LINE = 0;
const CURVE = 1;
const DROP = 2;

/** One cable's curve. Set it, then ask for points; nothing is allocated between cables. */
export class Catenary {
  private shape: 0 | 1 | 2 = LINE;
  private readonly from = [0, 0, 0];
  private readonly to = [0, 0, 0];
  private span = 0;
  private u = 0;
  /** sinh and cosh of the curve's parameter at mid span. */
  private midSinh = 0;
  private midCosh = 1;
  private bottom = 0;

  set(ax: number, ay: number, az: number, bx: number, by: number, bz: number, length: number): void {
    const { from, to } = this;
    from[0] = ax;
    from[1] = ay;
    from[2] = az;
    to[0] = bx;
    to[1] = by;
    to[2] = bz;
    const h = Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
    const v = by - ay;
    this.span = h;
    const level2 = length * length - v * v;
    if (!(length > Math.sqrt(h * h + v * v) * (1 + STRAIGHT))) {
      this.shape = LINE;
      return;
    }
    const level = Math.sqrt(level2);
    if (!(level < h * STEEPEST)) {
      this.shape = DROP;
      this.bottom = (ay + by - (length - h)) / 2;
      return;
    }
    this.shape = CURVE;
    this.u = solve(level / h);
    this.midSinh = v / level;
    this.midCosh = length / level;
  }

  /** The point a fraction `f` (0 to 1) of the way across, evenly spaced over the ground. */
  at(f: number, out: { [i: number]: number }, o: number): void {
    const { from, to } = this;
    // The ends are the ends, to the bit.
    if (f <= 0 || f >= 1) {
      const end = f <= 0 ? from : to;
      for (let k = 0; k < 3; k++) out[o + k] = end[k];
      return;
    }
    if (this.shape === DROP) {
      // Down, across the bottom, and up: a third of the way each.
      const part = f * 3;
      const x = part <= 1 ? 0 : part >= 2 ? 1 : part - 1;
      out[o] = from[0] + (to[0] - from[0]) * x;
      out[o + 2] = from[2] + (to[2] - from[2]) * x;
      out[o + 1] = part < 1 ? from[1] + (this.bottom - from[1]) * part : part > 2 ? this.bottom + (to[1] - this.bottom) * (part - 2) : this.bottom;
      return;
    }
    out[o] = from[0] + (to[0] - from[0]) * f;
    out[o + 2] = from[2] + (to[2] - from[2]) * f;
    if (this.shape === LINE) {
      out[o + 1] = from[1] + (to[1] - from[1]) * f;
      return;
    }
    // y(f) - y(0) = 2a sinh(u f) (cosh(mid) sinh(u (f - 1)) + sinh(mid) cosh(u (f - 1))),
    // with a = span / 2u: products, so a nearly straight cable loses nothing
    // to subtracting two large numbers.
    const near = sinhCosh(this.u * f).sinh;
    const far = sinhCosh(this.u * (f - 1));
    out[o + 1] = from[1] + (this.span / this.u) * near * (this.midCosh * far.sinh + this.midSinh * far.cosh);
  }

  /** How many chords keep within about `tolerance` of the curve, at most `most`. */
  chords(tolerance: number, most: number): number {
    if (this.shape === LINE) return 1;
    if (this.shape === DROP) return 3;
    const { u, span } = this;
    return Math.min(most, Math.max(2, Math.ceil(2 * u), Math.ceil(Math.sqrt((span * u) / (4 * tolerance)))));
  }

  /** The farthest the curve strays from `n` even chords. */
  stray(n: number): number {
    if (this.shape !== CURVE) return 0;
    const { u, span } = this;
    // A chord over a step d of a catenary of scale a is off by d^2 / 8a
    // whatever its slope; the last factor covers how the slope changes
    // within the step.
    return ((span * u) / (4 * n * n)) * (1 + (2 * u) / n);
  }
}

const ONE = new Catenary();

/**
 * Points along a link at rest: `points` of them, x, y, z each, from one end
 * to the other, evenly spaced over the ground. A host whose ends move calls
 * this each frame with the link's own `restLength`, and draws what the solver
 * tested. Straight when `restLength` is no more than the distance.
 */
export function linkCurve(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  restLength: number,
  points: number,
  out: Float32Array = new Float32Array(points * 3),
): Float32Array {
  if (!Number.isInteger(points) || points < 2) throw new Error(`linkCurve: points must be a whole number of 2 or more, got ${points}`);
  if (out.length < points * 3) throw new Error(`linkCurve: out holds ${out.length} numbers, and ${points} points need ${points * 3}`);
  for (const v of [a[0], a[1], a[2], b[0], b[1], b[2], restLength]) {
    if (!Number.isFinite(v)) throw new Error("linkCurve: the ends and restLength must be finite numbers");
  }
  ONE.set(a[0], a[1], a[2], b[0], b[1], b[2], restLength);
  for (let i = 0; i < points; i++) ONE.at(i / (points - 1), out, i * 3);
  return out;
}
