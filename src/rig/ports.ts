/**
 * PORTS: where structures cross the border between two blocks of an endless
 * rig, and the piece each side starts from.
 *
 * A block is solved alone, so the two sides of a border have to agree on it
 * without talking. Everything here is therefore worked out one FACE at a
 * time from what both sides can read: where the face is, the seed, and fields
 * at the border. Each side works out the pieces of BOTH sides, keeps its own,
 * and reserves the room the other's takes past the border.
 *
 * Two faces of one block meet at an edge, and the block across one of them
 * knows nothing of the other. So a port stands far enough from the edges that
 * no piece at one face can reach what stands at the next.
 */
import { Geometry } from "../data/index.js";
import { type Field, isField } from "../fields/index.js";
import { OVERLAP, boxesMeet } from "../nodes/boxTable.js";
import { resolveOn } from "../nodes/util.js";
import { hashFloat, hashString } from "../random/hash.js";
import { type Box3, pieceReachesOut } from "./block.js";
import { Boxes, extent, placeBoxes } from "./boxes.js";
import { CLEARANCE, FIXED, type KitTable, SOLID } from "./kitTable.js";
import type { AvoidPaths } from "./paths.js";
import { mulRows, sinCosDeg, storeRotation } from "./pose.js";
import { type CompiledMust, type CompiledPlaces, INSIDE, OUTSIDE, PATH_RADIUS, PATH_SECTION, RANDOM, Reader, type RigMust, type RigOption, type RigPlaces, type RuleNumber, UPRIGHT } from "./rules.js";
import { ID_HI, ID_LO, PURPOSE_CHANCE, SampleGeometry, UPRIGHT_EPS, drawBack, hash4, placeHash, placeStep, stretchPlaces } from "./solver.js";

/** One kind of crossing. */
export type RigPortRule = {
  /** What errors and the `ports` output call it. */
  readonly name?: string;
  /** Which faces it crosses, by the axis it runs along: "x", "y", "z" or a list. Default all three. */
  readonly faces?: "x" | "y" | "z" | readonly ("x" | "y" | "z")[];
  /** What stands on each side: a piece, joined at the border by that point socket of its own. Both sides get the same one. */
  readonly place: readonly RigOption[];
  /** Where on the face to try, as a rule places pieces on a face socket. Default { random: 1 }. */
  readonly at?: RigPlaces;
  /** The most on one face, or [least, most] to draw between. Default: no limit past the places. */
  readonly max?: number | readonly [number, number];
  /** Least metres between one of its ports and any other on the face. Default 0: they only keep out of each other. */
  readonly spacing?: number;
  /** Chance from 0 to 1 that a place is used at all. Default 1. A field is read at the border. */
  readonly chance?: RuleNumber;
  /** Conditions the pieces of both sides must meet. */
  readonly must?: readonly RigPortMust[];
};

/** The conditions a port can meet: those both sides can tell from the border alone. */
export type RigPortMust = Extract<RigMust, { rule: "upright" } | { rule: "inside" | "outside" } | { rule: "clearOfPath" }>;

export interface CompiledPortRule {
  readonly name: string;
  readonly where: string;
  /** Whether it crosses faces across x, y and z. */
  readonly axes: readonly boolean[];
  readonly at: CompiledPlaces;
  readonly least: number;
  readonly most: number;
  readonly spacing: number;
  readonly chance: number | Field;
  /** Candidate columns: one per (option, turn). */
  readonly candType: readonly number[];
  readonly candSocket: readonly number[];
  readonly candSin: readonly number[];
  readonly candCos: readonly number[];
  readonly candOption: readonly number[];
  readonly weights: readonly (number | Field)[];
  readonly shares: readonly number[];
  /** Metres any of its pieces reaches from the port, on either side: across the face, up it, and through it. */
  readonly reach: readonly [number, number, number, number, number];
  readonly must: readonly CompiledMust[];
}

const AXES = ["x", "y", "z"] as const;
const KEYS = ["name", "faces", "place", "at", "max", "spacing", "chance", "must"];

/** Check and flatten the rules of `rigPorts`. */
export function compilePortRules(node: string, rules: unknown, shared: unknown, table: KitTable, kit: string): CompiledPortRule[] {
  const read = new Reader(node, table, kit);
  if (!Array.isArray(rules) || rules.length === 0) {
    throw read.fail('param "rules"', 'must be a list of at least one rule, such as [{ "place": [{ "piece": "section", "socket": "a" }] }]');
  }
  const musts = (v: unknown, where: string): CompiledMust[] =>
    read.musts(v, where).map((m) => {
      if (m.code === UPRIGHT || m.code === INSIDE || m.code === OUTSIDE || m.code === PATH_RADIUS || m.code === PATH_SECTION) return m;
      throw read.fail(m.where, `is "${m.label}", which asks what else stands there, and the block across the border cannot see that; a port takes "upright", "inside", "outside" and "clearOfPath"`);
    });
  const sharedMust = musts(shared, "must");
  return rules.map((raw, r) => {
    const where = `rules[${r}]`;
    const o = read.object(raw, where, KEYS);
    const faces = read.names(o.faces, `${where}.faces`, AXES) ?? AXES;
    if (!Array.isArray(o.place) || o.place.length === 0) throw read.fail(`${where}.place`, `must be a list of at least one option, got ${JSON.stringify(o.place)}`);
    const options = o.place.map((p, i) => read.option(p, `${where}.place[${i}]`));
    options.forEach((op, i) => {
      if (table.socketJoint[op.socket] === FIXED) return;
      throw read.fail(`${where}.place[${i}].socket`, `is "${table.socketId[op.socket]}", which has a joint; what crosses a border stands still, as neither side could tell the other how far it has moved. Put the joint on another socket of the piece, or on the next one`);
    });
    const cands = options.flatMap((op, i) => op.turns.map((turn) => ({ type: op.type, socket: op.socket, option: i, ...sinCosDeg(turn) })));
    options.forEach((op, i) => {
      if (op.turns.some((turn) => meetsItself(table, op.type, op.socket, turn))) {
        throw read.fail(
          `${where}.place[${i}].socket`,
          `is "${table.socketId[op.socket]}", and two of "${table.types[op.type].id}" joined back to back by it stand in each other; every port has one on each side. Give the socket a \`contact\` as deep as they may, or join by another socket`,
        );
      }
    });
    const reach: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    for (const c of cands) widen(reach, table, c.type, c.socket, c.sin, c.cos);
    const max = o.max === undefined ? [Infinity, Infinity] : Array.isArray(o.max) ? o.max : [o.max, o.max];
    if (max.length !== 2) throw read.fail(`${where}.max`, `must be a number or [least, most], got ${JSON.stringify(o.max)}`);
    const [least, most] = o.max === undefined ? max : max.map((m, i) => read.whole(m, Array.isArray(o.max) ? `${where}.max[${i}]` : `${where}.max`, 0, 65536));
    if (most < least) throw read.fail(`${where}.max`, `must be [least, most], got ${JSON.stringify(o.max)}`);
    if (o.name !== undefined && typeof o.name !== "string") throw read.fail(`${where}.name`, "must be a string");
    return {
      name: (o.name as string | undefined) ?? `rule ${r}`,
      where,
      axes: AXES.map((a) => faces.includes(a)),
      at: read.places(o.at ?? { random: 1 }, `${where}.at`, true, false),
      least,
      most,
      spacing: o.spacing === undefined ? 0 : read.number(o.spacing, `${where}.spacing`, 0),
      chance: o.chance === undefined ? 1 : read.numeric(o.chance, `${where}.chance`, 0, 1),
      candType: cands.map((c) => c.type),
      candSocket: cands.map((c) => c.socket),
      candSin: cands.map((c) => c.sin),
      candCos: cands.map((c) => c.cos),
      candOption: cands.map((c) => c.option),
      weights: options.map((op) => op.weight),
      shares: options.map((op) => op.turns.length),
      reach,
      must: [...sharedMust, ...musts(o.must, `${where}.must`)],
    };
  });
}

/**
 * Let `reach` out to hold a piece joined by `socket` at a turn, on either
 * side of the border: left, right, down, up, and through. The far side's
 * stands turned half round about the port's up, so its left is this one's right.
 */
function widen(reach: number[], t: KitTable, type: number, socket: number, sin: number, cos: number): void {
  const S = t.socketRows;
  const s = socket * 9;
  const d = [0, 0, 0];
  for (let b = t.boxStart[type]; b < t.boxStart[type + 1]; b++) {
    for (let q = 0; q < 8; q++) {
      for (let a = 0; a < 3; a++) {
        d[a] = t.boxCentre[b * 3 + a] - t.socketAt[socket * 3 + a];
        for (let k = 0; k < 3; k++) d[a] += (((q >> k) & 1) === 0 ? -1 : 1) * t.boxHalf[b * 3 + k] * t.boxRows[b * 9 + k * 3 + a];
      }
      const x = d[0] * S[s] + d[1] * S[s + 1] + d[2] * S[s + 2];
      const y = d[0] * S[s + 3] + d[1] * S[s + 4] + d[2] * S[s + 5];
      const z = d[0] * S[s + 6] + d[1] * S[s + 7] + d[2] * S[s + 8];
      for (let side = -1; side <= 1; side += 2) {
        // The piece's own up is the port's turned; its +X is the turned one, mirrored on the far side.
        const u = side * cos * x - sin * y;
        const v = side * sin * x + cos * y;
        reach[0] = Math.max(reach[0], -u);
        reach[1] = Math.max(reach[1], u);
        reach[2] = Math.max(reach[2], -v);
        reach[3] = Math.max(reach[3], v);
      }
      reach[4] = Math.max(reach[4], Math.abs(z));
    }
  }
}

/** Pose a piece on one side of a port at P: joined by its socket `j`, turned about the axis across. `side` is 1 below the border and -1 above. */
function standAt(t: KitTable, j: number, sin: number, cos: number, F: ArrayLike<number>, at: ArrayLike<number>, side: number, P: Float32Array, quat: Float32Array, rows: Float64Array): void {
  for (let a = 0; a < 3; a++) {
    // The turn is about the world's axis, not each piece's own way out, so the two sides turn together.
    JOINED[a] = side * (cos * F[a] + sin * F[3 + a]);
    JOINED[3 + a] = cos * F[3 + a] - sin * F[a];
    JOINED[6 + a] = side * F[6 + a];
  }
  const S = t.socketRows;
  const s = j * 9;
  for (let k = 0; k < 3; k++) for (let a = 0; a < 3; a++) rows[k * 3 + a] = S[s + k] * JOINED[a] + S[s + 3 + k] * JOINED[3 + a] + S[s + 6 + k] * JOINED[6 + a];
  storeRotation(rows, 0, quat, 0);
  const own = t.socketAt;
  for (let a = 0; a < 3; a++) P[a] = at[a] - (own[j * 3] * rows[a] + own[j * 3 + 1] * rows[3 + a] + own[j * 3 + 2] * rows[6 + a]);
}
const JOINED = new Float64Array(9);

/** Whether the two pieces of a port would stand in each other past the depth their socket allows. That is so wherever it is. */
function meetsItself(t: KitTable, type: number, socket: number, turn: number): boolean {
  const { sin, cos } = sinCosDeg(turn);
  const [frame, at] = [[1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0]];
  const [P, quat, rows] = [new Float32Array(3), new Float32Array(4), new Float64Array(9)];
  const n = t.boxStart[type + 1] - t.boxStart[type];
  const both = new Boxes(Math.max(1, n) * 2);
  for (const [e, side] of [[0, 1], [1, -1]]) {
    standAt(t, socket, sin, cos, frame, at, side, P, quat, rows);
    placeBoxes(t, both, e * n, type, P, 0, rows, 0);
  }
  const pair = new Boxes(2);
  const depth = t.socketContact[socket];
  for (let a = 0; a < n; a++) {
    for (let b = n; b < n * 2; b++) {
      pair.copy(both, a, 0);
      pair.copy(both, b, 1);
      if (drawBack(pair, 0, 0, 0, 1, depth) && drawBack(pair, 1, 0, 0, -1, depth) && boxesMeet(OVERLAP, pair, pair.half, 0, pair, 1)) return true;
    }
  }
  return false;
}

/** A port as one block sees it. */
export interface Port {
  readonly hi: number;
  readonly lo: number;
  /** Where on the border, and the frame there: +X, up and the way across, which is always along the world's axis. */
  readonly P: readonly [number, number, number];
  readonly frame: Float64Array;
  /** 0, 1 or 2: the axis it crosses along. */
  readonly axis: number;
  /** 1 when that axis leads out of this block, -1 when it leads in. */
  readonly side: 1 | -1;
  readonly rule: number;
  readonly type: number;
  readonly socket: number;
  /** The pose of this block's own piece, as it is stored. */
  readonly at: Float32Array;
  readonly quat: Float32Array;
  readonly rows: Float64Array;
}

/** A box of a piece across the border that reaches into this block, as the kit has it, in the world. */
export interface Intrusion {
  readonly P: readonly number[];
  readonly rot: Float32Array;
  readonly half: readonly number[];
}

export interface PortOptions {
  readonly node: string;
  readonly seed: number;
  readonly table: KitTable;
  readonly rules: readonly CompiledPortRule[];
  readonly block: Box3;
  readonly paths: AvoidPaths | undefined;
}

/** Up on a face across each axis. */
const UP = [
  [0, 1, 0],
  [0, 0, 1],
  [0, 1, 0],
] as const;

/** The purposes ports draw for, apart from the ones the solver shares. */
const PURPOSE_FACE_HI = hashString("rig/face/hi");
const PURPOSE_FACE_LO = hashString("rig/face/lo");
const PURPOSE_MOST = hashString("rig/port/most");
const PURPOSE_STUB = hashString("rig/port/stub");
/** What rounding may take off a margin. */
const EPS = 1e-6;

/** Every port on the six faces of a block, its own pieces' boxes in `own`, and what reaches in from outside. */
export function placePorts(o: PortOptions, own: Boxes): { ports: Port[]; intrusions: Intrusion[] } {
  const { node, block, rules } = o;
  // How far any piece at a face across each axis reaches in, or out: what the faces beside it keep off.
  const deep = [0, 1, 2].map((a) => rules.reduce((d, r) => (r.axes[a] ? Math.max(d, r.reach[4]) : d), 0));
  for (let a = 0; a < 3; a++) {
    const across = block.hi[a] - block.lo[a];
    if (across >= deep[a] * 2 - EPS) continue;
    throw new Error(`${node}: the block is ${across} m along ${AXES[a]}, and the pieces at its two faces there reach ${deep[a]} m in from each; make it longer, use shorter pieces, or leave "${AXES[a]}" out of the rules' faces`);
  }
  const out = { ports: [] as Port[], intrusions: [] as Intrusion[] };
  const face = new Face(o, deep, own, out);
  for (let a = 0; a < 3; a++) {
    face.place(a, -1);
    face.place(a, 1);
  }
  rules.forEach((rule, r) => {
    if (face.roomy[r] === 1) return;
    const across = AXES.filter((_, a) => rule.axes[a]).join(", ");
    throw new Error(
      `${node}: ${rule.where}.at has no place where one of its pieces fits, on any face of a block ${[0, 1, 2].map((a) => block.hi[a] - block.lo[a]).join(" by ")} m that it may cross (${across}); ` +
        `a place is in metres from the lower corner of the face, and keeps off its edges by what the pieces of the faces beside it reach in (${deep.join(", ")} m along x, y and z) and by its own piece's width. Use a longer block, shorter pieces, or other places`,
    );
  });
  return out;
}

class Face {
  /** Boxes on this face, of both sides: what the next port keeps out of. */
  private readonly taken = new Boxes(16);
  private readonly cand: Boxes;
  /** The two poses of a candidate: the piece on the lower side of the border, then the one on the upper. */
  private readonly poses = [0, 1].map(() => ({ P: new Float32Array(3), quat: new Float32Array(4), rows: new Float64Array(9) }));
  private readonly samples = new SampleGeometry();
  private readonly sites = new Geometry();
  /** Per rule, 1 once any face has had a place for it. */
  readonly roomy: Uint8Array;

  constructor(
    private readonly o: PortOptions,
    private readonly deep: readonly number[],
    private readonly own: Boxes,
    private readonly out: { ports: Port[]; intrusions: Intrusion[] },
  ) {
    this.cand = new Boxes(Math.max(1, o.table.maxBoxes) * 2);
    this.roomy = new Uint8Array(o.rules.length);
    const pts = this.sites.attrs.point;
    pts.add("P", "f32", 3);
    pts.add("rot", "f32", 4, [0, 0, 0, 1]);
    pts.add("seed", "u32", 1);
    pts.add("socketAt", "f32", 2);
    pts.add("socketSize", "f32", 2);
  }

  /** The ports on the face across `axis` at the block's upper end (`side` 1) or lower. */
  place(axis: number, side: 1 | -1): void {
    const { o, taken, cand, poses } = this;
    const { block, seed, rules } = o;
    const t = o.table;
    if (!rules.some((r) => r.axes[axis])) return;
    const n = [0, 1, 2].map((k) => (k === axis ? 1 : 0));
    const up = UP[axis];
    const right = [up[1] * n[2] - up[2] * n[1], up[2] * n[0] - up[0] * n[2], up[0] * n[1] - up[1] * n[0]];
    const frame = Float64Array.from([...right, ...up, ...n]);
    // Which axes of the world run across the face and up it, and the corner both are measured from.
    const [u, v] = [right, up].map((d) => d.findIndex((c) => c !== 0));
    const corner = [0, 0, 0];
    corner[axis] = side === 1 ? block.hi[axis] : block.lo[axis];
    corner[u] = right[u] > 0 ? block.lo[u] : block.hi[u];
    corner[v] = block.lo[v];
    const size = [block.hi[u] - block.lo[u], block.hi[v] - block.lo[v]];
    const steps = corner.map(placeStep);
    const faceHi = placeHash(PURPOSE_FACE_HI, seed, steps[0], steps[1], steps[2], axis, 0);
    const faceLo = placeHash(PURPOSE_FACE_LO, seed, steps[0], steps[1], steps[2], axis, 0);
    taken.count = 0;
    const centres: number[] = [];
    const ids = new Set<string>();
    rules.forEach((rule, r) => {
      if (!rule.axes[axis]) return;
      const [left, rightward, down, upward] = rule.reach;
      // Where a port may be for its piece to stand clear of the faces beside this one.
      const lo = [this.deep[u] + left, this.deep[v] + down];
      const hi = [size[0] - this.deep[u] - rightward, size[1] - this.deep[v] - upward];
      if (hi[0] < lo[0] - EPS || hi[1] < lo[1] - EPS) return;
      const spots: Spot[] = [];
      const free = rule.at.mode === RANDOM;
      // Random places are drawn where a port fits; the others keep to the whole face, so that a grid is one grid all through the world.
      stretchPlaces(PLACES, rule.at, free ? [Math.max(0, hi[0] - lo[0]), Math.max(0, hi[1] - lo[1])] : size, 0, seed, faceHi, faceLo, r);
      for (let i = 0; i < PLACES.length; i += 2) {
        const x = PLACES[i] + (free ? lo[0] : 0);
        const y = PLACES[i + 1] + (free ? lo[1] : 0);
        if (x < lo[0] - EPS || x > hi[0] + EPS || y < lo[1] - EPS || y > hi[1] + EPS) continue;
        const [a, b] = [placeStep(x), placeStep(y)];
        const one = placeHash(ID_HI, seed, faceHi, faceLo, a, b, 0);
        const two = placeHash(ID_LO, seed, faceHi, faceLo, a, b, 0);
        spots.push({ x, y, hi: one, lo: one === 0 && two === 0 ? 1 : two, P: [0, 1, 2].map((k) => Math.fround(corner[k] + x * right[k] + y * up[k])) });
      }
      if (spots.length > 0) this.roomy[r] = 1;
      spots.sort((a, b) => a.hi - b.hi || a.lo - b.lo);
      const read = this.fields(rule, spots, frame, size);
      const most = rule.least + Math.floor(hashFloat(hash4(PURPOSE_MOST, faceHi, faceLo, r)) * (rule.most - rule.least + 1));
      let made = 0;
      spots.forEach((spot, i) => {
        // One place holds one port, whichever rules or lists name it.
        const id = `${spot.hi},${spot.lo}`;
        if (ids.has(id)) return;
        if (made >= (rule.most === Infinity ? Infinity : most)) return;
        const chance = read.chance[i];
        if (chance < 1 && !(hashFloat(hash4(PURPOSE_CHANCE, spot.hi, spot.lo, r)) < chance)) return;
        for (let c = 0; c < centres.length; c += 4) {
          const d = [0, 1, 2].map((k) => centres[c + k] - spot.P[k]);
          if (Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) < Math.max(rule.spacing, centres[c + 3]) - EPS) return;
        }
        const c = this.choose(rule, r, spot, read.weights.map((w) => w[i]), frame);
        if (c < 0) return;
        made++;
        ids.add(id);
        centres.push(...spot.P, rule.spacing);
        const type = rule.candType[c];
        const boxes = t.boxStart[type + 1] - t.boxStart[type];
        for (let b = 0; b < boxes * 2; b++) taken.copy(cand, b, taken.push());
        const [mine, theirs] = side === 1 ? [0, 1] : [1, 0];
        const pose = poses[mine];
        for (let b = 0; b < boxes; b++) this.own.copy(cand, mine * boxes + b, this.own.push());
        this.out.ports.push({
          hi: spot.hi, lo: spot.lo, P: spot.P as unknown as Port["P"], frame, axis, side, rule: r, type, socket: rule.candSocket[c],
          at: pose.P.slice(), quat: pose.quat.slice(), rows: pose.rows.slice(),
        });
        for (let b = 0; b < boxes; b++) {
          const h = extent(cand.axes, cand.half, theirs * boxes + b, axis);
          const at = cand.centre[(theirs * boxes + b) * 3 + axis];
          if (side === 1 ? at - h < corner[axis] : at + h > corner[axis]) this.intrude(poses[theirs], t.boxStart[type] + b);
        }
      });
    });
  }

  /** Record box `b` of the table, on the piece across the border. */
  private intrude(pose: { P: Float32Array; rows: Float64Array }, b: number): void {
    const t = this.o.table;
    const rows = new Float64Array(9);
    const rot = new Float32Array(4);
    mulRows(rows, 0, t.boxRows, b * 9, pose.rows, 0);
    storeRotation(rows, 0, rot, 0);
    const c = b * 3;
    const P = [0, 1, 2].map((k) => pose.P[k] + t.boxCentre[c] * pose.rows[k] + t.boxCentre[c + 1] * pose.rows[3 + k] + t.boxCentre[c + 2] * pose.rows[6 + k]);
    this.out.intrusions.push({ P, rot, half: [t.boxHalf[c], t.boxHalf[c + 1], t.boxHalf[c + 2]] });
  }

  /** A rule's chance and weights at every spot, read one face at a time so that both sides read the same points in the same order. */
  private fields(rule: CompiledPortRule, spots: readonly Spot[], frame: Float64Array, size: readonly number[]): { chance: ArrayLike<number>; weights: ArrayLike<number>[] } {
    const { node, seed } = this.o;
    const n = spots.length;
    const filled = n > 0 && (isField(rule.chance) || rule.weights.some((w) => isField(w)));
    if (filled) {
      const pts = this.sites.attrs.point;
      pts.resize(n);
      const rows = frame.slice();
      const quat = new Float32Array(4);
      storeRotation(rows, 0, quat, 0);
      const [P, rot, seeds, at, sizes] = ["P", "rot", "seed", "socketAt", "socketSize"].map((name) => pts.require(name).writable());
      spots.forEach((s, i) => {
        P.set(s.P, i * 3);
        rot.set(quat, i * 4);
        seeds[i] = s.lo;
        at.set([s.x, s.y], i * 2);
        sizes.set(size, i * 2);
      });
    }
    const read = (v: number | Field, where: string): ArrayLike<number> => {
      if (typeof v === "number" || n === 0) return new Float64Array(n).fill(typeof v === "number" ? v : 0);
      const col = resolveOn(this.sites, "point", v, seed, node, where);
      if (col.tupleSize !== 1) throw new Error(`${node}: ${where} resolved to ${col.tupleSize} numbers per port; it must be one, which \`component\` picks out of several`);
      return col.data;
    };
    return { chance: read(rule.chance, `${rule.where}.chance`), weights: rule.weights.map((w, i) => read(w, `${rule.where}.place[${i}].weight`)) };
  }

  /** The candidate placed at a spot, or -1. Leaves both its poses and all its boxes in the scratch. */
  private choose(rule: CompiledPortRule, r: number, spot: Spot, weights: readonly number[], frame: Float64Array): number {
    const live = rule.candOption.map((i) => Math.max(0, weights[i]) / rule.shares[i]);
    for (let turn = 0; ; turn++) {
      const total = live.reduce((a, b) => a + b, 0);
      if (!(total > 0)) return -1;
      let left = hashFloat(hash4(PURPOSE_STUB, spot.hi, spot.lo, r * 4096 + turn)) * total;
      let c = -1;
      for (let i = 0; i < live.length; i++) {
        if (!(live[i] > 0)) continue;
        c = i;
        left -= live[i];
        if (left < 0) break;
      }
      this.stand(rule, c, spot, frame);
      if (this.fits(rule, c)) return c;
      live[c] = 0;
    }
  }

  /** Pose candidate `c` on both sides of a spot, and place the boxes of both. */
  private stand(rule: CompiledPortRule, c: number, spot: Spot, F: Float64Array): void {
    const t = this.o.table;
    const j = rule.candSocket[c];
    const type = rule.candType[c];
    const [sin, cos] = [rule.candSin[c], rule.candCos[c]];
    this.poses.forEach(({ P, quat, rows }, e) => {
      standAt(t, j, sin, cos, F, spot.P, e === 0 ? 1 : -1, P, quat, rows);
      placeBoxes(t, this.cand, e * (t.boxStart[type + 1] - t.boxStart[type]), type, P, 0, rows, 0);
    });
  }

  /** Whether the pieces of both sides, in the scratch, meet every condition and keep out of the ports before. */
  private fits(rule: CompiledPortRule, c: number): boolean {
    const { cand, taken, poses, samples } = this;
    const { table: t, paths, node, seed } = this.o;
    const type = rule.candType[c];
    const n = (t.boxStart[type + 1] - t.boxStart[type]) * 2;
    for (let b = 0; b < n; b++) for (let q = 0; q < taken.count; q++) if (boxesMeet(OVERLAP, cand, cand.half, b, taken, q)) return false;
    for (const m of rule.must) {
      if (m.code === UPRIGHT) {
        for (const { rows } of poses) if (m.axis[0] * rows[1] + m.axis[1] * rows[4] + m.axis[2] * rows[7] < m.a - UPRIGHT_EPS) return false;
      } else if (m.code === INSIDE || m.code === OUTSIDE) {
        samples.begin();
        samples.next();
        for (const { P, rows } of poses) samples.add(P, rows, t.bounds, type * 6);
        const geo = samples.geometry();
        const col = typeof m.region === "number" ? undefined : resolveOn(geo, "point", m.region, seed, node, `${m.where}.region`);
        if (col !== undefined && col.tupleSize !== 1) throw new Error(`${node}: ${m.where}.region resolved to ${col.tupleSize} numbers per point; it must be one`);
        for (let i = 0; i < geo.pointCount; i++) if ((col === undefined ? (m.region as number) : col.data[i]) > 0 !== (m.code === INSIDE)) return false;
      } else {
        for (let b = 0; b < n; b++) {
          if (cand.kind[b] !== SOLID) continue;
          if (m.code === PATH_RADIUS ? paths!.nearer(cand, b, m.a) : paths!.insideSection(cand, b, m.halfW, m.halfH)) return false;
        }
      }
    }
    return true;
  }
}

interface Spot {
  readonly x: number;
  readonly y: number;
  readonly hi: number;
  readonly lo: number;
  readonly P: number[];
}

const PLACES: number[] = [];

/**
 * Which of the pieces placed by hand may stay: those that stand wholly in the
 * block and keep out of the pieces at its ports, on either side. `boxes` holds
 * the ports' own; one row past `count` is used as scratch for each piece.
 */
export function standsInBlock(t: KitTable, block: Box3, type: number, P: Float32Array, p: number, rows: Float64Array, boxes: Boxes, intrusions: Boxes, scratch: Boxes): boolean {
  const n = t.boxStart[type + 1] - t.boxStart[type];
  placeBoxes(t, scratch, 0, type, P, p * 3, rows, p * 9);
  if (pieceReachesOut(block, t, type, scratch, P, p * 3, rows, p * 9)) return false;
  for (let b = 0; b < n; b++) {
    for (const other of [boxes, intrusions]) {
      for (let q = 0; q < other.count; q++) {
        if (scratch.kind[b] === CLEARANCE && other.kind[q] === CLEARANCE) continue;
        if (boxesMeet(OVERLAP, scratch, scratch.half, b, other, q)) return false;
      }
    }
  }
  return true;
}
