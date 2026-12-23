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
import { OVERLAP, boxesMeet } from "../nodes/boxTable.js";
import { resolveOn } from "../nodes/util.js";
import { hashFinalize, hashFloat, hashMix, hashSeed, hashString } from "../random/hash.js";
import type { Bodies } from "./bodies.js";
import { leaves, pieceReachesOut } from "./block.js";
import { BoxIndex, grow } from "./boxIndex.js";
import { Boxes, boxSamples, extent, placeBoxes } from "./boxes.js";
import { CLEARANCE, FIXED, type KitTable, RESERVED, SOLID, SWEEP } from "./kitTable.js";
import type { Links } from "./links.js";
import type { AvoidPaths } from "./paths.js";
import { NO_HIT, type Pieces } from "./pieces.js";
import { mulRows, storeRotation } from "./pose.js";
import {
  CELLS,
  COUNT,
  type CompiledLimit,
  type CompiledMust,
  type CompiledPlaces,
  type CompiledRule,
  INSIDE,
  LIST,
  MAX_RUN,
  MIN_DISTANCE,
  OUTSIDE,
  OVERHANG,
  PATH_RADIUS,
  PATH_SECTION,
  RANDOM,
  UPRIGHT,
} from "./rules.js";
import { type ListedSockets, withSocketColumns } from "./sockets.js";
import { type Mover, Standing, type Volumes } from "./standing.js";
import { type Run, Sweeps, cutBall, runsMeet } from "./sweep.js";

/** An id hashes a position on a rail or a face in whole steps of this many metres, so two places in one step are one place. */
export const AT_STEP = 1 / 1024;

/** How far off `upright` may be and still count: f32 rotations are this far off at most. */
export const UPRIGHT_EPS = 1e-6;
/** How far past an edge still counts as on it: what adding up a kit's own decimals leaves. */
const OVERHANG_EPS = 1e-6;
/** What f32 may take off a place on a listed rail or face and off its neighbour's, for each metre of that. */
const LISTED_EPS = 2.5e-7;

export const PURPOSE_CHANCE = hashString("rig/chance");
const PURPOSE_PICK = hashString("rig/pick");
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

/** The two words of a root's id: its position bits and seed, and nothing of the node, so every pass reads the same one. */
export function rootId(bx: number, by: number, bz: number, seed: number): { hi: number; lo: number } {
  const hi = placeHash(ID_HI, 0, bx, by, bz, seed, 0);
  const lo = placeHash(ID_LO, 0, bx, by, bz, seed, 0);
  return { hi, lo: hi === 0 && lo === 0 ? 1 : lo };
}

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

  push(): number {
    if (this.count === this.piece.length) {
      for (const k of PLACE_COLUMNS) (this as unknown as Record<string, unknown>)[k] = grow(this[k]);
    }
    return this.count++;
  }
}

const PLACE_COLUMNS = ["piece", "socket", "slot", "at", "atY", "rule", "hi", "lo", "branch", "row", "retreats", "empty"] as const;

/** Why a candidate was refused, one entry per refusal, for the `rejects` output. */
export interface Rejects {
  readonly P: number[];
  readonly rot: number[];
  readonly type: number[];
  readonly parent: number[];
  readonly socket: number[];
  /** Along +X and +Y, two a refusal. */
  readonly at: number[];
  readonly rule: number[];
  readonly reason: string[];
  /** What was hit, as {@link NO_HIT} describes. */
  readonly hit: number[];
  readonly wave: number[];
  /** Refusals past the cap, counted and not kept. */
  dropped: number;
}

const MAX_REJECTS = 1 << 20;

export interface SolveOptions {
  readonly node: string;
  readonly seed: number;
  readonly table: KitTable;
  readonly rules: readonly CompiledRule[];
  readonly limits: readonly CompiledLimit[];
  readonly volumes: Volumes;
  /** The bodies of the input pieces; the pass adds its own. */
  readonly bodies: Bodies;
  readonly paths: AvoidPaths | undefined;
  /** What already runs between the input pieces. */
  readonly links: Links;
  /** The only places on the input pieces to begin from; every open one when undefined. */
  readonly sockets: ListedSockets | undefined;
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
const R_SWEEP = 4;
const R_BLOCK = 5;

export class Solver {
  private readonly places = new Places();
  private readonly standing: Standing;
  private readonly boxes: Boxes;
  private readonly index: BoxIndex;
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
  /** The body the candidate would be part of: a row past the last one when it would begin it. */
  private body = 0;
  /** Whether that is a new one. */
  private begins = false;
  /** The candidate's boxes as they move, worked out when first asked for: an entry a box. */
  private readonly swept = new Sweeps();
  private isSwept = false;
  private readonly mover: Mover;
  private readonly bound = new Boxes(1);
  private readonly boundSweeps = new Sweeps();
  private readonly drawn = new Boxes(8);
  private readonly drawnSweeps = new Sweeps();
  private readonly runs: readonly [Run, Run] = [{ from: 0, to: 0 }, { from: 0, to: 0 }];
  /** Whether anything in this cook can move; most rigs pay for none of it. */
  private readonly stirs: boolean;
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
    this.standing = new Standing(o.table, o.volumes, o.bodies);
    this.stirs = o.bodies.count > 1 || o.table.moves;
    this.boxes = this.standing.boxes;
    this.index = this.standing.index;
    this.cand = new Boxes(Math.max(1, o.table.maxBoxes));
    this.mover = { body: 0, kind: SOLID, rest: this.cand, row: 0, entry: -1, sweeps: this.swept, share: false, except: NO_HIT, exceptB: NO_HIT };
    let most = 1;
    for (const r of o.rules) most = Math.max(most, r.candType.length);
    this.live = new Float64Array(most);
    this.regionAll = new Uint16Array(most);
    this.used = new Float64Array(o.limits.length);
    this.origins = o.rules.some((r) => r.must.some((m) => m.code === MIN_DISTANCE)) ? new BoxIndex() : undefined;
  }

  run(): SolveResult {
    const { s, o } = this;
    const inputs = s.count;
    for (let p = 0; p < inputs; p++) {
      if ((p & 255) === 0) o.checkCancelled();
      s.place[p] = -1;
      this.settle(p);
    }
    this.standing.addLinks(s, o.links);
    if (o.sockets === undefined) for (let p = 0; p < inputs; p++) this.open(p, -1);
    else this.openListed(o.sockets);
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
    s.firstPlace[p] = places.count;
    for (let j = t.socketStart[type]; j < t.socketStart[type + 1]; j++) {
      if (joinedBy(o.table, s, p, j) || o.links.closes(p, j)) continue;
      const rule = this.ruleFor(p, j);
      if (rule < 0) continue;
      if (t.socketWide[j] === 0) {
        for (let slot = 0; slot < t.socketCapacity[j]; slot++) {
          if (!slotTaken(s, p, j, slot)) this.addPlace(p, j, slot, 0, 0, rule, branch);
        }
        continue;
      }
      stretchPlaces(PLACES, o.rules[rule].at, t.socketSize, j * 2, o.seed, s.idHi[p], s.idLo[p], t.socketHash[j]);
      for (let i = 0; i < PLACES.length; i += 2) this.addPlace(p, j, 0, PLACES[i], PLACES[i + 1], rule, branch);
    }
    s.placeCount[p] = places.count - s.firstPlace[p];
  }

  /** The first rule that answers for socket `j` of piece `p`, or -1. */
  private ruleFor(p: number, j: number): number {
    const { s, o } = this;
    const depth = s.depth[p] + 1;
    let pass: string | undefined;
    for (let r = 0; r < o.rules.length; r++) {
      const c = o.rules[r];
      if (c.match[j] === 0 || depth > c.maxDepth) continue;
      if (c.passes !== undefined) {
        pass ??= o.passOf(p);
        if (!c.passes.includes(pass)) continue;
      }
      return r;
    }
    return -1;
  }

  /** Queue the listed places a rule answers for, each once: those still open, wherever on a rail or a face they are. */
  private openListed(l: ListedSockets): void {
    const { s, o } = this;
    const seen = new Set<string>();
    for (let i = 0; i < l.count; i++) {
      const [p, j, slot] = [l.piece[i], l.socket[i], l.slot[i]];
      if (joinedBy(o.table, s, p, j) || o.links.closes(p, j)) continue;
      if (o.table.socketWide[j] === 0 && slotTaken(s, p, j, slot)) continue;
      const spot = `${p} ${j} ${slot} ${placeStep(l.at[i])} ${placeStep(l.atY[i])}`;
      if (seen.has(spot)) continue;
      seen.add(spot);
      const rule = this.ruleFor(p, j);
      if (rule >= 0) this.addPlace(p, j, slot, l.at[i], l.atY[i], rule, -1, i);
    }
  }

  private addPlace(p: number, socket: number, slot: number, at: number, atY: number, rule: number, branch: number, row = -1): void {
    const { s, o, places } = this;
    const step = placeStep(at);
    // A socket has slots or a height, never both, so one word tells either.
    const word = slot + placeStep(atY);
    const k = places.push();
    places.piece[k] = p;
    places.socket[k] = socket;
    places.slot[k] = slot;
    places.at[k] = at;
    places.atY[k] = atY;
    places.rule[k] = rule;
    places.retreats[k] = 0;
    places.empty[k] = 0;
    places.branch[k] = branch < 0 ? k : branch;
    places.row[k] = branch < 0 ? row : places.row[branch];
    const name = o.table.socketHash[socket];
    const hi = placeHash(ID_HI, o.seed, s.idHi[p], s.idLo[p], name, word, step);
    const lo = placeHash(ID_LO, o.seed, s.idHi[p], s.idLo[p], name, word, step);
    places.hi[k] = hi;
    // 0,0 means "no parent", so no piece may have it.
    places.lo[k] = hi === 0 && lo === 0 ? 1 : lo;
    this.next.push(k);
  }

  /** Why a rail or a face has no room at a place, or undefined when it has. */
  private crowded(place: number): "spacing" | "capacity" | undefined {
    const { s, places } = this;
    const t = this.o.table;
    const j = places.socket[place];
    if (t.socketWide[j] === 0) return undefined;
    const held = s.byId.get(places.hi[place], places.lo[place]);
    if (held >= 0 && s.alive[held] === 1) return "spacing";
    return wideRoom(t, s, places.piece[place], j, places.at[place], places.atY[place]);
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
      const atY = places.atY[k];
      mulRows(this.frameR, w * 9, t.socketRows, j * 9, s.rows, p * 9);
      const x = t.socketAt[j * 3];
      const y = t.socketAt[j * 3 + 1];
      const z = t.socketAt[j * 3 + 2];
      for (let a = 0; a < 3; a++) {
        this.frameP[w * 3 + a] =
          s.P[p * 3 + a] + x * s.rows[p * 9 + a] + y * s.rows[p * 9 + 3 + a] + z * s.rows[p * 9 + 6 + a] + at * this.frameR[w * 9 + a] + atY * this.frameR[w * 9 + 3 + a];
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
      const sites = this.sites.fill(mine, wave, places, s, t, this.frameP, this.frameR);
      const geo = o.sockets === undefined ? sites : withSocketColumns(sites, o.sockets, mine.map((w) => places.row[wave[w]]));
      const read = (field: Field, where: string): ArrayLike<number> => {
        const col = resolveOn(geo, "point", field, o.seed, o.node, where);
        if (col.tupleSize !== 1) throw new Error(`${o.node}: ${where} resolved to ${col.tupleSize} numbers per socket; it must be one, which \`component\` picks out of several`);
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
        this.sampleRegion(w, wave[w], rule, c);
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
        for (let q = this.samples.first[i]; q < this.samples.first[i + 1]; q++) {
          const v = col === undefined ? plain! : col.data[q];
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
  private inRegion(w: number, k: number, rule: CompiledRule, c: number): number {
    if (c === this.first[w]) return this.regionFirst[w];
    if (!this.regionsKnown) {
      this.regionsKnown = true;
      this.samples.begin();
      const asked: number[] = [];
      for (let q = 0; q < rule.candType.length; q++) {
        if (q < rule.count && !(this.live[q] > 0)) continue;
        this.pose(w, rule, q);
        if (!this.stands(rule)) continue;
        this.sampleRegion(w, k, rule, q);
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

  /** The body candidate `c` of place `k` would be part of, into `body`, and that body's joint when it would begin one. The pose is in the scratch. */
  private ride(w: number, k: number, rule: CompiledRule, c: number): void {
    this.isSwept = false;
    this.begins = false;
    if (!this.stirs) return;
    const { s, places, cP, cR } = this;
    const { table: t, bodies } = this.o;
    const open = places.socket[k];
    const own = rule.candSocket[c];
    this.body = s.body[places.piece[k]];
    if (t.socketJoint[open] === FIXED && t.socketJoint[own] === FIXED) return;
    if (t.socketJoint[open] !== FIXED && t.socketJoint[own] !== FIXED) {
      throw new Error(
        `${this.o.node}: ${rule.where} joins socket "${t.socketId[own]}" of "${t.types[rule.candType[c]].id}" to socket "${t.socketId[open]}" of "${t.types[t.socketType[open]].id}", and both have a joint; ` +
          "one join moves one way, so drop one of the two, or put a piece between them",
      );
    }
    const j = t.socketJoint[open] !== FIXED ? open : own;
    const b = bodies.free();
    if (j === open) {
      for (let a = 0; a < 3; a++) bodies.P[b * 3 + a] = this.frameP[w * 3 + a];
      for (let a = 0; a < 9; a++) FRAME[a] = this.frameR[w * 9 + a];
    } else {
      for (let a = 0; a < 3; a++) bodies.P[b * 3 + a] = cP[a] + t.socketAt[j * 3] * cR[a] + t.socketAt[j * 3 + 1] * cR[3 + a] + t.socketAt[j * 3 + 2] * cR[6 + a];
      mulRows(FRAME, 0, t.socketRows, j * 9, cR, 0);
    }
    // Rounded to what the rig stores before it is swept, so a later pass sweeps the same room.
    storeRotation(FRAME, 0, bodies.quat, b * 4);
    for (let a = 0; a < 3; a++) bodies.axis[b * 3 + a] = t.jointAxis[j * 3 + a];
    for (let a = 0; a < 4; a++) bodies.limits[b * 4 + a] = t.jointLimits[j * 4 + a];
    bodies.type[b] = t.socketJoint[j];
    bodies.parent[b] = this.body;
    bodies.hi[b] = places.hi[k];
    bodies.lo[b] = places.lo[k];
    bodies.tag[b] = t.socketTag[j];
    bodies.settle(b);
    this.body = b;
    this.begins = true;
  }

  /** Whether the candidate takes up more room than it does at rest. */
  private moves(rule: CompiledRule): boolean {
    return this.stirs && this.body !== 0 && rule.sweeps;
  }

  /** The candidate's boxes, which are in the scratch, swept through the joints above it. */
  private sweep(type: number): Sweeps {
    const { swept, cand } = this;
    if (this.isSwept) return swept;
    this.isSwept = true;
    swept.clear();
    const t = this.o.table;
    const n = t.boxStart[type + 1] - t.boxStart[type];
    for (let b = 0; b < n; b++) swept.add(this.o.bodies, this.body, cand, b, cand.kind[b], 0);
    return swept;
  }

  /** Add the points the regions are read at for candidate `c`, whose pose is in the scratch: its box's, or for one that moves those of all the room it takes. */
  private sampleRegion(w: number, k: number, rule: CompiledRule, c: number): void {
    const { bounds } = this.o.table;
    const { samples, bound, cP, cR } = this;
    const b = rule.candType[c] * 6;
    samples.next();
    this.ride(w, k, rule, c);
    if (!this.moves(rule)) {
      samples.add(cP, cR, bounds, b);
      return;
    }
    for (let a = 0; a < 3; a++) {
      const mid = [0, 1, 2].map((q) => (bounds[b + q] + bounds[b + 3 + q]) / 2);
      bound.centre[a] = cP[a] + mid[0] * cR[a] + mid[1] * cR[3 + a] + mid[2] * cR[6 + a];
      bound.half[a] = (bounds[b + 3 + a] - bounds[b + a]) / 2;
    }
    bound.axes.set(cR);
    this.boundSweeps.clear();
    const [run] = this.runs;
    this.boundSweeps.seen(this.o.bodies, this.boundSweeps.add(this.o.bodies, this.body, bound, 0, SOLID, 0), 0, false, run);
    for (let i = run.from; i < run.to; i++) samples.addBox(this.boundSweeps.rows, i);
  }

  // ---- testing

  private fits(k: number, w: number, rule: CompiledRule, c: number): boolean {
    this.ride(w, k, rule, c);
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
        case OVERHANG:
          ok = this.withinSocket(k, rule, c, must.a);
          break;
        case MAX_RUN:
          ok = this.runTo(parent, places.socket[k], places.at[k], places.atY[k], must.tag) + (this.tagged(type, must.tag) ? 0 : t.socketReach[rule.candSocket[c]]) <= must.a + 1e-6;
          break;
        case INSIDE:
        case OUTSIDE:
          ok = this.inRegion(w, k, rule, c) !== m + 1;
          // Reading it may have tried other candidates in the scratch.
          if (this.stirs) this.ride(w, k, rule, c);
          break;
        case MIN_DISTANCE:
          ok = this.farFrom(must.tag, must.a);
          break;
        case PATH_RADIUS:
        case PATH_SECTION:
          if (!placed) placeBoxes(t, this.cand, 0, type, this.cP, 0, this.cR, 0);
          placed = true;
          ok = this.clearOfPaths(type, this.moves(rule), must.code === PATH_RADIUS, must.a, must.halfW, must.halfH);
          break;
      }
      if (!ok) {
        this.refused = R_MUST;
        this.refusedMust = m;
        return false;
      }
    }
    if (!placed) placeBoxes(t, this.cand, 0, type, this.cP, 0, this.cR, 0);
    if (o.sockets !== undefined) {
      // A place read from a point is where an f32 says, on this piece and on its neighbours: two made to touch may not overlap by that much.
      const j = places.socket[k] * 2;
      const off = LISTED_EPS * (t.socketSize[j] + t.socketSize[j + 1]);
      const { half } = this.cand;
      if (off > 0) for (let i = (t.boxStart[type + 1] - t.boxStart[type]) * 3 - 1; i >= 0; i--) half[i] = Math.max(0, half[i] - off);
    }
    if (o.volumes.block !== undefined && this.leavesBlock(type, false)) {
      this.refused = R_BLOCK;
      return false;
    }
    if (this.overlaps(k, w, rule, c)) {
      this.refused = R_OVERLAP;
      return false;
    }
    // Its whole sweep, whatever the rule says of that: only what is clear at rest is worth the working out.
    if (o.volumes.block !== undefined && this.stirs && this.body !== 0 && this.leavesBlock(type, true)) {
      this.refused = R_BLOCK;
      return false;
    }
    if (this.stirs && this.meetsMoving(k, w, rule, c)) {
      this.refused = R_SWEEP;
      return false;
    }
    return true;
  }

  /**
   * Whether the candidate, whose boxes are in the scratch, goes past the
   * border of the block: as it stands, or `swept`, anywhere its joints take
   * it, where it may not meet a neighbour's piece at a port either. No rule
   * can waive that: the block across the border could not know.
   */
  private leavesBlock(type: number, swept: boolean): boolean {
    const block = this.o.volumes.block!;
    const t = this.o.table;
    if (!swept) return pieceReachesOut(block, t, type, this.cand, this.cP, 0, this.cR, 0);
    const sweeps = this.sweep(type);
    const [run] = this.runs;
    for (let b = 0; b < sweeps.count; b++) {
      for (let a = 0; a < 3; a++) if (leaves(block, a, sweeps.span[b * 6 + a], sweeps.span[b * 6 + 3 + a])) return true;
      sweeps.seen(this.o.bodies, b, 0, false, run);
      if (this.standing.meetsBeyond(sweeps.rows, run, sweeps, b)) return true;
    }
    return false;
  }

  private reason(rule: CompiledRule): string {
    if (this.refused === R_LIMIT) return this.o.limits[this.refusedLimit].label;
    if (this.refused === R_MUST) return rule.must[this.refusedMust].label;
    if (this.refused === R_BLOCK) return "block";
    return this.refused === R_SWEEP ? "sweep" : "overlap";
  }

  private tagged(type: number, tag: number): boolean {
    const t = this.o.table;
    return t.typeTag[type * t.tags.length + tag] === 1;
  }

  /** Whether the candidate's box reaches no more than `past` metres beyond the ends of a rail, or the edges of a face. */
  private withinSocket(k: number, rule: CompiledRule, c: number, past: number): boolean {
    const { places } = this;
    const { socketSize: size } = this.o.table;
    const span = rule.candSpan;
    // A place read from a point is where an f32 says.
    const loose = this.o.sockets === undefined ? 0 : LISTED_EPS;
    for (let a = 0; a < 2; a++) {
      const reach = size[places.socket[k] * 2 + a];
      if (reach === 0) continue;
      const at = a === 0 ? places.at[k] : places.atY[k];
      const most = past + OVERHANG_EPS + loose * reach;
      if (at + span[c * 4 + a * 2] < -most || at + span[c * 4 + a * 2 + 1] > reach + most) return false;
    }
    return true;
  }

  /** Metres of structure from the nearest piece with `tag` above the join (or the root) to the join itself. */
  private runTo(parent: number, socket: number, at: number, atY: number, tag: number): number {
    const { s } = this;
    const here = s.along[parent] + across(this.o.table, s, parent, socket, at, atY);
    let p = parent;
    while (s.parent[p] >= 0 && !this.tagged(s.type[p], tag)) p = s.parent[p];
    return here - s.along[p];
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
      if (x * x + y * y + z * z < d2) hit = this.standing.lower(s, this.o.links, hit, p);
    }
    this.refusedHit = hit;
    return hit === NO_HIT;
  }

  private clearOfPaths(type: number, moves: boolean, round: boolean, radius: number, halfW: number, halfH: number): boolean {
    const { cand } = this;
    const t = this.o.table;
    const paths = this.o.paths!;
    const n = t.boxStart[type + 1] - t.boxStart[type];
    for (let b = 0; b < n; b++) {
      if (cand.kind[b] !== SOLID) continue;
      if (moves) {
        const [run] = this.runs;
        const swept = this.sweep(type);
        swept.seen(this.o.bodies, b, 0, false, run);
        for (let i = run.from; i < run.to; i++) {
          if (round ? paths.nearer(swept.rows, i, radius) : paths.insideSection(swept.rows, i, halfW, halfH)) return false;
        }
      } else if (round ? paths.nearer(cand, b, radius) : paths.insideSection(cand, b, halfW, halfH)) return false;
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
          // Room given to a body, which it and what it moves with may stand in.
          // One that names no body is kept clear by all.
          if (this.stirs && o.bodies.related(o.volumes.body[-1 - owner], this.body)) continue;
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
        hit = this.standing.lower(s, o.links, hit, owner);
      }
    }
    // A cable keeps clear of a clearance as a solid does.
    const { chains } = this.standing;
    if (chains.count > 0) {
      let link = -1;
      for (let b = 0; b < n; b++) {
        const l = chains.hitBox(o.links, cand, b);
        if (l < 0) continue;
        if (!explain) return true;
        if (link < 0 || o.links.before(l, link)) link = l;
      }
      if (link >= 0) hit = this.standing.lower(s, o.links, hit, this.standing.linkHit(link));
    }
    this.refusedHit = hit;
    return hit !== NO_HIT;
  }

  /** Whether the candidate meets something because one of the two moves. It meets nothing at rest: `overlaps` has said so. */
  private meetsMoving(k: number, w: number, rule: CompiledRule, c: number): boolean {
    const { s, o, mover, standing } = this;
    const t = o.table;
    const moves = this.moves(rule);
    if (!moves && !standing.stirs) return false;
    const type = rule.candType[c];
    const n = t.boxStart[type + 1] - t.boxStart[type];
    const explain = o.rejects !== undefined;
    const parent = this.o.table.socketContact[this.places.socket[k]] + t.socketContact[rule.candSocket[c]] > 0 && this.begins && moves ? this.places.piece[k] : NO_HIT;
    if (moves) this.sweep(type);
    mover.body = this.body;
    mover.share = rule.shareClearance;
    mover.except = parent;
    let hit = NO_HIT;
    for (let b = 0; b < n; b++) {
      mover.kind = this.cand.kind[b];
      mover.row = b;
      mover.entry = moves ? b : -1;
      const met = standing.movesInto(s, o.links, mover, explain);
      if (met !== NO_HIT && !explain) return true;
      hit = standing.lower(s, o.links, hit, met);
    }
    if (parent !== NO_HIT && this.meetsParent(k, w, rule, c, n)) {
      if (!explain) return true;
      hit = standing.lower(s, o.links, hit, parent);
    }
    this.refusedHit = hit;
    return hit !== NO_HIT;
  }

  /** The same against the piece whose joint the candidate moves on, both drawn back by the depths their sockets allow. */
  private meetsParent(k: number, w: number, rule: CompiledRule, c: number, n: number): boolean {
    const { s, o, cand, boxes, pair, drawn, drawnSweeps, runs } = this;
    const t = o.table;
    const { bodies } = o;
    const parent = this.places.piece[k];
    const first = s.firstBox[parent];
    const ball = bodies.limits[this.body * 4 + 3];
    const F = this.frameR;
    const f = w * 9 + 6;
    const [mine, theirs] = runs;
    for (let b = 0; b < n; b++) {
      pair.copy(cand, b, 0);
      if (!drawBack(pair, 0, -F[f], -F[f + 1], -F[f + 2], t.socketContact[rule.candSocket[c]])) continue;
      drawnSweeps.clear();
      drawnSweeps.seen(bodies, drawnSweeps.add(bodies, this.body, pair, 0, SOLID, 0), bodies.parent[this.body], true, mine);
      for (let q = first; q < first + t.boxStart[s.type[parent] + 1] - t.boxStart[s.type[parent]]; q++) {
        if (rule.shareClearance && cand.kind[b] === CLEARANCE && boxes.kind[q] === CLEARANCE) continue;
        pair.copy(boxes, q, 1);
        if (!drawBack(pair, 1, F[f], F[f + 1], F[f + 2], t.socketContact[this.places.socket[k]])) continue;
        drawn.count = 0;
        if (ball > 0) cutBall(pair, 1, bodies.P, this.body * 3, ball, drawn);
        else drawn.copy(pair, 1, drawn.push());
        theirs.from = 0;
        theirs.to = drawn.count;
        if (runsMeet(drawnSweeps.rows, mine, drawn, theirs) && drawnSweeps.closer(bodies, 0, true, drawn, theirs)) return true;
      }
    }
    return false;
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
    // Its row is the one after the last, so counting it in makes it a body.
    if (this.begins) this.o.bodies.count++;
    s.body[p] = this.stirs ? this.body : 0;
    s.sweeps[p] = rule.sweeps ? 1 : 0;
    s.parentSocket[p] = places.socket[k];
    s.ownSocket[p] = rule.candSocket[c];
    s.slot[p] = places.slot[k];
    s.at[p] = places.at[k];
    s.atY[p] = places.atY[k];
    s.depth[p] = s.depth[parent] + 1;
    s.along[p] = s.along[parent] + across(this.o.table, s, parent, places.socket[k], places.at[k], places.atY[k]);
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
    const { s, o } = this;
    const t = o.table;
    const type = s.type[p];
    s.alive[p] = 1;
    s.byId.set(p);
    this.standing.add(s, p);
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
      this.standing.remove(s, p);
      const body = s.body[p];
      if (body !== 0 && o.bodies.hi[body] === s.idHi[p] && o.bodies.lo[body] === s.idLo[p]) o.bodies.alive[body] = 0;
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
    out.at.push(places.at[k], places.atY[k]);
    out.rule.push(places.rule[k]);
    out.reason.push(reason);
    out.hit.push(hit);
    out.wave.push(wave);
  }
}

const PLACES: number[] = [];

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

/**
 * Pull in the face of box `i` that looks most nearly along (x, y, z) by
 * `depth`. False when nothing of the box is left.
 */
export function drawBack(boxes: Boxes, i: number, x: number, y: number, z: number, depth: number): boolean {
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

/** Why rail or face `j` of piece `p` has no room at a place for one more, or undefined when it has. */
export function wideRoom(t: KitTable, s: Pieces, p: number, j: number, at: number, atY: number): "spacing" | "capacity" | undefined {
  const spacing = t.socketSpacing[j];
  if (spacing === 0 && t.socketCapacity[j] === 0) return undefined;
  // Children already in the rig are where f32 columns say, so "that far apart" is but for their rounding.
  const gap = spacing - 1e-6 - 2.5e-7 * (at + atY);
  let n = 0;
  if (j === s.ownSocket[p] && s.parent[p] >= 0) {
    n++;
    ownPlace(t, s, p, OWN);
    if (Math.hypot(OWN[0] - at, OWN[1] - atY) < gap) return "spacing";
  }
  for (let c = s.firstChild[p]; c >= 0; c = s.nextSibling[c]) {
    if (s.parentSocket[c] !== j) continue;
    n++;
    const [dx, dy] = [s.at[c] - at, s.atY[c] - atY];
    if (Math.sqrt(dx * dx + dy * dy) < gap) return "spacing";
  }
  return t.socketCapacity[j] > 0 && n >= t.socketCapacity[j] ? "capacity" : undefined;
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

const FRAME = new Float64Array(9);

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

  geometry(): Geometry {
    const pts = this.geo.attrs.point;
    pts.resize(this.n);
    pts.require("P").writable().set(this.P.subarray(0, this.n * 3));
    return this.geo;
  }
}
