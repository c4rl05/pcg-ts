/**
 * THE BLOCK: the box a rig is solved in when it is one of endlessly many.
 * Neighbours are solved without each other, so what keeps them apart is that
 * neither leaves its own box: no solid, no clearance, no cable, and nothing
 * anywhere a joint can take it. Only the pieces `rigPorts` puts at a border
 * may cross it, and both sides know those.
 */
import { f32Ulp } from "../nodes/latticeSnap.js";
import { type Boxes, extent } from "./boxes.js";
import type { KitTable } from "./kitTable.js";

export interface Box3 {
  readonly lo: ArrayLike<number>;
  readonly hi: ArrayLike<number>;
}

/** How far past a border still counts as on it: what f32 storage can hide of the border and of a piece that ends there. */
export const borderSlack = (lo: number, hi: number): number => 2 * f32Ulp(Math.max(Math.abs(lo), Math.abs(hi), hi - lo));

/** Whether an extent goes past a border. */
export function leaves(block: Box3, a: number, least: number, most: number): boolean {
  const slack = borderSlack(block.lo[a], block.hi[a]);
  return least < block.lo[a] - slack || most > block.hi[a] + slack;
}

/**
 * Whether a piece goes past any border as it stands, its boxes in `boxes` from
 * 0. One that fills no room is where its sockets are, so that what joins them
 * cannot walk out of the block on it.
 */
export function pieceReachesOut(block: Box3, t: KitTable, type: number, boxes: Boxes, P: ArrayLike<number>, p: number, R: ArrayLike<number>, r: number): boolean {
  const n = t.boxStart[type + 1] - t.boxStart[type];
  for (let b = 0; b < n; b++) if (reachesOut(block, boxes, b)) return true;
  if (n > 0) return false;
  const [from, to] = [t.socketStart[type], t.socketStart[type + 1]];
  for (let a = 0; a < 3; a++) {
    if (leaves(block, a, P[p + a], P[p + a])) return true;
    for (let j = from * 3; j < to * 3; j += 3) {
      const at = P[p + a] + t.socketAt[j] * R[r + a] + t.socketAt[j + 1] * R[r + 3 + a] + t.socketAt[j + 2] * R[r + 6 + a];
      if (leaves(block, a, at, at)) return true;
    }
  }
  return false;
}

/** Whether box `i` goes past any border. */
export function reachesOut(block: Box3, boxes: Boxes, i: number): boolean {
  for (let a = 0; a < 3; a++) {
    const h = extent(boxes.axes, boxes.half, i, a);
    if (leaves(block, a, boxes.centre[i * 3 + a] - h, boxes.centre[i * 3 + a] + h)) return true;
  }
  return false;
}
