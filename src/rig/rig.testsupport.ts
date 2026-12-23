/**
 * What the rig suites share: a way to run the nodes, and an INDEPENDENT
 * reading of the rig they return. Nothing below calls the solver's own pose,
 * box or index code: poses come from the output columns, boxes from the kit,
 * and every pair is tested by a plain separating-axis test in f64, so a
 * mistake in the solver cannot vouch for itself.
 */
import { type Geometry, createPointCloud, createPolyline } from "../data/index.js";
import { makeGeometryItem } from "../graph/index.js";
import type { DataCollection } from "../graph/index.js";
import type { Kit, KitBox, PieceType, Socket, Vec3 } from "./kit.js";
import type { RigLinkMust, RigLinkRule } from "./linkRules.js";
import { rigAttach, rigGrow, rigLink, rigPorts, rigPrune, rigReserve, rigSockets } from "./nodes.js";
import type { RigPortMust, RigPortRule } from "./ports.js";
import type { RigReserveRule } from "./reserve.js";
import type { RigLimit, RigMust, RigPlaces, RigRule, RigSelector } from "./rules.js";

// ---- running the nodes

export interface RunParams {
  readonly kit: unknown;
  readonly rules: readonly RigRule[];
  readonly must?: readonly RigMust[];
  readonly limits?: readonly RigLimit[];
  readonly claims?: readonly string[];
  readonly maxPieces?: number;
  readonly maxWaves?: number;
  readonly maxRetreats?: number;
  readonly maxRetreatsTotal?: number;
  readonly joins?: readonly string[];
  readonly pass?: string;
}

export interface RunInputs {
  readonly rig: Geometry;
  readonly volumes?: Geometry;
  readonly bodies?: Geometry;
  readonly avoid?: Geometry;
  readonly sockets?: Geometry;
}

export interface RunResult {
  readonly rig: Geometry;
  readonly bodies: Geometry;
  readonly volumes: Geometry;
  readonly rejects: Geometry | undefined;
  readonly open: number;
  readonly waves: number | undefined;
  readonly converged: number;
}

type AnyNode = {
  readonly defaultParams?: Record<string, unknown>;
  readonly params?: Record<string, { default?: unknown }>;
  execute(args: unknown): unknown;
};

async function run(def: AnyNode, params: RunParams, inputs: RunInputs, seed: number, rejects: boolean): Promise<RunResult> {
  const pins: Record<string, DataCollection> = {};
  for (const [name, geo] of Object.entries(inputs)) if (geo !== undefined) pins[name] = [makeGeometryItem(geo as Geometry)];
  const defaults = def.defaultParams ?? Object.fromEntries(Object.entries(def.params ?? {}).map(([k, s]) => [k, s.default]));
  const out = (await def.execute({
    inputs: pins,
    params: { ...defaults, ...params },
    seed,
    checkCancelled() {},
    readOutputs: new Set(rejects ? ["rejects"] : []),
  })) as Record<string, readonly { geo?: Geometry; value?: unknown }[]>;
  return {
    rig: out.rig[0].geo!,
    bodies: out.bodies[0].geo!,
    volumes: out.volumes[0].geo!,
    rejects: out.rejects[0]?.geo,
    open: out.open[0].value as number,
    waves: out.waves?.[0].value as number | undefined,
    converged: out.converged[0].value as number,
  };
}

export const grow = (params: RunParams, inputs: RunInputs | Geometry, seed = 1, rejects = true): Promise<RunResult> =>
  run(rigGrow as unknown as AnyNode, params, "rig" in inputs ? inputs : { rig: inputs as Geometry }, seed, rejects);

export const attach = (params: RunParams, inputs: RunInputs | Geometry, seed = 1, rejects = true): Promise<RunResult> =>
  run(rigAttach as unknown as AnyNode, params, "rig" in inputs ? inputs : { rig: inputs as Geometry }, seed, rejects);

// ---- making inputs

export type Quat = readonly [number, number, number, number];

export interface Root {
  readonly type: string;
  readonly at?: Vec3;
  readonly rot?: Quat;
  readonly seed?: number;
}

/** Hand-placed pieces: what a rig starts from. */
export function roots(list: readonly Root[]): Geometry {
  const geo = createPointCloud(list.length);
  const type = geo.attrs.point.add("pieceType", "string", 1, "");
  const P = geo.attrs.point.require("P").writable();
  const rot = geo.attrs.point.require("rot").writable();
  const seed = geo.attrs.point.require("seed").writable();
  list.forEach((r, i) => {
    type.setString(i, r.type);
    P.set(r.at ?? [0, 0, 0], i * 3);
    rot.set(r.rot ?? [0, 0, 0, 1], i * 4);
    seed[i] = r.seed ?? 0;
  });
  return geo;
}

export interface VolumeBox {
  readonly at: Vec3;
  readonly size: Vec3;
  readonly rot?: Quat;
  readonly kind?: "reserved" | "sweep";
  readonly tag?: string;
  readonly body?: readonly [number, number];
}

export function volumeCloud(list: readonly VolumeBox[]): Geometry {
  const geo = createPointCloud(list.length);
  const pts = geo.attrs.point;
  const kind = pts.add("kind", "string", 1, "reserved");
  const tag = pts.add("tag", "string", 1, "");
  const body = pts.add("body", "u32", 2, [0, 0]);
  list.forEach((v, i) => {
    pts.require("P").setTuple(i, [...v.at]);
    pts.require("rot").setTuple(i, [...(v.rot ?? [0, 0, 0, 1])]);
    pts.require("boundsMin").setTuple(i, v.size.map((s) => -s / 2));
    pts.require("boundsMax").setTuple(i, v.size.map((s) => s / 2));
    kind.setString(i, v.kind ?? "reserved");
    tag.setString(i, v.tag ?? "");
    body.setTuple(i, [...(v.body ?? [0, 0])]);
  });
  return geo;
}

/** A `bodies` input: the one that never moves, then one hinge a given id, each on the one before it when `chain` is set. */
export function bodyCloud(ids: readonly (readonly [number, number])[], min = 0, max = 0, chain = false): Geometry {
  const geo = createPointCloud(ids.length + 1);
  const pts = geo.attrs.point;
  const id = pts.add("body", "u32", 2, [0, 0]);
  const parent = pts.add("parentBody", "u32", 2, [0, 0]);
  const type = pts.add("jointType", "string", 1, "fixed");
  pts.add("jointTag", "string", 1, "");
  pts.add("jointAxis", "f32", 3, [0, 0, 1]);
  for (const [name, v] of [["jointMin", min], ["jointMax", max], ["jointSwing", 0], ["jointKeepOut", 0]] as const) pts.add(name, "f32", 1, v);
  ids.forEach((b, i) => {
    id.setTuple(i + 1, [...b]);
    type.setString(i + 1, "hinge");
    if (chain && i > 0) parent.setTuple(i + 1, [...ids[i - 1]]);
  });
  return geo;
}

export const path = (...points: Vec3[]): Geometry => createPolyline(points.flat());

/** The same points in another order. Point `i` of the result is point `order[i]` of the input. */
export function reorder(geo: Geometry, order: readonly number[]): Geometry {
  const out = createPointCloud(order.length);
  const pts = out.attrs.point;
  for (const name of geo.attrs.point.names()) {
    const from = geo.attrs.point.require(name);
    const to = pts.get(name) ?? pts.add(name, from.type, from.tupleSize);
    order.forEach((p, i) => {
      if (from.type === "string") to.setString(i, from.getString(p));
      else to.setTuple(i, Array.from(from.data.subarray(p * from.tupleSize, (p + 1) * from.tupleSize)));
    });
  }
  return out;
}

/** A small repeatable generator for the tests' own choices (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomQuat(r: () => number): Quat {
  for (;;) {
    const q = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1, r() * 2 - 1];
    const len = Math.hypot(...q);
    if (len > 0.1 && len <= 1) return q.map((c) => c / len) as unknown as Quat;
  }
}

export function shuffled(n: number, r: () => number): number[] {
  const out = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The 24 rotations that take axes to axes, as quaternions. */
export function axisQuats(): Quat[] {
  const h = Math.SQRT1_2;
  const out: Quat[] = [];
  const seen = new Set<string>();
  const one: Quat = [0, 0, 0, 1];
  const steps: Quat[] = [[h, 0, 0, h], [0, h, 0, h], [0, 0, h, h]];
  const queue: Quat[] = [one];
  while (queue.length > 0) {
    const q = queue.shift()!;
    const key = turnMatrix(q).map((v) => Math.round(v)).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
    for (const s of steps) queue.push(quatMul(s, q));
  }
  return out;
}

export function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

// ---- vectors

export const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const scaled = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const unit = (a: Vec3): Vec3 => scaled(a, 1 / norm(a));

/** Rotate by a quaternion, normalized: v + 2w(u x v) + 2u x (u x v). */
export function turn(q: Quat, v: Vec3): Vec3 {
  const len = Math.hypot(...q);
  const u: Vec3 = [q[0] / len, q[1] / len, q[2] / len];
  const t = scaled(cross(u, v), 2);
  return add(add(v, t, q[3] / len), cross(u, t));
}

function turnMatrix(q: Quat): number[] {
  return [...turn(q, [1, 0, 0]), ...turn(q, [0, 1, 0]), ...turn(q, [0, 0, 1])];
}

/** Turn `v` about the unit axis `k` by degrees (right-handed). */
export function turnAbout(v: Vec3, k: Vec3, deg: number): Vec3 {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  return add(add(scaled(v, c), cross(k, v), s), k, dot(k, v) * (1 - c));
}

// ---- reading a rig back

/** Where the piece's own axes land, and its origin. */
export interface Pose {
  readonly p: Vec3;
  readonly x: Vec3;
  readonly y: Vec3;
  readonly z: Vec3;
}

export interface Piece {
  readonly index: number;
  readonly type: PieceType;
  readonly id: string;
  readonly parent: string;
  readonly parentSocket: string;
  readonly ownSocket: string;
  readonly at: number;
  readonly atY: number;
  readonly slot: number;
  readonly depth: number;
  readonly along: number;
  readonly order: number;
  readonly pass: string;
  readonly rot: Quat;
  readonly pose: Pose;
}

export const poseOf = (p: Vec3, q: Quat): Pose => ({ p, x: turn(q, [1, 0, 0]), y: turn(q, [0, 1, 0]), z: turn(q, [0, 0, 1]) });
export const dirIn = (m: Pose, v: Vec3): Vec3 => add(add(scaled(m.x, v[0]), m.y, v[1]), m.z, v[2]);
export const pointIn = (m: Pose, v: Vec3): Vec3 => add(m.p, dirIn(m, v));

export function readPieces(geo: Geometry, kit: Kit): Piece[] {
  const pts = geo.attrs.point;
  const num = (name: string): ArrayLike<number> => pts.require(name).data;
  const str = (name: string, i: number): string => pts.require(name).getString(i);
  const [P, rot, id, parent, at] = [num("P"), num("rot"), num("pieceId"), num("parentId"), num("socketAt")];
  return Array.from({ length: geo.pointCount }, (_, i) => {
    const type = kit.pieces.find((t) => t.id === str("pieceType", i));
    if (type === undefined) throw new Error(`no piece ${str("pieceType", i)}`);
    const q: Quat = [rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3]];
    return {
      index: i,
      type,
      id: `${id[i * 2]},${id[i * 2 + 1]}`,
      parent: `${parent[i * 2]},${parent[i * 2 + 1]}`,
      parentSocket: str("parentSocket", i),
      ownSocket: str("ownSocket", i),
      at: at[i * 2],
      atY: at[i * 2 + 1],
      slot: num("socketSlot")[i],
      depth: num("depth")[i],
      along: num("along")[i],
      order: num("order")[i],
      pass: str("pass", i),
      rot: q,
      pose: poseOf([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]], q),
    };
  });
}

/** Everything about each piece but its index, by id: what must not move. */
export function byId(geo: Geometry): Map<string, string> {
  const out = new Map<string, string>();
  const id = geo.attrs.point.require("pieceId").data;
  for (let i = 0; i < geo.pointCount; i++) {
    const row = geo.attrs.point.names().filter((n) => n !== "order").sort().map((name) => {
      const a = geo.attrs.point.require(name);
      return `${name}=${a.type === "string" ? a.getString(i) : Array.from(a.data.subarray(i * a.tupleSize, (i + 1) * a.tupleSize)).join(",")}`;
    });
    out.set(`${id[i * 2]},${id[i * 2 + 1]}`, row.join(" "));
  }
  return out;
}

/** Every column of the first `count` points, as text: for "byte-identical". */
export function columnsOf(geo: Geometry, count = geo.pointCount): string {
  return geo.attrs.point.names().sort().map((name) => {
    const a = geo.attrs.point.require(name);
    const values = a.type === "string"
      ? Array.from({ length: count }, (_, i) => a.getString(i))
      : Array.from(new Uint8Array(a.data.buffer as ArrayBuffer, a.data.byteOffset, count * a.tupleSize * a.data.BYTES_PER_ELEMENT));
    return `${name}:${a.type}x${a.tupleSize}:${values.join("|")}`;
  }).join("\n");
}

export const socketOf = (type: PieceType, id: string): Socket => type.sockets.find((s) => s.id === id)!;

/** A socket in the world: where it is, its out, its up and the way a rail runs. `at` and `atY` are how far along it and up it. */
export function worldSocket(m: Pose, s: Socket, at = 0, atY = 0): { at: Vec3; out: Vec3; up: Vec3; x: Vec3 } {
  const out = unit(dirIn(m, s.frame.out));
  const up = unit(dirIn(m, s.frame.up));
  const x = cross(up, out);
  return { at: add(add(pointIn(m, s.frame.at), x, at), up, atY), out, up, x };
}

/** The pose of a piece joined by `own` to an open socket, worked out from the design and not from the solver. */
export function joinedPose(open: { at: Vec3; out: Vec3; up: Vec3 }, own: Socket, deg: number): Pose {
  // The own socket must look the other way, its up the open one's up turned about the open one's out.
  const O = scaled(open.out, -1);
  const U = turnAbout(open.up, open.out, deg);
  const X = cross(U, O);
  const o = unit(own.frame.out);
  const u = unit(own.frame.up);
  const x = cross(u, o);
  // Axis k of the piece is its components along the socket's three axes, carried over.
  const axis = (k: 0 | 1 | 2): Vec3 => add(add(scaled(X, x[k]), U, u[k]), O, o[k]);
  const pose: Pose = { p: [0, 0, 0], x: axis(0), y: axis(1), z: axis(2) };
  return { ...pose, p: add(open.at, dirIn(pose, own.frame.at), -1) };
}

// ---- boxes

export interface WorldBox {
  readonly c: Vec3;
  readonly axes: readonly [Vec3, Vec3, Vec3];
  readonly half: Vec3;
}

export function worldBox(m: Pose, b: KitBox): WorldBox {
  const z = unit(b.out ?? [0, 0, 1]);
  const y = unit(b.up ?? [0, 1, 0]);
  return {
    c: pointIn(m, b.center),
    axes: [unit(dirIn(m, cross(y, z))), unit(dirIn(m, y)), unit(dirIn(m, z))],
    half: [b.size[0] / 2, b.size[1] / 2, b.size[2] / 2],
  };
}

export const volumeBox = (v: VolumeBox): WorldBox => worldBox(poseOf(v.at, v.rot ?? [0, 0, 0, 1]), { center: [0, 0, 0], size: v.size });

/** How deep two boxes go into each other: the least overlap over all 15 axes; 0 or less when they are apart. */
export function penetration(a: WorldBox, b: WorldBox): number {
  const d = add(b.c, a.c, -1);
  const axes: Vec3[] = [...a.axes, ...b.axes];
  for (const u of a.axes) for (const v of b.axes) {
    const c = cross(u, v);
    if (norm(c) > 1e-5) axes.push(unit(c));
  }
  let least = Infinity;
  for (const n of axes) {
    let reach = 0;
    for (let k = 0; k < 3; k++) reach += Math.abs(dot(a.axes[k], n)) * a.half[k] + Math.abs(dot(b.axes[k], n)) * b.half[k];
    least = Math.min(least, reach - Math.abs(dot(d, n)));
  }
  return least;
}

/** `b` with the face that looks most along `dir` pulled in by `depth`; undefined when nothing is left. */
export function drawnBack(b: WorldBox, dir: Vec3, depth: number): WorldBox | undefined {
  if (depth === 0) return b;
  const d = b.axes.map((a) => dot(a, dir));
  let k = 0;
  for (let i = 1; i < 3; i++) if (Math.abs(d[i]) > Math.abs(d[k]) + 1e-6) k = i;
  if (b.half[k] * 2 <= depth) return undefined;
  const half = [...b.half] as [number, number, number];
  half[k] -= depth / 2;
  return { ...b, half, c: add(b.c, b.axes[k], (-Math.sign(d[k]) * depth) / 2) };
}

export interface Owned {
  readonly owner: string;
  readonly kind: "solid" | "clearance" | "reserved" | "sweep";
  readonly box: WorldBox;
  readonly tag?: string;
}

export const boxesOf = (owner: string, type: PieceType, m: Pose): Owned[] => [
  ...type.solid.map((b): Owned => ({ owner, kind: "solid", box: worldBox(m, b) })),
  ...(type.clearance ?? []).map((b): Owned => ({ owner, kind: "clearance", box: worldBox(m, b) })),
];

/** The spec's conflict table (section 7). Bodies do not move in phase 1, so a sweep is another body's. */
export function mayNotMeet(a: Owned, b: Owned, share: boolean, claims: readonly string[]): boolean {
  const kinds = [a.kind, b.kind];
  if (kinds.includes("reserved")) {
    const other = a.kind === "reserved" ? b.kind : a.kind;
    const tag = (a.kind === "reserved" ? a : b).tag ?? "";
    return other === "solid" && !claims.includes(tag);
  }
  if (kinds.includes("solid") || kinds.includes("sweep")) return true;
  return !share;
}

/** How deep a candidate or a placed piece goes into what it joins, its boxes drawn back by the contact depths. */
export function joinPenetration(child: WorldBox, parent: WorldBox, parentOut: Vec3, childContact: number, parentContact: number): number {
  const a = drawnBack(child, scaled(parentOut, -1), childContact);
  const b = drawnBack(parent, parentOut, parentContact);
  return a === undefined || b === undefined ? -Infinity : penetration(a, b);
}

/**
 * What f32 storage can hide: the solver takes this much off its boxes, so
 * two pieces meant to touch are not refused, and a pair may truly be this
 * deep. Well under a tenth of a millimetre at the sizes tested.
 */
export const TOLERANCE = 5e-5;

export interface Conflict {
  readonly a: string;
  readonly b: string;
  readonly kinds: string;
  readonly depth: number;
}

/** Every pair in a rig that meets and may not, by brute force. */
export function conflicts(
  pieces: readonly Piece[],
  o: { readonly shareClearance?: boolean; readonly volumes?: readonly VolumeBox[]; readonly claims?: readonly string[]; readonly tolerance?: number } = {},
): Conflict[] {
  const all = pieces.map((p) => {
    const boxes = boxesOf(p.id, p.type, p.pose);
    // A ball about the piece's origin that holds it: two whose balls are apart are not looked at any closer.
    return { p, boxes, r: Math.max(0, ...boxes.map(({ box }) => norm(add(box.c, p.pose.p, -1)) + norm(box.half))) };
  });
  const volumes = (o.volumes ?? []).map((v, i): Owned => ({ owner: `volume ${i}`, kind: v.kind ?? "reserved", box: volumeBox(v), tag: v.tag }));
  const out: Conflict[] = [];
  const tolerance = o.tolerance ?? TOLERANCE;
  const test = (a: Owned, b: Owned, depth: number): void => {
    if (depth > tolerance && mayNotMeet(a, b, o.shareClearance === true, o.claims ?? [])) {
      out.push({ a: a.owner, b: b.owner, kinds: `${a.kind}/${b.kind}`, depth });
    }
  };
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const [p, q] = [all[i], all[j]];
      if (norm(add(p.p.pose.p, q.p.pose.p, -1)) > p.r + q.r) continue;
      const child = q.p.parent === p.p.id ? q : p.p.parent === q.p.id ? p : undefined;
      if (child === undefined) {
        for (const a of p.boxes) for (const b of q.boxes) test(a, b, penetration(a.box, b.box));
        continue;
      }
      const parent = child === q ? p : q;
      const open = socketOf(parent.p.type, child.p.parentSocket);
      const own = socketOf(child.p.type, child.p.ownSocket);
      const face = worldSocket(parent.p.pose, open, child.p.at).out;
      for (const a of child.boxes) for (const b of parent.boxes) test(a, b, joinPenetration(a.box, b.box, face, own.contact ?? 0, open.contact ?? 0));
    }
    for (const a of all[i].boxes) for (const v of volumes) test(a, v, penetration(a.box, v.box));
  }
  return out;
}

// ---- kits

const point = (id: string, tag: string, at: Vec3, out: Vec3, up: Vec3, extra: Partial<Socket> = {}): Socket => ({ id, kind: "point", tag, frame: { at, out, up }, ...extra });
const rail = (id: string, tag: string, at: Vec3, out: Vec3, up: Vec3, length: number, extra: Partial<Socket> = {}): Socket => ({ id, kind: "rail", tag, frame: { at, out, up }, length, ...extra });
const face = (id: string, tag: string, at: Vec3, out: Vec3, up: Vec3, size: readonly [number, number], extra: Partial<Socket> = {}): Socket => ({ id, kind: "face", tag, frame: { at, out, up }, size, ...extra });
export const kitSocket = { point, rail, face };

const W = 0.4;
/** Pipes that run along +X: a straight, a bend, a tee, an angled bend, a branch, a cap and a lamp with room to swing. */
export const PIPES: Kit = {
  name: "test-pipes",
  pieces: [
    {
      id: "straight",
      tags: ["pipe"],
      solid: [{ center: [1, 0, 0], size: [2, W, W] }],
      sockets: [
        point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]),
        point("b", "end", [2, 0, 0], [1, 0, 0], [0, 1, 0]),
        rail("under", "side", [0.1, -W / 2, 0], [0, -1, 0], [0, 0, 1], 1.8, { spacing: 0.3 }),
        rail("front", "side", [0.1, 0, W / 2], [0, 0, 1], [0, 1, 0], 1.8, { spacing: 0.3 }),
      ],
    },
    {
      id: "bend",
      tags: ["pipe", "turning"],
      solid: [{ center: [0.35, 0, 0], size: [0.7, W, W] }, { center: [0.5, 0, 0.45], size: [W, W, 0.5] }],
      sockets: [point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), point("b", "end", [0.5, 0, 0.7], [0, 0, 1], [0, 1, 0])],
      cost: 3,
    },
    {
      id: "skew",
      tags: ["pipe", "turning"],
      solid: [
        { center: [0.3, 0, 0], size: [0.6, W, W] },
        { center: [0.9, 0, 0.3], size: [W, W, 0.6], out: [0.8, 0, 0.6], up: [0, 1, 0] },
      ],
      sockets: [point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]), point("b", "end", [1.14, 0, 0.48], [0.8, 0, 0.6], [0, 1, 0])],
      cost: 2,
    },
    {
      id: "tee",
      tags: ["pipe"],
      solid: [{ center: [0.5, 0, 0], size: [1, W, W] }, { center: [0.5, 0.35, 0], size: [W, 0.3, W] }],
      sockets: [
        point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0]),
        point("b", "end", [1, 0, 0], [1, 0, 0], [0, 1, 0]),
        point("c", "end", [0.5, 0.5, 0], [0, 1, 0], [0, 0, 1]),
      ],
    },
    {
      id: "cap",
      tags: ["stop"],
      solid: [{ center: [0.05, 0, 0], size: [0.1, W, W] }],
      sockets: [point("a", "cap", [0, 0, 0], [-1, 0, 0], [0, 1, 0])],
    },
    {
      id: "lamp",
      tags: ["lamp"],
      solid: [{ center: [0, 0, -0.15], size: [0.16, 0.16, 0.3] }],
      clearance: [{ center: [0, 0, -0.55], size: [0.5, 0.5, 0.5] }],
      sockets: [point("mount", "mount", [0, 0, 0], [0, 0, 1], [0, 1, 0])],
    },
  ],
};

const D = Math.SQRT1_2;
/** Rods whose join lies askew to the piece's own axes, so no pose ever comes out square to the world, with contact depths. */
export const RODS: Kit = {
  name: "test-rods",
  pieces: [
    {
      id: "rod",
      tags: ["rod"],
      solid: [{ center: [0.8 * D, 0.8 * D, 0], size: [0.12, 0.12, 1.6], out: [D, D, 0], up: [0, 0, 1] }],
      sockets: [
        point("a", "end", [0, 0, 0], [-D, -D, 0], [0, 0, 1], { contact: 0.02 }),
        point("b", "end", [1.6 * D, 1.6 * D, 0], [D, D, 0], [0, 0, 1], { contact: 0.02 }),
      ],
    },
    {
      id: "hub",
      tags: ["hub"],
      solid: [{ center: [0, 0, 0], size: [0.3, 0.3, 0.3] }],
      sockets: [
        point("w", "hub", [-0.15, 0, 0], [-1, 0, 0], [0, 1, 0]),
        point("e", "end", [0.15, 0, 0], [1, 0, 0], [0, 1, 0]),
        point("n", "end", [0, 0.15, 0], [0, 1, 0], [0, 0, 1]),
        point("s", "end", [0, -0.15, 0], [0, -1, 0], [0, 0, 1]),
        point("u", "end", [0, 0, 0.15], [0, 0, 1], [0, 1, 0]),
      ],
    },
  ],
};

export const PIPE_RULES: readonly RigRule[] = [
  {
    name: "run",
    from: { tag: "end" },
    place: [
      { piece: "straight", socket: "a", weight: 5 },
      { piece: "bend", socket: "a", turns: [0, 90, 180, 270], weight: 3 },
      { piece: "skew", socket: "a", turns: [0, 40, 180, 215], weight: 2 },
      { piece: "tee", socket: "a", turns: [0, 90, 180, 270], weight: 2 },
    ],
  },
];

export const ROD_RULES: readonly RigRule[] = [
  { name: "rods", from: { piece: "hub", tag: ["end", "hub"] }, place: [{ piece: "rod", socket: "a", turns: [0, 45] }] },
  { name: "hubs", from: { piece: "rod" }, place: [{ piece: "hub", socket: "w", turns: [0, 30, 77] }] },
];

// ---- links

export interface LinkParams {
  readonly kit: unknown;
  readonly rules: readonly RigLinkRule[];
  readonly must?: readonly RigLinkMust[];
  readonly claims?: readonly string[];
}

export interface LinkResult {
  readonly rig: Geometry;
  readonly bodies: Geometry;
  readonly volumes: Geometry;
  readonly curves: Geometry;
  readonly rejects: Geometry;
  readonly open: number;
}

type Out = Record<string, readonly { geo?: Geometry; value?: unknown }[]>;

async function execute(def: unknown, params: object, inputs: object, seed: number, readOutputs?: ReadonlySet<string>): Promise<Out> {
  const node = def as AnyNode;
  const pins: Record<string, DataCollection> = {};
  for (const [name, geo] of Object.entries(inputs)) if (geo !== undefined) pins[name] = [makeGeometryItem(geo as Geometry)];
  const defaults = node.defaultParams ?? Object.fromEntries(Object.entries(node.params ?? {}).map(([k, s]) => [k, s.default]));
  return (await node.execute({ inputs: pins, params: { ...defaults, ...params }, seed, checkCancelled() {}, readOutputs })) as Out;
}

export interface PortParams {
  readonly kit: unknown;
  readonly rules: readonly RigPortRule[];
  readonly must?: readonly RigPortMust[];
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
  readonly seed?: number;
  readonly pass?: string;
}

export interface PortResult {
  readonly rig: Geometry;
  readonly bodies: Geometry;
  readonly volumes: Geometry;
  readonly ports: Geometry;
  readonly dropped: number;
}

/** Run `rigPorts`. */
export async function ports(params: PortParams, inputs: { readonly rig?: Geometry; readonly avoid?: Geometry } = {}): Promise<PortResult> {
  const out = await execute(rigPorts, params, inputs, 1);
  return { rig: out.rig[0].geo!, bodies: out.bodies[0].geo!, volumes: out.volumes[0].geo!, ports: out.ports[0].geo!, dropped: out.dropped[0].value as number };
}

/** Run `rigLink`. Its on-demand outputs are read too, unless `explain` is false. */
export async function link(params: LinkParams, inputs: RunInputs | Geometry, seed = 1, explain = true): Promise<LinkResult> {
  const out = await execute(rigLink, params, "rig" in inputs ? inputs : { rig: inputs }, seed, explain ? undefined : new Set());
  return {
    rig: out.rig[0].geo!,
    bodies: out.bodies[0].geo!,
    volumes: out.volumes[0].geo!,
    curves: out.curves[0]?.geo ?? createPointCloud(0),
    rejects: out.rejects[0]?.geo ?? createPointCloud(0),
    open: out.open[0].value as number,
  };
}

export interface ReserveInputs {
  readonly rig?: Geometry;
  readonly bodies?: Geometry;
  readonly volumes?: Geometry;
  readonly in?: Geometry;
}

export async function reserve(
  params: { readonly tag?: string; readonly rules?: readonly RigReserveRule[]; readonly kit?: unknown },
  inputs: ReserveInputs,
): Promise<{ rig: Geometry | undefined; bodies: Geometry; volumes: Geometry }> {
  const out = await execute(rigReserve, params, inputs, 1);
  return { rig: out.rig[0]?.geo, bodies: out.bodies[0].geo!, volumes: out.volumes[0].geo! };
}

/** Run `rigSockets`. */
export async function openSockets(params: { readonly kit: unknown; readonly from?: RigSelector; readonly at?: RigPlaces }, inputs: RunInputs | Geometry, seed = 1): Promise<Geometry> {
  return (await execute(rigSockets, params, "rig" in inputs ? { rig: inputs.rig, bodies: inputs.bodies } : { rig: inputs }, seed)).sockets[0].geo!;
}

export interface PruneResult {
  readonly rig: Geometry;
  readonly bodies: Geometry;
  readonly volumes: Geometry;
  readonly removed: number;
}

/** Run `rigPrune`. */
export async function pruneRig(params: { readonly kit: unknown; readonly from?: RigSelector; readonly where?: unknown }, inputs: RunInputs | Geometry): Promise<PruneResult> {
  const out = await execute(rigPrune, params, "rig" in inputs ? inputs : { rig: inputs }, 1);
  return { rig: out.rig[0].geo!, bodies: out.bodies[0].geo!, volumes: out.volumes[0].geo!, removed: out.removed[0].value as number };
}

/** A link read back from the columns, its ends put in the world by the pieces' own poses. */
export interface Link {
  readonly prim: number;
  readonly kind: string;
  readonly type: string;
  readonly id: string;
  readonly rest: number;
  readonly radius: number;
  readonly a: Piece;
  readonly b: Piece;
  readonly anchors: readonly [Vec3, Vec3];
  readonly from: Vec3;
  readonly to: Vec3;
}

export function readLinks(geo: Geometry, pieces: readonly Piece[]): Link[] {
  const { primitive, vertex } = geo.attrs;
  const kind = primitive.get("linkKind");
  const out: Link[] = [];
  if (kind === undefined) return out;
  const id = primitive.require("linkId").data;
  const anchor = vertex.require("anchor").data;
  for (let q = 0; q < geo.primitiveCount; q++) {
    if (kind.getString(q) === "") continue;
    const v = geo.primVertexStart[q];
    const at = (e: number): Vec3 => [anchor[(v + e) * 3], anchor[(v + e) * 3 + 1], anchor[(v + e) * 3 + 2]];
    const [a, b] = [pieces[geo.vertexToPoint[v]], pieces[geo.vertexToPoint[v + 1]]];
    out.push({
      prim: q,
      kind: kind.getString(q),
      type: primitive.require("linkType").getString(q),
      id: `${id[q * 2]},${id[q * 2 + 1]}`,
      rest: primitive.require("restLength").data[q],
      radius: primitive.require("radius").data[q],
      a,
      b,
      anchors: [at(0), at(1)],
      from: pointIn(a.pose, at(0)),
      to: pointIn(b.pose, at(1)),
    });
  }
  return out;
}

/**
 * The textbook catenary between two points: y = c cosh((x - m) / c) + k over
 * the ground, its scale found by bisection, by `Math.sinh` and friends.
 */
export interface Hang {
  /** The point a fraction of the way over the ground. */
  readonly over: (f: number) => Vec3;
  /** The point a length along the cable. */
  readonly along: (s: number) => Vec3;
  readonly length: number;
}

export function hang(a: Vec3, b: Vec3, rest: number): Hang {
  const chord = norm(add(b, a, -1));
  const lerp = (f: number): Vec3 => add(a, add(b, a, -1), f);
  const h = Math.hypot(b[0] - a[0], b[2] - a[2]);
  const v = b[1] - a[1];
  const ratio = Math.sqrt(Math.max(0, rest * rest - v * v)) / h;
  if (!(rest > chord * (1 + 1e-9)) || !(ratio > 1)) return { over: lerp, along: (s) => lerp(chord > 0 ? s / chord : 0), length: chord };
  let lo = 0;
  let hi = 700;
  for (let i = 0; i < 200; i++) {
    const u = (lo + hi) / 2;
    if (Math.sinh(u) > ratio * u) hi = u;
    else lo = u;
  }
  const c = h / (2 * hi);
  const m = h / 2 - c * Math.atanh(v / rest);
  const start = Math.sinh(-m / c);
  const y0 = Math.cosh(-m / c);
  const at = (x: number): Vec3 => {
    const p = lerp(x / h);
    return [p[0], a[1] + c * (Math.cosh((x - m) / c) - y0), p[2]];
  };
  return { over: (f) => at(f * h), along: (s) => at(Math.min(h, Math.max(0, m + c * Math.asinh(start + s / c)))), length: rest };
}

/** Points on a link's true curve, no more than `step` apart along it, both ends included. */
export function samplesOf(l: Pick<Link, "kind" | "from" | "to" | "rest">, step = 0.02): Vec3[] {
  const curve = hang(l.from, l.to, l.kind === "cable" ? l.rest : 0);
  const n = Math.max(1, Math.ceil(curve.length / step));
  return Array.from({ length: n + 1 }, (_, i) => curve.along((i / n) * curve.length));
}

export function pointBox(p: Vec3, box: WorldBox): number {
  const d = add(p, box.c, -1);
  return Math.hypot(...box.axes.map((u, k) => Math.max(0, Math.abs(dot(d, u)) - box.half[k])));
}

export function pointSegment(p: Vec3, a: Vec3, b: Vec3): number {
  const d = add(b, a, -1);
  const len2 = dot(d, d);
  const t = len2 > 0 ? Math.min(1, Math.max(0, dot(add(p, a, -1), d) / len2)) : 0;
  return norm(add(p, add(a, d, t), -1));
}

const reachOf = (b: WorldBox): number => norm(b.half);

/** How near a sampled curve comes to a box. Exact to a sampling step squared over the distance. */
export function curveBox(points: readonly Vec3[], box: WorldBox, within = Infinity): number {
  const far = reachOf(box) + within;
  let best = Infinity;
  for (const p of points) if (norm(add(p, box.c, -1)) <= far) best = Math.min(best, pointBox(p, box));
  return best;
}

export function curveCurve(a: readonly Vec3[], b: readonly Vec3[], within = Infinity): number {
  const box = (l: readonly Vec3[], k: number): [number, number] => [Math.min(...l.map((p) => p[k])), Math.max(...l.map((p) => p[k]))];
  for (let k = 0; k < 3; k++) {
    const [p, q] = [box(a, k), box(b, k)];
    if (p[0] > q[1] + within || q[0] > p[1] + within) return Infinity;
  }
  let best = Infinity;
  for (const p of a) for (let i = 0; i + 1 < b.length; i++) best = Math.min(best, pointSegment(p, b[i], b[i + 1]));
  return best;
}

/** Everything a drawn link comes too near to, by brute force along its true curve: boxes, volumes, other links. */
export function linkConflicts(
  links: readonly Link[],
  pieces: readonly Piece[],
  o: { readonly volumes?: readonly VolumeBox[]; readonly claims?: readonly string[]; readonly tolerance?: number } = {},
): Conflict[] {
  // Two f32 anchors, and what the solver lets a tie sink into its own piece.
  const tolerance = o.tolerance ?? 3e-4;
  const out: Conflict[] = [];
  const boxes: Owned[] = [
    ...pieces.flatMap((p) => boxesOf(p.id, p.type, p.pose)),
    ...(o.volumes ?? []).flatMap((v, i): Owned[] =>
      (v.kind ?? "reserved") === "reserved" && (o.claims ?? []).includes(v.tag ?? "") ? [] : [{ owner: `volume ${i}`, kind: v.kind ?? "reserved", box: volumeBox(v) }]),
  ];
  const drawn = links.filter((l) => l.kind !== "closure").map((l) => ({ l, points: samplesOf(l) }));
  drawn.forEach(({ l, points }, i) => {
    for (const b of boxes) {
      const depth = l.radius - curveBox(points, b.box, l.radius);
      if (depth > tolerance) out.push({ a: l.id, b: b.owner, kinds: `link/${b.kind}`, depth });
    }
    for (let j = i + 1; j < drawn.length; j++) {
      const both = l.radius + drawn[j].l.radius;
      const depth = both - curveCurve(points, drawn[j].points, both);
      // Sampling a crossing 2 cm apart reads it up to a millimetre or so too far, never too near.
      if (depth > tolerance) out.push({ a: l.id, b: drawn[j].l.id, kinds: "link/link", depth });
    }
  });
  return out;
}

/** The same rig with its points and its primitives in other orders, every column of every domain carried over. */
export function shuffleRig(geo: Geometry, points: readonly number[], prims: readonly number[]): Geometry {
  const out = reorder(geo, points);
  const where = new Map(points.map((p, i) => [p, i]));
  const vertices: number[] = [];
  const start: number[] = [];
  const count: number[] = [];
  for (const q of prims) {
    start.push(vertices.length);
    count.push(geo.primVertexCount[q]);
    for (let v = 0; v < geo.primVertexCount[q]; v++) vertices.push(geo.primVertexStart[q] + v);
  }
  out.setTopology(Uint32Array.from(vertices, (v) => where.get(geo.vertexToPoint[v])!), Uint32Array.from(start), Uint32Array.from(count));
  for (const [domain, order] of [["vertex", vertices], ["primitive", prims]] as const) {
    for (const name of geo.attrs[domain].names()) {
      const from = geo.attrs[domain].require(name);
      const to = out.attrs[domain].get(name) ?? out.attrs[domain].add(name, from.type, from.tupleSize);
      order.forEach((p, i) => {
        if (from.type === "string") to.setString(i, from.getString(p));
        else to.setTuple(i, Array.from(from.data.subarray(p * from.tupleSize, (p + 1) * from.tupleSize)));
      });
    }
  }
  return out;
}

/** Each link as text, its ends named by piece and not by number: what must not move. */
export const linkRows = (links: readonly Link[]): string[] =>
  links.map((l) => [l.id, l.kind, l.type, l.rest, l.radius, l.a.id, l.b.id, l.anchors.flat().join()].join(" "));
