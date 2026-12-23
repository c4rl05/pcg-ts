/**
 * How well a block carries its trusses through: which ports are joined to
 * which, over the pieces and the closures of that block alone.
 */
import type { Geometry } from "pcg-ts";

export interface Connections {
  readonly ports: number;
  /** Ports joined through the block to at least one other. */
  readonly joined: number;
  /** Ports joined to a port on another face. */
  readonly through: number;
  readonly closures: number;
  /** For each port piece, its place in the world, its group in this block, and whether it is joined to another. */
  readonly at: readonly { readonly index: number; readonly group: number; readonly joined: boolean }[];
  /** For each point of the rig, the group it is in: a number private to the block. */
  readonly groups: Int32Array;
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
  let closures = 0;
  for (let l = 0; l < rig.primitiveCount; l++) {
    if (rig.attrs.primitive.require("linkKind").getString(l) !== "closure") continue;
    closures++;
    const start = rig.primVertexStart[l]!;
    root[find(rig.vertexToPoint[start]!)] = find(rig.vertexToPoint[start + 1]!);
  }
  const groups = Int32Array.from({ length: n }, (_, i) => find(i));
  const ends: number[] = [];
  for (let i = 0; i < n; i++) if (pts.require("pass").getString(i) === "ports") ends.push(i);
  const rot = n > 0 ? pts.require("rot").data : [];
  const size = new Map<number, number>();
  const faces = new Map<number, Set<string>>();
  // A port piece points along +X into the block, which tells its face.
  const face = (i: number): string => {
    const [qx, qy, qz, qw] = [0, 1, 2, 3].map((k) => rot[i * 4 + k]!) as [number, number, number, number];
    return [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qz * qw), 2 * (qx * qz - qy * qw)].map((c) => Math.round(c)).join();
  };
  for (const i of ends) {
    const g = groups[i]!;
    size.set(g, (size.get(g) ?? 0) + 1);
    faces.set(g, (faces.get(g) ?? new Set()).add(face(i)));
  }
  const at = ends.map((index) => ({ index, group: groups[index]!, joined: size.get(groups[index]!)! > 1 }));
  return {
    ports: ends.length,
    joined: at.filter((p) => p.joined).length,
    through: at.filter((p) => faces.get(p.group)!.size > 1).length,
    closures,
    at,
    groups,
  };
}
