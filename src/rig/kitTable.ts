/**
 * Every piece type a rig uses, flattened into numbers: what the solver reads
 * in its loop. Types, sockets and tags are indices here; the strings stay
 * beside them for errors and output columns.
 *
 * A rig may hold pieces of several kits (each piece names its own), so the
 * table is over a LIST of kits and a type index is global to it.
 */
import { f32Ulp } from "../nodes/latticeSnap.js";
import { hashString } from "../random/index.js";
import { type KitBox, type PieceType, type RegisteredKit, type Vec3, kitKey } from "./kit.js";

export const SOLID = 0;
export const CLEARANCE = 1;
export const RESERVED = 2;
export const SWEEP = 3;
/** What a box in the index stands for. */
export type BoxKind = 0 | 1 | 2 | 3;
/** On the `volumes` pin only: the box the whole rig keeps inside. Never in the index. */
export const BLOCK = 4;

export const FIXED = 0;
export const HINGE = 1;
export const SLIDE = 2;
export const BALL = 3;
export type JointCode = 0 | 1 | 2 | 3;
/** `jointType`, by code. */
export const JOINT_TYPES = ["fixed", "hinge", "slide", "ball"] as const;

export interface KitTable {
  readonly types: readonly PieceType[];
  /** The `kit` column value of each type. */
  readonly typeKit: readonly string[];
  readonly tags: readonly string[];
  /** 1 where type `t` has tag `g`, at t * tags.length + g. */
  readonly typeTag: Uint8Array;
  readonly typeCost: Float64Array;
  /** The one box around a type's solids, in its own space: min then max, 6 per type. Zero for a piece with none. */
  readonly bounds: Float64Array;

  /** Boxes of type t: boxStart[t] up to boxStart[t + 1], solids first. */
  readonly boxStart: Int32Array;
  readonly boxKind: Uint8Array;
  readonly boxCentre: Float64Array;
  readonly boxRows: Float64Array;
  readonly boxHalf: Float64Array;
  /** The farthest any corner lies from the piece's origin, and one f32 ulp of that along each axis. */
  readonly boxFar: Float64Array;
  readonly boxUlp: Float64Array;
  readonly maxBoxes: number;
  /** The longest side of the middle box, when they are put in order of it. */
  readonly midBox: number;

  /** Sockets of type t: socketStart[t] up to socketStart[t + 1]. */
  readonly socketStart: Int32Array;
  readonly socketType: Int32Array;
  readonly socketId: readonly string[];
  /** Hash of the socket's id, for the ids of what is placed there. */
  readonly socketHash: Uint32Array;
  readonly socketTag: readonly string[];
  /** 1 for a rail or a face, which is many places; 0 for a point. */
  readonly socketWide: Uint8Array;
  readonly socketAt: Float64Array;
  /** Rows: the socket's +X, +Y (up) and +Z (out) in the piece's space. */
  readonly socketRows: Float64Array;
  /** Metres along its +X and +Y, 2 per socket: 0 the ways it does not reach. */
  readonly socketSize: Float64Array;
  readonly socketSpacing: Float64Array;
  /** Most children, or 0 for no limit. */
  readonly socketCapacity: Int32Array;
  readonly socketContact: Float64Array;
  /** The farthest another socket of the piece lies from this one: how much structure the piece adds past the join. */
  readonly socketReach: Float64Array;
  /** How what joins the socket moves: a {@link JointCode}, FIXED where it does not. */
  readonly socketJoint: Uint8Array;
  readonly jointAxis: Float64Array;
  /** Least, most, swing and keepOut, 4 per socket. */
  readonly jointLimits: Float64Array;
  /** Whether any socket has a joint. */
  readonly moves: boolean;
}

/** A frame as three rows, from where it faces and which way is up. */
export function writeRows(out: Float64Array, o: number, outDir: Vec3, up: Vec3): void {
  // +X = up x out.
  out[o] = up[1] * outDir[2] - up[2] * outDir[1];
  out[o + 1] = up[2] * outDir[0] - up[0] * outDir[2];
  out[o + 2] = up[0] * outDir[1] - up[1] * outDir[0];
  out.set(up, o + 3);
  out.set(outDir, o + 6);
}

const Z: Vec3 = [0, 0, 1];
const Y: Vec3 = [0, 1, 0];

const known = new WeakMap<RegisteredKit, KitTable>();

/** The piece types of `kits`, flattened, in order. The table of a single kit is made once: a block cooks it several times over. */
export function buildKitTable(kits: readonly RegisteredKit[]): KitTable {
  if (kits.length !== 1) return flatten(kits);
  let table = known.get(kits[0]);
  if (table === undefined) known.set(kits[0], (table = flatten(kits)));
  return table;
}

function flatten(kits: readonly RegisteredKit[]): KitTable {
  const types: PieceType[] = [];
  const typeKit: string[] = [];
  for (const entry of kits) {
    const key = kitKey(entry);
    for (const p of entry.kit.pieces) {
      types.push(p);
      typeKit.push(key);
    }
  }
  const nt = types.length;
  const tagIndex = new Map<string, number>();
  for (const t of types) for (const g of t.tags) if (!tagIndex.has(g)) tagIndex.set(g, tagIndex.size);
  const ng = tagIndex.size;
  const typeTag = new Uint8Array(nt * ng);
  types.forEach((t, i) => t.tags.forEach((g) => (typeTag[i * ng + tagIndex.get(g)!] = 1)));

  const boxes: { box: KitBox; kind: BoxKind }[] = [];
  const boxStart = new Int32Array(nt + 1);
  const socketStart = new Int32Array(nt + 1);
  let maxBoxes = 0;
  types.forEach((t, i) => {
    for (const box of t.solid) boxes.push({ box, kind: SOLID });
    for (const box of t.clearance ?? []) boxes.push({ box, kind: CLEARANCE });
    boxStart[i + 1] = boxes.length;
    maxBoxes = Math.max(maxBoxes, boxes.length - boxStart[i]);
    socketStart[i + 1] = socketStart[i] + t.sockets.length;
  });
  const nb = boxes.length;
  const boxCentre = new Float64Array(nb * 3);
  const boxRows = new Float64Array(nb * 9);
  const boxHalf = new Float64Array(nb * 3);
  const boxFar = new Float64Array(nb);
  const boxUlp = new Float64Array(nb * 3);
  boxes.forEach(({ box }, b) => {
    boxCentre.set(box.center, b * 3);
    writeRows(boxRows, b * 9, box.out ?? Z, box.up ?? Y);
    const c = Math.sqrt(box.center[0] ** 2 + box.center[1] ** 2 + box.center[2] ** 2);
    const h = Math.sqrt(box.size[0] ** 2 + box.size[1] ** 2 + box.size[2] ** 2) / 2;
    boxFar[b] = c + h;
    for (let k = 0; k < 3; k++) {
      boxHalf[b * 3 + k] = box.size[k] / 2;
      boxUlp[b * 3 + k] = f32Ulp(c + h);
    }
  });
  const bounds = new Float64Array(nt * 6);
  for (let t = 0; t < nt; t++) {
    let any = false;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let b = boxStart[t]; b < boxStart[t + 1]; b++) {
      if (boxes[b].kind !== SOLID) continue;
      any = true;
      for (let a = 0; a < 3; a++) {
        const ext =
          Math.abs(boxRows[b * 9 + a]) * boxHalf[b * 3] +
          Math.abs(boxRows[b * 9 + 3 + a]) * boxHalf[b * 3 + 1] +
          Math.abs(boxRows[b * 9 + 6 + a]) * boxHalf[b * 3 + 2];
        lo[a] = Math.min(lo[a], boxCentre[b * 3 + a] - ext);
        hi[a] = Math.max(hi[a], boxCentre[b * 3 + a] + ext);
      }
    }
    if (any) {
      bounds.set(lo, t * 6);
      bounds.set(hi, t * 6 + 3);
    }
  }

  const ns = socketStart[nt];
  const socketType = new Int32Array(ns);
  const socketId: string[] = [];
  const socketTag: string[] = [];
  const socketHash = new Uint32Array(ns);
  const socketWide = new Uint8Array(ns);
  const socketAt = new Float64Array(ns * 3);
  const socketRows = new Float64Array(ns * 9);
  const socketSize = new Float64Array(ns * 2);
  const socketSpacing = new Float64Array(ns);
  const socketCapacity = new Int32Array(ns);
  const socketContact = new Float64Array(ns);
  const socketReach = new Float64Array(ns);
  const socketJoint = new Uint8Array(ns);
  const jointAxis = new Float64Array(ns * 3);
  const jointLimits = new Float64Array(ns * 4);
  types.forEach((t, i) => {
    t.sockets.forEach((s, k) => {
      const j = socketStart[i] + k;
      socketType[j] = i;
      socketId.push(s.id);
      socketTag.push(s.tag);
      socketHash[j] = hashString(s.id);
      const wide = s.kind !== "point";
      socketWide[j] = wide ? 1 : 0;
      socketAt.set(s.frame.at, j * 3);
      writeRows(socketRows, j * 9, s.frame.out, s.frame.up);
      socketSize.set(s.size ?? [s.length ?? 0, 0], j * 2);
      socketSpacing[j] = s.spacing ?? 0;
      socketCapacity[j] = s.capacity ?? (wide ? 0 : 1);
      socketContact[j] = s.contact ?? 0;
      if (s.joint !== undefined) {
        socketJoint[j] = JOINT_TYPES.indexOf(s.joint.type);
        jointAxis.set(s.joint.axis, j * 3);
        jointLimits.set([s.joint.min ?? 0, s.joint.max ?? 0, s.joint.swing ?? 0, s.joint.keepOut ?? 0], j * 4);
      }
      let reach = 0;
      for (const o of t.sockets) {
        const dx = o.frame.at[0] - s.frame.at[0];
        const dy = o.frame.at[1] - s.frame.at[1];
        const dz = o.frame.at[2] - s.frame.at[2];
        reach = Math.max(reach, Math.sqrt(dx * dx + dy * dy + dz * dz));
      }
      socketReach[j] = reach;
    });
  });

  return {
    types,
    typeKit,
    tags: [...tagIndex.keys()],
    typeTag,
    typeCost: Float64Array.from(types, (t) => t.cost ?? 1),
    bounds,
    boxStart,
    boxKind: Uint8Array.from(boxes, (b) => b.kind),
    boxCentre,
    boxRows,
    boxHalf,
    boxFar,
    boxUlp,
    maxBoxes,
    midBox: boxes.map(({ box }) => Math.max(...box.size)).sort((a, b) => a - b)[nb >> 1] ?? 0,
    socketStart,
    socketType,
    socketId,
    socketHash,
    socketTag,
    socketWide,
    socketAt,
    socketRows,
    socketSize,
    socketSpacing,
    socketCapacity,
    socketContact,
    socketReach,
    socketJoint,
    jointAxis,
    jointLimits,
    moves: socketJoint.some((c) => c !== FIXED),
  };
}

/** The type index of a piece id in one kit, or -1. */
export function typeOf(table: KitTable, kit: string, piece: string): number {
  for (let t = 0; t < table.types.length; t++) if (table.types[t].id === piece && table.typeKit[t] === kit) return t;
  return -1;
}
