/**
 * The columns a rig is made of, and the reading and writing of them.
 *
 * A rig is ordinary geometry: a piece is a point and a link a polyline
 * between two of them. What makes it a rig is these columns, and every pass
 * writes all of them, so a node downstream never has to ask which passes ran.
 */
import {
  type Attribute,
  type AttrDefault,
  type AttrType,
  type Geometry,
  STANDARD_POINT_ATTRS,
  createPointCloud,
} from "../data/index.js";
import { deriveGeometry } from "../data/derive.js";
import { f32Bits } from "../data/identity.js";
import { type FrameIds, buildBoxes } from "../nodes/boxTable.js";
import { f32Ulp } from "../nodes/latticeSnap.js";
import { hashCombine } from "../random/index.js";
import { type RegisteredKit, getKit, kitKey } from "./kit.js";
import { type KitTable, RESERVED, SWEEP, buildKitTable, typeOf } from "./kitTable.js";
import { matrixFromQuat } from "./pose.js";
import { NO_HIT, Pieces, type Rejects, type Volumes, rootId } from "./solver.js";
import type { CompiledRule } from "./rules.js";

interface ColumnSpec {
  readonly name: string;
  readonly type: AttrType;
  readonly size: number;
  readonly value: AttrDefault;
}

const col = (name: string, type: AttrType, size: number, value: AttrDefault): ColumnSpec => ({ name, type, size, value });

/** Every column a piece carries besides the standard point attributes. */
export const PIECE_ATTRS: readonly ColumnSpec[] = [
  col("pieceType", "string", 1, ""),
  col("kit", "string", 1, ""),
  col("pieceId", "u32", 2, [0, 0]),
  col("parentId", "u32", 2, [0, 0]),
  col("parentSocket", "string", 1, ""),
  col("ownSocket", "string", 1, ""),
  col("socketAt", "f32", 2, [0, 0]),
  col("socketSlot", "i32", 1, 0),
  col("pinned", "bool", 1, 0),
  col("body", "u32", 2, [0, 0]),
  col("depth", "i32", 1, 0),
  col("along", "f32", 1, 0),
  col("order", "i32", 1, 0),
  col("pass", "string", 1, ""),
  col("group", "i32", 1, -1),
  col("groupIndex", "i32", 1, -1),
  col("side", "i32", 1, 0),
];

/** A body: a set of pieces with no moving joint between them. */
const BODY_ATTRS: readonly ColumnSpec[] = [
  col("body", "u32", 2, [0, 0]),
  col("parentBody", "u32", 2, [0, 0]),
  col("jointType", "string", 1, "fixed"),
  col("jointAxis", "f32", 3, [0, 0, 1]),
  col("jointMin", "f32", 1, 0),
  col("jointMax", "f32", 1, 0),
  col("jointSwing", "f32", 1, 0),
  col("depth", "i32", 1, 0),
];

const VOLUME_ATTRS: readonly ColumnSpec[] = [
  col("kind", "string", 1, "reserved"),
  col("tag", "string", 1, ""),
  col("body", "u32", 2, [0, 0]),
];

function cloud(count: number, specs: readonly ColumnSpec[]): Geometry {
  const geo = createPointCloud(count);
  for (const c of specs) geo.attrs.point.add(c.name, c.type, c.size, c.value);
  return geo;
}

/** The bodies of a rig with nothing that moves: the one static body, id 0,0. */
export const staticBodies = (): Geometry => cloud(1, BODY_ATTRS);
/** A `volumes` output with nothing reserved. */
export const noVolumes = (): Geometry => cloud(0, VOLUME_ATTRS);

function shape(a: { type: AttrType; tupleSize: number }): string {
  return `${a.type} x${a.tupleSize}`;
}

/** An optional input column, refused when it is there in another shape. */
function column(node: string, pin: string, geo: Geometry, name: string, type: AttrType, size: number): Attribute | undefined {
  const a = geo.attrs.point.get(name);
  if (a === undefined || (a.type === type && a.tupleSize === size)) return a;
  throw new Error(
    `${node}: point attribute "${name}" on pin "${pin}" is ${shape(a)}, but a rig's "${name}" is ${type} x${size}; rename the other column first`,
  );
}

/** Metres from the origin past which positions are refused: f32 is 64 m coarse there already. */
const FARTHEST = 1e9;

function refusePlace(node: string, pin: string, point: number, value: number): never {
  const why = Number.isFinite(value) ? `farther than ${FARTHEST} from the origin` : "not finite";
  throw new Error(`${node}: point ${point} on pin "${pin}" is at a position that is ${why} (${value}); fix it upstream, or drop the point`);
}

/** The positions on a pin, as f32 triples. */
export function requireVec3Position(node: string, pin: string, geo: Geometry): ArrayLike<number> {
  const P = column(node, pin, geo, "P", "f32", 3);
  if (P === undefined && geo.pointCount > 0) throw new Error(`${node}: the points on pin "${pin}" have no position "P"`);
  const data = P?.data ?? [];
  for (let i = 0; i < geo.pointCount * 3; i++) if (!(Math.abs(data[i]) <= FARTHEST)) refusePlace(node, pin, Math.floor(i / 3), data[i]);
  return data;
}

/** A rig read back from its columns. */
export interface ReadRig {
  readonly table: KitTable;
  readonly pieces: Pieces;
  readonly pass: (piece: number) => string;
  /** 1 for a piece no pass had seen yet: a point placed by hand. */
  readonly adopted: Uint8Array;
}

/**
 * Read a rig. A point with a `pieceType` and no `pieceId` is a piece placed
 * by hand: it becomes a root, pinned, of the node's own kit unless it names
 * another.
 */
export function readRig(node: string, geo: Geometry, kit: RegisteredKit, ownPass: string): ReadRig {
  const n = geo.pointCount;
  const typeCol = column(node, "rig", geo, "pieceType", "string", 1);
  if (typeCol === undefined && n > 0) {
    throw new Error(
      `${node}: the points on pin "rig" have no "pieceType", so nothing says what each one is. Name a piece of the kit on every point with setAttribute (name "pieceType", a string)`,
    );
  }
  const kitCol = column(node, "rig", geo, "kit", "string", 1);
  const get = (name: string, type: AttrType, size: number): ArrayLike<number> | undefined => column(node, "rig", geo, name, type, size)?.data;
  const P = requireVec3Position(node, "rig", geo);
  const rot = get("rot", "f32", 4);
  const scale = get("scale", "f32", 3);
  const seed = get("seed", "u32", 1);
  const id = get("pieceId", "u32", 2);
  const parentId = get("parentId", "u32", 2);
  const parentSocket = column(node, "rig", geo, "parentSocket", "string", 1);
  const ownSocket = column(node, "rig", geo, "ownSocket", "string", 1);
  const at = get("socketAt", "f32", 2);
  const slot = get("socketSlot", "i32", 1);
  const body = get("body", "u32", 2);
  const depth = get("depth", "i32", 1);
  const along = get("along", "f32", 1);
  const passCol = column(node, "rig", geo, "pass", "string", 1);

  // The node's kit first, then any other a piece names.
  const own = kitKey(kit);
  const kits = new Map([[own, kit]]);
  const keyOf = new Map<string, string>();
  const kitOf = (i: number): string => {
    const name = kitCol?.getString(i) ?? "";
    let key = keyOf.get(name);
    if (key === undefined) {
      if (name === "" || name === own || name === kit.kit.name) key = own;
      else {
        const entry = getKit(name);
        key = kitKey(entry);
        kits.set(key, entry);
      }
      keyOf.set(name, key);
    }
    return key;
  };
  if (kitCol !== undefined) for (let i = 0; i < n; i++) kitOf(i);
  const table = buildKitTable([...kits.values()]);

  const pieces = new Pieces();
  const adopted = new Uint8Array(n);
  const types = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const p = pieces.push();
    const kitName = kitOf(i);
    const name = typeCol!.getString(i);
    const key = `${kitName}/${name}`;
    let type = types.get(key);
    if (type === undefined) {
      type = typeOf(table, kitName, name);
      if (type < 0) {
        const known = table.types.filter((_, t) => table.typeKit[t] === kitName).map((t) => t.id);
        throw new Error(`${node}: point ${i} on pin "rig" has pieceType "${name}", which kit "${kitName}" does not have; its pieces: ${known.join(", ")}`);
      }
      types.set(key, type);
    }
    pieces.type[p] = type;
    for (let k = 0; k < 3; k++) {
      const v = P[i * 3 + k];
      pieces.P[p * 3 + k] = v;
      if (scale !== undefined && Math.abs(scale[i * 3 + k] - 1) > 1e-6) {
        throw new Error(`${node}: point ${i} on pin "rig" ("${name}") has a scale other than 1; a piece's boxes and sockets are in metres, so give the kit a piece of the size you want`);
      }
    }
    const q = rot === undefined ? [0, 0, 0, 1] : [rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3]];
    if (!matrixFromQuat(pieces.rows, p * 9, q[0], q[1], q[2], q[3])) {
      throw new Error(`${node}: point ${i} on pin "rig" ("${name}") has a "rot" that is no rotation: ${q.join(", ")}`);
    }
    pieces.quat.set(q, p * 4);
    let hi = id === undefined ? 0 : id[i * 2];
    let lo = id === undefined ? 0 : id[i * 2 + 1];
    if (hi === 0 && lo === 0) {
      adopted[i] = 1;
      // Adding 0 makes -0 the 0 it equals, so one spot is one id.
      ({ hi, lo } = rootId(f32Bits(P[i * 3] + 0), f32Bits(P[i * 3 + 1] + 0), f32Bits(P[i * 3 + 2] + 0), seed === undefined ? 0 : seed[i]));
    }
    pieces.idHi[p] = hi;
    pieces.idLo[p] = lo;
    const twin = pieces.byId.get(hi, lo);
    if (twin >= 0) {
      throw new Error(
        `${node}: points ${twin} and ${i} on pin "rig" are the same piece: ` +
          (adopted[i] === 1 ? "two pieces placed by hand need different positions or seeds" : `both have pieceId ${hi},${lo}, so the rig was merged with a copy of itself`),
      );
    }
    pieces.byId.set(p);
    pieces.bodyHi[p] = body === undefined ? 0 : body[i * 2];
    pieces.bodyLo[p] = body === undefined ? 0 : body[i * 2 + 1];
    pieces.parentSocket[p] = -1;
    pieces.ownSocket[p] = -1;
    pieces.parent[p] = -1;
    if (adopted[i] === 1) continue;
    pieces.parentHi[p] = parentId === undefined ? 0 : parentId[i * 2];
    pieces.parentLo[p] = parentId === undefined ? 0 : parentId[i * 2 + 1];
    pieces.at[p] = at === undefined ? 0 : at[i * 2];
    pieces.slot[p] = slot === undefined ? 0 : slot[i];
    pieces.depth[p] = depth === undefined ? 0 : depth[i];
    pieces.along[p] = along === undefined ? 0 : along[i];
    pieces.ownSocket[p] = socketNamed(node, table, type, ownSocket?.getString(i) ?? "", i, "ownSocket");
  }
  // Parents second: a rig's points may be in any order.
  for (let p = 0; p < n; p++) {
    if (pieces.parentHi[p] === 0 && pieces.parentLo[p] === 0) continue;
    const parent = pieces.byId.get(pieces.parentHi[p], pieces.parentLo[p]);
    // A parent that was filtered out leaves its child a piece like any other.
    if (parent < 0) continue;
    pieces.parentSocket[p] = socketNamed(node, table, pieces.type[parent], parentSocket?.getString(p) ?? "", p, "parentSocket");
    pieces.link(p, parent);
  }
  return { table, pieces, adopted, pass: (p) => (p >= n ? ownPass : (passCol?.getString(p) ?? "")) };
}

function socketNamed(node: string, table: KitTable, type: number, name: string, i: number, attr: string): number {
  if (name === "") return -1;
  for (let j = table.socketStart[type]; j < table.socketStart[type + 1]; j++) if (table.socketId[j] === name) return j;
  throw new Error(`${node}: point ${i} on pin "rig" has ${attr} "${name}", and piece "${table.types[type].id}" has no such socket`);
}

/** The boxes on the `volumes` pin. */
export function readVolumes(node: string, geo: Geometry | undefined, claims: readonly string[]): Volumes {
  const n = geo?.pointCount ?? 0;
  const kind = new Uint8Array(n);
  const claimed = new Uint8Array(n);
  const bodyHi = new Uint32Array(n);
  const bodyLo = new Uint32Array(n);
  if (geo === undefined || n === 0) {
    const none = new Float64Array(0);
    return { count: 0, centre: none, axes: none, half: none, aligned: kind, kind, bodyHi, bodyLo, claimed };
  }
  const boxes = buildBoxes(node, geo, "volumes", new Map() as FrameIds);
  const kinds = column(node, "volumes", geo, "kind", "string", 1);
  const tags = column(node, "volumes", geo, "tag", "string", 1);
  const body = column(node, "volumes", geo, "body", "u32", 2)?.data;
  const half = boxes.half.slice();
  for (let i = 0; i < n; i++) {
    const k = kinds?.getString(i) ?? "reserved";
    if (k !== "reserved" && k !== "sweep") {
      throw new Error(`${node}: point ${i} on pin "volumes" has kind "${k}"; it must be "reserved" or "sweep"`);
    }
    kind[i] = k === "sweep" ? SWEEP : RESERVED;
    claimed[i] = claims.includes(tags?.getString(i) ?? "") ? 1 : 0;
    if (body !== undefined) {
      bodyHi[i] = body[i * 2];
      bodyLo[i] = body[i * 2 + 1];
    }
    // Less what f32 storage can hide at this box's own distance, as every
    // piece's boxes are.
    let far = 0;
    for (let a = 0; a < 3; a++) {
      const c = Math.abs(boxes.centre[i * 3 + a]);
      if (!(c <= FARTHEST)) refusePlace(node, "volumes", i, boxes.centre[i * 3 + a]);
      far = Math.max(far, c + half[i * 3] + half[i * 3 + 1] + half[i * 3 + 2]);
    }
    for (let a = 0; a < 3; a++) half[i * 3 + a] -= 2 * f32Ulp(far);
  }
  return { count: n, centre: boxes.centre, axes: boxes.axes, half, aligned: boxes.aligned, kind, bodyHi, bodyLo, claimed };
}

function ensure(node: string, geo: Geometry, c: ColumnSpec): Attribute {
  return column(node, "rig", geo, c.name, c.type, c.size) ?? geo.attrs.point.add(c.name, c.type, c.size, c.value);
}

/** The input rig with the grown pieces after it, links and every other column kept. */
export function writeRig(node: string, src: Geometry, rig: ReadRig, inputs: number, pass: string): Geometry {
  const { pieces: s, table: t, adopted } = rig;
  const grown: number[] = [];
  for (let p = inputs; p < s.count; p++) if (s.alive[p] === 1) grown.push(p);
  const out = deriveGeometry(src);
  for (const a of STANDARD_POINT_ATTRS) ensure(node, out, { name: a.name, type: a.type, size: a.tupleSize, value: a.defaultValue });
  for (const c of PIECE_ATTRS) ensure(node, out, c);
  const pts = out.attrs.point;
  pts.resize(inputs + grown.length);
  const w = (name: string): Float32Array | Int32Array | Uint32Array | Uint8Array => pts.require(name).writable();
  const typeCol = pts.require("pieceType");
  const typeCode = t.types.map((x) => typeCol.internString(x.id));
  const kitCol = pts.require("kit");
  const kitCode = t.typeKit.map((k) => kitCol.internString(k));
  const parentSocketCol = pts.require("parentSocket");
  const parentSocketCode = t.socketId.map((x) => parentSocketCol.internString(x));
  const ownSocketCol = pts.require("ownSocket");
  const ownSocketCode = t.socketId.map((x) => ownSocketCol.internString(x));
  const passCode = pts.require("pass").internString(pass);
  const [pieceType, kit, pieceId, parentId] = [w("pieceType"), w("kit"), w("pieceId"), w("parentId")];
  const [parentSocket, ownSocket, socketAt, socketSlot] = [w("parentSocket"), w("ownSocket"), w("socketAt"), w("socketSlot")];
  const [body, depth, along, order, passes] = [w("body"), w("depth"), w("along"), w("order"), w("pass")];
  const [P, rot, lo, hi, seed] = [w("P"), w("rot"), w("boundsMin"), w("boundsMax"), w("seed")];
  const pinned = w("pinned");

  for (let i = 0; i < inputs; i++) {
    if (adopted[i] === 0) continue;
    pieceId[i * 2] = s.idHi[i];
    pieceId[i * 2 + 1] = s.idLo[i];
    kit[i] = kitCode[s.type[i]];
    pinned[i] = 1;
    lo.set(t.bounds.subarray(s.type[i] * 6, s.type[i] * 6 + 3), i * 3);
    hi.set(t.bounds.subarray(s.type[i] * 6 + 3, s.type[i] * 6 + 6), i * 3);
  }
  for (let g = 0; g < grown.length; g++) {
    const p = grown[g];
    const i = inputs + g;
    const type = s.type[p];
    for (let k = 0; k < 3; k++) {
      P[i * 3 + k] = s.P[p * 3 + k];
      lo[i * 3 + k] = t.bounds[type * 6 + k];
      hi[i * 3 + k] = t.bounds[type * 6 + 3 + k];
    }
    for (let k = 0; k < 4; k++) rot[i * 4 + k] = s.quat[p * 4 + k];
    pieceType[i] = typeCode[type];
    kit[i] = kitCode[type];
    pieceId[i * 2] = s.idHi[p];
    pieceId[i * 2 + 1] = s.idLo[p];
    parentId[i * 2] = s.parentHi[p];
    parentId[i * 2 + 1] = s.parentLo[p];
    parentSocket[i] = parentSocketCode[s.parentSocket[p]];
    ownSocket[i] = ownSocketCode[s.ownSocket[p]];
    socketAt[i * 2] = s.at[p];
    socketSlot[i] = s.slot[p];
    body[i * 2] = s.bodyHi[p];
    body[i * 2 + 1] = s.bodyLo[p];
    depth[i] = s.depth[p];
    along[i] = s.along[p];
    order[i] = g;
    passes[i] = passCode;
    seed[i] = hashCombine(s.idHi[p], s.idLo[p]);
  }
  writeGroups(rig, inputs, grown, w("group"), w("groupIndex"));
  return out;
}

/**
 * Rows, for a host that addresses pieces by number. A RUN is a chain of
 * pieces each turned the same way as the one it joins: a straight stretch of
 * truss, however many sections long. Grown pieces that continue a run share
 * its group; pieces attached to a run share one group per side of it, so the
 * lamps under one stretch are a row. `groupIndex` counts along the row.
 */
function writeGroups(rig: ReadRig, inputs: number, grown: readonly number[], group: Uint8Array | ArrayLike<number>, index: Uint8Array | ArrayLike<number>): void {
  const { pieces: s, table: t } = rig;
  const groups = group as Int32Array;
  const indices = index as Int32Array;
  const runs = new Int32Array(s.count).fill(-1);
  const same = (a: number, b: number): boolean => {
    for (let k = 0; k < 9; k++) if (Math.abs(s.rows[a * 9 + k] - s.rows[b * 9 + k]) > 1e-5) return false;
    return true;
  };
  /** The first piece of the run `p` is in. */
  const runOf = (p: number): number => {
    const chain: number[] = [];
    let q = p;
    while (runs[q] < 0) {
      chain.push(q);
      const parent = s.parent[q];
      if (parent < 0 || !same(q, parent)) {
        runs[q] = q;
        break;
      }
      q = parent;
    }
    const run = runs[q];
    for (const c of chain) runs[c] = run;
    return run;
  };
  const rows = new Map<string, number[]>();
  for (let g = 0; g < grown.length; g++) {
    const p = grown[g];
    const parent = s.parent[p];
    const j = s.parentSocket[p];
    // A piece that opens further places continues a run; one at the end of
    // the line hangs from its parent's, on the side it was put.
    const continues = same(p, parent) && t.socketRail[j] === 0;
    const run = runOf(continues ? p : parent);
    const key = continues || t.socketRail[j] === 0 ? `${runOf(p)}` : `${run}/${t.socketId[j]}`;
    const row = rows.get(key);
    if (row === undefined) rows.set(key, [g]);
    else row.push(g);
  }
  // Numbers go on from the passes before, so one number is one row of the rig.
  let next = 0;
  for (let i = 0; i < inputs; i++) next = Math.max(next, groups[i] + 1);
  for (const row of rows.values()) {
    const first = grown[row[0]];
    const parent = s.parent[first];
    const j = s.parentSocket[first];
    // Along the rail for a row on one, along the join for a run.
    const o = j * 9 + (t.socketRail[j] === 1 ? 0 : 6);
    const d = [0, 1, 2].map((a) => t.socketRows[o] * s.rows[parent * 9 + a] + t.socketRows[o + 1] * s.rows[parent * 9 + 3 + a] + t.socketRows[o + 2] * s.rows[parent * 9 + 6 + a]);
    const along = Float64Array.from(row, (g) => s.P[grown[g] * 3] * d[0] + s.P[grown[g] * 3 + 1] * d[1] + s.P[grown[g] * 3 + 2] * d[2]);
    const byAlong = row.map((_, i) => i).sort((a, b) => along[a] - along[b] || a - b);
    byAlong.forEach((r, i) => {
      groups[inputs + row[r]] = next;
      indices[inputs + row[r]] = i;
    });
    next++;
  }
}

/** The `rejects` output: one point per refused candidate. */
export function writeRejects(r: Rejects, rig: ReadRig, volumes: Volumes, rules: readonly CompiledRule[]): Geometry {
  const { pieces: s, table: t } = rig;
  const n = r.type.length;
  const geo = cloud(n, [
    col("pieceType", "string", 1, ""),
    col("parentId", "u32", 2, [0, 0]),
    col("parentSocket", "string", 1, ""),
    col("socketAt", "f32", 2, [0, 0]),
    col("rule", "string", 1, ""),
    col("reason", "string", 1, ""),
    col("hitId", "u32", 2, [0, 0]),
    col("hitKind", "string", 1, ""),
    col("wave", "i32", 1, 0),
  ]);
  const pts = geo.attrs.point;
  (pts.require("P").writable() as Float32Array).set(r.P);
  (pts.require("rot").writable() as Float32Array).set(r.rot);
  const lo = pts.require("boundsMin").writable();
  const hi = pts.require("boundsMax").writable();
  for (let i = 0; i < n; i++) {
    const type = r.type[i];
    if (type >= 0) {
      pts.require("pieceType").setString(i, t.types[type].id);
      for (let k = 0; k < 3; k++) {
        lo[i * 3 + k] = t.bounds[type * 6 + k];
        hi[i * 3 + k] = t.bounds[type * 6 + 3 + k];
      }
    }
    const p = r.parent[i];
    pts.require("parentId").setTuple(i, [s.idHi[p], s.idLo[p]]);
    pts.require("parentSocket").setString(i, t.socketId[r.socket[i]]);
    pts.require("socketAt").setTuple(i, [r.at[i], 0]);
    pts.require("rule").setString(i, rules[r.rule[i]].name);
    pts.require("reason").setString(i, r.reason[i]);
    pts.require("wave").set(i, r.wave[i]);
    const h = r.hit[i];
    if (h >= 0) {
      pts.require("hitId").setTuple(i, [s.idHi[h], s.idLo[h]]);
      pts.require("hitKind").setString(i, "piece");
    } else if (h !== NO_HIT) {
      pts.require("hitKind").setString(i, volumes.kind[-1 - h] === SWEEP ? "sweep" : "reserved");
    }
  }
  geo.attrs.detail.add("rejectsDropped", "i32", 1, r.dropped);
  return geo;
}
