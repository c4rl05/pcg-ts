/**
 * THE SOLVER: a structure that grows one piece at a time, each decision
 * seeing everything placed before it.
 *
 * Growth runs in WAVES. A wave is every open place when it starts; what a
 * wave opens waits for the next. Waves exist so fields can be evaluated once
 * per wave over every place in it, instead of once per candidate.
 *
 * Within a wave the places are taken one at a time, by the rule's priority
 * and then by id. An id is a hash of where the place is (parent, socket,
 * slot, position), never of when it was reached, so neither the order of the
 * input pieces nor the wave a place falls in moves anything else.
 *
 * CHOOSING. A place's candidates are drawn by weight, and each is tested
 * only when it is drawn; one that fails is struck out and the draw repeated
 * over the rest. That gives every candidate the chance it would have if all
 * of them were tested first and one drawn from the survivors, at a fraction
 * of the tests. The draws come from the place's own hash, so the order they
 * come out in does not depend on what the tests say.
 *
 * WHAT IS TESTED IS WHAT IS STORED. A candidate's pose is rounded to the f32
 * columns a rig carries before it is tested, so a later pass, which rebuilds
 * all this from those columns, meets exactly the boxes this one did.
 *
 * Plain numbers in typed arrays throughout, so the core could move to
 * WebAssembly if it ever has to.
 */
import { Geometry } from "../data/index.js";
import { type Field, isField } from "../fields/index.js";
import { OVERLAP, ROT_ROUNDING, boxesMeet } from "../nodes/boxTable.js";
import { f32Ulp } from "../nodes/latticeSnap.js";
import { resolveOn } from "../nodes/util.js";
import { hashFinalize, hashFloat, hashMix, hashSeed, hashString } from "../random/hash.js";
import { BoxIndex, grow } from "./boxIndex.js";
import { CLEARANCE, type KitTable, RESERVED, SOLID, SWEEP } from "./kitTable.js";
import type { AvoidPaths } from "./paths.js";
import { mulRows, storeRotation } from "./pose.js";
import {
  type CompiledLimit,
  type CompiledMust,
  type CompiledRule,
  INSIDE,
  MAX_RUN,
  MIN_DISTANCE,
  OUTSIDE,
  PATH_RADIUS,
  PATH_SECTION,
  type RailPlaces,
  UPRIGHT,
} from "./rules.js";

/** Positions along a rail are whole multiples of this many metres, so the number hashed into an id is the number placed. */
const AT_STEP = 1 / 1024;

/** How far off `upright` may be and still count: f32 rotations are this far off at most. */
const UPRIGHT_EPS = 1e-6;

const PURPOSE_CHANCE = hashString("rig/chance");
const PURPOSE_PICK = hashString("rig/pick");
const PURPOSE_AT = hashString("rig/at");
const ID_HI = hashString("rig/id/hi");
const ID_LO = hashString("rig/id/lo");

/** Four words mixed under a purpose; the fixed arity keeps it free of allocation. */
function hash4(purpose: number, a: number, b: number, c: number): number {
  let h = hashMix(hashSeed(4), purpose);
  h = hashMix(h, a);
  h = hashMix(h, b);
  return hashFinalize(hashMix(h, c));
}

/** One 32-bit half of the id of a place. */
function placeHash(salt: number, seed: number, hi: number, lo: number, socket: number, slot: number, at: number): number {
  let h = hashMix(hashSeed(7), salt);
  h = hashMix(h, seed);
  h = hashMix(h, hi);
  h = hashMix(h, lo);
  h = hashMix(h, socket);
  h = hashMix(h, slot);
  return hashFinalize(hashMix(h, at));
}

/** The two words of a root's id: its position bits and seed, and nothing of the node, so every pass reads the same one. */
export function rootId(bx: number, by: number, bz: number, seed: number): { hi: number; lo: number } {
  const hi = placeHash(ID_HI, 0, bx, by, bz, seed, 0);
  const lo = placeHash(ID_LO, 0, bx, by, bz, seed, 0);
  return { hi, lo: hi === 0 && lo === 0 ? 1 : lo };
}

/** Ids to piece indices: open addressing on both words. */
class IdMap {
  private slots = new Int32Array(1024).fill(-1);
  private mask = 1023;
  private used = 0;

  constructor(private readonly s: Pieces) {}

  get(hi: number, lo: number): number {
    for (let k = hi & this.mask; ; k = (k + 1) & this.mask) {
      const p = this.slots[k];
      if (p < 0) return -1;
      if (this.s.idHi[p] === hi && this.s.idLo[p] === lo) return p;
    }
  }

  /** Point an id at a piece, replacing whatever held it. */
  set(p: number): void {
    if ((this.used + 1) * 2 > this.mask) {
      const old = this.slots;
      this.slots = new Int32Array(old.length * 2).fill(-1);
      this.mask = this.slots.length - 1;
      this.used = 0;
      for (const q of old) if (q >= 0) this.put(q);
    }
    this.put(p);
  }

  private put(p: number): void {
    const hi = this.s.idHi[p];
    const lo = this.s.idLo[p];
    for (let k = hi & this.mask; ; k = (k + 1) & this.mask) {
      const q = this.slots[k];
      if (q < 0) this.used++;
      else if (this.s.idHi[q] !== hi || this.s.idLo[q] !== lo) continue;
      this.slots[k] = p;
      return;
    }
  }
}

/** The pieces of a rig, input ones first, then the grown ones in the order they were placed. */
export class Pieces {
  count = 0;
  type = new Int32Array(256);
  P = new Float32Array(256 * 3);
  quat = new Float32Array(256 * 4);
  rows = new Float64Array(256 * 9);
  idHi = new Uint32Array(256);
  idLo = new Uint32Array(256);
  parentHi = new Uint32Array(256);
  parentLo = new Uint32Array(256);
  bodyHi = new Uint32Array(256);
  bodyLo = new Uint32Array(256);
  /** Index of the parent, or -1 for a root or a piece whose parent is gone. */
  parent = new Int32Array(256);
  /** Table socket on the parent, or -1. */
  parentSocket = new Int32Array(256);
  /** The piece's own table socket that is taken by its join, or -1 for a root. */
  ownSocket = new Int32Array(256);
  slot = new Int32Array(256);
  at = new Float32Array(256);
  depth = new Int32Array(256);
  along = new Float32Array(256);
  alive = new Uint8Array(256);
  firstChild = new Int32Array(256).fill(-1);
  nextSibling = new Int32Array(256).fill(-1);
  /** The place it was grown at, and the candidate chosen there; -1 for an input piece. */
  place = new Int32Array(256);
  choice = new Int32Array(256);
  /** Its boxes in the index: `boxCount` ids from `firstBox`, and its own places. */
  firstBox = new Int32Array(256);
  firstPlace = new Int32Array(256);
  placeCount = new Int32Array(256);
  originBox = new Int32Array(256);
  readonly byId = new IdMap(this);

  /** Room for one more piece; returns its index. */
  push(): number {
    if (this.count === this.type.length) {
      for (const k of PIECE_COLUMNS) (this as unknown as Record<string, unknown>)[k] = grow(this[k]);
      this.firstChild.fill(-1, this.count);
      this.nextSibling.fill(-1, this.count);
    }
    return this.count++;
  }

  link(p: number, parent: number): void {
    this.parent[p] = parent;
    if (parent < 0) return;
    this.nextSibling[p] = this.firstChild[parent];
    this.firstChild[parent] = p;
  }

  unlink(p: number): void {
    const parent = this.parent[p];
    if (parent < 0) return;
    if (this.firstChild[parent] === p) this.firstChild[parent] = this.nextSibling[p];
    else {
      let c = this.firstChild[parent];
      while (this.nextSibling[c] !== p) c = this.nextSibling[c];
      this.nextSibling[c] = this.nextSibling[p];
    }
  }
}

const PIECE_COLUMNS = [
  "type", "P", "quat", "rows", "idHi", "idLo", "parentHi", "parentLo", "bodyHi", "bodyLo", "parent", "parentSocket",
  "ownSocket", "slot", "at", "depth", "along", "alive", "firstChild", "nextSibling", "place", "choice", "firstBox",
  "firstPlace", "placeCount", "originBox",
] as const;

/** Places something could be put: one per point-socket slot or position on a rail, for sockets a rule answers for. */
class Places {
  count = 0;
  piece = new Int32Array(1024);
  socket = new Int32Array(1024);
  slot = new Int32Array(1024);
  at = new Float32Array(1024);
  rule = new Int32Array(1024);
  hi = new Uint32Array(1024);
  lo = new Uint32Array(1024);
  /** The place on an input piece this branch began at; retreats are counted there. */
  branch = new Int32Array(1024);
  retreats = new Int32Array(1024);
  /** 1 where the place was decided and nothing was put there. */
  empty = new Uint8Array(1024);

  push(): number {
    if (this.count === this.piece.length) {
      for (const k of PLACE_COLUMNS) (this as unknown as Record<string, unknown>)[k] = grow(this[k]);
    }
    return this.count++;
  }
}

const PLACE_COLUMNS = ["piece", "socket", "slot", "at", "rule", "hi", "lo", "branch", "retreats", "empty"] as const;

/** World boxes with what they belong to; {@link boxesMeet} reads the first four columns. */
class Boxes {
  count = 0;
  centre: Float64Array;
  axes: Float64Array;
  half: Float64Array;
  aligned: Uint8Array;
  kind: Uint8Array;
  /** Piece index, or -1 - i for volume i. */
  owner: Int32Array;

  constructor(room: number) {
    this.centre = new Float64Array(room * 3);
    this.axes = new Float64Array(room * 9);
    this.half = new Float64Array(room * 3);
    this.aligned = new Uint8Array(room);
    this.kind = new Uint8Array(room);
    this.owner = new Int32Array(room);
  }

  push(): number {
    if (this.count === this.kind.length) {
      this.centre = grow(this.centre);
      this.axes = grow(this.axes);
      this.half = grow(this.half);
      this.aligned = grow(this.aligned);
      this.kind = grow(this.kind);
      this.owner = grow(this.owner);
    }
    return this.count++;
  }

  copy(from: Boxes, i: number, to: number): void {
    for (let k = 0; k < 3; k++) {
      this.centre[to * 3 + k] = from.centre[i * 3 + k];
      this.half[to * 3 + k] = from.half[i * 3 + k];
    }
    for (let k = 0; k < 9; k++) this.axes[to * 9 + k] = from.axes[i * 9 + k];
    this.aligned[to] = from.aligned[i];
    this.kind[to] = from.kind[i];
    this.owner[to] = from.owner[i];
  }
}

/** Reserved and swept boxes from the `volumes` pin. */
export interface Volumes {
  readonly count: number;
  readonly centre: Float64Array;
  readonly axes: Float64Array;
  readonly half: Float64Array;
  readonly aligned: Uint8Array;
  /** RESERVED or SWEEP. */
  readonly kind: Uint8Array;
  readonly bodyHi: Uint32Array;
  readonly bodyLo: Uint32Array;
  /** 1 where this pass claimed the volume's tag, so it may build inside. */
  readonly claimed: Uint8Array;
}

/** Why a candidate was refused, one entry per refusal, for the `rejects` output. */
export interface Rejects {
  readonly P: number[];
  readonly rot: number[];
  readonly type: number[];
  readonly parent: number[];
  readonly socket: number[];
  readonly at: number[];
  readonly rule: number[];
  readonly reason: string[];
  /** The piece hit, or -1 - i for volume i, or NO_HIT. */
  readonly hit: number[];
  readonly wave: number[];
  /** Refusals past the cap, counted and not kept. */
  dropped: number;
}

export const NO_HIT = -(2 ** 31);
const MAX_REJECTS = 1 << 20;

export interface SolveOptions {
  readonly node: string;
  readonly seed: number;
  readonly table: KitTable;
  readonly rules: readonly CompiledRule[];
  readonly limits: readonly CompiledLimit[];
  readonly volumes: Volumes;
  readonly paths: AvoidPaths | undefined;
  /** False: one generation, and what is placed opens nothing. */
  readonly grows: boolean;
  readonly maxPieces: number;
  readonly maxWaves: number;
  readonly maxRetreats: number;
  readonly maxRetreatsTotal: number;
  /** The `pass` of each piece, this pass's own included. */
  readonly passOf: (piece: number) => string;
  readonly rejects: Rejects | undefined;
  readonly checkCancelled: () => void;
}

export interface SolveResult {
  readonly waves: number;
  /** Places a rule answered for that ended with nothing on them. */
  readonly open: number;
  readonly converged: boolean;
}

/** Refusals, as numbers in the loop and names in the output. */
const R_LIMIT = 1;
const R_MUST = 2;
const R_OVERLAP = 3;

export class Solver {
  private readonly places = new Places();
  private readonly boxes = new Boxes(1024);
  private readonly index = new BoxIndex();
  /** Pieces' origins, when a rule measures distances. Id -> piece in `originPiece`. */
  private readonly origins: BoxIndex | undefined;
  private originPiece = new Int32Array(256);
  private readonly used: Float64Array;
  private readonly bars = new Map<number, number[]>();
  private next: number[] = [];
  private retreatsTotal = 0;
  private grown = 0;
  private converged = true;

  // Scratch for one candidate.
  private readonly cand: Boxes;
  private readonly pair = new Boxes(2);
  private readonly cP = new Float32Array(3);
  private readonly cR = new Float64Array(9);
  private readonly cQ = new Float32Array(4);
  private readonly hits: number[] = [];
  private refused = 0;
  private refusedMust = 0;
  private refusedLimit = 0;
  private refusedHit = NO_HIT;

  // Scratch for one wave, by position in the wave.
  private frameP = new Float64Array(3 * 256);
  private frameR = new Float64Array(9 * 256);
  private first = new Int32Array(256);
  private chance = new Float64Array(256);
  private weight = new Float64Array(256);
  private weightAt = new Int32Array(256);
  private regionFirst = new Uint16Array(256);
  private readonly sites = new SiteGeometry();
  private readonly samples = new SampleGeometry();
  private live: Float64Array;
  private regionAll: Uint16Array;
  private regionsKnown = false;
  /** Whether everything the last place refused was refused for a budget. */
  private onlyBudget = false;

  constructor(
    private readonly s: Pieces,
    private readonly o: SolveOptions,
  ) {
    this.cand = new Boxes(Math.max(1, o.table.maxBoxes));
    let most = 1;
    for (const r of o.rules) most = Math.max(most, r.candType.length);
    this.live = new Float64Array(most);
    this.regionAll = new Uint16Array(most);
    this.used = new Float64Array(o.limits.length);
    this.origins = o.rules.some((r) => r.must.some((m) => m.code === MIN_DISTANCE)) ? new BoxIndex() : undefined;
  }

  run(): SolveResult {
    const { s, o } = this;
    this.addVolumes();
    const inputs = s.count;
    for (let p = 0; p < inputs; p++) {
      if ((p & 255) === 0) o.checkCancelled();
      s.place[p] = -1;
      this.settle(p);
    }
    for (let p = 0; p < inputs; p++) this.open(p, -1);
    let waves = 0;
    while (this.next.length > 0) {
      if (this.grown >= o.maxPieces || (o.grows && waves >= o.maxWaves)) {
        this.converged = false;
        for (const k of this.next) this.places.empty[k] = 1;
        break;
      }
      const wave = this.next;
      this.next = [];
      this.wave(wave, waves);
      waves++;
    }
    // Counted last: a place on a piece that was undone is nowhere.
    let open = 0;
    for (let k = 0; k < this.places.count; k++) if (this.places.empty[k] === 1 && s.alive[this.places.piece[k]] === 1) open++;
    return { waves, open, converged: this.converged };
  }

  // ---- places

  /** Queue every place of piece `p` a rule answers for. */
  private open(p: number, branch: number): void {
    const { s, o, places } = this;
    const t = o.table;
    const type = s.type[p];
    const depth = s.depth[p] + 1;
    s.firstPlace[p] = places.count;
    let pass: string | undefined;
    for (let j = t.socketStart[type]; j < t.socketStart[type + 1]; j++) {
      if (j === s.ownSocket[p]) continue;
      let rule = -1;
      for (let r = 0; r < o.rules.length; r++) {
        const c = o.rules[r];
        if (c.match[j] === 0 || depth > c.maxDepth) continue;
        if (c.passes !== undefined) {
          pass ??= o.passOf(p);
          if (!c.passes.includes(pass)) continue;
        }
        rule = r;
        break;
      }
      if (rule < 0) continue;
      if (t.socketRail[j] === 0) {
        for (let slot = 0; slot < t.socketCapacity[j]; slot++) {
          if (!this.taken(p, j, slot)) this.addPlace(p, j, slot, 0, rule, branch);
        }
        continue;
      }
      const at = o.rules[rule].at;
      const length = t.socketLength[j];
      if (isList(at)) {
        for (const v of at) if (v <= length) this.addPlace(p, j, 0, v, rule, branch);
      } else if ("every" in at) {
        // As many as fit a full step apart, centred on the rail.
        const n = Math.floor(length / at.every + 1e-9) + 1;
        const start = (length - (n - 1) * at.every) / 2;
        for (let k = 0; k < n; k++) this.addPlace(p, j, 0, start + k * at.every, rule, branch);
      } else if ("count" in at) {
        for (let k = 0; k < at.count; k++) this.addPlace(p, j, 0, ((k + 0.5) / at.count) * length, rule, branch);
      } else {
        for (let k = 0; k < at.random; k++) {
          const h = placeHash(PURPOSE_AT, o.seed, s.idHi[p], s.idLo[p], t.socketHash[j], k, 0);
          this.addPlace(p, j, 0, hashFloat(h) * length, rule, branch);
        }
      }
    }
    s.placeCount[p] = places.count - s.firstPlace[p];
  }

  private addPlace(p: number, socket: number, slot: number, at: number, rule: number, branch: number): void {
    const { s, o, places } = this;
    const step = Math.floor(at / AT_STEP + 0.5);
    const k = places.push();
    places.piece[k] = p;
    places.socket[k] = socket;
    places.slot[k] = slot;
    places.at[k] = step * AT_STEP;
    places.rule[k] = rule;
    places.retreats[k] = 0;
    places.empty[k] = 0;
    places.branch[k] = branch < 0 ? k : branch;
    const name = o.table.socketHash[socket];
    const hi = placeHash(ID_HI, o.seed, s.idHi[p], s.idLo[p], name, slot, step);
    const lo = placeHash(ID_LO, o.seed, s.idHi[p], s.idLo[p], name, slot, step);
    places.hi[k] = hi;
    // 0,0 means "no parent", so no piece may have it.
    places.lo[k] = hi === 0 && lo === 0 ? 1 : lo;
    this.next.push(k);
  }

  private taken(p: number, socket: number, slot: number): boolean {
    const { s } = this;
    for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) if (s.parentSocket[c] === socket && s.slot[c] === slot) return true;
    return false;
  }

  /** Why a rail has no room at a place, or undefined when it has. */
  private crowded(place: number): "spacing" | "capacity" | undefined {
    const { s, places } = this;
    const t = this.o.table;
    const j = places.socket[place];
    if (t.socketRail[j] === 0) return undefined;
    // Two positions a spacing apart may each have been rounded by half a step.
    const gap = Math.max(t.socketSpacing[j] - AT_STEP, AT_STEP / 2);
    let n = 0;
    for (let c = s.firstChild[places.piece[place]]; c >= 0; c = s.nextSibling[c]) {
      if (s.parentSocket[c] !== j) continue;
      n++;
      if (Math.abs(s.at[c] - places.at[place]) < gap - 1e-9) return "spacing";
    }
    return t.socketCapacity[j] > 0 && n >= t.socketCapacity[j] ? "capacity" : undefined;
  }

  // ---- one wave

  private wave(wave: number[], number: number): void {
    const { s, o, places } = this;
    const n = wave.length;
    this.sort(wave);
    this.propose(wave);
    for (let w = 0; w < n; w++) {
      if ((w & 63) === 0) o.checkCancelled();
      const k = wave[w];
      const p = places.piece[k];
      // Its piece went in a retreat since the wave began.
      if (s.alive[p] === 0) continue;
      const rule = o.rules[places.rule[k]];
      if (this.chance[w] < 1 && !(hashFloat(hash4(PURPOSE_CHANCE, places.hi[k], places.lo[k], 0)) < this.chance[w])) continue;
      places.empty[k] = 1;
      if (this.grown >= o.maxPieces) {
        this.converged = false;
        continue;
      }
      const crowded = this.crowded(k);
      if (crowded !== undefined) {
        if (o.rejects !== undefined) this.reject(k, -1, crowded, NO_HIT, number);
        continue;
      }
      const chosen = this.choose(w, k, rule, number);
      if (chosen >= 0) {
        this.commit(k, rule, chosen);
        places.empty[k] = 0;
        continue;
      }
      // A budget that is used up is no dead end: another way round would
      // meet the same budget, and undoing pieces would only leave it unspent.
      if (rule.retreat > 0 && !this.onlyBudget) this.retreat(k, rule.retreat);
    }
  }

  /** Put a wave in the order it is decided: by priority, highest first, then by id. */
  private sort(wave: number[]): void {
    const { places } = this;
    const { rules } = this.o;
    const n = wave.length;
    const after = (a: number, b: number): number =>
      rules[places.rule[b]].priority - rules[places.rule[a]].priority || places.hi[a] - places.hi[b] || places.lo[a] - places.lo[b];
    if (n < 64 || n > 1 << 20 || rules.some((r) => r.priority !== rules[0].priority)) {
      wave.sort(after);
      return;
    }
    // One priority: sort plain numbers, the id's first word above the
    // position in the wave, which takes no call per comparison. Places that
    // share a first word are then put right by the second.
    const keys = new Float64Array(n);
    for (let w = 0; w < n; w++) keys[w] = places.hi[wave[w]] * (1 << 20) + w;
    keys.sort();
    const from = wave.slice();
    for (let w = 0; w < n; w++) {
      const k = from[keys[w] % (1 << 20)];
      let to = w;
      for (; to > 0 && after(wave[to - 1], k) > 0; to--) wave[to] = wave[to - 1];
      wave[to] = k;
    }
  }

  /** The wave's fields, in as few evaluations as it has rules, and every place's world frame. */
  private propose(wave: readonly number[]): void {
    const { s, o, places } = this;
    const t = o.table;
    const n = wave.length;
    if (n > this.first.length) {
      const room = Math.max(n, this.first.length * 2);
      this.frameP = new Float64Array(room * 3);
      this.frameR = new Float64Array(room * 9);
      this.first = new Int32Array(room);
      this.chance = new Float64Array(room);
      this.weightAt = new Int32Array(room);
      this.regionFirst = new Uint16Array(room);
    }
    let weights = 0;
    for (let w = 0; w < n; w++) {
      const k = wave[w];
      const rule = o.rules[places.rule[k]];
      this.weightAt[w] = weights;
      weights += rule.weights.length;
      this.chance[w] = typeof rule.chance === "number" ? rule.chance : 0;
      const p = places.piece[k];
      const j = places.socket[k];
      const at = places.at[k];
      mulRows(this.frameR, w * 9, t.socketRows, j * 9, s.rows, p * 9);
      const x = t.socketAt[j * 3];
      const y = t.socketAt[j * 3 + 1];
      const z = t.socketAt[j * 3 + 2];
      for (let a = 0; a < 3; a++) {
        this.frameP[w * 3 + a] =
          s.P[p * 3 + a] + x * s.rows[p * 9 + a] + y * s.rows[p * 9 + 3 + a] + z * s.rows[p * 9 + 6 + a] + at * this.frameR[w * 9 + a];
      }
    }
    if (weights > this.weight.length) this.weight = new Float64Array(Math.max(weights, this.weight.length * 2));
    for (let r = 0; r < o.rules.length; r++) {
      const rule = o.rules[r];
      const fields = isField(rule.chance) || rule.weights.some((v) => isField(v));
      const mine: number[] = [];
      for (let w = 0; w < n; w++) {
        if (places.rule[wave[w]] !== r) continue;
        if (fields) mine.push(w);
        for (let i = 0; i < rule.weights.length; i++) {
          const v = rule.weights[i];
          if (typeof v === "number") this.weight[this.weightAt[w] + i] = v;
        }
      }
      if (mine.length === 0) continue;
      const geo = this.sites.fill(mine, wave, places, s, this.frameP, this.frameR, (p, socket, at) => s.along[p] + this.across(p, socket, at));
      const read = (field: Field, where: string): ArrayLike<number> => {
        const col = resolveOn(geo, "point", field, o.seed, o.node, where);
        if (col.tupleSize !== 1) throw new Error(`${o.node}: ${where} resolved to ${col.tupleSize} numbers per socket; it must be one`);
        return col.data;
      };
      if (isField(rule.chance)) {
        const col = read(rule.chance, `${rule.where}.chance`);
        for (let m = 0; m < mine.length; m++) this.chance[mine[m]] = col[m];
      }
      for (let i = 0; i < rule.weights.length; i++) {
        const v = rule.weights[i];
        if (!isField(v)) continue;
        const col = read(v, rule.weightWhere[i]);
        for (let m = 0; m < mine.length; m++) this.weight[this.weightAt[mine[m]] + i] = Math.max(0, col[m]);
      }
    }
    // Regions, over every place's first draw at once: most places take it, so
    // most waves need no second evaluation.
    if (!o.rules.some((r) => r.hasRegion)) return;
    for (let r = 0; r < o.rules.length; r++) {
      const rule = o.rules[r];
      if (!rule.hasRegion) continue;
      this.samples.begin();
      const mine: number[] = [];
      for (let w = 0; w < n; w++) {
        if (places.rule[wave[w]] !== r) continue;
        const c = this.drawFirst(w, wave[w], rule);
        this.first[w] = c;
        if (c < 0) continue;
        this.samples.add(this.cP, this.cR, t.bounds, rule.candType[c] * 6);
        mine.push(w);
      }
      const ok = this.inRegions(rule, mine.length);
      for (let m = 0; m < mine.length; m++) this.regionFirst[mine[m]] = ok[m];
    }
  }

  /** For each box in `samples`: 0 where every region rule is met, or one past the index of the first that is not. */
  private inRegions(rule: CompiledRule, n: number): Uint16Array {
    const failed = new Uint16Array(n);
    if (n === 0) return failed;
    const geo = this.samples.geometry();
    for (let r = 0; r < rule.must.length; r++) {
      const m = rule.must[r];
      if (m.code !== INSIDE && m.code !== OUTSIDE) continue;
      const inside = m.code === INSIDE;
      const plain = typeof m.region === "number" ? m.region : undefined;
      const col = plain === undefined ? resolveOn(geo, "point", m.region, this.o.seed, this.o.node, `${m.where}.region`) : undefined;
      if (col !== undefined && col.tupleSize !== 1) {
        throw new Error(`${this.o.node}: ${m.where}.region resolved to ${col.tupleSize} numbers per point; it must be one`);
      }
      for (let i = 0; i < n; i++) {
        if (failed[i] !== 0) continue;
        for (let q = 0; q < 9; q++) {
          const v = col === undefined ? plain! : col.data[i * 9 + q];
          if (v > 0 !== inside) {
            failed[i] = r + 1;
            break;
          }
        }
      }
    }
    return failed;
  }

  // ---- choosing

  /** Load place `k`'s candidate weights into `live`, barred ones out. Returns whether any is above 0. */
  private loadWeights(w: number, k: number, rule: CompiledRule): boolean {
    const barred = this.bars.get(k);
    let any = false;
    for (let c = 0; c < rule.count; c++) {
      const i = rule.candOption[c];
      // Turns share an option's chance; "best" compares options, so there
      // each turn stands for the whole weight.
      const share = rule.best ? 1 : rule.shares[i];
      const v = barred !== undefined && barred.includes(c) ? 0 : this.weight[this.weightAt[w] + i] / share;
      this.live[c] = v;
      if (v > 0) any = true;
    }
    return any;
  }

  /** The next candidate among those left in `live`, or -1. `turn` counts the draws made here. */
  private draw(k: number, rule: CompiledRule, turn: number): number {
    const { live } = this;
    let total = 0;
    let best = -1;
    for (let c = 0; c < rule.count; c++) {
      total += live[c];
      if (live[c] > 0 && (best < 0 || (rule.best && live[c] > live[best]))) best = c;
    }
    if (best < 0 || rule.best) return best;
    let u = hashFloat(hash4(PURPOSE_PICK, this.places.hi[k], this.places.lo[k], turn)) * total;
    let last = best;
    for (let c = 0; c < rule.count; c++) {
      if (!(live[c] > 0)) continue;
      last = c;
      u -= live[c];
      if (u < 0) break;
    }
    return last;
  }

  /**
   * The first draw that stands the right way up, and its pose: what decides
   * that is the pose alone, so candidates it rules out never cost a region.
   * The draws are the ones `choose` will make.
   */
  private drawFirst(w: number, k: number, rule: CompiledRule): number {
    this.loadWeights(w, k, rule);
    for (let turn = 0; ; turn++) {
      const c = this.draw(k, rule, turn);
      if (c < 0) break;
      this.pose(w, rule, c);
      if (this.stands(rule)) return c;
      this.live[c] = 0;
    }
    if (!rule.hasElse) return -1;
    this.pose(w, rule, rule.count);
    return this.stands(rule) ? rule.count : -1;
  }

  /** Whether the pose in the scratch meets every `upright` of the rule. */
  private stands(rule: CompiledRule): boolean {
    for (const m of rule.must) if (m.code === UPRIGHT && !this.upright(m)) return false;
    return true;
  }

  private upright(m: CompiledMust): boolean {
    return m.axis[0] * this.cR[1] + m.axis[1] * this.cR[4] + m.axis[2] * this.cR[7] >= m.a - UPRIGHT_EPS;
  }

  /** The candidate placed at `k`, or -1 when none fits. Leaves its pose and boxes in the scratch. */
  private choose(w: number, k: number, rule: CompiledRule, wave: number): number {
    this.loadWeights(w, k, rule);
    this.regionsKnown = false;
    this.onlyBudget = false;
    let budget = 0;
    let other = 0;
    for (let turn = 0; ; turn++) {
      let c = this.draw(k, rule, turn);
      const last = c < 0;
      if (last) {
        if (!rule.hasElse || this.bars.get(k)?.includes(rule.count) === true) {
          this.onlyBudget = budget > 0 && other === 0;
          return -1;
        }
        c = rule.count;
      }
      this.pose(w, rule, c);
      if (this.fits(k, w, rule, c)) return c;
      if (this.refused === R_LIMIT) budget++;
      else other++;
      if (this.o.rejects !== undefined) this.reject(k, rule.candType[c], this.reason(rule), this.refusedHit, wave);
      if (last) {
        this.onlyBudget = other === 0;
        return -1;
      }
      this.live[c] = 0;
    }
  }

  /**
   * What `inRegions` says of candidate `c`. The wave's one
   * evaluation answers for a place's first draw; past that, one more answers
   * for all the place has left.
   */
  private inRegion(w: number, rule: CompiledRule, c: number): number {
    if (c === this.first[w]) return this.regionFirst[w];
    if (!this.regionsKnown) {
      this.regionsKnown = true;
      this.samples.begin();
      const asked: number[] = [];
      for (let q = 0; q < rule.candType.length; q++) {
        if (q < rule.count && !(this.live[q] > 0)) continue;
        this.pose(w, rule, q);
        if (!this.stands(rule)) continue;
        this.samples.add(this.cP, this.cR, this.o.table.bounds, rule.candType[q] * 6);
        asked.push(q);
      }
      const ok = this.inRegions(rule, asked.length);
      for (let i = 0; i < asked.length; i++) this.regionAll[asked[i]] = ok[i];
      this.pose(w, rule, c);
    }
    return this.regionAll[c];
  }

  /** The stored pose of candidate `c` at wave position `w`, into cP, cR and cQ. */
  private pose(w: number, rule: CompiledRule, c: number): void {
    const t = this.o.table;
    const { frameR: F, cR, cP } = this;
    const f = w * 9;
    const j = rule.candSocket[c];
    const S = t.socketRows;
    const q = j * 9;
    const sin = rule.candSin[c];
    const cos = rule.candCos[c];
    // The piece's socket faces the open one: its out is the frame's out
    // reversed, its up is the frame's up turned about that axis.
    for (let a = 0; a < 3; a++) {
      const x = F[f + a];
      const y = F[f + 3 + a];
      const sx = -(cos * x + sin * y);
      const sy = cos * y - sin * x;
      const sz = -F[f + 6 + a];
      cR[a] = S[q] * sx + S[q + 3] * sy + S[q + 6] * sz;
      cR[3 + a] = S[q + 1] * sx + S[q + 4] * sy + S[q + 7] * sz;
      cR[6 + a] = S[q + 2] * sx + S[q + 5] * sy + S[q + 8] * sz;
    }
    storeRotation(cR, 0, this.cQ, 0);
    const x = t.socketAt[j * 3];
    const y = t.socketAt[j * 3 + 1];
    const z = t.socketAt[j * 3 + 2];
    for (let a = 0; a < 3; a++) cP[a] = this.frameP[w * 3 + a] - (x * cR[a] + y * cR[3 + a] + z * cR[6 + a]);
  }

  // ---- testing

  private fits(k: number, w: number, rule: CompiledRule, c: number): boolean {
    const { s, o, places } = this;
    const t = o.table;
    const type = rule.candType[c];
    const parent = places.piece[k];
    this.refusedHit = NO_HIT;
    for (let l = 0; l < o.limits.length; l++) {
      const limit = o.limits[l];
      if (limit.counts[type] === 0) continue;
      if (this.used[l] + (limit.byCost ? t.typeCost[type] : 1) > limit.max * (1 + 1e-9)) {
        this.refused = R_LIMIT;
        this.refusedLimit = l;
        return false;
      }
    }
    let placed = false;
    for (let m = 0; m < rule.must.length; m++) {
      const must = rule.must[m];
      let ok = true;
      switch (must.code) {
        case UPRIGHT:
          ok = this.upright(must);
          break;
        case MAX_RUN:
          ok = this.runTo(parent, places.socket[k], places.at[k], must.tag) + (this.tagged(type, must.tag) ? 0 : t.socketReach[rule.candSocket[c]]) <= must.a + 1e-6;
          break;
        case INSIDE:
        case OUTSIDE:
          ok = this.inRegion(w, rule, c) !== m + 1;
          break;
        case MIN_DISTANCE:
          ok = this.farFrom(must.tag, must.a);
          break;
        case PATH_RADIUS:
        case PATH_SECTION:
          if (!placed) this.placeBoxes(this.cand, 0, type, this.cP, 0, this.cR, 0);
          placed = true;
          ok = this.clearOfPaths(type, must.code === PATH_RADIUS, must.a, must.halfW, must.halfH);
          break;
      }
      if (!ok) {
        this.refused = R_MUST;
        this.refusedMust = m;
        return false;
      }
    }
    if (!placed) this.placeBoxes(this.cand, 0, type, this.cP, 0, this.cR, 0);
    if (this.overlaps(k, w, rule, c)) {
      this.refused = R_OVERLAP;
      return false;
    }
    return true;
  }

  private reason(rule: CompiledRule): string {
    if (this.refused === R_LIMIT) return this.o.limits[this.refusedLimit].label;
    if (this.refused === R_MUST) return rule.must[this.refusedMust].label;
    return "overlap";
  }

  private tagged(type: number, tag: number): boolean {
    const t = this.o.table;
    return t.typeTag[type * t.tags.length + tag] === 1;
  }

  /** Metres of structure from the nearest piece with `tag` above the join (or the root) to the join itself. */
  private runTo(parent: number, socket: number, at: number, tag: number): number {
    const { s } = this;
    const here = s.along[parent] + this.across(parent, socket, at);
    let p = parent;
    while (s.parent[p] >= 0 && !this.tagged(s.type[p], tag)) p = s.parent[p];
    return here - s.along[p];
  }

  /** Metres through piece `p`, from its own join (or its origin, for a root) to a place on it. */
  private across(p: number, socket: number, at: number): number {
    const t = this.o.table;
    const own = this.s.ownSocket[p];
    let sum = 0;
    for (let a = 0; a < 3; a++) {
      const d = t.socketAt[socket * 3 + a] + at * t.socketRows[socket * 9 + a] - (own < 0 ? 0 : t.socketAt[own * 3 + a]);
      sum += d * d;
    }
    return Math.sqrt(sum);
  }

  private farFrom(tag: number, distance: number): boolean {
    const { s, cP, hits } = this;
    const d2 = distance * distance * (1 - 1e-6);
    this.origins!.query(cP[0] - distance, cP[1] - distance, cP[2] - distance, cP[0] + distance, cP[1] + distance, cP[2] + distance, hits);
    let hit = NO_HIT;
    for (const b of hits) {
      const p = this.originPiece[b];
      if (!this.tagged(s.type[p], tag)) continue;
      const x = s.P[p * 3] - cP[0];
      const y = s.P[p * 3 + 1] - cP[1];
      const z = s.P[p * 3 + 2] - cP[2];
      if (x * x + y * y + z * z < d2) hit = this.lower(hit, p);
    }
    this.refusedHit = hit;
    return hit === NO_HIT;
  }

  /** The hit to report of two, by id, so it does not depend on the order they were found in. */
  private lower(a: number, b: number): number {
    if (a === NO_HIT) return b;
    if (a < 0 || b < 0) return Math.max(a, b);
    const { idHi, idLo } = this.s;
    return idHi[b] < idHi[a] || (idHi[b] === idHi[a] && idLo[b] < idLo[a]) ? b : a;
  }

  private clearOfPaths(type: number, round: boolean, radius: number, halfW: number, halfH: number): boolean {
    const { cand } = this;
    const t = this.o.table;
    const paths = this.o.paths!;
    const n = t.boxStart[type + 1] - t.boxStart[type];
    for (let b = 0; b < n; b++) {
      if (cand.kind[b] !== SOLID) continue;
      if (round ? paths.nearer(cand, b, radius) : paths.insideSection(cand, b, halfW, halfH)) return false;
    }
    return true;
  }

  /**
   * Whether the candidate's boxes meet anything they may not. The piece it
   * joins is tested like any other, but with both pieces' boxes drawn back at
   * the faces that mate, by the depth each socket allows.
   */
  private overlaps(k: number, w: number, rule: CompiledRule, c: number): boolean {
    const { s, o, places, boxes, cand, pair, hits } = this;
    const t = o.table;
    const type = rule.candType[c];
    const parent = places.piece[k];
    const n = t.boxStart[type + 1] - t.boxStart[type];
    const mine = t.socketContact[rule.candSocket[c]];
    const theirs = t.socketContact[places.socket[k]];
    const explain = o.rejects !== undefined;
    let hit = NO_HIT;
    for (let b = 0; b < n; b++) {
      const solid = cand.kind[b] === SOLID;
      const { centre, half, axes } = cand;
      const ex = extent(axes, half, b, 0);
      const ey = extent(axes, half, b, 1);
      const ez = extent(axes, half, b, 2);
      const cx = centre[b * 3];
      const cy = centre[b * 3 + 1];
      const cz = centre[b * 3 + 2];
      this.index.query(cx - ex, cy - ey, cz - ez, cx + ex, cy + ey, cz + ez, hits);
      for (let h = 0; h < hits.length; h++) {
        const q = hits[h];
        const kind = boxes.kind[q];
        const owner = boxes.owner[q];
        if (solid) {
          if (kind === RESERVED && o.volumes.claimed[-1 - owner] === 1) continue;
        } else if (kind === RESERVED || (kind === CLEARANCE && rule.shareClearance)) continue;
        if (kind === SWEEP) {
          const v = -1 - owner;
          // A body's own parts may stand in its sweep. 0,0 is the body that
          // never moves and sweeps nothing: there it means no body was named.
          const hi = o.volumes.bodyHi[v];
          const lo = o.volumes.bodyLo[v];
          if ((hi !== 0 || lo !== 0) && hi === s.bodyHi[parent] && lo === s.bodyLo[parent]) continue;
        }
        let meet: boolean;
        if (owner === parent && (mine > 0 || theirs > 0)) {
          pair.copy(cand, b, 0);
          pair.copy(boxes, q, 1);
          // Each box's face toward the other piece, along the join's axis.
          const F = this.frameR;
          const f = w * 9 + 6;
          meet =
            drawBack(pair, 0, -F[f], -F[f + 1], -F[f + 2], mine) &&
            drawBack(pair, 1, F[f], F[f + 1], F[f + 2], theirs) &&
            boxesMeet(OVERLAP, pair, pair.half, 0, pair, 1);
        } else {
          meet = boxesMeet(OVERLAP, cand, half, b, boxes, q);
        }
        if (!meet) continue;
        if (!explain) return true;
        hit = this.lower(hit, owner);
      }
    }
    this.refusedHit = hit;
    return hit !== NO_HIT;
  }

  /**
   * The world boxes of a piece, written at `to` onwards. Each is less what
   * f32 storage can hide (as `pruneBoxes` reads its boxes), so two pieces
   * meant to share a face are in contact, not in conflict.
   */
  private placeBoxes(out: Boxes, to: number, type: number, P: Float32Array, p: number, R: Float64Array, r: number): void {
    const t = this.o.table;
    const ux = f32Ulp(P[p]);
    const uy = f32Ulp(P[p + 1]);
    const uz = f32Ulp(P[p + 2]);
    for (let b = t.boxStart[type]; b < t.boxStart[type + 1]; b++) {
      const i = to + b - t.boxStart[type];
      const x = t.boxCentre[b * 3];
      const y = t.boxCentre[b * 3 + 1];
      const z = t.boxCentre[b * 3 + 2];
      for (let a = 0; a < 3; a++) out.centre[i * 3 + a] = P[p + a] + x * R[r + a] + y * R[r + 3 + a] + z * R[r + 6 + a];
      const A = out.axes;
      const o = i * 9;
      mulRows(A, o, t.boxRows, b * 9, R, r);
      out.kind[i] = t.boxKind[b];
      // A box square to the world, whichever way round, is kept along the
      // world axes: the exact test, and the cheap one.
      let square = true;
      for (let q = 0; q < 9 && square; q++) square = A[o + q] === 0 || A[o + q] === 1 || A[o + q] === -1;
      const turn = square ? 0 : ROT_ROUNDING * t.boxFar[b];
      if (square) {
        for (let a = 0; a < 3; a++) {
          const h =
            Math.abs(A[o + a]) * t.boxHalf[b * 3] + Math.abs(A[o + 3 + a]) * t.boxHalf[b * 3 + 1] + Math.abs(A[o + 6 + a]) * t.boxHalf[b * 3 + 2];
          out.half[i * 3 + a] = h - (a === 0 ? ux : a === 1 ? uy : uz) - t.boxUlp[b * 3 + a];
        }
        for (let q = 0; q < 9; q++) A[o + q] = q % 4 === 0 ? 1 : 0;
      } else {
        for (let a = 0; a < 3; a++) {
          const place = Math.abs(A[o + a * 3]) * ux + Math.abs(A[o + a * 3 + 1]) * uy + Math.abs(A[o + a * 3 + 2]) * uz;
          out.half[i * 3 + a] = t.boxHalf[b * 3 + a] - place - turn - t.boxUlp[b * 3 + a];
        }
      }
      out.aligned[i] = square ? 1 : 0;
    }
  }

  // ---- the structure

  private commit(k: number, rule: CompiledRule, c: number): void {
    const { s, places } = this;
    const parent = places.piece[k];
    const p = s.push();
    s.type[p] = rule.candType[c];
    s.P.set(this.cP, p * 3);
    s.quat.set(this.cQ, p * 4);
    s.rows.set(this.cR, p * 9);
    s.idHi[p] = places.hi[k];
    s.idLo[p] = places.lo[k];
    s.parentHi[p] = s.idHi[parent];
    s.parentLo[p] = s.idLo[parent];
    s.bodyHi[p] = s.bodyHi[parent];
    s.bodyLo[p] = s.bodyLo[parent];
    s.parentSocket[p] = places.socket[k];
    s.ownSocket[p] = rule.candSocket[c];
    s.slot[p] = places.slot[k];
    s.at[p] = places.at[k];
    s.depth[p] = s.depth[parent] + 1;
    s.along[p] = s.along[parent] + this.across(parent, places.socket[k], places.at[k]);
    s.place[p] = k;
    s.choice[p] = c;
    const held = s.byId.get(s.idHi[p], s.idLo[p]);
    if (held >= 0 && held !== p && s.alive[held] === 1) {
      throw new Error(
        `${this.o.node}: two pieces have the id ${s.idHi[p]},${s.idLo[p]}, "${this.o.table.types[s.type[held]].id}" and "${this.o.table.types[s.type[p]].id}" on socket "${this.o.table.socketId[places.socket[k]]}"; change the graph's seed`,
      );
    }
    s.link(p, parent);
    this.settle(p);
    this.grown++;
    if (this.o.grows) this.open(p, places.branch[k]);
    else s.placeCount[p] = 0;
  }

  /** Put a piece whose pose is known into the indexes and the budgets. */
  private settle(p: number): void {
    const { s, o, boxes } = this;
    const t = o.table;
    const type = s.type[p];
    s.alive[p] = 1;
    s.byId.set(p);
    const n = t.boxStart[type + 1] - t.boxStart[type];
    s.firstBox[p] = boxes.count;
    for (let b = 0; b < n; b++) boxes.push();
    this.placeBoxes(boxes, s.firstBox[p], type, s.P, p * 3, s.rows, p * 9);
    for (let b = 0; b < n; b++) {
      boxes.owner[s.firstBox[p] + b] = p;
      this.indexBox(s.firstBox[p] + b);
    }
    if (this.origins !== undefined) {
      const x = s.P[p * 3];
      const y = s.P[p * 3 + 1];
      const z = s.P[p * 3 + 2];
      const id = this.origins.add(x, y, z, x, y, z);
      if (id === this.originPiece.length) this.originPiece = grow(this.originPiece);
      this.originPiece[id] = p;
      s.originBox[p] = id;
    }
    for (let l = 0; l < o.limits.length; l++) {
      if (o.limits[l].counts[type] === 1) this.used[l] += o.limits[l].byCost ? t.typeCost[type] : 1;
    }
  }

  /** The index and `boxes` are filled together, so one id serves both. */
  private indexBox(b: number): void {
    const { centre, half, axes } = this.boxes;
    const ex = extent(axes, half, b, 0);
    const ey = extent(axes, half, b, 1);
    const ez = extent(axes, half, b, 2);
    const id = this.index.add(centre[b * 3] - ex, centre[b * 3 + 1] - ey, centre[b * 3 + 2] - ez, centre[b * 3] + ex, centre[b * 3 + 1] + ey, centre[b * 3 + 2] + ez);
    if (id !== b) throw new Error(`rig: index box ${id} is box ${b}`);
  }

  private addVolumes(): void {
    const v = this.o.volumes;
    const { boxes } = this;
    for (let i = 0; i < v.count; i++) {
      const b = boxes.push();
      boxes.centre.set(v.centre.subarray(i * 3, i * 3 + 3), b * 3);
      boxes.half.set(v.half.subarray(i * 3, i * 3 + 3), b * 3);
      boxes.axes.set(v.axes.subarray(i * 9, i * 9 + 9), b * 9);
      boxes.aligned[b] = v.aligned[i];
      boxes.kind[b] = v.kind[i];
      boxes.owner[b] = -1 - i;
      this.indexBox(b);
    }
  }

  /**
   * Undo the last `back` pieces of the branch that ends at place `k`, with
   * everything grown on them, and bar the choice made where the first of them
   * stood. That place joins the next wave. False when there is nothing left
   * to undo or a bound is reached, which `converged` reports.
   */
  private retreat(k: number, back: number): boolean {
    const { s, o, places } = this;
    let top = places.piece[k];
    if (s.place[top] < 0) {
      this.converged = false;
      return false;
    }
    for (let b = 1; b < back && s.place[s.parent[top]] >= 0; b++) top = s.parent[top];
    const branch = places.branch[k];
    if (places.retreats[branch] >= o.maxRetreats || this.retreatsTotal >= o.maxRetreatsTotal) {
      this.converged = false;
      return false;
    }
    places.retreats[branch]++;
    this.retreatsTotal++;
    const reopened = s.place[top];
    const barred = this.bars.get(reopened);
    if (barred === undefined) this.bars.set(reopened, [s.choice[top]]);
    else barred.push(s.choice[top]);
    s.unlink(top);
    this.removeTree(top);
    this.next.push(reopened);
    return true;
  }

  private removeTree(top: number): void {
    const { s, o } = this;
    const t = o.table;
    const stack = [top];
    while (stack.length > 0) {
      const p = stack.pop()!;
      for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) stack.push(c);
      s.alive[p] = 0;
      this.grown--;
      const type = s.type[p];
      const n = t.boxStart[type + 1] - t.boxStart[type];
      for (let b = 0; b < n; b++) this.index.remove(s.firstBox[p] + b);
      this.origins?.remove(s.originBox[p]);
      for (let q = 0; q < s.placeCount[p]; q++) this.bars.delete(s.firstPlace[p] + q);
      for (let l = 0; l < o.limits.length; l++) {
        if (o.limits[l].counts[type] === 1) this.used[l] -= o.limits[l].byCost ? t.typeCost[type] : 1;
      }
    }
  }

  private reject(k: number, type: number, reason: string, hit: number, wave: number): void {
    const out = this.o.rejects!;
    if (out.type.length >= MAX_REJECTS) {
      out.dropped++;
      return;
    }
    const { places } = this;
    const p = places.piece[k];
    if (type >= 0) {
      out.P.push(this.cP[0], this.cP[1], this.cP[2]);
      out.rot.push(this.cQ[0], this.cQ[1], this.cQ[2], this.cQ[3]);
    } else {
      out.P.push(this.s.P[p * 3], this.s.P[p * 3 + 1], this.s.P[p * 3 + 2]);
      out.rot.push(0, 0, 0, 1);
    }
    out.type.push(type);
    out.parent.push(p);
    out.socket.push(places.socket[k]);
    out.at.push(places.at[k]);
    out.rule.push(places.rule[k]);
    out.reason.push(reason);
    out.hit.push(hit);
    out.wave.push(wave);
  }
}

function isList(at: RailPlaces): at is readonly number[] {
  return Array.isArray(at);
}

/** Half the world extent of box `b` along world axis `a`, never negative, padded past rounding. */
function extent(axes: Float64Array, half: Float64Array, b: number, a: number): number {
  const h =
    Math.abs(axes[b * 9 + a]) * half[b * 3] +
    Math.abs(axes[b * 9 + 3 + a]) * half[b * 3 + 1] +
    Math.abs(axes[b * 9 + 6 + a]) * half[b * 3 + 2];
  return h > 0 ? h * (1 + 1e-9) : 0;
}

/**
 * Pull in the face of box `i` that looks most nearly along (x, y, z) by
 * `depth`. False when nothing of the box is left.
 */
function drawBack(boxes: Boxes, i: number, x: number, y: number, z: number, depth: number): boolean {
  if (depth <= 0) return true;
  const A = boxes.axes;
  let face = 0;
  let most = 0;
  let sign = 1;
  for (let k = 0; k < 3; k++) {
    const d = A[i * 9 + k * 3] * x + A[i * 9 + k * 3 + 1] * y + A[i * 9 + k * 3 + 2] * z;
    if (Math.abs(d) > most + 1e-9) {
      most = Math.abs(d);
      face = k;
      sign = d > 0 ? 1 : -1;
    }
  }
  const half = boxes.half[i * 3 + face] - depth / 2;
  if (!(half > 0)) return false;
  boxes.half[i * 3 + face] = half;
  for (let a = 0; a < 3; a++) boxes.centre[i * 3 + a] -= sign * (depth / 2) * A[i * 9 + face * 3 + a];
  return true;
}

/** The points a rule's `chance` and `weight` fields read: one per place, at the open socket. */
class SiteGeometry {
  private readonly geo = new Geometry();

  constructor() {
    const pts = this.geo.attrs.point;
    pts.add("P", "f32", 3);
    pts.add("rot", "f32", 4, [0, 0, 0, 1]);
    pts.add("seed", "u32", 1);
    pts.add("depth", "i32", 1);
    pts.add("along", "f32", 1);
    pts.add("socketAt", "f32", 1);
  }

  fill(
    mine: readonly number[],
    wave: readonly number[],
    places: Places,
    s: Pieces,
    P: Float64Array,
    R: Float64Array,
    alongTo: (piece: number, socket: number, at: number) => number,
  ): Geometry {
    const pts = this.geo.attrs.point;
    pts.resize(mine.length);
    const outP = pts.require("P").writable();
    const rot = pts.require("rot").writable() as Float32Array;
    const seed = pts.require("seed").writable();
    const depth = pts.require("depth").writable();
    const along = pts.require("along").writable();
    const at = pts.require("socketAt").writable();
    for (let m = 0; m < mine.length; m++) {
      const w = mine[m];
      const k = wave[w];
      const p = places.piece[k];
      for (let a = 0; a < 3; a++) outP[m * 3 + a] = P[w * 3 + a];
      SITE_R.set(R.subarray(w * 9, w * 9 + 9));
      storeRotation(SITE_R, 0, rot, m * 4);
      seed[m] = places.lo[k];
      depth[m] = s.depth[p] + 1;
      along[m] = alongTo(p, places.socket[k], places.at[k]);
      at[m] = places.at[k];
    }
    return this.geo;
  }
}

const SITE_R = new Float64Array(9);

/** The points a region is sampled at: nine per candidate, the corners and the centre of its box. */
class SampleGeometry {
  private readonly geo = new Geometry();
  private P = new Float32Array(9 * 3 * 64);
  private n = 0;

  constructor() {
    this.geo.attrs.point.add("P", "f32", 3);
  }

  begin(): void {
    this.n = 0;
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
  }

  geometry(): Geometry {
    const pts = this.geo.attrs.point;
    pts.resize(this.n);
    pts.require("P").writable().set(this.P.subarray(0, this.n * 3));
    return this.geo;
  }
}
