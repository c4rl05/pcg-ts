/**
 * An EMPTY MESH — a surface with nothing left in it — handed to the nodes
 * that read one, and the wrong-kind inputs they must still refuse.
 *
 * A streamed cell produces an empty mesh whenever no surface crosses it:
 * `meshFromField` contours to nothing, `filterPrimitivesByBounds` cuts
 * everything away, and both are right to. The readers that opt in
 * (`isEmptyMesh` in util.ts) answer with their ordinary output holding
 * nothing, WITH ITS COLUMNS, because the next node reads `normal` by name.
 * The inputs here come from those two nodes rather than being written by
 * hand, so what counts as empty is what they really emit.
 */
import { describe, expect, it } from "vitest";
import { DOMAINS, type Geometry, createPointCloud, createPolyline, createTriangleMesh } from "../data/index.js";
import type { NodeDef } from "../graph/index.js";
import { makeGeometryItem } from "../graph/index.js";
import {
  fieldFromJson,
  filterByBounds,
  filterByExpression,
  filterPrimitivesByBounds,
  meshFromField,
  mergePoints,
  mergePrimitives,
  orientAlongVector,
  parseFieldText,
  selfPrune,
  setAttribute,
  smoothNormals,
  surfaceSample,
} from "./index.js";
import { spawnInstances } from "../spawn/index.js";
import { firstGeo, runNode } from "./nodes.testsupport.js";

// biome-ignore lint/suspicious/noExplicitAny: a table of heterogeneous node defs
async function run(def: NodeDef<any>, params: Record<string, unknown>, geo: Geometry): Promise<Geometry> {
  return firstGeo((await runNode(def, params, { in: [makeGeometryItem(geo)] })).out);
}

/** A flat floor at y = `at`, contoured in the 4-unit cube at the origin. */
async function floor(at: number): Promise<Geometry> {
  return firstGeo(
    (
      await runNode(meshFromField, {
        field: fieldFromJson({ fn: "sub", args: [at, { fn: "component", args: [{ fn: "position" }], index: 1 }] }),
        cellSize: 1,
        boundsMin: [0, 0, 0],
        boundsMax: [4, 4, 4],
        inside: "above",
      })
    ).out,
  );
}

/** The triangle `(a, b, c)` carrying a point column and a per-face value. */
function tagged(): Geometry {
  const geo = createTriangleMesh([0, 0, 0, 1, 0, 0, 0, 0, -1], [0, 1, 2]);
  geo.attrs.point.add("moss", "f32", 1, 0);
  geo.attrs.primitive.add("material", "i32", 1, 0);
  return geo;
}

/** Every column as `domain.name type x tuple`: what a reader downstream can name. */
function schema(geo: Geometry): string[] {
  return DOMAINS.flatMap((d) =>
    geo.attrs[d].names().map((name) => {
      const attr = geo.attrs[d].require(name);
      return `${d}.${name} ${attr.type}x${attr.tupleSize}`;
    }),
  );
}

const away = { boundsMin: [100, 100, 100], boundsMax: [101, 101, 101] };

/** Each way a surface comes out empty, beside the same surface when it does not. */
const EMPTIES: readonly (readonly [string, () => Promise<{ full: Geometry; empty: Geometry }>])[] = [
  ["a contour no surface crosses", async () => ({ full: await floor(1.5), empty: await floor(90) })],
  [
    "a contour over a box with no extent",
    async () => ({
      full: await floor(1.5),
      empty: firstGeo((await runNode(meshFromField, { boundsMin: [0, 0, 0], boundsMax: [0, 0, 0] })).out),
    }),
  ],
  [
    "a cut that keeps nothing and drops its points",
    async () => ({
      full: tagged(),
      empty: await run(filterPrimitivesByBounds, { ...away, unreferencedPoints: "drop" }, tagged()),
    }),
  ],
  [
    "a cut that keeps nothing but the leftover points",
    async () => ({ full: tagged(), empty: await run(filterPrimitivesByBounds, away, tagged()) }),
  ],
  [
    "a merge of two meshes, cut to nothing",
    async () => {
      const both = firstGeo((await runNode(mergePrimitives, {}, { in: [makeGeometryItem(tagged()), makeGeometryItem(tagged())] })).out);
      return { full: both, empty: await run(filterPrimitivesByBounds, { ...away, unreferencedPoints: "drop" }, both) };
    },
  ],
  [
    "a merge of two meshes that were already empty",
    async () => {
      const none = await floor(90);
      const merged = await runNode(mergePrimitives, {}, { in: [makeGeometryItem(none), makeGeometryItem(none)] });
      return { full: await floor(1.5), empty: firstGeo(merged.out) };
    },
  ],
];

describe("an empty mesh passes through, columns and all", () => {
  for (const [name, make] of EMPTIES) {
    it(`smoothNormals: ${name}`, async () => {
      const { full, empty } = await make();
      expect(empty.primitiveCount).toBe(0);
      const out = await run(smoothNormals, {}, empty);
      expect(out.pointCount).toBe(empty.pointCount);
      expect(out.primitiveCount).toBe(0);
      expect(schema(out)).toEqual(schema(await run(smoothNormals, {}, full)));
      expect(schema(out)).toContain("point.normal f32x3");
      // Still an empty mesh, so the next reader of a surface accepts it too.
      expect((await run(surfaceSample, {}, out)).pointCount).toBe(0);
    });

    it(`surfaceSample: ${name}`, async () => {
      const { full, empty } = await make();
      const out = await run(surfaceSample, { count: 50 }, empty);
      expect(out.pointCount).toBe(0);
      const reference = await run(surfaceSample, { count: 50 }, full);
      expect(reference.pointCount).toBe(50);
      expect(schema(out)).toEqual(schema(reference));
    });
  }
});

it("a placement chain over an empty surface spawns nothing and refuses nothing", async () => {
  const F = (text: string) => fieldFromJson(parseFieldText(text));
  const up = 'component(attribute("normal", 3), 1)';
  let geo = await run(smoothNormals, {}, await floor(90));
  geo = await run(setAttribute, { name: "color", tupleSize: 3, value: F('attribute("normal", 3)') }, geo);
  geo = await run(surfaceSample, { count: 50 }, geo);
  geo = await run(setAttribute, { name: "kind", value: F(`${up} * randomField("k")`) }, geo);
  geo = await run(filterByExpression, { predicate: F('attribute("kind") > 0.2') }, geo);
  geo = await run(selfPrune, { minDistance: F('1 + attribute("kind")'), priority: F('attribute("kind")') }, geo);
  geo = await run(mergePoints, {}, geo);
  geo = await run(setAttribute, { name: "asset", type: "string", values: ["a", "b"], value: F('attribute("kind")') }, geo);
  geo = await run(orientAlongVector, { direction: F('attribute("normal", 3)'), up: F('attribute("normal", 3)'), axis: "+y" }, geo);
  const out = await runNode(spawnInstances, { assetId: "a", assetAttr: "asset", colorAttr: "color3" }, {
    in: [makeGeometryItem(await run(setAttribute, { name: "color3", tupleSize: 3, value: F('attribute("normal", 3)') }, geo))],
  });
  const batches = (out["instances"] ?? []).flatMap((item) => (item.kind === "instances" ? item.batches : []));
  expect(batches.reduce((n, b) => n + b.count, 0)).toBe(0);
});

describe("the wrong KIND of geometry is still refused, however empty", () => {
  const REFUSED: readonly (readonly [string, () => Promise<Geometry> | Geometry])[] = [
    ["a point cloud", () => createPointCloud(4)],
    ["a path", () => createPolyline([0, 0, 0, 1, 0, 0, 1, 1, 0])],
    // No point and no primitive, but nothing that says it was ever a mesh.
    ["an empty point cloud", () => createPointCloud(0)],
    ["a path with every primitive cut away", () => run(filterPrimitivesByBounds, away, createPolyline([0, 0, 0, 1, 0, 0]))],
    [
      "a mesh merged with a path, cut to nothing",
      async () => {
        const items = [makeGeometryItem(tagged()), makeGeometryItem(createPolyline([0, 0, 0, 1, 0, 0]))];
        return run(filterPrimitivesByBounds, away, firstGeo((await runNode(mergePrimitives, {}, { in: items })).out));
      },
    ],
    // The classic upstream mistake: a POINT filter, which drops the topology.
    ["a mesh a point filter turned into a cloud", () => run(filterByBounds, { boundsMin: [-9, -9, -9], boundsMax: [9, 9, 9] }, tagged())],
  ];
  for (const [name, make] of REFUSED) {
    it(name, async () => {
      const geo = await make();
      await expect(run(smoothNormals, {}, geo)).rejects.toThrow(/smoothNormals: .*no 'poly' primitive/);
      await expect(run(surfaceSample, {}, geo)).rejects.toThrow(/surfaceSample: input has no triangles/);
    });
  }

  it("surfaceSample: triangles that are there and have no area", async () => {
    const sliver = createTriangleMesh([0, 0, 0, 1, 0, 0, 2, 0, 0], [0, 1, 2]);
    await expect(run(surfaceSample, {}, sliver)).rejects.toThrow(/non-zero area/);
  });
});
