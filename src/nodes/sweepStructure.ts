import { Geometry, PRIMTYPE_ATTR } from "../data/index.js";
import { addUniformDefault, isUniformDefault, resizeForOverwrite } from "../data/overwrite.js";
import type { GeometryItem } from "../graph/data.js";
import { GeometryMemo } from "./geometryMemo.js";
import { copyElements } from "./util.js";

// An input item fixes the walks, including skips for degenerate paths.
// The profile, side count and caps then fix all triangle indices. Polygon
// caps also depend on ear clipping, so they stay on the general path.
const structures = new GeometryMemo<Geometry>(16 * 1024 * 1024);

function dynamic(name: string): boolean {
  return name === "P" || name === "normal" || name === "uv";
}

function snapshot(out: Geometry): Geometry {
  const stored = new Geometry();
  const points = stored.attrs.point;
  resizeForOverwrite(points, out.pointCount);
  for (const attr of out.attrs.point) {
    if (dynamic(attr.name)) {
      // Keep order and defaults, without retaining the old positions,
      // normals or UVs. The ring pass writes all their components.
      addUniformDefault(points, attr.name, attr.type, attr.tupleSize, attr.defaultValue);
    } else {
      copyElements([attr], points, undefined, out.pointCount, out.pointCount);
    }
  }
  stored.setTopology(out.vertexToPoint, out.primVertexStart, out.primVertexCount);
  copyElements(out.attrs.primitive, stored.attrs.primitive, undefined, out.primitiveCount);
  return stored;
}

export function rememberSweep(input: GeometryItem, shape: string, out: Geometry): void {
  if (!shape || !out.pointCount || out.attrs.point.require("P").tupleSize !== 3) return;
  let bytes = 4 * (out.vertexCount + 2 * out.primitiveCount);
  for (const set of [out.attrs.point, out.attrs.primitive]) {
    for (const attr of set) {
      // Only the generated, single-valued primitive tag has a bounded
      // string table. Preserve other string tables via the ordinary gather.
      if (attr.type === "string" && !(set === out.attrs.primitive && attr.name === PRIMTYPE_ATTR)) return;
      if (set === out.attrs.point && dynamic(attr.name)) continue;
      if (!isUniformDefault(attr)) bytes += 4 * attr.capacity * attr.tupleSize;
    }
  }
  structures.remember(input, bytes, () => snapshot(out), shape);
}

export function reuseSweep(input: GeometryItem, shape: string): Geometry | undefined {
  const stored = shape && structures.get(input, shape);
  if (!stored) return undefined;
  const out = new Geometry();
  // Identity copies share numeric columns through copy-on-write. Topology
  // has no write barrier, so each delivered geometry owns separate arrays.
  copyElements(stored.attrs.point, out.attrs.point, undefined, stored.pointCount);
  out.setTopology(stored.vertexToPoint, stored.primVertexStart, stored.primVertexCount);
  copyElements(stored.attrs.primitive, out.attrs.primitive, undefined, stored.primitiveCount);
  return out;
}
