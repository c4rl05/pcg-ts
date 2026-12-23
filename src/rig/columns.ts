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
  type AttributeSet,
  type Geometry,
  PRIMTYPE_ATTR,
  STANDARD_POINT_ATTRS,
  createPointCloud,
  setPolylineTopology,
} from "../data/index.js";
import { deriveGeometry } from "../data/derive.js";
import { f32Bits } from "../data/identity.js";
import { type FrameIds, buildBoxes } from "../nodes/boxTable.js";
import { f32Ulp } from "../nodes/latticeSnap.js";
import { hashCombine } from "../random/index.js";
import type { Box3 } from "./block.js";
import { Bodies } from "./bodies.js";
import { FARTHEST, type RegisteredKit, getKit, kitKey } from "./kit.js";
import { BLOCK, JOINT_TYPES, type KitTable, RESERVED, SLIDE, SWEEP, buildKitTable, typeOf } from "./kitTable.js";
import { matrixFromQuat, storeRotation } from "./pose.js";
import type { Port } from "./ports.js";
import { CLOSURE, Chain, LINK_KINDS, type LinkCode, Links } from "./links.js";
import { NO_HIT, Pieces } from "./pieces.js";
import { ID_HI, ID_LO, type Rejects, placeHash, rootId } from "./solver.js";
import type { Volumes } from "./standing.js";
import type { CompiledRule } from "./rules.js";
import type { LinkRejects } from "./linker.js";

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
  col("bodyIndex", "i32", 1, 0),
  col("sweep", "bool", 1, 1),
  col("depth", "i32", 1, 0),
  col("along", "f32", 1, 0),
  col("order", "i32", 1, 0),
  col("pass", "string", 1, ""),
  col("group", "i32", 1, -1),
  col("groupIndex", "i32", 1, -1),
  col("side", "i32", 1, 0),
];

/** What a link carries: on its two vertices, where it is on each piece; on the primitive, the rest. */
export const LINK_VERTEX_ATTRS: readonly ColumnSpec[] = [col("anchor", "f32", 3, [0, 0, 0])];
export const LINK_ATTRS: readonly ColumnSpec[] = [
  col("linkKind", "string", 1, ""),
  col("linkType", "string", 1, ""),
  col("linkId", "u32", 2, [0, 0]),
  col("restLength", "f32", 1, 0),
  col("radius", "f32", 1, 0),
  col("sweep", "bool", 1, 0),
];

/** A body: a set of pieces with no moving joint between them. P and rot are the pivot and frame of the joint it hangs by. */
const BODY_ATTRS: readonly ColumnSpec[] = [
  col("body", "u32", 2, [0, 0]),
  col("parentBody", "u32", 2, [0, 0]),
  col("jointType", "string", 1, "fixed"),
  col("jointTag", "string", 1, ""),
  col("jointAxis", "f32", 3, [0, 0, 1]),
  col("jointMin", "f32", 1, 0),
  col("jointMax", "f32", 1, 0),
  col("jointSwing", "f32", 1, 0),
  col("jointKeepOut", "f32", 1, 0),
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

/** The bodies on the `bodies` pin; with nothing connected, the one that never moves. */
export function readBodies(node: string, geo: Geometry | undefined): Bodies {
  const bodies = new Bodies();
  const n = geo?.pointCount ?? 0;
  if (geo === undefined || n === 0) return bodies;
  const need = (name: string, type: AttrType, size: number): Attribute => {
    const a = column(node, "bodies", geo, name, type, size);
    if (a === undefined) throw new Error(`${node}: the points on pin "bodies" have no "${name}"; connect the \`bodies\` output of the rig node before this one`);
    return a;
  };
  const P = requireVec3Position(node, "bodies", geo);
  const [id, parentId] = [need("body", "u32", 2).data, need("parentBody", "u32", 2).data];
  const [types, tags] = [need("jointType", "string", 1), need("jointTag", "string", 1)];
  const [rot, axis] = [need("rot", "f32", 4).data, need("jointAxis", "f32", 3).data];
  const limits = ["jointMin", "jointMax", "jointSwing", "jointKeepOut"].map((name) => need(name, "f32", 1).data);
  const order = "pass the pin on from rig node to rig node as it is, neither filtered nor sorted";
  if (id[0] !== 0 || id[1] !== 0) throw new Error(`${node}: point 0 on pin "bodies" is not the body that never moves (id 0,0); ${order}`);
  const rows = new Map([["0,0", 0]]);
  for (let i = 1; i < n; i++) {
    const b = bodies.free();
    const name = `${id[i * 2]},${id[i * 2 + 1]}`;
    const parent = rows.get(`${parentId[i * 2]},${parentId[i * 2 + 1]}`);
    if (parent === undefined || rows.has(name)) throw new Error(`${node}: point ${i} on pin "bodies" (body ${name}) ${parent === undefined ? "comes before the body it hangs from" : "is there twice"}; ${order}`);
    const type = (JOINT_TYPES as readonly string[]).indexOf(types.getString(i));
    if (type < 1) throw new Error(`${node}: point ${i} on pin "bodies" has jointType "${types.getString(i)}"; it must be one of: ${JOINT_TYPES.slice(1).join(", ")}`);
    rows.set(name, b);
    bodies.hi[b] = id[i * 2];
    bodies.lo[b] = id[i * 2 + 1];
    bodies.parent[b] = parent;
    bodies.type[b] = type;
    bodies.tag[b] = tags.getString(i);
    for (let k = 0; k < 3; k++) {
      bodies.P[b * 3 + k] = P[i * 3 + k];
      bodies.axis[b * 3 + k] = axis[i * 3 + k];
    }
    for (let k = 0; k < 4; k++) {
      bodies.quat[b * 4 + k] = rot[i * 4 + k];
      bodies.limits[b * 4 + k] = limits[k][i];
    }
    const [min, max, swing, keepOut] = limits.map((l) => l[i]);
    if (!(min <= 0 && max >= 0 && swing >= 0 && keepOut >= 0 && Math.max(-min, max, swing, keepOut) <= FARTHEST)) {
      throw new Error(`${node}: point ${i} on pin "bodies" has the joint limits ${min} to ${max}, swing ${swing} and keepOut ${keepOut}; 0 must lie between the first two, and none may be below 0 or endless`);
    }
    if (type !== SLIDE && Math.max(-min, max, swing) > 180) throw new Error(`${node}: point ${i} on pin "bodies" turns more than 180 degrees one way (${min} to ${max}, swing ${swing}); ${order}`);
    const long = (v: ArrayLike<number>, o: number, size: number): number => Math.sqrt(Array.from({ length: size }, (_, k) => v[o + k] * v[o + k]).reduce((a, b) => a + b, 0));
    for (const [name, size, l] of [["jointAxis", 3, long(axis, i * 3, 3)], ["rot", 4, long(rot, i * 4, 4)]] as const) {
      if (!(Math.abs(l - 1) < 1e-3)) throw new Error(`${node}: point ${i} on pin "bodies" has a "${name}" of length ${l}, and its ${size} numbers must have a length of 1; ${order}`);
    }
    bodies.settle(b);
    bodies.count++;
  }
  return bodies;
}

/** The incoming bodies with the ones begun since after them, undefined when there are none, and where each row of `bodies` went. */
function writeBodies(node: string, src: Geometry | undefined, bodies: Bodies, known: number): { bodies: Geometry | undefined; index: Int32Array } {
  const index = Int32Array.from({ length: bodies.count }, (_, b) => b);
  const fresh: number[] = [];
  for (let b = known; b < bodies.count; b++) {
    if (bodies.alive[b] === 0) continue;
    index[b] = known + fresh.length;
    fresh.push(b);
  }
  if (fresh.length === 0) return { bodies: undefined, index };
  const geo = src === undefined || src.pointCount === 0 ? staticBodies() : deriveGeometry(src);
  for (const c of BODY_ATTRS) ensure(node, geo, c, "point", "bodies");
  const pts = geo.attrs.point;
  pts.resize(known + fresh.length);
  const w = (name: string): Float32Array => pts.require(name).writable() as Float32Array;
  const [P, rot, id, parentId, axis, depth] = [w("P"), w("rot"), w("body"), w("parentBody"), w("jointAxis"), w("depth")];
  const limits = ["jointMin", "jointMax", "jointSwing", "jointKeepOut"].map(w);
  fresh.forEach((b, f) => {
    const i = known + f;
    const up = bodies.parent[b];
    for (let k = 0; k < 3; k++) {
      P[i * 3 + k] = bodies.P[b * 3 + k];
      axis[i * 3 + k] = bodies.axis[b * 3 + k];
    }
    for (let k = 0; k < 4; k++) {
      rot[i * 4 + k] = bodies.quat[b * 4 + k];
      limits[k][i] = bodies.limits[b * 4 + k];
    }
    id[i * 2] = bodies.hi[b];
    id[i * 2 + 1] = bodies.lo[b];
    parentId[i * 2] = bodies.hi[up];
    parentId[i * 2 + 1] = bodies.lo[up];
    depth[i] = bodies.depth[b];
    pts.require("jointType").setString(i, JOINT_TYPES[bodies.type[b]]);
    pts.require("jointTag").setString(i, bodies.tag[b]);
  });
  return { bodies: geo, index };
}

function shape(a: { type: AttrType; tupleSize: number }): string {
  return `${a.type} x${a.tupleSize}`;
}

/** An optional input column, refused when it is there in another shape. */
export function column(
  node: string,
  pin: string,
  geo: Geometry,
  name: string,
  type: AttrType,
  size: number,
  domain: "point" | "vertex" | "primitive" = "point",
): Attribute | undefined {
  const a = geo.attrs[domain].get(name);
  if (a === undefined || (a.type === type && a.tupleSize === size)) return a;
  throw new Error(
    `${node}: ${domain} attribute "${name}" on pin "${pin}" is ${shape(a)}, but a rig's "${name}" is ${type} x${size}; rename the other column first`,
  );
}

function refusePlace(node: string, pin: string, point: number, value: number): never {
  const why = Number.isFinite(value) ? `farther than ${FARTHEST} from the origin` : "not finite";
  throw new Error(`${node}: point ${point} on pin "${pin}" is at a position that is ${why} (${value}); fix it upstream, or drop the point`);
}

/** Refuse box `i` of a pin if it is out of the world, or bigger than it. */
export function checkBoxPlace(node: string, pin: string, i: number, centre: ArrayLike<number>, half: ArrayLike<number>): void {
  for (let a = i * 3; a < i * 3 + 3; a++) {
    if (!(Math.abs(centre[a]) <= FARTHEST)) refusePlace(node, pin, i, centre[a]);
    if (!(half[a] <= FARTHEST)) throw new Error(`${node}: point ${i} on pin "${pin}" has a box ${half[a] * 2} across; the most is ${FARTHEST * 2}. Set its boundsMin, boundsMax and scale to a size in metres`);
  }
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
  readonly bodies: Bodies;
  readonly pass: (piece: number) => string;
  /** 1 for a piece no pass had seen yet: a point placed by hand. */
  readonly adopted: Uint8Array;
  readonly links: Links;
}

/**
 * Read a rig. A point with a `pieceType` and no `pieceId` is a piece placed
 * by hand: it becomes a root, pinned, of the node's own kit unless it names
 * another.
 */
export function readRig(node: string, geo: Geometry, given: Geometry | undefined, kit: RegisteredKit, ownPass: string): ReadRig {
  const bodies = readBodies(node, given);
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
  const sweeps = get("sweep", "bool", 1);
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
    if (body !== undefined && (body[i * 2] !== 0 || body[i * 2 + 1] !== 0)) {
      const row = bodies.find(body[i * 2], body[i * 2 + 1]);
      if (row < 0) {
        throw new Error(
          `${node}: point ${i} on pin "rig" ("${name}") is part of moving body ${body[i * 2]},${body[i * 2 + 1]}, which pin "bodies" does not have; connect the \`bodies\` output of the node this rig comes from`,
        );
      }
      pieces.body[p] = row;
    }
    pieces.sweeps[p] = sweeps === undefined || sweeps[i] !== 0 ? 1 : 0;
    pieces.parentSocket[p] = -1;
    pieces.ownSocket[p] = -1;
    pieces.parent[p] = -1;
    if (adopted[i] === 1) continue;
    pieces.parentHi[p] = parentId === undefined ? 0 : parentId[i * 2];
    pieces.parentLo[p] = parentId === undefined ? 0 : parentId[i * 2 + 1];
    pieces.at[p] = at === undefined ? 0 : at[i * 2];
    pieces.atY[p] = at === undefined ? 0 : at[i * 2 + 1];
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
  return { table, pieces, bodies, adopted, links: readLinks(node, geo, table, pieces), pass: (p) => (p >= n ? ownPass : (passCol?.getString(p) ?? "")) };
}

/** The links on the `rig` pin: its two-ended polylines with a `linkKind`. Any other primitive is the caller's own. */
function readLinks(node: string, geo: Geometry, table: KitTable, s: Pieces): Links {
  const links = new Links();
  const kinds = geo.primitiveCount === 0 ? undefined : column(node, "rig", geo, "linkKind", "string", 1, "primitive");
  if (kinds === undefined) return links;
  const need = (name: string, size: number, domain: "vertex" | "primitive"): ArrayLike<number> => {
    const a = column(node, "rig", geo, name, name === "linkId" ? "u32" : "f32", size, domain);
    if (a === undefined) throw new Error(`${node}: the geometry on pin "rig" has links (a "linkKind") but no ${domain} attribute "${name}"; keep every column rigLink wrote`);
    return a.data;
  };
  const anchor = need("anchor", 3, "vertex");
  const id = need("linkId", 2, "primitive");
  const rest = need("restLength", 1, "primitive");
  const radius = need("radius", 1, "primitive");
  const types = column(node, "rig", geo, "linkType", "string", 1, "primitive");
  const sweeps = column(node, "rig", geo, "sweep", "bool", 1, "primitive")?.data;
  for (let q = 0; q < geo.primitiveCount; q++) {
    const kind = kinds.getString(q);
    if (kind === "") continue;
    const code = (LINK_KINDS as readonly string[]).indexOf(kind);
    if (code < 0 || geo.primVertexCount[q] !== 2) {
      throw new Error(`${node}: primitive ${q} on pin "rig" has linkKind "${kind}" and ${geo.primVertexCount[q]} vertices; a link has 2 and is one of: ${LINK_KINDS.join(", ")}`);
    }
    const l = links.push();
    const v = geo.primVertexStart[q];
    links.a[l] = geo.vertexToPoint[v];
    links.b[l] = geo.vertexToPoint[v + 1];
    for (let k = 0; k < 6; k++) {
      const x = anchor[v * 3 + k];
      if (!(Math.abs(x) <= FARTHEST)) throw new Error(`${node}: link ${q} on pin "rig" has an anchor of ${x}; it must be a finite position on its piece`);
      links.anchor[l * 6 + k] = x;
    }
    if (!(rest[q] >= 0 && rest[q] <= FARTHEST && radius[q] >= 0 && radius[q] <= FARTHEST)) {
      throw new Error(`${node}: link ${q} on pin "rig" has restLength ${rest[q]} and radius ${radius[q]}; both must be from 0 to ${FARTHEST}`);
    }
    links.rest[l] = rest[q];
    links.radius[l] = radius[q];
    links.idHi[l] = id[q * 2];
    links.idLo[l] = id[q * 2 + 1];
    links.kind[l] = code as LinkCode;
    links.sweep[l] = sweeps !== undefined && sweeps[q] !== 0 ? 1 : 0;
    links.type.push(types?.getString(q) ?? "");
    if (code !== CLOSURE) continue;
    closeSockets(links, l, table, s);
  }
  return links;
}

/**
 * Close the two sockets closure `l` joined. The rig holds where they are, not
 * which: of the open ones at its two ends, they are the pair that face each
 * other.
 */
function closeSockets(links: Links, l: number, table: KitTable, s: Pieces): void {
  const ends = [links.a[l], links.b[l]];
  const at = ends.map((p, e) => {
    const found: number[] = [];
    const t = s.type[p];
    for (let j = table.socketStart[t]; j < table.socketStart[t + 1]; j++) {
      let off = 0;
      for (let k = 0; k < 3; k++) off = Math.max(off, Math.abs(links.anchor[l * 6 + e * 3 + k] - table.socketAt[j * 3 + k]));
      if (table.socketWide[j] === 0 && off < 1e-5 && j !== s.ownSocket[p] && !links.closes(p, j)) found.push(j);
    }
    return found;
  });
  const out = (p: number, j: number): number[] =>
    [0, 1, 2].map((k) => {
      const o = j * 9 + 6;
      return table.socketRows[o] * s.rows[p * 9 + k] + table.socketRows[o + 1] * s.rows[p * 9 + 3 + k] + table.socketRows[o + 2] * s.rows[p * 9 + 6 + k];
    });
  let best = Infinity;
  let pair: readonly [number, number] | undefined;
  for (const i of at[0]) {
    const u = out(ends[0], i);
    for (const j of at[1]) {
      const v = out(ends[1], j);
      const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
      // Past what f32 rotations hide, so the first of two that face alike is taken.
      if (dot < best - 1e-5) {
        best = dot;
        pair = [i, j];
      }
    }
  }
  if (pair === undefined) return;
  links.joined.set(l, pair);
  links.close(ends[0], pair[0]);
  links.close(ends[1], pair[1]);
}

function socketNamed(node: string, table: KitTable, type: number, name: string, i: number, attr: string): number {
  if (name === "") return -1;
  for (let j = table.socketStart[type]; j < table.socketStart[type + 1]; j++) if (table.socketId[j] === name) return j;
  throw new Error(`${node}: point ${i} on pin "rig" has ${attr} "${name}", and piece "${table.types[type].id}" has no such socket`);
}

/** The boxes on the `volumes` pin. */
export function readVolumes(node: string, geo: Geometry | undefined, claims: readonly string[], bodies: Bodies): Volumes {
  const n = geo?.pointCount ?? 0;
  const kind = new Uint8Array(n);
  const claimed = new Uint8Array(n);
  const body = new Int32Array(n);
  if (geo === undefined || n === 0) {
    const none = new Float64Array(0);
    return { count: 0, centre: none, axes: none, half: none, aligned: kind, kind, body, claimed, block: undefined };
  }
  const boxes = buildBoxes(node, geo, "volumes", new Map() as FrameIds);
  const kinds = column(node, "volumes", geo, "kind", "string", 1);
  const tags = column(node, "volumes", geo, "tag", "string", 1);
  const ids = column(node, "volumes", geo, "body", "u32", 2)?.data;
  const half = boxes.half.slice();
  let block: Box3 | undefined;
  for (let i = 0; i < n; i++) {
    const k = kinds?.getString(i) ?? "reserved";
    if (k === "block") {
      if (block !== undefined) throw new Error(`${node}: pin "volumes" holds two blocks, points of kind "block"; a rig is kept inside one. Connect the \`volumes\` of one rigPorts, not of two merged`);
      if (boxes.aligned[i] !== 1) throw new Error(`${node}: point ${i} on pin "volumes", the block, is turned; a block lies along the world's axes. Pass the pin on as rigPorts wrote it`);
      checkBoxPlace(node, "volumes", i, boxes.centre, half);
      const side = (s: number): number[] => [0, 1, 2].map((a) => boxes.centre[i * 3 + a] + s * half[i * 3 + a]);
      block = { lo: side(-1), hi: side(1) };
      kind[i] = BLOCK;
      continue;
    }
    if (k !== "reserved" && k !== "sweep") {
      throw new Error(`${node}: point ${i} on pin "volumes" has kind "${k}"; it must be "reserved", "sweep" or "block"`);
    }
    kind[i] = k === "sweep" ? SWEEP : RESERVED;
    claimed[i] = claims.includes(tags?.getString(i) ?? "") ? 1 : 0;
    // Of a body that is not in this rig: nothing here moves with it, so all keep clear.
    if (ids !== undefined) body[i] = Math.max(0, bodies.find(ids[i * 2], ids[i * 2 + 1]));
    // Less what f32 storage can hide at this box's own distance, as every
    // piece's boxes are.
    checkBoxPlace(node, "volumes", i, boxes.centre, half);
    let far = 0;
    for (let a = 0; a < 3; a++) {
      far = Math.max(far, Math.abs(boxes.centre[i * 3 + a]) + half[i * 3] + half[i * 3 + 1] + half[i * 3 + 2]);
    }
    for (let a = 0; a < 3; a++) half[i * 3 + a] -= 2 * f32Ulp(far);
  }
  return { count: n, centre: boxes.centre, axes: boxes.axes, half, aligned: boxes.aligned, kind, body, claimed, block };
}

function ensure(node: string, geo: Geometry, c: ColumnSpec, domain: "point" | "vertex" | "primitive" = "point", pin = "rig"): Attribute {
  return column(node, pin, geo, c.name, c.type, c.size, domain) ?? geo.attrs[domain].add(c.name, c.type, c.size, c.value);
}

/** The input rig with the pieces of its block's own ports after it, each a root that nothing removes. Its links are the caller's to have refused. */
export function writePorts(node: string, src: Geometry, rig: ReadRig, ports: readonly Port[], pass: string): Geometry {
  const { table: t } = rig;
  const inputs = src.pointCount;
  const out = deriveGeometry(src);
  ensureColumns(node, out);
  adopt(rig, out, inputs);
  const pts = out.attrs.point;
  pts.resize(inputs + ports.length);
  const w = (name: string): Float32Array => pts.require(name).writable() as Float32Array;
  const [P, rot, lo, hi, seed, pieceId, pinned, order] = ["P", "rot", "boundsMin", "boundsMax", "seed", "pieceId", "pinned", "order"].map(w);
  const text = (name: string, i: number, value: string): void => pts.require(name).setString(i, value);
  ports.forEach((port, k) => {
    const i = inputs + k;
    const id = portPiece(port);
    P.set(port.at, i * 3);
    rot.set(port.quat, i * 4);
    lo.set(t.bounds.subarray(port.type * 6, port.type * 6 + 3), i * 3);
    hi.set(t.bounds.subarray(port.type * 6 + 3, port.type * 6 + 6), i * 3);
    seed[i] = hashCombine(id.hi, id.lo);
    pieceId.set([id.hi, id.lo], i * 2);
    pinned[i] = 1;
    order[i] = k;
    text("pieceType", i, t.types[port.type].id);
    text("kit", i, t.typeKit[port.type]);
    text("ownSocket", i, t.socketId[port.socket]);
    text("pass", i, pass);
  });
  return out;
}

/** The `ports` output: a point each, on the border. */
export function writePortPoints(ports: readonly Port[], t: KitTable, names: readonly string[]): Geometry {
  const geo = cloud(ports.length, [
    col("portId", "u32", 2, [0, 0]),
    col("pieceId", "u32", 2, [0, 0]),
    col("pieceType", "string", 1, ""),
    col("rule", "string", 1, ""),
    col("axis", "i32", 1, 0),
    col("side", "i32", 1, 1),
  ]);
  const pts = geo.attrs.point;
  const rows = new Float64Array(9);
  const quat = new Float32Array(4);
  ports.forEach((port, i) => {
    const id = portPiece(port);
    rows.set(port.frame);
    storeRotation(rows, 0, quat, 0);
    pts.require("P").setTuple(i, [...port.P]);
    pts.require("rot").setTuple(i, [...quat]);
    pts.require("seed").set(i, port.lo);
    pts.require("portId").setTuple(i, [port.hi, port.lo]);
    pts.require("pieceId").setTuple(i, [id.hi, id.lo]);
    pts.require("pieceType").setString(i, t.types[port.type].id);
    pts.require("rule").setString(i, names[port.rule]);
    pts.require("axis").set(i, port.axis);
    pts.require("side").set(i, port.side);
  });
  return geo;
}

/** The id of the piece a block puts at a port: the port's, and which side of the border it is on. */
function portPiece({ hi, lo, side }: Port): { hi: number; lo: number } {
  const [one, two] = [ID_HI, ID_LO].map((salt) => placeHash(salt, 0, hi, lo, side === 1 ? 1 : 2, 0, 0));
  return { hi: one, lo: one === 0 && two === 0 ? 1 : two };
}

/** Every column of a rig, on every domain, whether or not this pass has anything to put in them. */
function ensureColumns(node: string, geo: Geometry): void {
  for (const a of STANDARD_POINT_ATTRS) ensure(node, geo, { name: a.name, type: a.type, size: a.tupleSize, value: a.defaultValue });
  for (const c of PIECE_ATTRS) ensure(node, geo, c);
  for (const c of LINK_VERTEX_ATTRS) ensure(node, geo, c, "vertex");
  for (const c of LINK_ATTRS) ensure(node, geo, c, "primitive");
}

/** Give a piece placed by hand its id, kit and box, once: every later pass then reads them. */
function adopt(rig: ReadRig, out: Geometry, inputs: number): void {
  const { pieces: s, table: t, adopted } = rig;
  if (!adopted.includes(1)) return;
  const pts = out.attrs.point;
  const kitCol = pts.require("kit");
  const w = (name: string): Uint32Array | Float32Array => pts.require(name).writable() as Uint32Array | Float32Array;
  const [pieceId, lo, hi, pinned] = [w("pieceId"), w("boundsMin"), w("boundsMax"), w("pinned")];
  for (let i = 0; i < inputs; i++) {
    if (adopted[i] === 0) continue;
    pieceId[i * 2] = s.idHi[i];
    pieceId[i * 2 + 1] = s.idLo[i];
    kitCol.setString(i, t.typeKit[s.type[i]]);
    pinned[i] = 1;
    lo.set(t.bounds.subarray(s.type[i] * 6, s.type[i] * 6 + 3), i * 3);
    hi.set(t.bounds.subarray(s.type[i] * 6 + 3, s.type[i] * 6 + 6), i * 3);
  }
}

/** The input rig with the links from `first` on added to it. */
export function writeLinks(node: string, src: Geometry, rig: ReadRig, first: number): Geometry {
  const { links } = rig;
  const out = deriveGeometry(src);
  ensureColumns(node, out);
  adopt(rig, out, src.pointCount);
  const added = links.count - first;
  if (added === 0) return out;
  const [nv, np] = [src.vertexCount, src.primitiveCount];
  const points = new Uint32Array(nv + added * 2);
  const start = new Uint32Array(np + added);
  const count = new Uint32Array(np + added).fill(2, np);
  points.set(src.vertexToPoint);
  start.set(src.primVertexStart);
  count.set(src.primVertexCount);
  for (let l = 0; l < added; l++) {
    points[nv + l * 2] = links.a[first + l];
    points[nv + l * 2 + 1] = links.b[first + l];
    start[np + l] = nv + l * 2;
  }
  out.setTopology(points, start, count);
  const prims = out.attrs.primitive;
  const primtype = prims.get(PRIMTYPE_ATTR) ?? prims.add(PRIMTYPE_ATTR, "string", 1, "");
  (out.attrs.vertex.require("anchor").writable() as Float32Array).set(links.anchor.subarray(first * 6, links.count * 6), nv * 3);
  const [linkId, rest, radius, sweep] = ["linkId", "restLength", "radius", "sweep"].map((name) => prims.require(name).writable());
  for (let l = 0; l < added; l++) {
    const q = np + l;
    primtype.setString(q, "polyline");
    prims.require("linkKind").setString(q, LINK_KINDS[links.kind[first + l]]);
    prims.require("linkType").setString(q, links.type[first + l]);
    linkId[q * 2] = links.idHi[first + l];
    linkId[q * 2 + 1] = links.idLo[first + l];
    rest[q] = links.rest[first + l];
    radius[q] = links.radius[first + l];
    sweep[q] = links.sweep[first + l];
  }
  return out;
}

/** The links from `first` on as the curves they hang in: a polyline each, with the link's own columns. Closures draw nothing. */
export function writeCurves(rig: ReadRig, first: number): Geometry {
  const { links, pieces } = rig;
  const chain = new Chain();
  const P: number[] = [];
  const start: number[] = [];
  const count: number[] = [];
  const of: number[] = [];
  for (let l = first; l < links.count; l++) {
    if (links.kind[l] === CLOSURE) continue;
    chain.set(pieces, links, l);
    // Twice the chords it was tested with, for the eye rather than the test.
    const n = chain.n === 1 ? 1 : chain.n * 2;
    start.push(P.length / 3);
    count.push(n + 1);
    of.push(l);
    for (let i = 0; i <= n; i++) {
      const o = P.length;
      P.push(0, 0, 0);
      chain.curve.at(i / n, P, o);
    }
  }
  const geo = createPointCloud(P.length / 3);
  geo.attrs.point.require("P").writable().set(P);
  // On the points as well, where sweepProfile reads it.
  const thick = geo.attrs.point.add("radius", "f32", 1).writable();
  of.forEach((l, q) => thick.fill(links.radius[l], start[q], start[q] + count[q]));
  setPolylineTopology(geo, P.length === 0 ? [] : Uint32Array.from({ length: P.length / 3 }, (_, i) => i), start, count);
  const prims = geo.attrs.primitive;
  for (const c of LINK_ATTRS) prims.add(c.name, c.type, c.size, c.value);
  of.forEach((l, q) => {
    prims.require("linkKind").setString(q, LINK_KINDS[links.kind[l]]);
    prims.require("linkType").setString(q, links.type[l]);
    prims.require("linkId").setTuple(q, [links.idHi[l], links.idLo[l]]);
    prims.require("restLength").set(q, links.rest[l]);
    prims.require("radius").set(q, links.radius[l]);
    prims.require("sweep").set(q, links.sweep[l]);
  });
  return geo;
}

/**
 * The input rig with the grown pieces after it, links and every other column
 * kept, and its bodies: undefined when the pass began none. `known` is how
 * many there were before it.
 */
export function writeRig(
  node: string,
  src: Geometry,
  given: Geometry | undefined,
  rig: ReadRig,
  inputs: number,
  known: number,
  pass: string,
): { rig: Geometry; bodies: Geometry | undefined } {
  const { pieces: s, table: t, bodies } = rig;
  const { bodies: bodiesOut, index } = writeBodies(node, given, bodies, known);
  const grown: number[] = [];
  for (let p = inputs; p < s.count; p++) if (s.alive[p] === 1) grown.push(p);
  const out = deriveGeometry(src);
  ensureColumns(node, out);
  adopt(rig, out, inputs);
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
  const [bodyIndex, sweep] = [w("bodyIndex"), w("sweep")];
  const [body, depth, along, order, passes] = [w("body"), w("depth"), w("along"), w("order"), w("pass")];
  const [P, rot, lo, hi, seed] = [w("P"), w("rot"), w("boundsMin"), w("boundsMax"), w("seed")];

  // What came in keeps its columns, but for this one: `bodies` may have come in another order, or without rows nothing is on.
  for (let i = 0; i < inputs; i++) bodyIndex[i] = index[s.body[i]];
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
    socketAt[i * 2 + 1] = s.atY[p];
    socketSlot[i] = s.slot[p];
    body[i * 2] = bodies.hi[s.body[p]];
    body[i * 2 + 1] = bodies.lo[s.body[p]];
    bodyIndex[i] = index[s.body[p]];
    sweep[i] = s.sweeps[p];
    depth[i] = s.depth[p];
    along[i] = s.along[p];
    order[i] = g;
    passes[i] = passCode;
    seed[i] = hashCombine(s.idHi[p], s.idLo[p]);
  }
  writeGroups(rig, inputs, grown, w("group"), w("groupIndex"));
  return { rig: out, bodies: bodiesOut };
}

/**
 * STRETCHES: pieces joined end to end in one straight line, whichever way each
 * is turned and wherever the line was begun. Returns whether two pieces are on
 * one. What hangs from a rail or a face is not on its parent's, and a piece where lines
 * cross is on each of them. A moving joint ends one.
 */
export function straightStretches(s: Pieces, t: KitTable): (a: number, b: number) => boolean {
  // A join is named by the piece that made it, and leads to the join it carries straight on from.
  const next = Int32Array.from({ length: s.count }, (_, p) => p);
  const lineOf = (c: number): number => {
    let q = c;
    while (next[q] !== q) {
      next[q] = next[next[q]];
      q = next[q];
    }
    return q;
  };
  const joins = (c: number): boolean => s.parent[c] >= 0 && s.body[s.parent[c]] === s.body[c] && t.socketWide[s.parentSocket[c]] === 0 && t.socketWide[s.ownSocket[c]] === 0;
  const { socketAt: at, socketRows: rows } = t;
  const opposite = (i: number, j: number): boolean => {
    const [x, y, z] = [rows[i * 9 + 6], rows[i * 9 + 7], rows[i * 9 + 8]];
    if (x * rows[j * 9 + 6] + y * rows[j * 9 + 7] + z * rows[j * 9 + 8] > -0.99999) return false;
    const d = [0, 1, 2].map((k) => at[j * 3 + k] - at[i * 3 + k]);
    const along = d[0] * x + d[1] * y + d[2] * z;
    return Math.abs(d[0] - along * x) < 1e-3 && Math.abs(d[1] - along * y) < 1e-3 && Math.abs(d[2] - along * z) < 1e-3;
  };
  const start = new Int32Array(s.count + 1);
  const list: number[] = [];
  const socket: number[] = [];
  for (let p = 0; p < s.count; p++) {
    const first = list.length;
    if (joins(p)) {
      list.push(p);
      socket.push(s.ownSocket[p]);
    }
    for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) {
      if (!joins(c)) continue;
      list.push(c);
      socket.push(s.parentSocket[c]);
    }
    for (let i = first; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) if (opposite(socket[i], socket[j])) next[lineOf(list[i])] = lineOf(list[j]);
    }
    start[p + 1] = list.length;
  }
  const line = Int32Array.from(list, lineOf);
  return (a, b) => {
    for (let i = start[a]; i < start[a + 1]; i++) for (let j = start[b]; j < start[b + 1]; j++) if (line[i] === line[j]) return true;
    return false;
  };
}

/**
 * RUNS: a chain of pieces each turned the same way as the one it joins, which
 * is a straight stretch of truss however many sections long. `runOf` names a
 * run by its first piece.
 */
function straightRuns(s: Pieces): { same: (a: number, b: number) => boolean; runOf: (p: number) => number } {
  const runs = new Int32Array(s.count).fill(-1);
  const same = (a: number, b: number): boolean => {
    if (s.body[a] !== s.body[b]) return false;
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
  return { same, runOf };
}

/**
 * Rows, for a host that addresses pieces by number. Grown pieces that continue a run share
 * its group; pieces attached to a run share one group per side of it, so the
 * lamps under one stretch are a row. `groupIndex` counts along the row, and
 * over a face row by row from its lower edge.
 */
function writeGroups(rig: ReadRig, inputs: number, grown: readonly number[], group: Uint8Array | ArrayLike<number>, index: Uint8Array | ArrayLike<number>): void {
  const { pieces: s, table: t } = rig;
  const groups = group as Int32Array;
  const indices = index as Int32Array;
  const { same, runOf } = straightRuns(s);
  const rows = new Map<string, number[]>();
  for (let g = 0; g < grown.length; g++) {
    const p = grown[g];
    const parent = s.parent[p];
    const j = s.parentSocket[p];
    // A piece that opens further places continues a run; one at the end of
    // the line hangs from its parent's, on the side it was put.
    const continues = same(p, parent) && t.socketWide[j] === 0;
    const run = runOf(continues ? p : parent);
    const key = continues || t.socketWide[j] === 0 ? `${runOf(p)}` : `${run}/${t.socketId[j]}`;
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
    /** How far the join of each of the row is along one of the socket's axes, in the world. */
    const measure = (axis: 0 | 1 | 2): Float64Array => {
      const o = j * 9 + axis * 3;
      const d = [0, 1, 2].map((a) => t.socketRows[o] * s.rows[parent * 9 + a] + t.socketRows[o + 1] * s.rows[parent * 9 + 3 + a] + t.socketRows[o + 2] * s.rows[parent * 9 + 6 + a]);
      return Float64Array.from(row, (g) => {
        const p = grown[g];
        const own = s.ownSocket[p] * 3;
        let sum = 0;
        for (let a = 0; a < 3; a++) {
          const join = s.P[p * 3 + a] + t.socketAt[own] * s.rows[p * 9 + a] + t.socketAt[own + 1] * s.rows[p * 9 + 3 + a] + t.socketAt[own + 2] * s.rows[p * 9 + 6 + a];
          sum += join * d[a];
        }
        return sum;
      });
    };
    // Along the rail or the face for a row on one, along the join for a run.
    const along = measure(t.socketWide[j] === 1 ? 0 : 2);
    const line = t.socketSize[j * 2 + 1] > 0 ? linesOf(measure(1)) : new Float64Array(row.length);
    const inOrder = row.map((_, i) => i).sort((a, b) => line[a] - line[b] || along[a] - along[b] || a - b);
    inOrder.forEach((r, i) => {
      groups[inputs + row[r]] = next;
      indices[inputs + row[r]] = i;
    });
    next++;
  }
}

/** Two pieces on a face this many metres apart up it, or less, are in one line. */
const ONE_LINE = 1e-3;

/** Which line from the bottom each height is in. */
function linesOf(up: Float64Array): Float64Array {
  const lines = new Float64Array(up.length);
  const order = Array.from(up, (_, i) => i).sort((a, b) => up[a] - up[b]);
  order.forEach((i, k) => (lines[i] = k === 0 ? 0 : lines[order[k - 1]] + (up[i] - up[order[k - 1]] > ONE_LINE ? 1 : 0)));
  return lines;
}

/** The `rejects` output of `rigLink`: one point per refused pair, halfway between its ends. */
export function writeLinkRejects(r: LinkRejects, rig: ReadRig, volumes: Volumes, names: readonly string[]): Geometry {
  const { pieces: s, table: t } = rig;
  const n = r.rule.length;
  const geo = cloud(n, [
    col("fromId", "u32", 2, [0, 0]),
    col("fromSocket", "string", 1, ""),
    col("toId", "u32", 2, [0, 0]),
    col("toSocket", "string", 1, ""),
    col("distance", "f32", 1, 0),
    col("rule", "string", 1, ""),
    col("reason", "string", 1, ""),
    col("hitId", "u32", 2, [0, 0]),
    col("hitKind", "string", 1, ""),
  ]);
  const pts = geo.attrs.point;
  (pts.require("P").writable() as Float32Array).set(r.P);
  for (let i = 0; i < n; i++) {
    const [a, b] = [r.from[i], r.to[i]];
    pts.require("fromId").setTuple(i, [s.idHi[a], s.idLo[a]]);
    pts.require("fromSocket").setString(i, t.socketId[r.fromSocket[i]]);
    if (b >= 0) {
      pts.require("toId").setTuple(i, [s.idHi[b], s.idLo[b]]);
      pts.require("toSocket").setString(i, t.socketId[r.toSocket[i]]);
    }
    pts.require("distance").set(i, r.distance[i]);
    pts.require("rule").setString(i, names[r.rule[i]]);
    pts.require("reason").setString(i, r.reason[i]);
    const h = r.hit[i];
    if (h >= 0) {
      pts.require("hitId").setTuple(i, [s.idHi[h], s.idLo[h]]);
      pts.require("hitKind").setString(i, "piece");
    } else if (h !== NO_HIT) writeHit(pts, i, -1 - h, volumes, rig.links);
  }
  geo.attrs.detail.add("rejectsDropped", "i32", 1, r.dropped);
  return geo;
}

/** A box to reserve: centre, rotation and half size as a `volumes` point stores them. */
export interface NewVolume {
  readonly P: ArrayLike<number>;
  readonly rot: ArrayLike<number>;
  readonly scale: ArrayLike<number>;
  readonly lo: ArrayLike<number>;
  readonly hi: ArrayLike<number>;
  readonly tag: string;
  readonly body: readonly [number, number];
  /** Default "reserved". */
  readonly kind?: "reserved" | "sweep" | "block";
}

/** The incoming volumes with more after them, every other column kept. */
export function writeVolumes(node: string, src: Geometry | undefined, added: readonly NewVolume[]): Geometry {
  const out = src === undefined ? noVolumes() : deriveGeometry(src);
  const first = out.pointCount;
  const pts = out.attrs.point;
  for (const a of STANDARD_POINT_ATTRS) ensure(node, out, { name: a.name, type: a.type, size: a.tupleSize, value: a.defaultValue }, "point", "volumes");
  for (const c of VOLUME_ATTRS) ensure(node, out, c, "point", "volumes");
  pts.resize(first + added.length);
  const w = (name: string): Float32Array => pts.require(name).writable() as Float32Array;
  const [P, rot, scale, lo, hi] = [w("P"), w("rot"), w("scale"), w("boundsMin"), w("boundsMax")];
  added.forEach((v, k) => {
    const i = first + k;
    P.set(v.P, i * 3);
    rot.set(v.rot, i * 4);
    scale.set(v.scale, i * 3);
    lo.set(v.lo, i * 3);
    hi.set(v.hi, i * 3);
    pts.require("kind").setString(i, v.kind ?? "reserved");
    pts.require("tag").setString(i, v.tag);
    pts.require("body").setTuple(i, [...v.body]);
  });
  return out;
}

/** Name what a refusal hit when it was no piece: volume `v`, or, past the volumes, a link. */
function writeHit(pts: AttributeSet, i: number, v: number, volumes: Volumes, links: Links): void {
  const l = v - volumes.count;
  if (l >= 0) pts.require("hitId").setTuple(i, [links.idHi[l], links.idLo[l]]);
  pts.require("hitKind").setString(i, l >= 0 ? "link" : volumes.kind[v] === SWEEP ? "sweep" : "reserved");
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
    pts.require("socketAt").setTuple(i, [r.at[i * 2], r.at[i * 2 + 1]]);
    pts.require("rule").setString(i, rules[r.rule[i]].name);
    pts.require("reason").setString(i, r.reason[i]);
    pts.require("wave").set(i, r.wave[i]);
    const h = r.hit[i];
    if (h >= 0) {
      pts.require("hitId").setTuple(i, [s.idHi[h], s.idLo[h]]);
      pts.require("hitKind").setString(i, "piece");
    } else if (h !== NO_HIT) {
      writeHit(pts, i, -1 - h, volumes, rig.links);
    }
  }
  geo.attrs.detail.add("rejectsDropped", "i32", 1, r.dropped);
  return geo;
}
