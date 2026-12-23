/**
 * OPEN SOCKETS AS POINTS. `rigSockets` lists the places something could still
 * be joined to a rig, one point each; ordinary nodes thin them out or write
 * numbers on them; and `rigGrow` and `rigAttach` take what is left on their
 * `sockets` pin as the only places to begin from.
 *
 * A place is named by its piece's id, its socket's and where on it, never by
 * an index, so points may be dropped, reordered and merged in between. Where a
 * point stands is told by those and not read back from its P.
 */
import { Geometry, createPointCloud } from "../data/index.js";
import { copyElements } from "../nodes/util.js";
import type { ReadRig } from "./columns.js";
import { column } from "./inputs.js";
import { Crowd, ID_LO, across, joinedBy, placeHash, placeStep, slotTaken, stretchPlaces, wideRoom } from "./places.js";
import { mulRows, storeRotation } from "./pose.js";
import type { CompiledPlaces, CompiledSelector } from "./rules.js";

/** Places to begin from, and the points they were read from. */
export interface ListedSockets {
  readonly count: number;
  readonly piece: Int32Array;
  readonly socket: Int32Array;
  readonly slot: Int32Array;
  readonly at: Float64Array;
  readonly atY: Float64Array;
  readonly points: Geometry;
}

/** The point columns `writeSockets` adds, beside the standard ones. */
const COLUMNS = [
  ["pieceId", "u32", 2],
  ["pieceType", "string", 1],
  ["socket", "string", 1],
  ["socketTag", "string", 1],
  ["socketAt", "f32", 2],
  ["socketSlot", "i32", 1],
  ["socketSize", "f32", 2],
  ["depth", "i32", 1],
  ["along", "f32", 1],
  ["pass", "string", 1],
  ["group", "i32", 1],
  ["groupIndex", "i32", 1],
] as const;

/** Every open place `pick` answers for, on rails and faces the ones `where` lists. `src` is the geometry `rig` was read from. */
export function writeSockets(rig: ReadRig, src: Geometry, pick: CompiledSelector, where: CompiledPlaces, seed: number): Geometry {
  const { pieces: s, table: t, links } = rig;
  const found: number[] = [];
  const stops: number[] = [];
  const spots = new Set<string>();
  let known: Crowd | undefined;
  const crowd = (): Crowd => (known ??= new Crowd(t, s));
  for (let p = 0; p < s.count; p++) {
    if (pick.passes !== undefined && !pick.passes.includes(rig.pass(p))) continue;
    for (let j = t.socketStart[s.type[p]]; j < t.socketStart[s.type[p] + 1]; j++) {
      if (pick.match[j] === 0 || joinedBy(t, s, p, j) || links.closes(p, j)) continue;
      if (t.socketWide[j] === 0) {
        for (let slot = 0; slot < t.socketCapacity[j]; slot++) if (!slotTaken(s, p, j, slot)) found.push(p, j, slot, 0, 0);
        continue;
      }
      stretchPlaces(stops, where, t.socketSize, j * 2, seed, s.idHi[p], s.idLo[p], t.socketHash[j]);
      spots.clear();
      for (let i = 0; i < stops.length; i += 2) {
        // A list may name one place twice.
        const spot = `${placeStep(stops[i])} ${placeStep(stops[i + 1])}`;
        if (spots.has(spot) || wideRoom(t, s, crowd, p, j, stops[i], stops[i + 1]) !== undefined) continue;
        spots.add(spot);
        found.push(p, j, 0, stops[i], stops[i + 1]);
      }
    }
  }
  const n = found.length / 5;
  const geo = createPointCloud(n);
  const pts = geo.attrs.point;
  for (const [name, type, size] of COLUMNS) pts.add(name, type, size, name === "group" || name === "groupIndex" ? -1 : undefined);
  const col = (name: string): Float32Array => pts.require(name).writable() as Float32Array;
  const [P, rot, seeds, id, at, slot] = ["P", "rot", "seed", "pieceId", "socketAt", "socketSlot"].map(col);
  const [size, depth, along, group, groupIndex] = ["socketSize", "depth", "along", "group", "groupIndex"].map(col);
  const [types, names, tags, passes] = ["pieceType", "socket", "socketTag", "pass"].map((name) => pts.require(name));
  const [ownGroup, ownIndex] = ["group", "groupIndex"].map((name) => column("rigSockets", "rig", src, name, "i32", 1)?.data);
  const rows = new Float64Array(9);
  for (let i = 0; i < n; i++) {
    const [p, j, k, x, y] = found.slice(i * 5, i * 5 + 5);
    mulRows(rows, 0, t.socketRows, j * 9, s.rows, p * 9);
    storeRotation(rows, 0, rot, i * 4);
    const own = [0, 1, 2].map((a) => t.socketAt[j * 3 + a]);
    for (let a = 0; a < 3; a++) {
      P[i * 3 + a] = s.P[p * 3 + a] + own[0] * s.rows[p * 9 + a] + own[1] * s.rows[p * 9 + 3 + a] + own[2] * s.rows[p * 9 + 6 + a] + x * rows[a] + y * rows[3 + a];
    }
    seeds[i] = placeHash(ID_LO, seed, s.idHi[p], s.idLo[p], t.socketHash[j], k + placeStep(y), placeStep(x));
    id[i * 2] = s.idHi[p];
    id[i * 2 + 1] = s.idLo[p];
    at[i * 2] = x;
    at[i * 2 + 1] = y;
    slot[i] = k;
    size[i * 2] = t.socketSize[j * 2];
    size[i * 2 + 1] = t.socketSize[j * 2 + 1];
    // As a rule's fields read them: of what would be joined here.
    depth[i] = s.depth[p] + 1;
    along[i] = s.along[p] + across(t, s, p, j, x, y);
    if (ownGroup !== undefined) group[i] = ownGroup[p];
    if (ownIndex !== undefined) groupIndex[i] = ownIndex[p];
    types.setString(i, t.types[s.type[p]].id);
    names.setString(i, t.socketId[j]);
    tags.setString(i, t.socketTag[j]);
    passes.setString(i, rig.pass(p));
  }
  return geo;
}

/** The places on the `sockets` pin, found again on the rig. */
export function readSockets(node: string, geo: Geometry, rig: ReadRig): ListedSockets {
  const n = geo.pointCount;
  const { pieces: s, table: t } = rig;
  const read = (name: string, type: "u32" | "f32" | "i32", size: number): ArrayLike<number> | undefined => column(node, "sockets", geo, name, type, size)?.data;
  const id = read("pieceId", "u32", 2);
  const names = column(node, "sockets", geo, "socket", "string", 1);
  if (n > 0 && (id === undefined || names === undefined)) {
    throw new Error(`${node}: the points on pin "sockets" have no "${id === undefined ? "pieceId" : "socket"}", so nothing says which socket each one is; connect the \`sockets\` output of rigSockets, or points filtered from it`);
  }
  const at = read("socketAt", "f32", 2);
  const slot = read("socketSlot", "i32", 1);
  const out = { count: n, piece: new Int32Array(n), socket: new Int32Array(n), slot: new Int32Array(n), at: new Float64Array(n), atY: new Float64Array(n), points: geo };
  const known = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const p = s.byId.get(id![i * 2], id![i * 2 + 1]);
    const point = `${node}: point ${i} on pin "sockets"`;
    if (p < 0) throw new Error(`${point} is a socket of piece ${id![i * 2]},${id![i * 2 + 1]}, which is not on pin "rig"; make the points with rigSockets from the same rig, after any rigPrune`);
    const type = s.type[p];
    const name = names!.getString(i);
    const key = `${type} ${name}`;
    let j = known.get(key);
    if (j === undefined) {
      const own = Array.from({ length: t.socketStart[type + 1] - t.socketStart[type] }, (_, k) => t.socketStart[type] + k);
      j = own.find((k) => t.socketId[k] === name);
      if (j === undefined) throw new Error(`${point} is of socket "${name}", which piece "${t.types[type].id}" does not have; its sockets: ${own.map((k) => t.socketId[k]).join(", ") || "none"}`);
      known.set(key, j);
    }
    out.piece[i] = p;
    out.socket[i] = j;
    const lost = t.socketWide[j] === 1 ? at === undefined && "socketAt" : t.socketCapacity[j] > 1 && slot === undefined && "socketSlot";
    if (lost) throw new Error(`${point} is on socket "${name}" of piece "${t.types[type].id}", which has several places, and carries no "${lost}" to say which; keep that column of the points rigSockets made`);
    if (t.socketWide[j] === 0) {
      const k = slot === undefined ? 0 : slot[i];
      if (!(k >= 0 && k < t.socketCapacity[j])) throw new Error(`${point} has socketSlot ${k}, and socket "${name}" of piece "${t.types[type].id}" holds ${t.socketCapacity[j]}, counted from 0`);
      out.slot[i] = k;
      continue;
    }
    for (let a = 0; a < 2; a++) {
      const [v, most] = [at![i * 2 + a], t.socketSize[j * 2 + a]];
      if (!(v >= -SLACK && v <= most + SLACK)) throw new Error(`${point} has socketAt ${v} along its ${a === 0 ? "+X" : "+Y"}, and socket "${name}" of piece "${t.types[type].id}" goes from 0 to ${most} m`);
      (a === 0 ? out.at : out.atY)[i] = Math.min(most, Math.max(0, v));
    }
  }
  return out;
}

/** How far past an end a place may say it is, in metres, before it is refused: more than f32 can hide on any socket. */
const SLACK = 1e-3;

/** `sites`, the points a rule's fields read, with every further column of the listed sockets they began from. */
export function withSocketColumns(sites: Geometry, listed: ListedSockets, rows: ArrayLike<number>): Geometry {
  const out = new Geometry();
  const pts = out.attrs.point;
  const own = sites.attrs.point;
  copyElements(listed.points.attrs.point, pts, rows, rows.length);
  for (const name of own.names()) if (pts.has(name)) pts.remove(name);
  for (const name of own.names()) {
    const a = own.require(name);
    pts.add(name, a.type, a.tupleSize).writable().set(a.data.subarray(0, rows.length * a.tupleSize));
  }
  return out;
}
