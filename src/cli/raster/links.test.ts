/**
 * A rig with links draws as its pieces. A link is stored as a straight line
 * between the middles of the two pieces it joins, which is where no cable
 * hangs, and any graph that ends in `spawnInstances` hands one on through its
 * `points` pin. `tests/drawRigLinks.test.ts`
 * holds the pages' renderer to the same.
 */
import { describe, expect, it } from "vitest";
import { Geometry, setPolylineTopology } from "../../data/index.js";
import { makeGeometryItem } from "../../graph/index.js";
import { buildScene } from "./scene.js";

/** Two lines over three points, the first a link when `kind` says so. */
function lines(kind: string, own: boolean): Geometry {
  const geo = new Geometry();
  geo.attrs.point.resize(3);
  geo.attrs.point.add("P", "f32", 3).writable().set([0, 0, 0, 1, 0, 0, 1, 1, 0]);
  setPolylineTopology(geo, own ? [0, 1, 1, 2] : [0, 1], own ? [0, 2] : [0], own ? [2, 2] : [2]);
  geo.attrs.primitive.add("linkKind", "string", 1, "").setString(0, kind);
  return geo;
}

const drawn = (geo: Geometry): { lines: number; points: number } => {
  const { lineCount, pointCount } = buildScene([makeGeometryItem(geo)], { maxPoints: 100, maxPrimitives: 100 });
  return { lines: lineCount, points: pointCount };
};

describe("a rig's links in a render", () => {
  it("are not drawn: its pieces are", () => expect(drawn(lines("cable", false))).toEqual({ lines: 0, points: 3 }));

  it("leave other lines drawn", () => {
    expect(drawn(lines("", false))).toEqual({ lines: 1, points: 0 });
    // The caller's own line alone.
    expect(drawn(lines("cable", true))).toEqual({ lines: 1, points: 0 });
  });
});
