import { Geometry } from "./geometry.js";
import { addForOverwrite, resizeForOverwrite } from "./overwrite.js";
import type { AttrType } from "./types.js";

/** Descriptor of one standard point attribute. */
export interface StandardPointAttr {
  readonly name: string;
  readonly type: AttrType;
  readonly tupleSize: number;
  readonly defaultValue: number | readonly number[];
}

/**
 * The standard point attributes (the PCG "point with attributes"):
 * transform (P/rot/scale), density, bounds, color, and per-point seed.
 * The bounds (`boundsMin`/`boundsMax`) are the point's box: an
 * axis-aligned extent in the point's own frame, world =
 * P + rot * (scale * x), so the default zero box sits at P.
 */
export const STANDARD_POINT_ATTRS: readonly StandardPointAttr[] = [
  { name: "P", type: "f32", tupleSize: 3, defaultValue: [0, 0, 0] },
  { name: "rot", type: "f32", tupleSize: 4, defaultValue: [0, 0, 0, 1] },
  { name: "scale", type: "f32", tupleSize: 3, defaultValue: [1, 1, 1] },
  { name: "density", type: "f32", tupleSize: 1, defaultValue: 1 },
  { name: "boundsMin", type: "f32", tupleSize: 3, defaultValue: [0, 0, 0] },
  { name: "boundsMax", type: "f32", tupleSize: 3, defaultValue: [0, 0, 0] },
  { name: "color", type: "f32", tupleSize: 4, defaultValue: [1, 1, 1, 1] },
  { name: "seed", type: "u32", tupleSize: 1, defaultValue: 0 },
];

/**
 * Create a points-only Geometry (no vertices or primitives) with the
 * standard point attributes initialized to their defaults. Initial
 * capacity is exactly count. Later resizes grow by doubling as usual.
 */
export function createPointCloud(count = 0): Geometry {
  const geo = new Geometry();
  const points = geo.attrs.point;
  // Size the empty set first so each column allocates just once.
  resizeForOverwrite(points, count);
  for (const spec of STANDARD_POINT_ATTRS) {
    const attr = addForOverwrite(points, spec.name, spec.type, spec.tupleSize, spec.defaultValue);
    // Only fresh typed arrays already contain +0 throughout. Reused
    // storage still needs the normal resize fill, even for zero defaults.
    const value = attr.defaultValue;
    if (count && (typeof value === "string" || !value.every(v => Object.is(v, 0)))) {
      attr.fillDefault(0, count);
    }
  }
  return geo;
}
