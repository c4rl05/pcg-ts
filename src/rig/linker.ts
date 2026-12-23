/**
 * THE LINKER: runs cables, braces and closures between pieces that stand.
 *
 * Rules are taken in turn. For each, the places its links may be tied at are
 * listed, and each place in the order of its id (a hash of where it is) tries
 * the places in reach of it, nearest first unless told otherwise, until a
 * link fits. A link that is made joins the index, so the next one keeps clear
 * of it. No order of input points or primitives changes the answer.
 */
import { Geometry } from "../data/index.js";
import { type Field, isField } from "../fields/index.js";
import { resolveOn } from "../nodes/util.js";
import { hashFloat, hashString } from "../random/hash.js";
import { type Box3, leaves, reachesOut } from "./block.js";
import { BoxIndex } from "./boxIndex.js";
import { Boxes, boxSamples } from "./boxes.js";
import { type ReadRig, straightStretches } from "./columns.js";
import { CLEARANCE, RESERVED, SOLID, SWEEP } from "./kitTable.js";
import { type CompiledLinkRule, FARTHEST, RANDOM } from "./linkRules.js";
import { FARTHEST as WORLD } from "./kit.js";
import { BRACE, CABLE, CLOSURE, Chain, Spans, cableSweep } from "./links.js";
import { type AvoidPaths, rodBox, segmentBoxDistance2 } from "./paths.js";
import { NO_HIT } from "./pieces.js";
import { mulRows } from "./pose.js";
import { type CompiledSelector, INSIDE, OUTSIDE, type CompiledPlaces, PATH_RADIUS } from "./rules.js";
import { ID_HI, ID_LO, PURPOSE_CHANCE, Places, SiteGeometry, hash4, joinedBy, placeHash, placeStep, slotTaken, stretchPlaces } from "./solver.js";
import { type Mover, Standing, type Volumes } from "./standing.js";
import { type Run, Sweeps } from "./sweep.js";

const PURPOSE_SLACK = hashString("rig/slack");
const PURPOSE_PAIR = hashString("rig/pair");

/** How much nearer than its radius a link may come to the pieces it is tied to: what f32 anchors can hide. */
const TIED = 1e-4;
/** A chord that comes near a piece the link is tied to is cut into this many, for it may touch that piece but not enter it. */
const FINE = 8;
/** A region is read every this many metres along a link, at least 8 times and at most 1,024. */
const REGION_STEP = 0.25;
/** Cosine of the 1 degree two sockets of a closure may be out of line by. */
const IN_LINE = 0.99984;
const EPS = 1e-6;

/** Pairs refused, one entry each, for the `rejects` output. */
export interface LinkRejects {
  readonly P: number[];
  readonly from: number[];
  /** -1 when there was no pair to try. */
  readonly to: number[];
  readonly fromSocket: number[];
  readonly toSocket: number[];
  readonly distance: number[];
  readonly rule: number[];
  readonly reason: string[];
  readonly hit: number[];
  dropped: number;
}

const MOST_REJECTS = 1 << 20;

export interface LinkOptions {
  readonly node: string;
  readonly seed: number;
  readonly rig: ReadRig;
  readonly rules: readonly CompiledLinkRule[];
  readonly volumes: Volumes;
  readonly paths: AvoidPaths | undefined;
  readonly rejects: LinkRejects | undefined;
  readonly checkCancelled: () => void;
}

/** Add the rules' links to `rig.links`. Returns how many places a link could start from were left without one. */
export function runLinks(o: LinkOptions): number {
  return new Linker(o).run();
}

class Linker {
  private readonly standing: Standing;
  private readonly places = new Places();
  /** By place: where a link is tied, in the world and on the piece, and the way out of the socket. */
  private readonly tie: number[] = [];
  private readonly anchor: number[] = [];
  private readonly out: number[] = [];
  /** By place: the number of the spot it is at, which rules that list the same spot share. */
  private readonly spot: number[] = [];
  private readonly spots = new Map<string, number>();
  /** 1 for a spot that holds a link. */
  private readonly used: number[] = [];
  /** The places in reach of the one being tried, and what they are tried by, least first. */
  private readonly near: number[] = [];
  private readonly key: number[] = [];
  private readonly chain = new Chain();
  private readonly sub = new Float64Array((FINE + 1) * 3);
  private readonly hits: number[] = [];
  private readonly sites = new SiteGeometry();
  private readonly along = new Geometry();
  private readonly together: (a: number, b: number) => boolean;
  /** The link being tried as it moves, and where in `swept` the room it takes in the world is; none for one that is held to its rest. */
  private readonly swept = new Sweeps();
  private readonly spans = new Spans();
  private readonly rod = new Boxes(1);
  private readonly room: Run = { from: 0, to: 0 };
  private readonly mover: Mover;
  private reason = "";
  private hit = NO_HIT;

  constructor(private readonly o: LinkOptions) {
    const { rig, volumes } = o;
    const s = rig.pieces;
    this.standing = new Standing(rig.table, volumes, rig.bodies);
    for (let p = 0; p < s.count; p++) this.standing.add(s, p);
    this.standing.addLinks(s, rig.links);
    this.together = straightStretches(s, rig.table);
    this.along.attrs.point.add("P", "f32", 3);
    this.mover = { body: 0, kind: SOLID, rest: this.rod, row: 0, entry: -1, sweeps: this.swept, share: false, except: NO_HIT, exceptB: NO_HIT };
  }

  run(): number {
    let open = 0;
    this.o.rules.forEach((rule, r) => (open += this.rule(rule, r)));
    return open;
  }

  private rule(rule: CompiledLinkRule, r: number): number {
    const { rig, rejects } = this.o;
    const s = rig.pieces;
    const { places, tie } = this;
    const from = this.gather(rule, rule.from, rule.at);
    const to = rule.to === undefined ? from : this.gather(rule, rule.to, rule.toAt);
    const chance = this.read(rule.chance, from, `${rule.where}.chance`);
    const slack = this.read(rule.slack, from, `${rule.where}.slack`);
    const { near, key, used, spot } = this;
    const piece = places.piece;
    // Points, asked for by the ball: cells of half its radius, so a question reads some 125 of them.
    const spread = new BoxIndex(rule.most / 2);
    for (const k of to) spread.add(tie[k * 3], tie[k * 3 + 1], tie[k * 3 + 2], tie[k * 3], tie[k * 3 + 1], tie[k * 3 + 2]);
    const made = new Int32Array(s.count);
    const starts: number[] = [];
    let links = 0;
    const least2 = rule.least * rule.least * (1 - EPS);
    const most2 = rule.most * rule.most * (1 + EPS);
    // Past what rounding can take off a query's own sums.
    const reach = rule.most * (1 + EPS) + EPS;
    from.forEach((k, i) => {
      if ((i & 63) === 0) this.o.checkCancelled();
      if (chance[i] < 1 && !(hashFloat(hash4(PURPOSE_CHANCE, places.hi[k], places.lo[k], r)) < chance[i])) return;
      starts.push(k);
      if (used[spot[k]] === 1) return;
      const p = piece[k];
      if (made[p] >= rule.perPiece) return;
      if (links >= rule.max) {
        if (rejects !== undefined) this.reject(r, k, -1, "max", NO_HIT);
        return;
      }
      const [x, y, z] = [tie[k * 3], tie[k * 3 + 1], tie[k * 3 + 2]];
      spread.query(x - reach, y - reach, z - reach, x + reach, y + reach, z + reach, this.hits);
      near.length = 0;
      key.length = 0;
      for (const h of this.hits) {
        const q = to[h];
        const other = piece[q];
        if (other === p || made[other] >= rule.perPiece || used[spot[q]] === 1) continue;
        const dx = tie[q * 3] - x;
        const dy = tie[q * 3 + 1] - y;
        const dz = tie[q * 3 + 2] - z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < least2 || d2 > most2) continue;
        if (!rule.sameRun && this.together(p, other)) continue;
        const oneBody = s.body[p] === s.body[other];
        // Only a cable may tie two bodies together.
        if (oneBody ? !rule.sameBody : rule.kind !== CABLE) continue;
        if (!this.aligned(rule, k, q, dx, dy, dz, Math.sqrt(d2))) continue;
        near.push(q);
        key.push(rule.pick === RANDOM ? hash4(PURPOSE_PAIR, places.hi[k], places.hi[q], places.lo[q]) : rule.pick === FARTHEST ? -d2 : d2);
      }
      if (near.length === 0) {
        if (rejects !== undefined) this.reject(r, k, -1, "no pair", NO_HIT);
        return;
      }
      for (let t = 0; near.length > 0; t++) {
        if (t >= rule.tries) {
          if (rejects !== undefined) this.reject(r, k, -1, "tries", NO_HIT);
          return;
        }
        const q = this.takeNext();
        if (this.tryLink(rule, k, q, slack[i])) {
          used[spot[k]] = 1;
          used[spot[q]] = 1;
          made[p]++;
          made[piece[q]]++;
          links++;
          return;
        }
        if (rejects !== undefined) this.reject(r, k, q, this.reason, this.hit);
      }
    });
    let open = 0;
    for (const k of starts) if (used[spot[k]] !== 1) open++;
    return open;
  }

  /**
   * Take the next place to try out of `near`: the least key, then the least
   * id. Picked out as they are needed, because most places stop well before
   * the last of what may be hundreds.
   */
  private takeNext(): number {
    const { near, key } = this;
    const { hi, lo } = this.places;
    let best = 0;
    for (let i = 1; i < near.length; i++) {
      if (key[i] > key[best]) continue;
      const [a, b] = [near[i], near[best]];
      if (key[i] < key[best] || hi[a] < hi[b] || (hi[a] === hi[b] && lo[a] < lo[b])) best = i;
    }
    const q = near[best];
    const last = near.length - 1;
    near[best] = near[last];
    key[best] = key[last];
    near.length = last;
    key.length = last;
    return q;
  }

  /** The id of a link, the same whichever end it was started from. */
  private linkId(a: number, b: number): { hi: number; lo: number } {
    const { hi, lo } = this.places;
    const [x, y] = hi[a] < hi[b] || (hi[a] === hi[b] && lo[a] < lo[b]) ? [a, b] : [b, a];
    const one = placeHash(ID_HI, this.o.seed, hi[x], lo[x], hi[y], lo[y], 0);
    const two = placeHash(ID_LO, this.o.seed, hi[x], lo[x], hi[y], lo[y], 0);
    return { hi: one, lo: one === 0 && two === 0 ? 1 : two };
  }

  /** Every place a selector picks, in the order of their ids. */
  private gather(rule: CompiledLinkRule, pick: CompiledSelector, at: CompiledPlaces): number[] {
    const { rig, seed } = this.o;
    const { places } = this;
    const { pieces: s, table: t, links } = rig;
    const found: number[] = [];
    const stops: number[] = [];
    for (let p = 0; p < s.count; p++) {
      if (pick.passes !== undefined && !pick.passes.includes(rig.pass(p))) continue;
      const type = s.type[p];
      for (let j = t.socketStart[type]; j < t.socketStart[type + 1]; j++) {
        if (pick.match[j] === 0 || joinedBy(t, s, p, j) || links.closes(p, j)) continue;
        if (t.socketWide[j] === 1) {
          // A closure joins sockets that meet, and a rail or a face has no one place to meet at.
          if (rule.kind === CLOSURE) continue;
          stretchPlaces(stops, at, t.socketSize, j * 2, seed, s.idHi[p], s.idLo[p], t.socketHash[j]);
          for (let i = 0; i < stops.length; i += 2) found.push(this.place(rule, p, j, 0, stops[i], stops[i + 1]));
          continue;
        }
        for (let slot = 0; slot < t.socketCapacity[j]; slot++) {
          if (slotTaken(s, p, j, slot)) continue;
          found.push(this.place(rule, p, j, slot, 0, 0));
          // A closure takes the whole socket, however many it holds.
          if (rule.kind === CLOSURE) break;
        }
      }
    }
    found.sort((a, b) => places.hi[a] - places.hi[b] || places.lo[a] - places.lo[b]);
    // A list of stops may name one twice.
    return found.filter((k, i) => i === 0 || this.spot[k] !== this.spot[found[i - 1]]);
  }

  private place(rule: CompiledLinkRule, p: number, j: number, slot: number, at: number, atY: number): number {
    const { places, tie, anchor, out } = this;
    const { pieces: s, table: t } = this.o.rig;
    const step = placeStep(at);
    const word = slot + placeStep(atY);
    const k = places.push();
    places.piece[k] = p;
    places.socket[k] = j;
    places.slot[k] = slot;
    places.at[k] = at;
    places.atY[k] = atY;
    places.hi[k] = placeHash(ID_HI, this.o.seed, s.idHi[p], s.idLo[p], t.socketHash[j], word, step);
    places.lo[k] = placeHash(ID_LO, this.o.seed, s.idHi[p], s.idLo[p], t.socketHash[j], word, step);
    const name = `${places.hi[k]},${places.lo[k]}`;
    let spot = this.spots.get(name);
    if (spot === undefined) this.spots.set(name, (spot = this.spots.size));
    this.spot[k] = spot;
    const S = t.socketRows;
    // Its middle a radius off the surface, so it lies against the piece and not in it.
    for (let a = 0; a < 3; a++) {
      anchor[k * 3 + a] = Math.fround(t.socketAt[j * 3 + a] + at * S[j * 9 + a] + atY * S[j * 9 + 3 + a] + rule.radius * S[j * 9 + 6 + a]);
    }
    for (let a = 0; a < 3; a++) {
      tie[k * 3 + a] =
        s.P[p * 3 + a] + anchor[k * 3] * s.rows[p * 9 + a] + anchor[k * 3 + 1] * s.rows[p * 9 + 3 + a] + anchor[k * 3 + 2] * s.rows[p * 9 + 6 + a];
      out[k * 3 + a] = S[j * 9 + 6] * s.rows[p * 9 + a] + S[j * 9 + 7] * s.rows[p * 9 + 3 + a] + S[j * 9 + 8] * s.rows[p * 9 + 6 + a];
    }
    return k;
  }

  /** A number or a field of the first end, over every place a link may start from. */
  private read(v: number | Field, from: readonly number[], where: string): ArrayLike<number> {
    const n = from.length;
    if (typeof v === "number") return new Float64Array(n).fill(v);
    if (n === 0) return [];
    const { rig, seed, node } = this.o;
    const { pieces: s, table: t } = rig;
    const { places, tie } = this;
    const P = new Float64Array(n * 3);
    const R = new Float64Array(n * 9);
    from.forEach((k, w) => {
      for (let a = 0; a < 3; a++) P[w * 3 + a] = tie[k * 3 + a];
      mulRows(R, w * 9, t.socketRows, places.socket[k] * 9, s.rows, places.piece[k] * 9);
    });
    const all = from.map((_, w) => w);
    const geo = this.sites.fill(all, from, places, s, t, P, R);
    const col = resolveOn(geo, "point", v, seed, node, where);
    if (col.tupleSize !== 1) throw new Error(`${node}: ${where} resolved to ${col.tupleSize} numbers per socket; it must be one, which \`component\` picks out of several`);
    return Float64Array.from({ length: n }, (_, w) => Math.max(0, col.data[w]));
  }

  /** Whether the way from one place to another, `len` long, suits the rule. */
  private aligned(rule: CompiledLinkRule, a: number, b: number, dx: number, dy: number, dz: number, len: number): boolean {
    const { out } = this;
    if (rule.kind === CLOSURE) {
      return out[a * 3] * out[b * 3] + out[a * 3 + 1] * out[b * 3 + 1] + out[a * 3 + 2] * out[b * 3 + 2] <= -IN_LINE;
    }
    if (!(len > 0)) return false;
    const up = Math.abs(dy) / len;
    if (up < rule.slopeLeast - EPS || up > rule.slopeMost + EPS) return false;
    if (rule.facing < -1) return true;
    const leaves = (dx * out[a * 3] + dy * out[a * 3 + 1] + dz * out[a * 3 + 2]) / len;
    const arrives = -(dx * out[b * 3] + dy * out[b * 3 + 1] + dz * out[b * 3 + 2]) / len;
    return leaves >= rule.facing - EPS && arrives >= rule.facing - EPS;
  }

  /** Make the link from place `k` to place `q` if nothing is in its way. `least` is its slack, or the least it may be drawn. */
  private tryLink(rule: CompiledLinkRule, k: number, q: number, least: number): boolean {
    const { places, anchor, tie, chain, standing } = this;
    const { links, pieces: s } = this.o.rig;
    const l = links.push();
    links.a[l] = places.piece[k];
    links.b[l] = places.piece[q];
    let d2 = 0;
    for (let a = 0; a < 3; a++) {
      links.anchor[l * 6 + a] = anchor[k * 3 + a];
      links.anchor[l * 6 + 3 + a] = anchor[q * 3 + a];
      const d = tie[q * 3 + a] - tie[k * 3 + a];
      d2 += d * d;
    }
    const { hi, lo } = this.linkId(k, q);
    const slack = isField(rule.slack) ? least : least + (rule.slackMost - least) * hashFloat(hash4(PURPOSE_SLACK, hi, lo, 0));
    links.rest[l] = Math.sqrt(d2) * (1 + slack);
    if (!(links.rest[l] <= WORLD)) {
      throw new Error(`${this.o.node}: ${rule.where}.slack of ${slack} makes a cable ${links.rest[l]} m long, across ${Math.sqrt(d2)} m; the most is ${WORLD}`);
    }
    links.radius[l] = rule.radius;
    links.idHi[l] = hi;
    links.idLo[l] = lo;
    links.kind[l] = rule.kind;
    links.sweep[l] = rule.sweep ? 1 : 0;
    if (rule.kind !== CLOSURE) {
      // From the f32 columns just written, so every later pass meets this curve.
      chain.begin(s, links, l);
      if (!this.clear(rule, l)) {
        links.pop();
        return false;
      }
      standing.addLink(s, links, l);
    } else {
      links.close(links.a[l], places.socket[k]);
      links.close(links.b[l], places.socket[q]);
    }
    links.type.push(rule.type);
    return true;
  }

  private clear(rule: CompiledLinkRule, l: number): boolean {
    const { chain, standing } = this;
    const { paths } = this.o;
    const { links, pieces: s, bodies } = this.o.rig;
    this.hit = NO_HIT;
    this.reason = "overlap";
    if (this.meetsBoxes(l)) return false;
    const link = standing.chains.hitChain(this.o.rig.links, chain);
    if (link >= 0) {
      this.hit = standing.linkHit(link);
      return false;
    }
    this.reason = "block";
    if (standing.volumes.block !== undefined && this.leavesBlock(standing.volumes.block, l)) return false;
    // A cable is never pulled taut: were it shorter than its ends can get apart, the joints could not
    // reach their limits. After the tests at rest, which cost less and refuse most.
    this.reason = "stretch";
    if (!(links.rest[l] >= this.spans.greatest(bodies, s, links, l))) return false;
    if (this.moves(l)) return false;
    const thick = chain.radius + chain.stray;
    const { room } = this;
    for (const m of rule.must) {
      if (m.code === INSIDE || m.code === OUTSIDE) continue;
      for (let i = 0; i < chain.n; i++) {
        if (!paths!.meetsSegment(chain.points, i * 3, thick, m.code === PATH_RADIUS, m.a, m.halfW, m.halfH)) continue;
        this.reason = m.label;
        return false;
      }
      for (let i = room.from; i < room.to; i++) {
        if (!(m.code === PATH_RADIUS ? paths!.nearer(this.swept.rows, i, m.a) : paths!.insideSection(this.swept.rows, i, m.halfW, m.halfH))) continue;
        this.reason = m.label;
        return false;
      }
    }
    return this.inRegions(rule, l);
  }

  /** Whether the link goes past the border of the block, at rest or anywhere the joints take its ends, or as they move meets a neighbour's piece at a port. That is asked whatever the rule says of `sweep`. */
  private leavesBlock(block: Box3, l: number): boolean {
    const { chain, swept, rod, standing, room: run } = this;
    const { links, pieces: s, bodies } = this.o.rig;
    const r = chain.radius + chain.stray;
    chain.reach(chain.n);
    for (let i = 0; i <= chain.n; i++) for (let a = 0; a < 3; a++) if (leaves(block, a, chain.points[i * 3 + a] - r, chain.points[i * 3 + a] + r)) return true;
    const [a, b] = [s.body[links.a[l]], s.body[links.b[l]]];
    if (a === 0 && b === 0) return false;
    if (links.kind[l] === CABLE) {
      const room = cableSweep(bodies, s, links, l);
      for (let i = 0; i < room.count; i++) if (reachesOut(block, room, i)) return true;
      run.from = 0;
      run.to = room.count;
      return standing.meetsBeyond(room, run);
    }
    swept.clear();
    rodBox(chain.points, 0, chain.radius, rod, 0);
    const e = swept.add(bodies, a, rod, 0, SOLID, 0);
    if ([0, 1, 2].some((k) => leaves(block, k, swept.span[e * 6 + k], swept.span[e * 6 + 3 + k]))) return true;
    swept.seen(bodies, e, 0, false, run);
    return standing.meetsBeyond(swept.rows, run, swept, e);
  }

  /**
   * Whether link `l` meets something because one of the two moves. A brace on
   * a moving body moves with it; a cable is held to where it hangs at rest,
   * unless its rule asks for all the room its ends can take it through. That room is left in `room`.
   */
  private moves(l: number): boolean {
    const { chain, standing, swept, mover, room } = this;
    const { rejects, rig } = this.o;
    const { links, pieces: s, bodies } = rig;
    room.from = room.to = 0;
    if (bodies.count === 1) return false;
    const all = rejects !== undefined;
    const [a, b] = [s.body[links.a[l]], s.body[links.b[l]]];
    this.reason = "sweep";
    const rides = links.kind[l] === BRACE && a !== 0;
    this.hit = rides ? NO_HIT : standing.movesIntoChain(s, links, chain, l, all);
    if (this.hit !== NO_HIT && !all) return true;
    if (!rides && !(links.sweep[l] === 1 && (a !== 0 || b !== 0))) return this.hit !== NO_HIT;
    swept.clear();
    if (rides) {
      chain.reach(chain.n);
      rodBox(chain.points, 0, chain.radius, this.rod, 0);
      mover.entry = swept.add(bodies, a, this.rod, 0, SOLID, 0);
    } else mover.entry = swept.addLoose(a, b, cableSweep(bodies, s, links, l), SOLID, 0);
    mover.body = a;
    mover.except = links.a[l];
    mover.exceptB = links.b[l];
    swept.seen(bodies, mover.entry, 0, false, room);
    this.hit = standing.lower(s, links, this.hit, standing.movesInto(s, links, mover, all));
    return this.hit !== NO_HIT;
  }

  private inRegions(rule: CompiledLinkRule, l: number): boolean {
    let geo: Geometry | undefined;
    const { chain } = this;
    for (const m of rule.must) {
      if (m.code !== INSIDE && m.code !== OUTSIDE) continue;
      const inside = m.code === INSIDE;
      let ok = true;
      if (typeof m.region === "number") ok = m.region > 0 === inside;
      else {
        if (geo === undefined) {
          geo = this.along;
          const n = Math.max(8, chain.n, Math.min(1024, Math.ceil(this.o.rig.links.rest[l] / REGION_STEP)));
          const { room } = this;
          geo.attrs.point.resize(n + 1 + (room.to - room.from) * 9);
          const P = geo.attrs.point.require("P").writable();
          for (let i = 0; i <= n; i++) chain.curve.at(i / n, P, i * 3);
          // And all the room it moves through, when that is kept.
          for (let i = room.from; i < room.to; i++) boxSamples(this.swept.rows, i, P, n + 1 + (i - room.from) * 9);
        }
        const col = resolveOn(geo, "point", m.region, this.o.seed, this.o.node, `${m.where}.region`);
        if (col.tupleSize !== 1) throw new Error(`${this.o.node}: ${m.where}.region resolved to ${col.tupleSize} numbers per point; it must be one`);
        for (let i = 0; i < geo.pointCount && ok; i++) ok = col.data[i] > 0 === inside;
      }
      if (ok) continue;
      this.reason = m.label;
      return false;
    }
    return true;
  }

  /** Whether the chain meets a box it may not. */
  private meetsBoxes(l: number): boolean {
    const { chain, standing, hits } = this;
    const { rig, rejects } = this.o;
    const { boxes, index } = standing;
    const { pieces: s, links } = rig;
    const { points } = chain;
    // Chord i runs from point i to the one after it.
    const ends = points.subarray(3);
    const r = chain.radius + chain.stray;
    const [a, b] = [links.a[l], links.b[l]];
    let hit = NO_HIT;
    for (let i = 0; i < chain.n; i++) {
      const o = i * 3;
      chain.reach(i + 1);
      index.query(
        Math.min(points[o], points[o + 3]) - r, Math.min(points[o + 1], points[o + 4]) - r, Math.min(points[o + 2], points[o + 5]) - r,
        Math.max(points[o], points[o + 3]) + r, Math.max(points[o + 1], points[o + 4]) + r, Math.max(points[o + 2], points[o + 5]) + r,
        hits,
      );
      for (const q of hits) {
        if (!this.chordMeets(i, q, a, b, ends, r)) continue;
        if (rejects === undefined) return true;
        hit = standing.lower(s, links, hit, boxes.owner[q]);
      }
    }
    this.hit = hit;
    return hit !== NO_HIT;
  }

  /** Whether chord `i` meets box `q`, which it may not. `a` and `b` are the pieces the link is tied to. */
  private chordMeets(i: number, q: number, a: number, b: number, ends: Float64Array, r: number): boolean {
    const { chain, standing } = this;
    const { volumes } = this.o;
    const { boxes } = standing;
    const owner = boxes.owner[q];
    const kind = boxes.kind[q];
    if (kind === RESERVED && volumes.claimed[-1 - owner] === 1) return false;
    if (kind === SWEEP) {
      const { bodies, pieces: s } = this.o.rig;
      const v = volumes.body[-1 - owner];
      if (bodies.related(v, s.body[a]) || bodies.related(v, s.body[b])) return false;
    }
    if (!(segmentBoxDistance2(chain.points, ends, i * 3, boxes, q) < r * r)) return false;
    return kind === CLEARANCE || (owner !== a && owner !== b) || this.enters(i, q);
  }

  /** Whether chord `i`, read finely, goes into box `q` of a piece the link is tied to. */
  private enters(i: number, q: number): boolean {
    const { chain, sub, standing } = this;
    const r = Math.max(chain.radius - TIED, chain.radius / 2);
    for (let f = 0; f <= FINE; f++) chain.curve.at((i + f / FINE) / chain.n, sub, f * 3);
    const far = sub.subarray(3);
    for (let f = 0; f < FINE; f++) if (segmentBoxDistance2(sub, far, f * 3, standing.boxes, q) < r * r) return true;
    return false;
  }

  private reject(r: number, k: number, to: number, reason: string, hit: number): void {
    const out = this.o.rejects!;
    if (out.rule.length >= MOST_REJECTS) {
      out.dropped++;
      return;
    }
    const { tie, places } = this;
    const end = to < 0 ? k : to;
    let d2 = 0;
    for (let a = 0; a < 3; a++) {
      out.P.push((tie[k * 3 + a] + tie[end * 3 + a]) / 2);
      const d = tie[end * 3 + a] - tie[k * 3 + a];
      d2 += d * d;
    }
    out.from.push(places.piece[k]);
    out.to.push(to < 0 ? -1 : places.piece[to]);
    out.fromSocket.push(places.socket[k]);
    out.toSocket.push(to < 0 ? -1 : places.socket[to]);
    out.distance.push(Math.sqrt(d2));
    out.rule.push(r);
    out.reason.push(reason);
    out.hit.push(hit);
  }
}
