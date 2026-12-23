/** Reading the columns of an input pin, and refusing what is no use to a rig. */
import type { AttrType, Attribute, Geometry } from "../data/index.js";
import { FARTHEST } from "./kit.js";

function shape(a: { type: AttrType; tupleSize: number }): string {
  return `${a.type} x${a.tupleSize}`;
}

/** An optional input column, refused when it is there in another shape. */
export function column(
  node: string,
  pin: string,
  geo: Geometry,
  name: string,
  type: AttrType,
  size: number,
  domain: "point" | "vertex" | "primitive" = "point",
): Attribute | undefined {
  const a = geo.attrs[domain].get(name);
  if (a === undefined || (a.type === type && a.tupleSize === size)) return a;
  throw new Error(
    `${node}: ${domain} attribute "${name}" on pin "${pin}" is ${shape(a)}, but a rig's "${name}" is ${type} x${size}; rename the other column first`,
  );
}

function refusePlace(node: string, pin: string, point: number, value: number): never {
  const why = Number.isFinite(value) ? `farther than ${FARTHEST} from the origin` : "not finite";
  throw new Error(`${node}: point ${point} on pin "${pin}" is at a position that is ${why} (${value}); fix it upstream, or drop the point`);
}

/** Refuse box `i` of a pin if it is out of the world, or bigger than it. */
export function checkBoxPlace(node: string, pin: string, i: number, centre: ArrayLike<number>, half: ArrayLike<number>): void {
  for (let a = i * 3; a < i * 3 + 3; a++) {
    if (!(Math.abs(centre[a]) <= FARTHEST)) refusePlace(node, pin, i, centre[a]);
    if (!(half[a] <= FARTHEST)) throw new Error(`${node}: point ${i} on pin "${pin}" has a box ${half[a] * 2} across; the most is ${FARTHEST * 2}. Set its boundsMin, boundsMax and scale to a size in metres`);
  }
}

/** The positions on a pin, as f32 triples. */
export function requireVec3Position(node: string, pin: string, geo: Geometry): ArrayLike<number> {
  const P = column(node, pin, geo, "P", "f32", 3);
  if (P === undefined && geo.pointCount > 0) throw new Error(`${node}: the points on pin "${pin}" have no position "P"`);
  const data = P?.data ?? [];
  for (let i = 0; i < geo.pointCount * 3; i++) if (!(Math.abs(data[i]) <= FARTHEST)) refusePlace(node, pin, Math.floor(i / 3), data[i]);
  return data;
}
