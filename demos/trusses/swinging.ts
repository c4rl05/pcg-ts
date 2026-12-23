/**
 * What moves in one block: `RigMotion` turns joint values into a matrix a
 * body, and this gives the values.
 *
 * A block numbers its bodies from 0, so a time taken from a joint's number
 * would have every block swing alike. Each joint's is a function of WHERE it
 * hangs instead, which knows nothing of borders.
 */
import type { Geometry } from "pcg-ts";
import { RigMotion } from "pcg-ts/rig";

/** Metres from the camera over which the swing dies away. Past the second nothing is posed, and nothing is seen to stop. */
const FADE = [44, 60] as const;
/** Metres from the camera within which joints move. */
export const SWING_RANGE = FADE[1];

/** The parts of `RigMotion.set` that differ between the pin a pole swings on and the foot a bar turns on: radians a second, and how much that varies from place to place. */
const PIN = { rate: 1.9, vary: 0.35 } as const;
const TURN = { rate: 0.62, vary: 0.2 } as const;

export class Swinging {
  readonly motion: RigMotion;
  /** Joints, which is every body but the one that never moves. */
  readonly joints: number;
  /** Where each body's pivot rests, three a body. */
  private readonly at: Float64Array;
  private moved = false;

  constructor(bodies: Geometry, rig: Geometry) {
    this.motion = new RigMotion(bodies, rig);
    this.joints = this.motion.count - 1;
    this.at = Float64Array.from(bodies.attrs.point.require("P").data.subarray(0, this.motion.count * 3) as Float32Array);
  }

  /**
   * Set every joint for a time, `strength` (0 to 1) of the way to its limits.
   * Returns how many are moving, or -1 when there was nothing to change.
   */
  pose(seconds: number, strength: number, eye: { readonly x: number; readonly y: number; readonly z: number }): number {
    if (strength === 0 && !this.moved) return -1;
    const { motion, at } = this;
    let moving = 0;
    for (let i = 1; i < motion.count; i++) {
      const x = at[i * 3]!;
      const y = at[i * 3 + 1]!;
      const z = at[i * 3 + 2]!;
      const far = Math.min(1, Math.max(0, (Math.hypot(x - eye.x, y - eye.y, z - eye.z) - FADE[0]) / (FADE[1] - FADE[0])));
      const near = strength * (1 - far * far * (3 - 2 * far));
      if (near > 0) moving++;
      const { rate, vary } = motion.tag[i] === "pin" ? PIN : TURN;
      const own = rate + vary * Math.sin(x * 1.31 + y * 2.17 + z * 1.73);
      // Air moving through: a slow swell that travels, and the swing within it.
      const swell = 0.6 + 0.4 * Math.sin(seconds * 0.31 - x * 0.05 - z * 0.08);
      motion.set(i, motion.max[i]! * near * swell * Math.sin(seconds * own + x * 0.9 + y * 0.7 + z * 1.1));
    }
    motion.update();
    this.moved = moving > 0;
    return moving;
  }
}
