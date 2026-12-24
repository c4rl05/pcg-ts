import { createPointCloud, type Geometry } from "../data/index.js";
import { hashCombine } from "../random/index.js";
import { nextRev, type GeometryItem } from "../graph/data.js";
import type { PointGridParams } from "./params.generated.js";
import { gridSelector } from "../fields/fusion.js";
import { isField } from "../fields/types.js";

export const gridConsumers = new WeakSet<object>();
const pending = new WeakMap<GeometryItem, {
  params: PointGridParams;
  seed: number;
}>();

export function deferGrid(
  params: PointGridParams,
  seed: number,
  build: (params: PointGridParams, seed: number) => Geometry,
  predicate: unknown,
): GeometryItem | undefined {
  const count = params.countX * params.countY * params.countZ;
  if (!isField(predicate) || !gridSelector(predicate, count)) return undefined;
  // Params can be edited in place between cooks. The cached source must
  // always describe the grid at the time its revision was minted.
  const snapshot = { ...params, origin: [...params.origin], spacing: [...params.spacing] };
  let full: Geometry | undefined;
  const item: GeometryItem = {
    kind: "geometry", rev: nextRev(), tags: new Set(),
    get geo() {
      pending.delete(item);
      return full ??= build(snapshot, seed);
    },
  };
  pending.set(item, { params: snapshot, seed });
  return item;
}

export function filterGrid(item: GeometryItem, predicate: unknown): Geometry | undefined {
  const source = pending.get(item);
  if (!source || !isField(predicate)) return undefined;
  const { params, seed } = source;
  const count = params.countX * params.countY * params.countZ;
  const select = gridSelector(predicate, count);
  if (!select) return undefined;
  // One byte per candidate buys exact-size output and stable source indices.
  const flags = new Uint8Array(count);
  const kept = select(params, flags);
  const geo = createPointCloud(kept);
  const P = geo.attrs.point.require("P").writable();
  const seeds = geo.attrs.point.require("seed").writable();
  const { countX, countY, countZ } = params;
  const [sx, sy, sz] = params.spacing;
  const [ox, oy, oz] = params.origin;
  let i = 0, j = 0;
  for (let z = 0; z < countZ; z++) {
    for (let y = 0; y < countY; y++) {
      for (let x = 0; x < countX; x++, i++) {
        if (!flags[i]) continue;
        P[j * 3] = ox + x * sx;
        P[j * 3 + 1] = oy + y * sy;
        P[j * 3 + 2] = oz + z * sz;
        seeds[j++] = hashCombine(seed, i);
      }
    }
  }
  return geo;
}
