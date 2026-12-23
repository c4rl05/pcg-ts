/** Bodies and rigs written by hand, for the suites that move them: `motion.test.ts` and those of the pools in `src/three`. */
import { type Geometry, createPointCloud, setPolylineTopology } from "../data/index.js";
import type { Vec3 } from "./kit.js";
import type { Quat } from "./rig.testsupport.js";

export interface Body {
  readonly parent?: number;
  readonly type?: string;
  readonly at?: Vec3;
  readonly rot?: Quat;
  readonly axis?: Vec3;
  readonly min?: number;
  readonly max?: number;
  readonly swing?: number;
  readonly tag?: string;
}

/** Ids are 7i, i, so an index is never mistaken for one. Body 0 is added. */
export function bodiesOf(list: readonly Body[], without?: string): Geometry {
  const geo = createPointCloud(list.length + 1);
  const pts = geo.attrs.point;
  const body = pts.add("body", "u32", 2, [0, 0]);
  const parent = pts.add("parentBody", "u32", 2, [0, 0]);
  const type = pts.add("jointType", "string", 1, "fixed");
  const tag = pts.add("jointTag", "string", 1, "");
  const axis = pts.add("jointAxis", "f32", 3, [0, 0, 1]);
  const [min, max, swing] = ["jointMin", "jointMax", "jointSwing"].map((name) => pts.add(name, "f32", 1, 0));
  list.forEach((b, k) => {
    const i = k + 1;
    pts.require("P").setTuple(i, [...(b.at ?? [0, 0, 0])]);
    pts.require("rot").setTuple(i, [...(b.rot ?? [0, 0, 0, 1])]);
    body.setTuple(i, [7 * i, i]);
    parent.setTuple(i, [7 * (b.parent ?? 0), b.parent ?? 0]);
    type.setString(i, b.type ?? "hinge");
    tag.setString(i, b.tag ?? "");
    axis.setTuple(i, [...(b.axis ?? [0, 0, 1])]);
    min.set(i, b.min ?? -180);
    max.set(i, b.max ?? 180);
    swing.set(i, b.swing ?? 0);
  });
  if (without !== undefined) pts.remove(without);
  return geo;
}

export interface RigPiece {
  readonly at: Vec3;
  readonly rot?: Quat;
  readonly body: number;
}
export interface RigCable {
  readonly a: number;
  readonly b: number;
  readonly rest: number;
  readonly kind?: string;
  readonly anchors?: readonly [Vec3, Vec3];
}

export function rigOf(pieces: readonly RigPiece[], cables: readonly RigCable[] = []): Geometry {
  const geo = createPointCloud(pieces.length);
  const index = geo.attrs.point.add("bodyIndex", "i32", 1, 0);
  const id = geo.attrs.point.add("body", "u32", 2, [0, 0]);
  pieces.forEach((p, i) => {
    geo.attrs.point.require("P").setTuple(i, [...p.at]);
    geo.attrs.point.require("rot").setTuple(i, [...(p.rot ?? [0, 0, 0, 1])]);
    index.set(i, p.body);
    // As `bodiesOf` numbers them.
    id.setTuple(i, [7 * Math.max(0, p.body), Math.max(0, p.body)]);
  });
  if (cables.length === 0) return geo;
  setPolylineTopology(geo, cables.flatMap((c) => [c.a, c.b]), cables.map((_, l) => l * 2), cables.map(() => 2));
  const anchor = geo.attrs.vertex.add("anchor", "f32", 3, [0, 0, 0]);
  const prims = geo.attrs.primitive;
  const kind = prims.add("linkKind", "string", 1, "");
  const rest = prims.add("restLength", "f32", 1, 0);
  const radius = prims.add("radius", "f32", 1, 0);
  cables.forEach((c, l) => {
    kind.setString(l, c.kind ?? "cable");
    rest.set(l, c.rest);
    radius.set(l, 0.01 * (l + 1));
    c.anchors?.forEach((v, e) => anchor.setTuple(l * 2 + e, [...v]));
  });
  return geo;
}
