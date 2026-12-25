import { describe, expect, it, vi } from "vitest";
import { isColumnShared } from "../data/derive.js";
import { setPolylineTopology } from "../data/geometry.js";
import { pointIdentities } from "../data/identity.js";
import { hashCombine, hashFloat } from "../random/hash.js";
import { polylineArcTables } from "./util.js";
import { createPolyline, type Geometry } from "../data/index.js";
import { type GeometryItem, makeGeometryItem } from "../graph/index.js";
import { encodeOutputs } from "../worker/protocol.js";
import { GeometryMemo } from "./geometryMemo.js";
import { firstGeo, runNode, snapshotGeometry } from "./nodes.testsupport.js";
import { jitterPoints } from "./pointOps.js";
import { sweepProfile, type SweepProfileParams } from "./surfaces.js";

function path(): Geometry {
  const geo = createPolyline([0, 0, 0, 1, 0, 0, 1, 1, 0]);
  geo.attrs.point.add("normal", "f32", 3, [1, 2, 3]);
  geo.attrs.point.add("tag", "u32").writable().set([4, 5, 6]);
  geo.attrs.point.add("uv", "f32", 2, [1, 2]);
  geo.attrs.primitive.add("id", "i32", 1, 17);
  geo.attrs.detail.add("label", "string", 1, "path");
  return geo;
}

async function sweep(item: GeometryItem, params: Partial<SweepProfileParams> = {}) {
  return firstGeo((await runNode(sweepProfile, params, { in: [item] })).out);
}

describe("geometry preparation", () => {
  it("matches the complete axis hash bit for bit for broadcast and vector amounts", async () => {
    const geo = path();
    geo.attrs.point.add("seed", "u32").writable().set([0, 13, 0xffffffff]);
    const item = makeGeometryItem(geo);
    const ids = pointIdentities(geo, "jitterPoints");
    const before = snapshotGeometry(geo);
    for (const [nodeSeed, seed, amount] of [
      [0, 0, 0.25], [1, 0xffffffff, [0.125, -2, 0]], [0xffffffff, 0, 1], [7, 42, [2, 1, 3]],
    ] as const) {
      const expected = Float32Array.from(geo.attrs.point.require("P").data.subarray(0, ids.length * 3));
      for (let i = 0; i < ids.length; i++) {
        for (let k = 0; k < 3; k++) {
          const hash = hashCombine(hashCombine(nodeSeed, seed), ids[i], k);
          expected[i * 3 + k] += (hashFloat(hash) * 2 - 1) * (typeof amount === "number" ? amount : amount[k]);
        }
      }
      const out = firstGeo((await runNode(jitterPoints, { seed, amount }, { in: [item] }, nodeSeed)).out);
      expect(out.attrs.point.require("P").data).toEqual(expected);
      out.attrs.point.require("P").writable().fill(0);
      expect(snapshotGeometry(geo)).toEqual(before);
    }
  });

  it("packs overlapping walks into disjoint snapshots and separates retained distances from scratch", () => {
    const geo = path();
    setPolylineTopology(geo, [0, 1, 1, 2, 0], [0, 1, 2], [5, 2, 3]);
    const [a, b, c] = polylineArcTables(geo, "test");
    expect(a.closed).toBe(true);
    expect([...a.cum]).toEqual([0, 1, 1, 2, 2 + Math.SQRT2]);
    expect([...b.cum]).toEqual([0, 0]);
    expect([...c.cum]).toEqual([0, 1, 1 + Math.SQRT2]);
    expect(a.points.buffer).toBe(c.points.buffer);
    expect(a.points.buffer).not.toBe(geo.vertexToPoint.buffer);
    expect(a.segStart.buffer).toBe(c.segLen.buffer);
    expect(a.cum.buffer).toBe(c.cum.buffer);
    expect(a.cum.buffer).not.toBe(a.segStart.buffer);
    for (const view of [a.points, a.cum, a.segStart, a.segDir, a.segLen]) view.fill(99);
    expect([...c.points]).toEqual([1, 2, 0]);
    expect([...c.segStart]).toEqual([1, 0, 0, 1, 1, 0]);
    expect([...c.segDir]).toEqual([0, 1, 0, -1, -1, 0]);
    expect([...c.segLen]).toEqual([1, Math.SQRT2]);
    expect([...c.cum]).toEqual([0, 1, 1 + Math.SQRT2]);
    expect([...geo.vertexToPoint]).toEqual([0, 1, 1, 2, 0]);
    expect(polylineArcTables(geo, "test")[0].points.buffer).not.toBe(a.points.buffer);
  });

  it("invalidates packed sweep directions after degenerate paths and connectivity change", async () => {
    const geo = path();
    setPolylineTopology(geo, [0, 0, 1, 1, 2, 0], [0, 1, 3], [2, 4, 3]);
    const item = makeGeometryItem(geo);
    const held = await sweep(item);
    const before = snapshotGeometry(held);
    await sweep(item);
    expect(snapshotGeometry(await sweep(item))).toEqual(before);
    setPolylineTopology(geo, [0, 2, 1, 0], [0, 2], [2, 2]);
    const fresh = path();
    setPolylineTopology(fresh, [0, 2, 1, 0], [0, 2], [2, 2]);
    const expected = snapshotGeometry(await sweep(makeGeometryItem(fresh)));
    expect(expected).not.toEqual(before);
    expect(snapshotGeometry(await sweep(makeGeometryItem(geo)))).toEqual(expected);
    expect(snapshotGeometry(held)).toEqual(before);
  });

  it("admits on a second matching use, bypasses oversized entries and evicts at the budget", () => {
    const memo = new GeometryMemo<number>(8);
    const a = makeGeometryItem(path());
    const b = makeGeometryItem(a.geo);
    const prepare = vi.fn(() => 42);
    memo.remember(a, 6, prepare, "a");
    memo.remember(a, 6, prepare, "b");
    expect(prepare).not.toHaveBeenCalled();
    memo.remember(a, 6, prepare, "b");
    expect(memo.get(a, "a")).toBeUndefined();
    expect(memo.get(a, "b")).toBe(42);
    expect(memo.get(b, "b")).toBeUndefined();
    for (let i = 0; i < 2; i++) memo.remember(b, 9, prepare);
    expect(prepare).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 2; i++) memo.remember(b, 4, prepare);
    expect(memo.get(b)).toBe(42);
    expect(memo.get(a, "b")).toBeUndefined();
  });

  it("reuses incoming identities across rerolls and invalidates on a new item wrapping edited data", async () => {
    const geo = path();
    const seeds = geo.attrs.point.get("seed") ?? geo.attrs.point.add("seed", "u32");
    const item = makeGeometryItem(geo);
    const jitter = async (input: GeometryItem, seed: number) =>
      firstGeo((await runNode(jitterPoints, { seed }, { in: [input] }, seed + 1)).out);
    const original = snapshotGeometry(geo);
    const first = await jitter(item, 1);
    const held = snapshotGeometry(first);
    for (const seed of [2, 9, 1]) {
      expect(snapshotGeometry(await jitter(item, seed)))
        .toEqual(snapshotGeometry(await jitter(makeGeometryItem(geo), seed)));
    }
    expect(snapshotGeometry(first)).toEqual(held);
    expect(snapshotGeometry(geo)).toEqual(original);
    seeds.set(0, 87);
    geo.attrs.point.require("P").set(1, 3);
    const fresh = path();
    (fresh.attrs.point.get("seed") ?? fresh.attrs.point.add("seed", "u32")).set(0, 87);
    fresh.attrs.point.require("P").set(1, 3);
    expect(snapshotGeometry(await jitter(makeGeometryItem(geo), 1)))
      .toEqual(snapshotGeometry(await jitter(makeGeometryItem(fresh), 1)));
  });

  it("keeps topology private and forks carried columns on either writer", async () => {
    const item = makeGeometryItem(path());
    await sweep(item);
    const a = await sweep(item);
    const b = await sweep(item, { radius: 2 });
    const expected = snapshotGeometry(await sweep(makeGeometryItem(path()), { radius: 2 }));
    expect(snapshotGeometry(b)).toEqual(expected);
    for (const key of ["vertexToPoint", "primVertexStart", "primVertexCount"] as const) {
      expect(a[key]).not.toBe(b[key]);
      expect(a[key].buffer).not.toBe(b[key].buffer);
    }
    expect(isColumnShared(b.attrs.point.require("tag"))).toBe(true);
    a.attrs.point.require("tag").set(0, 100);
    a.attrs.primitive.require("id").set(0, 200);
    a.setTopology(new Uint32Array(), new Uint32Array(), new Uint32Array());
    expect(snapshotGeometry(b)).toEqual(expected);
    const { encoded, transfer } = encodeOutputs({ mesh: [makeGeometryItem(b)] });
    structuredClone(encoded, { transfer });
    expect(snapshotGeometry(b)).toEqual(expected);
    b.attrs.point.require("tag").set(0, 300);
    b.attrs.primitive.require("id").set(0, 400);
    expect(snapshotGeometry(await sweep(item, { radius: 2 }))).toEqual(expected);
  });

  it("preserves string tables and closed paths across repeated cooks", async () => {
    const geo = createPolyline([0, 0, 0, 1, 0, 0, 0, 1, 0], { closed: true });
    const names = geo.attrs.point.add("name", "string", 1, "first");
    names.setString(1, "second");
    const item = makeGeometryItem(geo);
    for (const radius of [1, 2, 3, 4]) {
      const out = await sweep(item, { radius });
      expect(snapshotGeometry(out)).toEqual(snapshotGeometry(await sweep(makeGeometryItem(geo), { radius })));
    }
  });

  it("matches fresh walks across profile, connectivity, scale, roll and revision changes", async () => {
    const geo = path();
    const item = makeGeometryItem(geo);
    const edits: Partial<SweepProfileParams>[] = [
      {}, {}, { roll: 0.3 }, { sides: 6 }, { sides: 6 }, { sides: 6, caps: false },
      { profile: "rect" }, { profile: "rect", height: 2 }, { profile: "rect", width: 3 },
      { profile: "polygon", section: [0, 0, 1, 0, 0, 1] },
      { profile: "polygon", section: [0, 0, 2, 0, 2, 2, 0, 2] },
    ];
    for (const params of edits) {
      expect(snapshotGeometry(await sweep(item, params)))
        .toEqual(snapshotGeometry(await sweep(makeGeometryItem(path()), params)));
    }
    const fresh = path();
    for (const p of [geo, fresh]) {
      p.attrs.point.require("P").setTuple(1, [3, 2, 1]);
      p.attrs.point.require("tag").set(1, 77);
      p.setTopology(new Uint32Array([2, 1, 0]), new Uint32Array([0]), new Uint32Array([3]));
    }
    expect(snapshotGeometry(await sweep(makeGeometryItem(geo))))
      .toEqual(snapshotGeometry(await sweep(makeGeometryItem(fresh))));
  });
});
