// nodes.ts: your own node types. The page imports this module, and so does the worker.
import { createPointCloud, hashCombine, makeGeometryItem, standardNode } from "pcg-ts";

interface SunflowerParams {
  count: number;
  spacing: number;
  center: readonly [number, number, number];
}

export const sunflower = standardNode<SunflowerParams>({
  type: "sunflower",
  description: "Points on a sunflower spiral around a centre, in the XZ plane.",
  inputs: [],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    count: { type: "i32", default: 100, min: 0, description: "Number of points." },
    spacing: { type: "f32", default: 0.5, min: 0, description: "Distance between points, roughly." },
    center: { type: "vec3", default: [0, 0, 0], description: "Centre of the spiral." },
  },
  execute({ params, seed }) {
    const geo = createPointCloud(params.count);
    const P = geo.attrs.point.require("P").writable();
    const seeds = geo.attrs.point.require("seed").writable();
    for (let i = 0; i < params.count; i++) {
      const radius = params.spacing * Math.sqrt(i + 0.5);
      const angle = i * 2.399963229728653;
      P[i * 3] = params.center[0] + radius * Math.cos(angle);
      P[i * 3 + 1] = params.center[1];
      P[i * 3 + 2] = params.center[2] + radius * Math.sin(angle);
      seeds[i] = hashCombine(seed, i);
    }
    return { out: [makeGeometryItem(geo)] };
  },
});
