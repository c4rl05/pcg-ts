/**
 * WHAT IS STANDING: every box and every link of a rig, in a live index that
 * each decision reads and adds to. The solver grows pieces into it and
 * `rigLink` runs cables through it, so both are held to one set of boxes.
 *
 * Two questions are asked of it. Does a thing meet another AT REST, which its
 * callers put to `index` and `chains` themselves; and does it meet one
 * because either of them MOVES, which {@link Standing.movesInto} answers for
 * everything that can move.
 */
import { OVERLAP, boxesMeet } from "../nodes/boxTable.js";
import type { Box3 } from "./block.js";
import { Bodies } from "./bodies.js";
import { BoxIndex } from "./boxIndex.js";
import { Boxes, extent, placeBoxes } from "./boxes.js";
import { BLOCK, CLEARANCE, type KitTable, SOLID, SWEEP } from "./kitTable.js";
import { BRACE, CABLE, CLOSURE, type Chain, LinkChains, type Links, cableSweep, chordNear, nearerOf } from "./links.js";
import { rodBox, segmentBoxDistance2 } from "./paths.js";
import { NO_HIT, type Pieces, lowerHit } from "./pieces.js";
import { Moving, type Run, type Sweeps, cutBall, runsMeet } from "./sweep.js";

/** What the `volumes` pin holds: reserved and swept boxes, and the block all of the rig keeps inside, when it has one. */
export interface Volumes {
  readonly count: number;
  readonly centre: Float64Array;
  readonly axes: Float64Array;
  readonly half: Float64Array;
  readonly aligned: Uint8Array;
  /** RESERVED, SWEEP or BLOCK. */
  readonly kind: Uint8Array;
  /** The body each belongs to; 0 for none, or for one that is not in the rig. */
  readonly body: Int32Array;
  /** 1 where this pass claimed the volume's tag, so it may build inside. */
  readonly claimed: Uint8Array;
  readonly block: Box3 | undefined;
}

/** A thing that is asked about, not standing yet: one box of a piece, a brace, or a cable with all its positions. */
export interface Mover {
  /** The body it is part of, or would be. */
  body: number;
  kind: number;
  /** Where it is at rest: a box of `rest`. Not read for a cable. */
  rest: Boxes;
  row: number;
  /** Its entry in `sweeps`, or -1 for a thing that stands still, or is taken to. */
  entry: number;
  sweeps: Sweeps;
  /** Whether its clearance may share the room of others. */
  share: boolean;
  /** Pieces it is not tested against, or -1. */
  except: number;
  exceptB: number;
}

/**
 * The widest the smallest cells of the index may be, in metres. A kit's middle
 * box says how big its pieces are and not how many of each get placed: one wall
 * in a kit of two must not put every tile on it in one cell.
 */
const WIDEST_LEAST = 1;

/** The boxes and links of a rig, indexed. */
export class Standing {
  readonly boxes = new Boxes(1024);
  /** Filled together with `boxes`, so one id serves both. */
  readonly index: BoxIndex;
  /** What the pieces across the borders of the block put in it. Also in `boxes`; here to be asked of what moves, whatever its rule says of sweeping. */
  private readonly beyond = new Boxes(8);
  readonly chains = new LinkChains();
  /** What moves, by the room it takes. */
  readonly moving = new Moving();
  private readonly hits: number[] = [];
  private readonly cutA = new Boxes(8);
  private readonly cutB = new Boxes(8);
  private readonly a: Run = { from: 0, to: 0 };
  private readonly b: Run = { from: 0, to: 0 };
  private readonly one: Run = { from: 0, to: 0 };

  /** Starts with the volumes; pieces join one at a time, links once every piece they hang from has. */
  constructor(
    readonly table: KitTable,
    readonly volumes: Volumes,
    readonly bodies: Bodies = new Bodies(),
  ) {
    this.index = new BoxIndex(Math.min(table.midBox, WIDEST_LEAST));
    const { boxes } = this;
    const v = volumes;
    for (let i = 0; i < v.count; i++) {
      if (v.block !== undefined && v.kind[i] === SWEEP && v.body[i] === 0) {
        const at = this.beyond.push();
        this.beyond.centre.set(v.centre.subarray(i * 3, i * 3 + 3), at * 3);
        this.beyond.half.set(v.half.subarray(i * 3, i * 3 + 3), at * 3);
        this.beyond.axes.set(v.axes.subarray(i * 9, i * 9 + 9), at * 9);
        this.beyond.aligned[at] = v.aligned[i];
      }
      // Nothing is kept out of the block; it is what everything is kept in.
      if (v.kind[i] === BLOCK) continue;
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

  /** Put piece `p`, whose type, pose and body are known, in place. `swept`: its boxes as they move, an entry a box, when they are known. */
  add(s: Pieces, p: number, swept?: Sweeps): void {
    const { table: t, boxes, moving } = this;
    const type = s.type[p];
    const n = t.boxStart[type + 1] - t.boxStart[type];
    s.firstBox[p] = boxes.count;
    for (let b = 0; b < n; b++) boxes.push();
    placeBoxes(t, boxes, s.firstBox[p], type, s.P, p * 3, s.rows, p * 9);
    for (let b = 0; b < n; b++) {
      boxes.owner[s.firstBox[p] + b] = p;
      this.indexBox(s.firstBox[p] + b);
    }
    if (s.body[p] === 0 || s.sweeps[p] === 0) return;
    s.firstSweep[p] = moving.sweeps.count;
    for (let b = 0; b < n; b++) {
      const at = s.firstBox[p] + b;
      moving.settle(swept === undefined ? moving.sweeps.add(this.bodies, s.body[p], boxes, at, boxes.kind[at], p) : moving.sweeps.take(swept, b, p));
    }
  }

  remove(s: Pieces, p: number): void {
    const t = this.table;
    const n = t.boxStart[s.type[p] + 1] - t.boxStart[s.type[p]];
    for (let b = 0; b < n; b++) this.index.remove(s.firstBox[p] + b);
    if (s.body[p] === 0 || s.sweeps[p] === 0) return;
    for (let b = 0; b < n; b++) this.moving.index.remove(s.firstSweep[p] + b);
  }

  addLinks(s: Pieces, links: Links): void {
    for (let l = 0; l < links.count; l++) this.addLink(s, links, l);
  }

  addLink(s: Pieces, links: Links, l: number): void {
    if (links.kind[l] === CLOSURE) return;
    this.chains.add(s, links, l);
    const { moving } = this;
    const [a, b] = [s.body[links.a[l]], s.body[links.b[l]]];
    const owner = this.linkHit(l);
    if (links.kind[l] === CABLE && links.sweep[l] === 1 && (a !== 0 || b !== 0)) moving.settle(moving.sweeps.addLoose(a, b, cableSweep(this.bodies, s, links, l), SOLID, owner));
    if (links.kind[l] !== BRACE || a === 0 || a !== b) return;
    this.cutA.count = 1;
    rodBox(this.chains.last.points, 0, this.chains.last.radius, this.cutA, 0);
    moving.settle(moving.sweeps.add(this.bodies, a, this.cutA, 0, SOLID, owner));
  }

  /** How a hit on link `l` is written: on past the pieces and the volumes. */
  linkHit(l: number): number {
    return -1 - this.volumes.count - l;
  }

  /** The hit to report of two, whatever order they were found in. */
  lower(s: Pieces, links: Links, a: number, b: number): number {
    const first = -1 - this.volumes.count;
    if (a !== NO_HIT && b !== NO_HIT && a <= first && b <= first) return links.before(first - a, first - b) ? a : b;
    return lowerHit(s, a, b);
  }

  /** Whether anything can move at all. */
  get stirs(): boolean {
    return this.moving.sweeps.count > 0;
  }

  /**
   * What `x` meets that it would not at rest: the room one of the two takes
   * as the joints between them move. NO_HIT when nothing; the least hit when
   * `all`, else the first found.
   */
  movesInto(s: Pieces, links: Links, x: Mover, all: boolean): number {
    const { boxes, moving, bodies, volumes, hits, a, b } = this;
    const { sweeps } = x;
    const moves = x.entry >= 0;
    if (!moves && !this.stirs) return NO_HIT;
    const loose = moves && sweeps.loose[x.entry] === 1;
    const [bodyA, bodyB] = loose ? [sweeps.body[x.entry], sweeps.bodyB[x.entry]] : [x.body, x.body];
    let hit = NO_HIT;
    this.around(x);
    if (moves) {
      // What stands still, as x sees it.
      this.index.query(LO[0], LO[1], LO[2], HI[0], HI[1], HI[2], hits);
      for (const q of hits) {
        const owner = boxes.owner[q];
        if (owner < 0) {
          const v = -1 - owner;
          if (volumes.kind[v] !== SWEEP || bodies.related(bodyA, volumes.body[v]) || bodies.related(bodyB, volumes.body[v])) continue;
          sweeps.seen(bodies, x.entry, 0, false, a);
          if (!meetsRow(sweeps.rows, a, boxes, q)) continue;
        } else {
          if (owner === x.except || owner === x.exceptB) continue;
          if (x.share && x.kind === CLEARANCE && boxes.kind[q] === CLEARANCE) continue;
          const body = s.body[owner];
          if (loose && (bodies.related(bodyA, body) || bodies.related(bodyB, body))) continue;
          const by = loose ? 0 : bodies.meet(x.body, body);
          // What moves itself is asked of `moving`, below.
          if ((!loose && by === x.body) || (by !== body && s.sweeps[owner] === 1)) continue;
          const joint = loose || by !== body ? -1 : bodies.under(by, x.body);
          sweeps.seen(bodies, x.entry, by, joint === x.body, a);
          // Its own joint is all there is between them.
          if (!this.meetsCut(sweeps, x.entry, a, !loose && bodies.parent[x.body] === by, boxes, q, joint)) continue;
        }
        if (!all) return owner;
        hit = this.lower(s, links, hit, owner);
      }
      const l = this.chains.hitMoving(s, links, bodies, x, LO, HI, all);
      if (l >= 0) {
        if (!all) return this.linkHit(l);
        hit = this.lower(s, links, hit, this.linkHit(l));
      }
    }
    if (!this.stirs) return hit;
    const { sweeps: other } = moving;
    moving.index.query(LO[0], LO[1], LO[2], HI[0], HI[1], HI[2], hits);
    for (const y of hits) {
      const owner = other.owner[y];
      if (owner === x.except || owner === x.exceptB) continue;
      if (x.share && x.kind === CLEARANCE && other.kind[y] === CLEARANCE) continue;
      const body = other.body[y];
      let by = 0;
      if (loose || other.loose[y] === 1) {
        // A cable's room is where it may be, seen from the world: it says nothing to what its ends move with.
        if (bodies.tied(bodyA, bodyB, body, other.bodyB[y])) continue;
      } else {
        by = bodies.meet(x.body, body);
        if (by === body) continue;
      }
      let meet: boolean;
      if (moves && (loose || by !== x.body)) {
        other.seen(bodies, y, by, false, b);
        sweeps.seen(bodies, x.entry, by, false, a);
        meet = runsMeet(sweeps.rows, a, other.rows, b);
        if (meet && !loose && bodies.parent[x.body] === by && bodies.parent[body] === by) meet = sweeps.closerPair(bodies, x.entry, other, y);
      } else {
        // x stands still for the one that moves, and may be what carries its joint.
        const joint = by === x.body && other.loose[y] === 0 ? bodies.under(by, body) : -1;
        other.seen(bodies, y, by, joint === body, b);
        meet = this.meetsCut(other, y, b, bodies.parent[body] === by, x.rest, x.row, joint);
      }
      if (!meet) continue;
      if (!all) return owner;
      hit = this.lower(s, links, hit, owner);
    }
    return hit;
  }

  /**
   * Whether any of some room a moving thing passes through is a neighbour's.
   * `e`, when not negative, is the entry of `sweeps` the room is of.
   */
  meetsBeyond(rows: Boxes, run: Run, sweeps?: Sweeps, e = -1): boolean {
    const { beyond, one, bodies } = this;
    for (let q = 0; q < beyond.count; q++) {
      if (!meetsRow(rows, run, beyond, q)) continue;
      one.from = q;
      one.to = q + 1;
      if (sweeps === undefined || bodies.parent[sweeps.body[e]] !== 0 || sweeps.closer(bodies, e, false, beyond, one)) return true;
    }
    return false;
  }

  /** The extent of all `x` takes up, into LO and HI. */
  private around(x: Mover): void {
    for (let k = 0; k < 3; k++) {
      if (x.entry >= 0) {
        LO[k] = x.sweeps.span[x.entry * 6 + k];
        HI[k] = x.sweeps.span[x.entry * 6 + 3 + k];
      } else {
        const h = extent(x.rest.axes, x.rest.half, x.row, k);
        LO[k] = x.rest.centre[x.row * 3 + k] - h;
        HI[k] = x.rest.centre[x.row * 3 + k] + h;
      }
    }
  }

  /**
   * Whether a run of entry `e` meets box `q`, less what lies within the
   * keepOut of the joint that carries the run, when there is one. `alone`:
   * the entry's own joint is all that moves the two, so it can be looked at closely.
   */
  private meetsCut(sweeps: Sweeps, e: number, run: Run, alone: boolean, still: Boxes, q: number, joint: number): boolean {
    const { bodies, cutB, one } = this;
    const { rows } = sweeps;
    if (!meetsRow(rows, run, still, q)) return false;
    const radius = joint < 0 ? 0 : bodies.limits[joint * 4 + 3];
    const near = joint === sweeps.body[e];
    if (!(radius > 0)) {
      one.from = q;
      one.to = q + 1;
      return !alone || sweeps.closer(bodies, e, near, still, one);
    }
    cutB.count = 0;
    cutBall(still, q, bodies.P, joint * 3, radius, cutB);
    // Those that do not meet the roomy boxes cannot meet the close ones.
    let n = 0;
    for (let c = 0; c < cutB.count; c++) if (meetsRow(rows, run, cutB, c)) cutB.copy(cutB, c, n++);
    one.from = 0;
    one.to = n;
    return n > 0 && (!alone || sweeps.closer(bodies, e, near, cutB, one));
  }

  /** The moving thing of least hit that the chain of link `l`, at rest, meets as it moves, or NO_HIT. */
  movesIntoChain(s: Pieces, links: Links, chain: Chain, l: number, all: boolean): number {
    if (!this.stirs) return NO_HIT;
    const { bodies, moving, hits, b } = this;
    const { sweeps } = moving;
    const [bodyA, bodyB] = [s.body[links.a[l]], s.body[links.b[l]]];
    const r = chain.radius + chain.stray;
    const { points } = chain;
    const ends = points.subarray(3);
    chain.reach(chain.n);
    let hit = NO_HIT;
    for (let i = 0; i < chain.n; i++) {
      const o = i * 3;
      chordNear(moving.index, points, o, r, hits);
      for (const y of hits) {
        const body = sweeps.body[y];
        let by = 0;
        if (sweeps.loose[y] === 1) {
          if (bodies.tied(bodyA, bodyB, body, sweeps.bodyB[y])) continue;
        } else {
          by = nearerOf(bodies, body, bodyA, bodyB);
          if (by === body) continue;
        }
        sweeps.seen(bodies, y, by, false, b);
        let meet = false;
        for (let q = b.from; q < b.to && !meet; q++) meet = segmentBoxDistance2(points, ends, o, sweeps.rows, q) < r * r;
        if (!meet) continue;
        if (!all) return sweeps.owner[y];
        hit = this.lower(s, links, hit, sweeps.owner[y]);
      }
    }
    return hit;
  }

  private indexBox(b: number): void {
    const { centre, half, axes } = this.boxes;
    const ex = extent(axes, half, b, 0);
    const ey = extent(axes, half, b, 1);
    const ez = extent(axes, half, b, 2);
    const id = this.index.add(centre[b * 3] - ex, centre[b * 3 + 1] - ey, centre[b * 3 + 2] - ez, centre[b * 3] + ex, centre[b * 3 + 1] + ey, centre[b * 3 + 2] + ez);
    if (id !== b) throw new Error(`rig: index box ${id} is box ${b}`);
  }
}

const LO = new Float64Array(3);
const HI = new Float64Array(3);

function meetsRow(rows: Boxes, run: Run, other: Boxes, q: number): boolean {
  for (let i = run.from; i < run.to; i++) if (boxesMeet(OVERLAP, rows, rows.half, i, other, q)) return true;
  return false;
}
