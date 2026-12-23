/**
 * PLACES: the spots on a rig something may be joined at, how each is named,
 * where on a rail or a face they fall and whether one still has room. What the
 * solver, the linker, the ports and the socket list all ask, the same way.
 */
import { Geometry } from "../data/index.js";
import { hashFinalize, hashFloat, hashMix, hashSeed, hashString } from "../random/hash.js";
import { grow } from "./boxIndex.js";
import { type Boxes, boxSamples } from "./boxes.js";
import type { KitTable } from "./kitTable.js";
import type { Pieces } from "./pieces.js";
import { storeRotation } from "./pose.js";
import { CELLS, COUNT, type CompiledPlaces, LIST, RANDOM } from "./rules.js";

/** An id hashes a position on a rail or a face in whole steps of this many metres, so two places in one step are one place. */
export const AT_STEP = 1 / 1024;

/** How far off `upright` may be and still count: f32 rotations are this far off at most. */
export const UPRIGHT_EPS = 1e-6;
/** What f32 may take off a place on a listed rail or face and off its neighbour's, for each metre of that. */
export const LISTED_EPS = 2.5e-7;

export const PURPOSE_CHANCE = hashString("rig/chance");
const PURPOSE_AT = hashString("rig/at");
export const ID_HI = hashString("rig/id/hi");
export const ID_LO = hashString("rig/id/lo");

/** Four words mixed under a purpose; the fixed arity keeps it free of allocation. */
export function hash4(purpose: number, a: number, b: number, c: number): number {
  let h = hashMix(hashSeed(4), purpose);
  h = hashMix(h, a);
  h = hashMix(h, b);
  return hashFinalize(hashMix(h, c));
}

/** One 32-bit half of the id of a place. */
export function placeHash(salt: number, seed: number, hi: number, lo: number, socket: number, slot: number, at: number): number {
  let h = hashMix(hashSeed(7), salt);
  h = hashMix(h, seed);
  h = hashMix(h, hi);
  h = hashMix(h, lo);
  h = hashMix(h, socket);
  h = hashMix(h, slot);
  return hashFinalize(hashMix(h, at));
}

/** The two words of the id of a place. 0,0 means "no parent", so nothing has it. */
export function placeId(seed: number, hi: number, lo: number, socket: number, slot: number, at: number): { hi: number; lo: number } {
  const one = placeHash(ID_HI, seed, hi, lo, socket, slot, at);
  const two = placeHash(ID_LO, seed, hi, lo, socket, slot, at);
  return { hi: one, lo: one === 0 && two === 0 ? 1 : two };
}

/** A root's id: its position bits and seed, and nothing of the node, so every pass reads the same one. */
export const rootId = (bx: number, by: number, bz: number, seed: number): { hi: number; lo: number } => placeId(0, bx, by, bz, seed, 0);

/** Places something could be put: one per point-socket slot or position on a rail or a face, for sockets a rule answers for. */
export class Places {
  count = 0;
  piece = new Int32Array(1024);
  socket = new Int32Array(1024);
  slot = new Int32Array(1024);
  /** Where on the socket, along its +X and +Y. */
  at = new Float64Array(1024);
  atY = new Float64Array(1024);
  rule = new Int32Array(1024);
  hi = new Uint32Array(1024);
  lo = new Uint32Array(1024);
  /** The place on an input piece this branch began at; retreats are counted there. */
  branch = new Int32Array(1024);
  /** The point on the `sockets` pin the branch began at, when that is connected. */
  row = new Int32Array(1024);
  retreats = new Int32Array(1024);
  /** 1 where the place was decided and nothing was put there. */
  empty = new Uint8Array(1024);
  /** 1 while it waits for a wave. */
  waits = new Uint8Array(1024);
  /** The place it meets, plus one; 0 for none. */
  meets = new Int32Array(1024);
  /** Its box in the index of open ends, plus one; 0 for none. */
  end = new Int32Array(1024);

  push(): number {
    if (this.count === this.piece.length) {
      for (const k of PLACE_COLUMNS) (this as unknown as Record<string, unknown>)[k] = grow(this[k]);
    }
    return this.count++;
  }
}

const PLACE_COLUMNS = ["piece", "socket", "slot", "at", "atY", "rule", "hi", "lo", "branch", "row", "retreats", "empty", "waits", "meets", "end"] as const;

/** The most places one rule may try on one rail or face. */
const MOST_PLACES = 1 << 20;

/** The whole number of {@link AT_STEP}s nearest to a position, which is what an id hashes. */
export const placeStep = (at: number): number => Math.floor(at / AT_STEP + 0.5);

/**
 * Where on a rail or a face `at` says to try, into `out`: metres along the
 * socket's +X and +Y, two numbers a place. `size` holds the socket's own at
 * `o`; a rail has no height, so all its places are at 0.
 */
export function stretchPlaces(out: number[], at: CompiledPlaces, size: ArrayLike<number>, o: number, seed: number, hi: number, lo: number, socket: number): void {
  out.length = 0;
  const [width, height] = [size[o], size[o + 1]];
  if (at.mode === LIST) {
    for (let i = 0; i < at.list.length; i += 2) if (at.list[i] <= width && at.list[i + 1] <= height) out.push(at.list[i], at.list[i + 1]);
    return;
  }
  if (at.mode === RANDOM) {
    for (let k = 0; k < at.x; k++) {
      out.push(hashFloat(placeHash(PURPOSE_AT, seed, hi, lo, socket, k, 0)) * width, hashFloat(placeHash(PURPOSE_AT, seed, hi, lo, socket, k, 1)) * height);
    }
    return;
  }
  const across = placesAlong(at.mode, at.x, width);
  const up = placesAlong(at.mode, at.y, height);
  if (across.n * up.n > MOST_PLACES) {
    throw new Error(`${at.where} makes ${across.n * up.n} places on a socket ${width} by ${height} m; the most is ${MOST_PLACES}. Set ${at.mode === COUNT ? "a lower count" : "them farther apart"}`);
  }
  for (let v = 0; v < up.n; v++) for (let u = 0; u < across.n; u++) out.push(across.first + u * across.step, up.first + v * up.step);
}

/** How many places fit one way, where the first is and how far apart they are. */
function placesAlong(mode: CompiledPlaces["mode"], by: number, size: number): { n: number; first: number; step: number } {
  if (size === 0) return { n: 1, first: 0, step: 0 };
  if (mode === COUNT) return { n: by, first: size / by / 2, step: size / by };
  // As many whole steps as fit, centred: a place at both ends of each, or in the middle of it.
  const whole = Math.floor(size / by + 1e-9);
  const first = Math.max(0, (size - whole * by) / 2);
  return mode === CELLS ? { n: whole, first: first + by / 2, step: by } : { n: whole + 1, first, step: by };
}

/** Pieces walked past on a rail or a face before {@link Crowd} is asked. */
const FEW = 16;

/** Why rail or face `j` of piece `p` has no room at a place for one more, or undefined when it has. */
export function wideRoom(t: KitTable, s: Pieces, crowd: () => Crowd, p: number, j: number, at: number, atY: number): "spacing" | "capacity" | undefined {
  const spacing = t.socketSpacing[j];
  if (spacing === 0 && t.socketCapacity[j] === 0) return undefined;
  // Children already in the rig are where f32 columns say, so "that far apart" is but for their rounding.
  const gap = spacing - 1e-6 - LISTED_EPS * (at + atY);
  let n = 0;
  if (j === s.ownSocket[p] && s.parent[p] >= 0) {
    n++;
    ownPlace(t, s, p, OWN);
    if (Math.hypot(OWN[0] - at, OWN[1] - atY) < gap) return "spacing";
  }
  const most = t.socketCapacity[j];
  let walked = 0;
  for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) {
    // Most hold a few pieces. One that holds many is asked by the square, and walked on only to count up to its capacity.
    if (++walked === FEW && gap > 0 && crowd().near(p, j, at, atY, spacing, gap)) return "spacing";
    if (walked >= FEW && n >= most) break;
    if (s.parentSocket[c] !== j) continue;
    n++;
    if (walked >= FEW) continue;
    const [dx, dy] = [s.at[c] - at, s.atY[c] - atY];
    if (Math.sqrt(dx * dx + dy * dy) < gap) return "spacing";
  }
  return most > 0 && n >= most ? "capacity" : undefined;
}

/**
 * What is joined to rails and faces that ask for room between their pieces,
 * by squares as wide as that room, so that a place is held against the few
 * around it and not against all the face holds.
 */
export class Crowd {
  private heads = new Int32Array(256).fill(-1);
  private next = new Int32Array(256);
  private held = 0;

  constructor(private readonly t: KitTable, private readonly s: Pieces) {
    // By what still hangs from each: a piece that was undone names its parent yet.
    for (let p = 0; p < s.count; p++) for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) this.add(c);
  }

  /** Take in piece `c`, once it is joined. */
  add(c: number): void {
    const { t, s } = this;
    const j = s.parentSocket[c];
    if (s.parent[c] < 0 || t.socketWide[j] === 0 || !(t.socketSpacing[j] > 0)) return;
    if (c >= this.next.length) {
      const next = new Int32Array(Math.max(c + 1, this.next.length * 4));
      next.set(this.next);
      this.next = next;
    }
    if (++this.held > this.heads.length) this.spread();
    this.put(c);
  }

  /** Let go of piece `c`, which is still joined. What hangs from it goes with it, as nothing asks about a piece that is gone. */
  remove(c: number): void {
    const { s, t } = this;
    const j = s.parentSocket[c];
    if (t.socketWide[j] === 0 || !(t.socketSpacing[j] > 0)) return;
    const slot = this.slotOf(c);
    if (this.heads[slot] === c) this.heads[slot] = this.next[c];
    else {
      let q = this.heads[slot];
      while (this.next[q] !== c) q = this.next[q];
      this.next[q] = this.next[c];
    }
    this.held--;
  }

  /** Whether anything on rail or face `j` of piece `p` is nearer than `gap`, which is less than the socket's `spacing`, to a place. */
  near(p: number, j: number, at: number, atY: number, spacing: number, gap: number): boolean {
    const { s, heads, next } = this;
    const [u, v] = [Math.floor(at / spacing), Math.floor(atY / spacing)];
    for (let x = u - 1; x <= u + 1; x++) {
      for (let y = v - 1; y <= v + 1; y++) {
        for (let c = heads[squareHash(p, j, x, y) & (heads.length - 1)]; c >= 0; c = next[c]) {
          if (s.parent[c] !== p || s.parentSocket[c] !== j) continue;
          const [dx, dy] = [s.at[c] - at, s.atY[c] - atY];
          if (Math.sqrt(dx * dx + dy * dy) < gap) return true;
        }
      }
    }
    return false;
  }

  private slotOf(c: number): number {
    const { s, t } = this;
    const j = s.parentSocket[c];
    const spacing = t.socketSpacing[j];
    return squareHash(s.parent[c], j, Math.floor(s.at[c] / spacing), Math.floor(s.atY[c] / spacing)) & (this.heads.length - 1);
  }

  private put(c: number): void {
    const slot = this.slotOf(c);
    this.next[c] = this.heads[slot];
    this.heads[slot] = c;
  }

  private spread(): void {
    const old = this.heads;
    const all: number[] = [];
    for (let h = 0; h < old.length; h++) for (let c = old[h]; c >= 0; c = this.next[c]) all.push(c);
    this.heads = new Int32Array(old.length * 4).fill(-1);
    for (const c of all) this.put(c);
  }
}

function squareHash(p: number, j: number, x: number, y: number): number {
  let h = Math.imul(p, 0x8da6b343) ^ Math.imul(j, 0x9e3779b9) ^ Math.imul(x, 0xd8163841) ^ Math.imul(y, 0xcb1ab31f);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return h ^ (h >>> 12);
}

/** Whether `j` is the point socket piece `p` hangs by. By a rail or a face, which `rigPrune` may leave a piece hanging by, the rest of it stays open. */
export const joinedBy = (t: KitTable, s: Pieces, p: number, j: number): boolean => j === s.ownSocket[p] && t.socketWide[j] === 0;

const OWN = new Float64Array(2);

/** Where on the rail or the face it hangs by piece `p` is joined: no column says, but its parent's socket stands there. */
export function ownPlace(t: KitTable, s: Pieces, p: number, out: Float64Array): void {
  const [q, i, j] = [s.parent[p], s.parentSocket[p], s.ownSocket[p]];
  out.fill(0);
  if (q < 0 || i < 0) return;
  const d = [0, 1, 2].map((a) => s.P[q * 3 + a] - s.P[p * 3 + a] + t.socketAt[i * 3] * s.rows[q * 9 + a] + t.socketAt[i * 3 + 1] * s.rows[q * 9 + 3 + a] + t.socketAt[i * 3 + 2] * s.rows[q * 9 + 6 + a]);
  for (let b = 0; b < 3; b++) {
    const own = d[0] * s.rows[p * 9 + b * 3] + d[1] * s.rows[p * 9 + b * 3 + 1] + d[2] * s.rows[p * 9 + b * 3 + 2] - t.socketAt[j * 3 + b];
    out[0] += own * t.socketRows[j * 9 + b];
    out[1] += own * t.socketRows[j * 9 + 3 + b];
  }
  for (let a = 0; a < 2; a++) out[a] = Math.min(t.socketSize[j * 2 + a], Math.max(0, out[a]));
}

/** Whether a slot of a point socket already holds a piece. */
export function slotTaken(s: Pieces, p: number, socket: number, slot: number): boolean {
  for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) if (s.parentSocket[c] === socket && s.slot[c] === slot) return true;
  return false;
}

/** Metres through piece `p`, from its own join (or its origin, for a root) to a place on it. */
export function across(t: KitTable, s: Pieces, p: number, socket: number, at: number, atY: number): number {
  const own = s.ownSocket[p];
  const wide = own >= 0 && t.socketWide[own] === 1;
  if (wide) ownPlace(t, s, p, OWN);
  let sum = 0;
  for (let a = 0; a < 3; a++) {
    let d = t.socketAt[socket * 3 + a] + at * t.socketRows[socket * 9 + a] + atY * t.socketRows[socket * 9 + 3 + a] - (own < 0 ? 0 : t.socketAt[own * 3 + a]);
    if (wide) d -= OWN[0] * t.socketRows[own * 9 + a] + OWN[1] * t.socketRows[own * 9 + 3 + a];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/** The points a rule's `chance` and `weight` fields read: one per place, at the open socket. */
export class SiteGeometry {
  private readonly geo = new Geometry();

  constructor() {
    const pts = this.geo.attrs.point;
    pts.add("P", "f32", 3);
    pts.add("rot", "f32", 4, [0, 0, 0, 1]);
    pts.add("seed", "u32", 1);
    pts.add("depth", "i32", 1);
    pts.add("along", "f32", 1);
    pts.add("socketAt", "f32", 2);
    pts.add("socketSize", "f32", 2);
  }

  fill(
    mine: readonly number[],
    wave: readonly number[],
    places: Places,
    s: Pieces,
    t: KitTable,
    P: Float64Array,
    R: Float64Array,
  ): Geometry {
    const pts = this.geo.attrs.point;
    pts.resize(mine.length);
    const outP = pts.require("P").writable();
    const rot = pts.require("rot").writable() as Float32Array;
    const seed = pts.require("seed").writable();
    const depth = pts.require("depth").writable();
    const along = pts.require("along").writable();
    const at = pts.require("socketAt").writable();
    const size = pts.require("socketSize").writable();
    for (let m = 0; m < mine.length; m++) {
      const w = mine[m];
      const k = wave[w];
      const p = places.piece[k];
      for (let a = 0; a < 3; a++) outP[m * 3 + a] = P[w * 3 + a];
      SITE_R.set(R.subarray(w * 9, w * 9 + 9));
      storeRotation(SITE_R, 0, rot, m * 4);
      seed[m] = places.lo[k];
      depth[m] = s.depth[p] + 1;
      along[m] = s.along[p] + across(t, s, p, places.socket[k], places.at[k], places.atY[k]);
      at[m * 2] = places.at[k];
      at[m * 2 + 1] = places.atY[k];
      for (let a = 0; a < 2; a++) size[m * 2 + a] = t.socketSize[places.socket[k] * 2 + a];
    }
    return this.geo;
  }
}

const SITE_R = new Float64Array(9);

/** The points a region is sampled at: nine per candidate, the corners and the centre of its box, and nine a box for one that moves. */
export class SampleGeometry {
  private readonly geo = new Geometry();
  private P = new Float32Array(9 * 3 * 64);
  private n = 0;
  /** Where each item's points begin; the last is where the next would. */
  readonly first: number[] = [0];

  constructor() {
    this.geo.attrs.point.add("P", "f32", 3);
  }

  begin(): void {
    this.n = 0;
    this.first.length = 1;
  }

  /** Begin the next item; what is added goes to it. */
  next(): void {
    this.first.push(this.n);
  }

  /** The corners and the middle of a box in the world. */
  addBox(boxes: Boxes, i: number): void {
    if ((this.n + 9) * 3 > this.P.length) this.P = grow(this.P);
    boxSamples(boxes, i, this.P, this.n);
    this.n += 9;
    this.first[this.first.length - 1] = this.n;
  }

  add(P: Float32Array, R: Float64Array, bounds: Float64Array, b: number): void {
    if ((this.n + 9) * 3 > this.P.length) this.P = grow(this.P);
    for (let q = 0; q < 9; q++) {
      const mid = q === 8;
      const x = mid ? (bounds[b] + bounds[b + 3]) / 2 : bounds[b + ((q & 1) === 0 ? 0 : 3)];
      const y = mid ? (bounds[b + 1] + bounds[b + 4]) / 2 : bounds[b + 1 + ((q & 2) === 0 ? 0 : 3)];
      const z = mid ? (bounds[b + 2] + bounds[b + 5]) / 2 : bounds[b + 2 + ((q & 4) === 0 ? 0 : 3)];
      for (let a = 0; a < 3; a++) this.P[this.n * 3 + a] = P[a] + x * R[a] + y * R[3 + a] + z * R[6 + a];
      this.n++;
    }
    this.first[this.first.length - 1] = this.n;
  }

  /** Points of the piece's own space, three numbers each. */
  addPoints(P: Float32Array, R: Float64Array, at: readonly number[]): void {
    while (this.n * 3 + at.length > this.P.length) this.P = grow(this.P);
    for (let i = 0; i < at.length; i += 3, this.n++) {
      for (let a = 0; a < 3; a++) this.P[this.n * 3 + a] = P[a] + at[i] * R[a] + at[i + 1] * R[3 + a] + at[i + 2] * R[6 + a];
    }
    this.first[this.first.length - 1] = this.n;
  }

  /** The point `out` metres along the direction that follows a point in `end`. */
  addPoint(end: Float64Array, out: number): void {
    if (this.n * 3 + 3 > this.P.length) this.P = grow(this.P);
    for (let a = 0; a < 3; a++) this.P[this.n * 3 + a] = end[a] + out * end[3 + a];
    this.first[this.first.length - 1] = ++this.n;
  }

  geometry(): Geometry {
    const pts = this.geo.attrs.point;
    pts.resize(this.n);
    pts.require("P").writable().set(this.P.subarray(0, this.n * 3));
    return this.geo;
  }
}
