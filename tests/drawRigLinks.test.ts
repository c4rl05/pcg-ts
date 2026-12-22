/**
 * A rig with links draws as its pieces. A link is stored as a straight line
 * between the middles of the two pieces it joins, which is where no cable
 * hangs, and any graph that ends in `spawnInstances` hands one on through its
 * `points` pin. `links.test.ts` in
 * `src/cli/raster` holds the CLI's renderer to the same.
 */
import { describe, expect, it } from "vitest";
import { Geometry, makeGeometryItem, setPolylineTopology } from "pcg-ts";
import { LineBasicMaterial, LineSegments, MeshStandardMaterial, Points } from "three";
import { createPlaceholderAssets } from "../shared/assets.js";
import { drawItem } from "../shared/draw.js";

/** Two lines over three points, the first a link when `kind` says so. */
function lines(kind: string, own: boolean): Geometry {
  const geo = new Geometry();
  geo.attrs.point.resize(3);
  geo.attrs.point.add("P", "f32", 3).writable().set([0, 0, 0, 1, 0, 0, 1, 1, 0]);
  setPolylineTopology(geo, own ? [0, 1, 1, 2] : [0, 1], own ? [0, 2] : [0], own ? [2, 2] : [2]);
  geo.attrs.primitive.add("linkKind", "string", 1, "").setString(0, kind);
  return geo;
}

const draw = (geo: Geometry): string[] =>
  drawItem(makeGeometryItem(geo), {
    assets: createPlaceholderAssets(),
    materials: { mesh: () => new MeshStandardMaterial(), line: () => new LineBasicMaterial() },
  }).objects.map((o) => (o instanceof LineSegments ? "lines" : o instanceof Points ? "points" : o.type));

describe("a rig's links on the pages", () => {
  it("are not drawn: its pieces are", () => expect(draw(lines("cable", false))).toEqual(["points"]));

  it("leave other lines drawn", () => {
    expect(draw(lines("", false))).toEqual(["lines"]);
    expect(draw(lines("cable", true))).toEqual(["lines"]);
  });
});
