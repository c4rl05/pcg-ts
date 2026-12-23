/**
 * How well a block carries its trusses through: which ports are joined to
 * which, over the pieces and the closures of that block alone.
 */
import type { Geometry } from "pcg-ts";

export interface Connections {
  readonly ports: number;
  /** Ports joined through the block to at least one other. */
  readonly joined: number;
  /** For each port piece, its point in the rig, and whether it is joined to another. */
  readonly at: readonly { readonly index: number; readonly joined: boolean }[];
}

/** Read a block's rig: every piece is joined to its parent, and a closure joins two more. */
export function connections(rig: Geometry): Connections {
  const n = rig.pointCount;
  const pts = rig.attrs.point;
  const root = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (root[i] !== i) i = root[i] = root[root[i]!]!;
    return i;
  };
  if (n > 0) {
    const id = pts.require("pieceId").data;
    const parent = pts.require("parentId").data;
    const byId = new Map<string, number>();
    for (let i = 0; i < n; i++) byId.set(`${id[i * 2]},${id[i * 2 + 1]}`, i);
    for (let i = 0; i < n; i++) {
      const p = byId.get(`${parent[i * 2]},${parent[i * 2 + 1]}`);
      if (p !== undefined) root[find(i)] = find(p);
    }
  }
  for (let l = 0; l < rig.primitiveCount; l++) {
    if (rig.attrs.primitive.require("linkKind").getString(l) !== "closure") continue;
    const start = rig.primVertexStart[l]!;
    root[find(rig.vertexToPoint[start]!)] = find(rig.vertexToPoint[start + 1]!);
  }
  const ends: number[] = [];
  for (let i = 0; i < n; i++) if (pts.require("pass").getString(i) === "ports") ends.push(i);
  // How many ports are in each group of joined pieces, by the group's root.
  const size = new Map<number, number>();
  for (const i of ends) size.set(find(i), (size.get(find(i)) ?? 0) + 1);
  const at = ends.map((index) => ({ index, joined: size.get(find(index))! > 1 }));
  return { ports: ends.length, joined: at.filter((p) => p.joined).length, at };
}
