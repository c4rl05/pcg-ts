/**
 * Where the camera may go, asked of the density field.
 *
 * The density is a function, so "is there rock here" has an answer in cubes
 * that have not cooked, and no mesh is consulted. Renderer-free, so a Node
 * script can fly every named view under every seed.
 */
import { SEA } from "./field.js";

/** A position that is moved in place; the camera's own is one. */
export interface Point {
  x: number;
  y: number;
  z: number;
}

/** The density at each of at most seven points, in order. */
export type Probe = (points: readonly (readonly [number, number, number])[]) => ArrayLike<number>;

/** The camera keeps this much air round it, in the field's metres. */
const CLEAR = -2.2;
/**
 * ...and this many REAL metres. The density is not a distance where the
 * land is steep — across a terrace riser it climbs several units a metre —
 * so "density under -2.2" can be forty centimetres from a cliff, which is
 * inside the contour's own lattice error and so inside the mesh. Air is
 * therefore also required at six points this far out.
 */
const REACH = 3.5;
/** The lowest the camera goes: over the water, never in it. */
export const FLOOR_Y = SEA + 4;
/** And the highest: above this the far ring's own edge comes into view. */
export const CEIL_Y = 235;

const limitY = (y: number): number => Math.min(CEIL_Y, Math.max(FLOOR_Y, y));

export interface Collision {
  /** Move `at` by a vector, as far as the rock lets it. */
  moveBy(at: Point, dx: number, dy: number, dz: number): void;
  /** Put `at` under open sky if it is in rock; leave it alone if it is not. */
  surface(at: Point): void;
}

export function createCollision(probe: Probe): Collision {
  /** The seven densities a position is judged by: itself, then ±x, ±y, ±z. */
  const around = (x: number, y: number, z: number): ArrayLike<number> =>
    probe([
      [x, y, z],
      [x + REACH, y, z],
      [x - REACH, y, z],
      [x, y + REACH, z],
      [x, y - REACH, z],
      [x, y, z + REACH],
      [x, y, z - REACH],
    ]);
  /** How far into the rock those densities say a position is; under 0 is clear. */
  const depth = (v: ArrayLike<number>): number => {
    let d = (v[0] as number) - CLEAR;
    for (let i = 1; i <= 6; i++) d = Math.max(d, (v[i] as number) + 0.2);
    return d;
  };
  const clearAt = (x: number, y: number, z: number): boolean => depth(around(x, y, z)) < 0;

  return {
    /**
     * COLLISION, AS A RULE ABOUT POSITIONS RATHER THAN A CORRECTION AFTERWARDS.
     * The camera moves in steps of a metre at most, and a step is taken only
     * if the field at its far end is clear. A step that is not clear is
     * retried with its into-the-rock component removed — the camera slides
     * along the wall — and if that is not clear either it is not taken. So a
     * camera in the open never enters rock.
     *
     * A camera that is in rock ANYWAY — the land was rebuilt round it — is
     * never held there: any step that leads towards air is taken, and one
     * that does not raises it instead, which always ends in the sky.
     */
    moveBy(at, dx, dy, dz) {
      const len = Math.hypot(dx, dy, dz);
      if (len < 1e-6) return;
      const steps = Math.ceil(len);
      const sx = dx / steps;
      const sy = dy / steps;
      const sz = dz / steps;
      for (let i = 0; i < steps; i++) {
        const { x, y, z } = at;
        const nx = x + sx;
        const ny = limitY(y + sy);
        const nz = z + sz;
        const v = around(nx, ny, nz);
        const here = depth(v) < 0 ? -1 : depth(around(x, y, z));
        if (depth(v) < Math.max(0, here)) {
          at.x = nx;
          at.y = ny;
          at.z = nz;
          continue;
        }
        if (here >= 0) {
          at.y = limitY(y + 1);
          continue;
        }
        // Blocked: take the wall's normal from the field and slide along it.
        let gx = (v[1] as number) - (v[2] as number);
        let gy = (v[3] as number) - (v[4] as number);
        let gz = (v[5] as number) - (v[6] as number);
        const g = Math.hypot(gx, gy, gz);
        if (g < 1e-6) return;
        gx /= g;
        gy /= g;
        gz /= g;
        const into = sx * gx + sy * gy + sz * gz;
        // Slide, and lean a little off the wall so the next step starts clear.
        const tx = x + sx - gx * (into + 0.25);
        const ty = limitY(y + sy - gy * (into + 0.25));
        const tz = z + sz - gz * (into + 0.25);
        // How much of the step survives the slide. Head-on, almost none does,
        // and a slide that only leans back off the wall is a camera shivering
        // in place — so head-on the camera goes UP the wall instead.
        const along = Math.hypot(sx - gx * into, sy - gy * into, sz - gz * into);
        const headOn = along < 0.45 * Math.hypot(sx, sy, sz);
        const canClimb = y + 1 <= CEIL_Y && clearAt(x, y + 1, z);
        if (headOn && canClimb) {
          at.y = y + 1;
        } else if (clearAt(tx, ty, tz)) {
          at.x = tx;
          at.y = ty;
          at.z = tz;
        } else if (canClimb) {
          at.y = y + 1;
        } else {
          return;
        }
      }
    },
    surface(at) {
      at.y = limitY(at.y);
      if (clearAt(at.x, at.y, at.z)) return;
      // Down from the sky to the first rock, so a sealed cave under the
      // summit is not mistaken for open air.
      let y = CEIL_Y;
      while (y - 2 > at.y && clearAt(at.x, y - 2, at.z)) y -= 2;
      at.y = y;
    },
  };
}
