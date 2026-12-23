/**
 * A finished rig, moving: the host sets joint values, and this works out one
 * matrix per body and where each link now hangs. It runs in the host, every
 * frame; nothing is cooked and no piece is rewritten.
 *
 * Every matrix is a DELTA FROM REST in world space. A piece is stored where it
 * rests, so where it is now is its body's matrix times that, and a rig at rest
 * is a set of identities. A joint acts in rest coordinates, about a pivot and
 * axis that never change: D(body) = D(parent) * joint.
 *
 * Unlike the solver this may use `Math.sin` and `Math.sinh`: engines may
 * differ in the last bits here, and nothing is decided by them.
 */
import type { Attribute, AttrType, Geometry } from "../data/index.js";
import { STEEPEST, STRAIGHT } from "./catenary.js";
import { BALL, FIXED, HINGE, JOINT_TYPES, SLIDE } from "./kitTable.js";
import { BRACE, CLOSURE, LINK_KINDS } from "./links.js";
import { matrixFromQuat } from "./pose.js";

export type RigJointType = "fixed" | "hinge" | "slide" | "ball";

const RAD = Math.PI / 180;

/**
 * The links as they hang now. The arrays are refilled by `update()` and never
 * replaced, so a buffer attribute can wrap them once. Closures draw nothing
 * and are not here.
 *
 * With `s = shape[l]`, a point a fraction `f` (0 to 1) of the way along link
 * `l`, over the ground, is
 *
 *     p = mix(a, b, f)
 *     if (s[1] != 0)
 *       p.y = a.y + s[0] * sh(s[1] * f) * (s[2] * sh(s[1] * (f - 1)) + s[3] * cosh(s[1] * (f - 1)))
 *
 * `sh` is sinh, and must stay exact near 0: a nearly straight cable has an
 * `s[1]` near 0.001, and a GPU that works sinh out from two exponentials loses
 * millimetres there. So write it as
 *
 *     sh(x) = abs(x) < 0.25 ? x * (1 + x * x / 6 * (1 + x * x / 20)) : sinh(x)
 */
export interface RigMotionLinks {
  readonly count: number;
  /** "cable" or "brace", per link. */
  readonly kind: readonly string[];
  /** The link's primitive on the rig. */
  readonly primitive: Int32Array;
  /** 6 per link: ax ay az bx by bz, in the world. */
  readonly ends: Float32Array;
  /** 4 per link: span / u, u, cosh(mid), sinh(mid). All 0 for a straight one. `u` is at most 17.4. */
  readonly shape: Float32Array;
  readonly radius: Float32Array;
  /** 1 for a link between two places on the body that never moves: its `ends` and `shape` are as they were made. */
  readonly still: Uint8Array;
}

function fail(message: string): never {
  throw new Error(`RigMotion: ${message}`);
}

function need(geo: Geometry, pin: "bodies" | "rig", domain: "point" | "vertex" | "primitive", name: string, type: AttrType, size: number): Attribute {
  const a = geo.attrs[domain].get(name);
  if (a === undefined) return fail(`the ${pin} geometry has no ${domain} attribute "${name}"; connect the \`${pin}\` output of the last rig node`);
  if (a.type !== type || a.tupleSize !== size) {
    return fail(`${domain} attribute "${name}" of the ${pin} geometry is ${a.type} x${a.tupleSize}, and must be ${type} x${size}; connect the \`${pin}\` output of the last rig node`);
  }
  return a;
}

/** The u above 0 with sinh(u) / u = ratio, for a ratio above 1. Starts from nothing, so a pose gives the same curve whatever came before it. */
function solve(ratio: number): number {
  let u: number;
  if (ratio < 3) {
    // The start of the series, and never under the root.
    u = Math.sqrt(6 * (ratio - 1));
  } else {
    // u = ln(2 ratio u), but for e^-2u.
    const l = Math.log(2 * ratio);
    u = l + Math.log(l + Math.log(l));
  }
  for (let i = 0; i < 20; i++) {
    const s = Math.sinh(u);
    const step = (s - ratio * u) / (Math.sqrt(1 + s * s) - ratio);
    u -= step;
    // Each step squares the error, so this one left about 1e-12.
    if (Math.abs(step) <= 1e-6 * u) break;
  }
  return u;
}

/** Rotation by `rad` about the unit axis x, y, z, in columns. */
function rotation(m: Float64Array, x: number, y: number, z: number, rad: number): void {
  const s = Math.sin(rad);
  const h = Math.sin(rad / 2);
  // 1 - cos, without the subtraction.
  const t = 2 * h * h;
  m[0] = 1 - t * (y * y + z * z);
  m[1] = t * x * y + s * z;
  m[2] = t * x * z - s * y;
  m[3] = t * x * y - s * z;
  m[4] = 1 - t * (x * x + z * z);
  m[5] = t * y * z + s * x;
  m[6] = t * x * z + s * y;
  m[7] = t * y * z - s * x;
  m[8] = 1 - t * (x * x + y * y);
}

const TURN = new Float64Array(9);
const TWIST = new Float64Array(9);
const LEAN = new Float64Array(9);

export class RigMotion {
  /** How many bodies, the static one (body 0) included. */
  readonly count: number;
  readonly type: readonly RigJointType[];
  /** The joint's `jointTag`: what to select joints by. */
  readonly tag: readonly string[];
  /** Hinge: degrees. Slide: metres. Ball: the twist, degrees. */
  readonly min: Float32Array;
  readonly max: Float32Array;
  /** Ball: how far the axis may lean, degrees. */
  readonly swing: Float32Array;
  /**
   * 16 per body, column-major: where the body is now, from where it rests.
   * Refilled by `update()` and never replaced.
   */
  readonly matrices: Float32Array;
  readonly links: RigMotionLinks;

  private readonly code: Uint8Array;
  private readonly parent: Int32Array;
  private readonly byId = new Map<string, number>();
  // At rest, in the world, 3 per body: the pivot, the axis, and the two directions a ball leans in.
  private readonly pivot: Float64Array;
  private readonly axis: Float64Array;
  private readonly leanX: Float64Array;
  private readonly leanY: Float64Array;
  /** What `set` and `setSwing` were given, clamped. */
  private readonly value: Float64Array;
  private readonly lean: Float64Array;
  /** `matrices` in f64, 12 per body: three columns, then the offset. */
  private readonly delta: Float64Array;
  private readonly linkBody: Int32Array;
  /** The ends at rest, in the world. */
  private readonly linkRest: Float64Array;
  private readonly linkLength: Float64Array;
  private readonly linkStraight: Uint8Array;

  /**
   * `bodies` and `rig` are the outputs of the LAST rig node: an earlier one
   * does not know the bodies that later ones added. Leave `rig` out when there
   * are no links to draw. Starts at rest.
   */
  constructor(bodies: Geometry, rig?: Geometry) {
    const n = bodies.pointCount;
    if (n === 0) fail("the bodies geometry has no points; its point 0 is the static body, so connect the `bodies` output of the last rig node");
    const col = (name: string, type: AttrType, size: number): Attribute => need(bodies, "bodies", "point", name, type, size);
    const P = col("P", "f32", 3).data;
    const rot = col("rot", "f32", 4).data;
    const id = col("body", "u32", 2).data;
    const parentId = col("parentBody", "u32", 2).data;
    const type = col("jointType", "string", 1);
    const tag = col("jointTag", "string", 1);
    const axis = col("jointAxis", "f32", 3).data;
    const min = col("jointMin", "f32", 1).data;
    const max = col("jointMax", "f32", 1).data;
    const swing = col("jointSwing", "f32", 1).data;

    this.count = n;
    this.min = Float32Array.from(min.subarray(0, n));
    this.max = Float32Array.from(max.subarray(0, n));
    this.swing = Float32Array.from(swing.subarray(0, n));
    this.code = new Uint8Array(n);
    this.parent = new Int32Array(n);
    this.pivot = new Float64Array(n * 3);
    this.axis = new Float64Array(n * 3);
    this.leanX = new Float64Array(n * 3);
    this.leanY = new Float64Array(n * 3);
    this.value = new Float64Array(n);
    this.lean = new Float64Array(n * 2);
    this.delta = new Float64Array(n * 12);
    this.matrices = new Float32Array(n * 16);
    const types: RigJointType[] = [];
    const tags: string[] = [];
    this.type = types;
    this.tag = tags;

    for (let i = 0; i < n; i++) {
      const name = type.getString(i);
      const code = JOINT_TYPES.indexOf(name as RigJointType);
      if (code < 0) fail(`body ${i} has jointType "${name}"; it must be one of: ${JOINT_TYPES.join(", ")}`);
      this.code[i] = code;
      types.push(JOINT_TYPES[code]);
      tags.push(tag.getString(i));
      const key = `${id[i * 2]},${id[i * 2 + 1]}`;
      const twin = this.byId.get(key);
      if (twin !== undefined) fail(`bodies ${twin} and ${i} have the same id (${key}); connect the \`bodies\` output of one rig node, not several merged`);
      if (i === 0) {
        if (key !== "0,0" || code !== FIXED) fail(`point 0 of the bodies geometry has id ${key} and jointType "${name}", and must be the static body: id 0,0 and "fixed". Keep the order the rig node wrote`);
        this.byId.set(key, 0);
        continue;
      }
      const above = `${parentId[i * 2]},${parentId[i * 2 + 1]}`;
      const parent = this.byId.get(above);
      if (parent === undefined) fail(`body ${i} has parentBody ${above}, which is not the id of a body before it; keep every body, in the order the rig node wrote them`);
      this.parent[i] = parent as number;
      this.byId.set(key, i);
      this.readJoint(i, code, P, rot, axis);
    }

    // The links.
    const kinds = rig === undefined || rig.primitiveCount === 0 ? undefined : rig.attrs.primitive.get("linkKind");
    const drawn: number[] = [];
    const codes: number[] = [];
    if (rig !== undefined && rig.pointCount > 0) {
      const bodyIndex = need(rig, "rig", "point", "bodyIndex", "i32", 1).data;
      const body = need(rig, "rig", "point", "body", "u32", 2).data;
      for (let p = 0; p < rig.pointCount; p++) {
        if (!(bodyIndex[p] >= 0 && bodyIndex[p] < n)) {
          fail(`point ${p} of the rig geometry has bodyIndex ${bodyIndex[p]}, and there are ${n} bodies; take \`rig\` and \`bodies\` from the same rig node`);
        }
        if (body[p * 2] !== id[bodyIndex[p] * 2] || body[p * 2 + 1] !== id[bodyIndex[p] * 2 + 1]) {
          fail(`point ${p} of the rig geometry is on body ${body[p * 2]},${body[p * 2 + 1]}, and its bodyIndex ${bodyIndex[p]} is another; take \`rig\` and \`bodies\` from the same rig node, neither filtered nor sorted`);
        }
      }
      if (kinds !== undefined) {
        need(rig, "rig", "primitive", "linkKind", "string", 1);
        for (let q = 0; q < rig.primitiveCount; q++) {
          const kind = kinds.getString(q);
          // Any other primitive is the caller's own.
          if (kind === "") continue;
          const code = LINK_KINDS.indexOf(kind as (typeof LINK_KINDS)[number]);
          if (code < 0 || rig.primVertexCount[q] !== 2) {
            fail(`primitive ${q} of the rig geometry has linkKind "${kind}" and ${rig.primVertexCount[q]} vertices; a link has 2 and is one of: ${LINK_KINDS.join(", ")}`);
          }
          if (code === CLOSURE) continue;
          drawn.push(q);
          codes.push(code);
        }
      }
    }
    const m = drawn.length;
    this.linkBody = new Int32Array(m * 2);
    this.linkRest = new Float64Array(m * 6);
    this.linkLength = new Float64Array(m);
    this.linkStraight = Uint8Array.from(codes, (c) => (c === BRACE ? 1 : 0));
    this.links = {
      count: m,
      kind: codes.map((c) => LINK_KINDS[c]),
      primitive: Int32Array.from(drawn),
      ends: new Float32Array(m * 6),
      shape: new Float32Array(m * 4),
      radius: new Float32Array(m),
      still: new Uint8Array(m),
    };
    if (rig !== undefined && m > 0) this.readLinks(rig);
    this.update();
    // From here on: `update` has hung them all once.
    for (let l = 0; l < m; l++) if (this.linkBody[l * 2] === 0 && this.linkBody[l * 2 + 1] === 0) this.links.still[l] = 1;
  }

  /** The body with this id (its `body` column, two u32), or -1. */
  indexOf(hi: number, lo: number): number {
    return this.byId.get(`${hi},${lo}`) ?? -1;
  }

  /** Move joint `i`: a hinge's angle in degrees, a slide's metres, a ball's twist in degrees. Clamped to its limits. Nothing moves until `update()`. */
  set(i: number, value: number): void {
    this.check("set", i);
    if (!Number.isFinite(value)) fail(`set(${i}) was given ${value}; a joint's value must be a finite number`);
    this.value[i] = Math.min(this.max[i], Math.max(this.min[i], value));
  }

  /**
   * Lean ball `i` by |(x, y)| degrees, in one rotation, towards x * u + y * v.
   * A lean past the joint's `swing` is shortened to it and keeps its direction.
   *
   * u and v are the joint frame's +X and +Y carried by the shortest turn that
   * takes its +Z to the axis: for an axis of +Z they are +X and +Y, for +X they
   * are -Z and +Y, for +Y they are +X and -Z, and for -Z, where no turn is
   * shortest, +X and -Y. They stay where they rest on the parent: the twist
   * comes first and does not turn them.
   */
  setSwing(i: number, x: number, y: number): void {
    this.check("setSwing", i);
    if (this.code[i] !== BALL) fail(`setSwing(${i}) is for a ball, and body ${i}${this.named(i)} has a "${this.type[i]}" joint; use set()`);
    if (!Number.isFinite(x) || !Number.isFinite(y)) fail(`setSwing(${i}) was given ${x}, ${y}; both must be finite numbers of degrees`);
    const len = Math.hypot(x, y);
    const most = this.swing[i];
    const k = len > most ? most / len : 1;
    this.lean[i * 2] = x * k;
    this.lean[i * 2 + 1] = y * k;
  }

  /** Work out `matrices` and `links` from the values set. Call it once a frame, after them. */
  update(): void {
    this.updateBodies();
    this.updateLinks();
  }

  /** Where a point of body `i`, given where it rests in the world, is as of the last `update()`. `out` may be `point`. */
  at<T extends { [k: number]: number }>(i: number, point: ArrayLike<number>, out: T): T {
    this.check("at", i);
    const x = point[0];
    const y = point[1];
    const z = point[2];
    const d = this.delta;
    const o = i * 12;
    const w: { [k: number]: number } = out;
    w[0] = d[o] * x + d[o + 3] * y + d[o + 6] * z + d[o + 9];
    w[1] = d[o + 1] * x + d[o + 4] * y + d[o + 7] * z + d[o + 10];
    w[2] = d[o + 2] * x + d[o + 5] * y + d[o + 8] * z + d[o + 11];
    return out;
  }

  private named(i: number): string {
    return this.tag[i] === "" ? "" : ` ("${this.tag[i]}")`;
  }

  private check(method: string, i: number): void {
    if (!Number.isInteger(i) || i < 0 || i >= this.count) fail(`${method} was given body ${i}; it must be a whole number from 0 to ${this.count - 1} (indexOf returns -1 for an id that is not there)`);
  }

  private readJoint(i: number, code: number, P: ArrayLike<number>, rot: ArrayLike<number>, axis: ArrayLike<number>): void {
    if (code === FIXED) return;
    const who = `body ${i}${this.named(i)}`;
    if (!(this.min[i] <= 0 && this.max[i] >= 0 && this.max[i] - this.min[i] < Infinity)) {
      fail(`${who} has jointMin ${this.min[i]} and jointMax ${this.max[i]}; 0 is where it rests, so they must be finite, with min at most 0 and max at least 0`);
    }
    if (code === BALL && !(this.swing[i] >= 0 && this.swing[i] <= 180)) fail(`${who} has jointSwing ${this.swing[i]}; it must be from 0 to 180 degrees`);
    if (!Number.isFinite(P[i * 3] + P[i * 3 + 1] + P[i * 3 + 2])) fail(`${who} has a pivot "P" that is not finite`);
    const f = TURN;
    if (!matrixFromQuat(f, 0, rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3])) fail(`${who} has a "rot" that is no rotation; it must be a finite quaternion other than 0,0,0,0`);
    const len = Math.hypot(axis[i * 3], axis[i * 3 + 1], axis[i * 3 + 2]);
    if (!(len > 0 && len < Infinity)) fail(`${who} has a jointAxis of no direction; it must be finite and other than 0,0,0`);
    const x = axis[i * 3] / len;
    const y = axis[i * 3 + 1] / len;
    const z = axis[i * 3 + 2] / len;
    // The shortest turn from +Z, or near -Z from there after half a turn about X.
    const sign = z < -0.999999 ? -1 : 1;
    const a = -1 / (sign + z);
    const b = x * y * a;
    const put = (out: Float64Array, vx: number, vy: number, vz: number): void => {
      for (let k = 0; k < 3; k++) out[i * 3 + k] = f[k] * vx + f[3 + k] * vy + f[6 + k] * vz;
    };
    put(this.axis, x, y, z);
    put(this.leanX, 1 + sign * x * x * a, sign * b, -sign * x);
    put(this.leanY, b, sign + y * y * a, -y);
    for (let k = 0; k < 3; k++) this.pivot[i * 3 + k] = P[i * 3 + k];
  }

  private readLinks(rig: Geometry): void {
    const P = need(rig, "rig", "point", "P", "f32", 3).data;
    const rot = need(rig, "rig", "point", "rot", "f32", 4).data;
    const bodyIndex = need(rig, "rig", "point", "bodyIndex", "i32", 1).data;
    const anchor = need(rig, "rig", "vertex", "anchor", "f32", 3).data;
    const rest = need(rig, "rig", "primitive", "restLength", "f32", 1).data;
    const radius = need(rig, "rig", "primitive", "radius", "f32", 1).data;
    const f = TURN;
    for (let l = 0; l < this.links.count; l++) {
      const q = this.links.primitive[l];
      if (!(rest[q] >= 0 && rest[q] < Infinity)) fail(`link ${q} of the rig geometry has restLength ${rest[q]}; it must be a finite length in metres`);
      this.linkLength[l] = rest[q];
      this.links.radius[l] = radius[q];
      for (let e = 0; e < 2; e++) {
        const v = rig.primVertexStart[q] + e;
        const p = rig.vertexToPoint[v];
        if (!matrixFromQuat(f, 0, rot[p * 4], rot[p * 4 + 1], rot[p * 4 + 2], rot[p * 4 + 3])) {
          fail(`point ${p} of the rig geometry has a "rot" that is no rotation; it must be a finite quaternion other than 0,0,0,0`);
        }
        this.linkBody[l * 2 + e] = bodyIndex[p];
        for (let k = 0; k < 3; k++) {
          const at = P[p * 3 + k] + f[k] * anchor[v * 3] + f[3 + k] * anchor[v * 3 + 1] + f[6 + k] * anchor[v * 3 + 2];
          if (!Number.isFinite(at)) fail(`link ${q} of the rig geometry has an end that is not at a finite place; check "P" of point ${p} and "anchor" of vertex ${v}`);
          this.linkRest[l * 6 + e * 3 + k] = at;
        }
      }
    }
  }

  private updateBodies(): void {
    const { count, code, parent, pivot, axis, leanX, leanY, value, lean, delta: d, matrices: out } = this;
    const m = TURN;
    for (let i = 0; i < count; i++) {
      const o = i * 12;
      const c = code[i];
      const v = value[i];
      const lx = lean[i * 2];
      const ly = lean[i * 2 + 1];
      const up = parent[i] * 12;
      if (i === 0) {
        d.fill(0, 0, 12);
        d[0] = 1;
        d[4] = 1;
        d[8] = 1;
      } else if (c === FIXED || (v === 0 && lx === 0 && ly === 0)) {
        // At rest on its parent: where the parent is.
        for (let k = 0; k < 12; k++) d[o + k] = d[up + k];
      } else {
        const j = i * 3;
        const ax = axis[j];
        const ay = axis[j + 1];
        const az = axis[j + 2];
        let tx: number;
        let ty: number;
        let tz: number;
        if (c === SLIDE) {
          for (let k = 0; k < 9; k++) d[o + k] = d[up + k];
          tx = ax * v;
          ty = ay * v;
          tz = az * v;
        } else {
          if (c === HINGE || (lx === 0 && ly === 0)) {
            rotation(m, ax, ay, az, v * RAD);
          } else {
            // Tipping the axis towards x u + y v is a turn about axis x (x u + y v) = x v - y u.
            const angle = Math.sqrt(lx * lx + ly * ly);
            const s = lx / angle;
            const t = ly / angle;
            const swing = v === 0 ? m : LEAN;
            rotation(swing, s * leanY[j] - t * leanX[j], s * leanY[j + 1] - t * leanX[j + 1], s * leanY[j + 2] - t * leanX[j + 2], angle * RAD);
            if (v !== 0) {
              const w = TWIST;
              rotation(w, ax, ay, az, v * RAD);
              for (let k = 0; k < 9; k += 3) {
                for (let r = 0; r < 3; r++) m[k + r] = swing[r] * w[k] + swing[3 + r] * w[k + 1] + swing[6 + r] * w[k + 2];
              }
            }
          }
          for (let k = 0; k < 9; k += 3) {
            const x = m[k];
            const y = m[k + 1];
            const z = m[k + 2];
            d[o + k] = d[up] * x + d[up + 3] * y + d[up + 6] * z;
            d[o + k + 1] = d[up + 1] * x + d[up + 4] * y + d[up + 7] * z;
            d[o + k + 2] = d[up + 2] * x + d[up + 5] * y + d[up + 8] * z;
          }
          // What keeps the pivot where it is.
          const px = pivot[j];
          const py = pivot[j + 1];
          const pz = pivot[j + 2];
          tx = px - (m[0] * px + m[3] * py + m[6] * pz);
          ty = py - (m[1] * px + m[4] * py + m[7] * pz);
          tz = pz - (m[2] * px + m[5] * py + m[8] * pz);
        }
        d[o + 9] = d[up] * tx + d[up + 3] * ty + d[up + 6] * tz + d[up + 9];
        d[o + 10] = d[up + 1] * tx + d[up + 4] * ty + d[up + 7] * tz + d[up + 10];
        d[o + 11] = d[up + 2] * tx + d[up + 5] * ty + d[up + 8] * tz + d[up + 11];
      }
      const q = i * 16;
      for (let k = 0; k < 4; k++) {
        out[q + k * 4] = d[o + k * 3];
        out[q + k * 4 + 1] = d[o + k * 3 + 1];
        out[q + k * 4 + 2] = d[o + k * 3 + 2];
      }
      out[q + 15] = 1;
    }
  }

  private updateLinks(): void {
    const { linkBody, linkRest: r, linkLength, linkStraight, delta: d } = this;
    const { count, ends, shape, still } = this.links;
    for (let l = 0; l < count; l++) {
      if (still[l] === 1) continue;
      const o = l * 6;
      const i = linkBody[l * 2] * 12;
      const j = linkBody[l * 2 + 1] * 12;
      const x = r[o];
      const y = r[o + 1];
      const z = r[o + 2];
      const ax = d[i] * x + d[i + 3] * y + d[i + 6] * z + d[i + 9];
      const ay = d[i + 1] * x + d[i + 4] * y + d[i + 7] * z + d[i + 10];
      const az = d[i + 2] * x + d[i + 5] * y + d[i + 8] * z + d[i + 11];
      const s = r[o + 3];
      const t = r[o + 4];
      const w = r[o + 5];
      const bx = d[j] * s + d[j + 3] * t + d[j + 6] * w + d[j + 9];
      const by = d[j + 1] * s + d[j + 4] * t + d[j + 7] * w + d[j + 10];
      const bz = d[j + 2] * s + d[j + 5] * t + d[j + 8] * w + d[j + 11];
      ends[o] = ax;
      ends[o + 1] = ay;
      ends[o + 2] = az;
      ends[o + 3] = bx;
      ends[o + 4] = by;
      ends[o + 5] = bz;
      const e = l * 4;
      const length = linkLength[l];
      const h = Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
      const v = by - ay;
      if (linkStraight[l] === 1 || !(length > Math.sqrt(h * h + v * v) * (1 + STRAIGHT))) {
        shape[e] = 0;
        shape[e + 1] = 0;
        shape[e + 2] = 0;
        shape[e + 3] = 0;
        continue;
      }
      const level = Math.sqrt(length * length - v * v);
      const span = Math.max(h, level / STEEPEST);
      const u = solve(level / span);
      shape[e] = span / u;
      shape[e + 1] = u;
      shape[e + 2] = length / level;
      shape[e + 3] = v / level;
    }
  }
}
