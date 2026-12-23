/**
 * RESERVING: boxes that later passes keep out of. Set out by hand, as points
 * with bounds, or fixed to pieces that stand, in each piece's own space.
 */
import type { Geometry } from "../data/index.js";
import type { Box3 } from "./block.js";
import { type FrameIds, buildBoxes } from "../nodes/boxTable.js";
import { type NewVolume, type ReadRig, checkBoxPlace, requireVec3Position } from "./columns.js";
import { FARTHEST, type KitBox, checkBox } from "./kit.js";
import { mulRows, storeRotation } from "./pose.js";
import type { Intrusion } from "./ports.js";
import { Reader, type RigSelector } from "./rules.js";

/** Room to keep free beside every piece it picks. */
export type RigReserveRule = {
  /** Which pieces: `piece`, `pieceTag` and `pass`, each a name or a list meaning any of them. */
  readonly from?: Pick<RigSelector, "piece" | "pieceTag" | "pass">;
  /** In the piece's own space, as a kit writes its solids. */
  readonly box: KitBox;
  /** Default: the node's `tag`. */
  readonly tag?: string;
};

const ONE = [1, 1, 1];

/** The volumes `rigPorts` adds: the block itself, and what the pieces across its borders put in it. Nothing may claim those. */
export function portVolumes(block: Box3, intrusions: readonly Intrusion[], tag: string): NewVolume[] {
  const mid = [0, 1, 2].map((a) => Math.fround((block.lo[a] + block.hi[a]) / 2));
  return [
    { P: mid, rot: [0, 0, 0, 1], scale: ONE, lo: mid.map((c, a) => block.lo[a] - c), hi: mid.map((c, a) => block.hi[a] - c), tag, body: [0, 0], kind: "block" },
    ...intrusions.map(({ P, rot, half }): NewVolume => ({ P, rot, scale: ONE, lo: half.map((h) => -h), hi: half, tag, body: [0, 0], kind: "sweep" })),
  ];
}

/** The boxes on the `in` pin, taken as every node reads a point's bounds. */
export function reservePoints(node: string, geo: Geometry, tag: string): NewVolume[] {
  const n = geo.pointCount;
  if (n === 0) return [];
  requireVec3Position(node, "in", geo);
  // Read as the passes will read them, so a point they would refuse is refused here, where it was made.
  const { centre, half } = buildBoxes(node, geo, "in", new Map() as FrameIds);
  const pts = geo.attrs.point;
  const read = (name: string): ArrayLike<number> | undefined => pts.get(name)?.data;
  const [P, rot, scale, lo, hi] = ["P", "rot", "scale", "boundsMin", "boundsMax"].map(read);
  return Array.from({ length: n }, (_, i) => {
    const h = [half[i * 3], half[i * 3 + 1], half[i * 3 + 2]];
    if (!h.every((v) => v > 0)) {
      throw new Error(`${node}: point ${i} on pin "in" has no size to reserve (its bounds are ${h.map((v) => v * 2).join(" by ")}); set boundsMin and boundsMax on it`);
    }
    checkBoxPlace(node, "in", i, centre, half);
    const take = (a: ArrayLike<number> | undefined, size: number, or: readonly number[]): number[] =>
      a === undefined ? [...or] : Array.from({ length: size }, (_, k) => a[i * size + k]);
    return { P: take(P, 3, []), rot: take(rot, 4, [0, 0, 0, 1]), scale: take(scale, 3, ONE), lo: take(lo, 3, []), hi: take(hi, 3, []), tag, body: [0, 0] };
  });
}

/** What `from` picks among the pieces of a rig: `piece`, `pieceTag` and `pass`, all of which must hold. */
export function pickPieces(read: Reader, v: unknown, where: string, rig: ReadRig): (p: number) => boolean {
  const { table: t, pieces: s } = rig;
  const from = v === undefined ? {} : read.object(v, where, ["piece", "pieceTag", "pass"]);
  const piece = read.names(from.piece, `${where}.piece`, t.types.map((x) => x.id));
  const pieceTag = read.names(from.pieceTag, `${where}.pieceTag`, t.tags);
  const passes = read.names(from.pass, `${where}.pass`, undefined);
  const types = t.types.map((x) => (piece === undefined || piece.includes(x.id)) && (pieceTag === undefined || pieceTag.some((g) => x.tags.includes(g))));
  return (p) => types[s.type[p]] && (passes === undefined || passes.includes(rig.pass(p)));
}

/** The boxes `rules` fix to the pieces of a rig. */
export function reserveByRule(node: string, rules: readonly unknown[], rig: ReadRig, kit: string, tag: string): NewVolume[] {
  const { table: t, pieces: s } = rig;
  const read = new Reader(node, t, kit);
  const out: NewVolume[] = [];
  const box = new Float64Array(9);
  const world = new Float64Array(9);
  rules.forEach((raw, r) => {
    const where = `rules[${r}]`;
    const o = read.object(raw, where, ["from", "box", "tag"]);
    const picks = pickPieces(read, o.from, `${where}.from`, rig);
    if (o.tag !== undefined && typeof o.tag !== "string") throw read.fail(`${where}.tag`, `must be a string, got ${JSON.stringify(o.tag)}`);
    const b = checkBox(o.box, "box", (message) => read.fail(where, message));
    const z = b.out ?? [0, 0, 1];
    const y = b.up ?? [0, 1, 0];
    // Rows: +X = up x out, +Y, +Z, as a kit's boxes are read.
    box.set([y[1] * z[2] - y[2] * z[1], y[2] * z[0] - y[0] * z[2], y[0] * z[1] - y[1] * z[0], ...y, ...z]);
    const hi = b.size.map((v) => v / 2);
    for (let p = 0; p < s.count; p++) {
      if (!picks(p)) continue;
      const rot = new Float32Array(4);
      mulRows(world, 0, box, 0, s.rows, p * 9);
      storeRotation(world, 0, rot, 0);
      const c = b.center;
      const P = [0, 1, 2].map((k) => s.P[p * 3 + k] + c[0] * s.rows[p * 9 + k] + c[1] * s.rows[p * 9 + 3 + k] + c[2] * s.rows[p * 9 + 6 + k]);
      if (P.some((v) => Math.abs(v) > FARTHEST)) throw read.fail(`${where}.box`, `is ${JSON.stringify(P)} for the piece at point ${p}, farther than ${FARTHEST} from the origin`);
      out.push({ P, rot, scale: ONE, lo: hi.map((v) => -v), hi, tag: (o.tag as string | undefined) ?? tag, body: [rig.bodies.hi[s.body[p]], rig.bodies.lo[s.body[p]]] });
    }
  });
  return out;
}
