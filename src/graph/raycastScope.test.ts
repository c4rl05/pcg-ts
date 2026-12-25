import { describe, expect, it } from "vitest";
import { createPointCloud, createTriangleMesh, transferRaycast } from "../data/index.js";
import { type RaycastScope, raycastScope, transferRaycastInCook } from "../data/transferMapping.js";
import { Graph, cook, makeGeometryItem } from "./index.js";
import { defineNode } from "./node.js";

function triangle() {
  const src = createTriangleMesh([0, 0, 0, 1, 0, 0, 0, 0, 1], [2, 0, 1]);
  src.attrs.point.add("a", "f32").writable().set([1, 2, 3]);
  src.attrs.vertex.add("a", "f32").writable().set([10, 20, 30]);
  src.attrs.primitive.add("a", "f32").set(0, 100);
  return src;
}

function query() {
  const dst = createPointCloud(1);
  dst.attrs.point.require("P").setTuple(0, [0.25, 1, 0.25]);
  return dst;
}

describe("raycast preparation ownership", () => {
  it("reuses source geometry across domains, with independent query state and grid settings", () => {
    const src = triangle(), scope: RaycastScope = {};
    const first = transferRaycastInCook(query(), src, "a", {}, scope);
    const prepared = scope.entries!.get(src)!;
    const grid = prepared.grid;
    for (const attrDomain of ["point", "vertex", "primitive"] as const) {
      const dst = query(), reference = query();
      const result = transferRaycastInCook(dst, src, "a", { attrDomain }, scope);
      transferRaycast(reference, src, "a", { attrDomain });
      expect(result.hit).not.toBe(first.hit);
      expect(result.hit[0]).toBe(1);
      expect(dst.attrs.point.require("a").get(0)).toBe(reference.attrs.point.require("a").get(0));
      expect(scope.entries!.get(src)!.grid).toBe(grid);
    }
    const miss = transferRaycastInCook(query(), src, "a", { cellSize: 0.25, maxDistance: 0.1 }, scope);
    expect(miss.hit[0]).toBe(0);
    expect(first.hit[0]).toBe(1);
    expect(scope.entries!.get(src)!.triangles).toBe(prepared.triangles);
    expect(prepared.grid).not.toBe(grid);
    const other = triangle();
    transferRaycastInCook(query(), other, "a", {}, scope);
    expect(scope.entries!.get(other)).not.toBe(prepared);
    src.attrs.point.add("alt", "f32", 3);
    const dst = query();
    dst.attrs.point.add("alt", "f32", 3);
    transferRaycastInCook(dst, src, "a", { positionAttr: "alt" }, scope);
    expect(scope.entries!.get(src)).not.toBe(prepared);
  });

  it("rebuilds after source mutation for direct callers", () => {
    const src = triangle();
    expect(transferRaycast(query(), src, "a").hit[0]).toBe(1);
    src.attrs.point.require("P").writable().fill(0);
    expect(transferRaycast(query(), src, "a").hit[0]).toBe(0);
  });

  it("isolates concurrent cooks and releases nested preparation on success, failure and abort", async () => {
    const src = triangle();
    const scopes = new Set<RaycastScope>();
    async function run(mode: "success" | "failure" | "abort") {
      const controller = new AbortController();
      const graph = new Graph(1);
      const probe = defineNode({
        type: "test.prepare", inputs: [], outputs: [{ name: "out", kind: "geometry" }],
        defaultParams: {},
        execute(args) {
          const scope = args[raycastScope]!;
          scopes.add(scope);
          const dst = query();
          transferRaycastInCook(dst, src, "a", {}, scope);
          return { out: [makeGeometryItem(dst)] };
        },
      });
      const nested = defineNode({
        type: "test.nested", inputs: [], outputs: [{ name: "out", kind: "geometry" }],
        defaultParams: {},
        async execute(args) {
          const scope = args[raycastScope]!;
          const child = new Graph(2);
          child.output(child.add(probe, {}), "out", "out");
          const result = await cook(child, { [raycastScope]: scope });
          expect(scope.entries?.has(src)).toBe(true);
          if (mode === "failure") throw Error("deliberate failure");
          if (mode === "abort") {
            controller.abort();
            args.checkCancelled();
          }
          return result.outputs;
        },
      });
      graph.output(graph.add(nested, {}), "out", "out");
      return cook(graph, { signal: controller.signal });
    }
    await Promise.all([run("success"), run("success"),
      expect(run("failure")).rejects.toThrow(/deliberate failure/), expect(run("abort")).rejects.toThrow()]);
    expect(scopes.size).toBe(4);
    for (const scope of scopes) expect(scope.entries).toBeUndefined();
  });
});
