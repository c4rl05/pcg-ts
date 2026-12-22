/**
 * A cloud of BOXES and the exact tests between two of them: the box table,
 * the indexes that find candidates, and the separating-axis test.
 *
 * `boxContact` owns the semantics and its file header states them (the one
 * reading of a box, the three regimes a pair can be in, the margins); this
 * module is the machinery behind it, here because `pruneBoxes` asks the same
 * question of one cloud and must not answer it with a second test that could
 * disagree. Nothing here knows a node: the node's name is passed in, for the
 * errors.
 *
 * Internal: deliberately not re-exported from `./index.ts`.
 */
import type { Attribute, Geometry } from "../data/index.js";
import type { Column } from "../fields/index.js";
import { f32Ulp } from "./latticeSnap.js";
import { readComp, rotateVec } from "./util.js";

/** Mode codes, decided once from the `mode` string. */
export const OVERLAP = 0;
export const TOUCH = 1;
export const CONTAIN = 2;
export const INSIDE = 3;
export type ModeCode = 0 | 1 | 2 | 3;

/**
 * THE FIRST APPROXIMATION. A cross axis `A_a x B_b` of the separating-axis
 * test has length sin(angle) between the two edges; when the edges are
 * parallel it is the zero vector and is no axis at all, so it is skipped.
 * It is skipped from 1 - cos^2 < 1e-12, i.e. edges within 1e-6 rad of
 * parallel, because below that the axis is rounding noise. Skipping a
 * genuine axis can only turn "apart" into "meet", and only where two
 * near-parallel edges are the sole thing separating the boxes: the gap such
 * an axis could prove is at most about 1e-6 of the boxes' size.
 */
const PARALLEL_EPS = 1e-12;

/** Relative slack on the bounding-sphere prefilter: admits, never drops. */
const SPHERE_SLACK = 1e-9;

/**
 * THE BOUNDARY TOLERANCE of the ORIENTED path, relative to the pair's
 * scale (the larger centre coordinate plus both boxes' half-extents). Two
 * boxes with one P and one rot that share a face share it EXACTLY in the
 * reals, but each centre is rotated on its own and picks up ~1e-16 of
 * rounding, so without this a face contact was "overlap" at about a third
 * of random rotations and missed by "touch" at about half (measured by the
 * independent verification of this node). Within this band a comparison
 * is read as EQUALITY — contact, not overlap; contained, boundary
 * included. In both directions, so it is the SECOND approximation: a real
 * gap inside the band is a touch, and a real overlap inside it is not an
 * overlap. On an edge-edge axis both sides of the comparison are distances
 * times that axis' length, sin of the angle between the edges, so the band
 * is scaled by it too; unscaled it widened to band / sin, up to ~1e-6 of the
 * pair's size near parallel. The axis-aligned path uses no band: it
 * compares the corners' own arithmetic directly.
 */
const BOUNDARY_REL = 1e-12;

/**
 * The length of a vector. `Math.hypot` is not used here: its precision is
 * the engine's choice, so a decision resting on it could differ between two
 * browsers, where IEEE `*`, `+` and `sqrt` cannot.
 */
function length3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

/** Cell coordinates past this are folded by widening the cell (cost only). */
const CELL_COORD_LIMIT = 2 ** 29;

/**
 * A uniform grid over a fixed set of points with NUMERIC cell keys: each
 * point's cell (floor(coordinate / cell) per axis) goes into an
 * open-addressed hash table of the occupied cells, and the points are laid
 * out cell by cell (counting sort), so a lookup is a few integer probes and
 * a contiguous run. `queryUnordered` returns every point within `radius` of
 * a position (boundary included), each once, in no particular order — the
 * caller's answer must not depend on the order, and boxContact's does not.
 * Built once per cook and never mutated.
 */
class CellIndex {
  private readonly inv: number;
  private readonly cell: number;
  private readonly pos: Float64Array;
  private readonly count: number;
  /** Hash table: slot -> cell id + 1 (0 = empty). */
  private readonly table: Int32Array;
  private readonly mask: number;
  /** Per cell id: its integer coordinates, and its run in `items`. */
  private readonly cx: Int32Array;
  private readonly cy: Int32Array;
  private readonly cz: Int32Array;
  private readonly start: Int32Array;
  private readonly items: Int32Array;
  private readonly cells: number;
  /** The occupied cells' range per axis: a query block is clamped to it. */
  private readonly lo: Int32Array;
  private readonly hi: Int32Array;

  constructor(pos: Float64Array, count: number, cell: number) {
    let maxAbs = 0;
    for (let k = 0; k < count * 3; k++) maxAbs = Math.max(maxAbs, Math.abs(pos[k]));
    // Keep every cell coordinate inside Int32 by widening the cell when the
    // spread demands it; a wider cell only costs candidates.
    if (maxAbs / cell > CELL_COORD_LIMIT) cell = maxAbs / CELL_COORD_LIMIT;
    this.cell = cell;
    this.inv = 1 / cell;
    this.pos = pos;
    this.count = count;
    let size = 16;
    while (size < count * 2) size *= 2;
    this.table = new Int32Array(size);
    this.mask = size - 1;
    const cx = new Int32Array(count);
    const cy = new Int32Array(count);
    const cz = new Int32Array(count);
    const cellOf = new Int32Array(count);
    let cells = 0;
    for (let k = 0; k < count; k++) {
      const x = Math.floor(pos[k * 3] * this.inv);
      const y = Math.floor(pos[k * 3 + 1] * this.inv);
      const z = Math.floor(pos[k * 3 + 2] * this.inv);
      let slot = cellHash(x, y, z) & this.mask;
      for (;;) {
        const id = this.table[slot] - 1;
        if (id < 0) {
          cx[cells] = x;
          cy[cells] = y;
          cz[cells] = z;
          this.table[slot] = ++cells;
          cellOf[k] = cells - 1;
          break;
        }
        if (cx[id] === x && cy[id] === y && cz[id] === z) {
          cellOf[k] = id;
          break;
        }
        slot = (slot + 1) & this.mask;
      }
    }
    this.cells = cells;
    const lo = new Int32Array(3).fill(2 ** 31 - 1);
    const hi = new Int32Array(3).fill(-(2 ** 31));
    for (let c = 0; c < cells; c++) {
      lo[0] = Math.min(lo[0], cx[c]);
      hi[0] = Math.max(hi[0], cx[c]);
      lo[1] = Math.min(lo[1], cy[c]);
      hi[1] = Math.max(hi[1], cy[c]);
      lo[2] = Math.min(lo[2], cz[c]);
      hi[2] = Math.max(hi[2], cz[c]);
    }
    this.lo = lo;
    this.hi = hi;
    this.cx = cx.slice(0, cells);
    this.cy = cy.slice(0, cells);
    this.cz = cz.slice(0, cells);
    const start = new Int32Array(cells + 1);
    for (let k = 0; k < count; k++) start[cellOf[k] + 1]++;
    for (let c = 0; c < cells; c++) start[c + 1] += start[c];
    const fill = start.slice(0, cells);
    const items = new Int32Array(count);
    for (let k = 0; k < count; k++) items[fill[cellOf[k]]++] = k;
    this.start = start;
    this.items = items;
  }

  /** Every point within `radius` of (x, y, z), boundary included, each once. */
  queryUnordered(x: number, y: number, z: number, radius: number, out: number[]): number[] {
    out.length = 0;
    if (!(radius >= 0) || this.count === 0) return out;
    const r2 = radius * radius;
    const pos = this.pos;
    // The cells the query sphere's bounding box overlaps — not a symmetric
    // ring around the query's cell, which reads 5 cells an axis as soon as
    // the radius passes the cell size by a hair — CLAMPED to the occupied
    // range, so a giant query over empty space costs nothing, and every
    // coordinate walked is one a point was binned at (inside Int32).
    const lo = this.lo;
    const hi = this.hi;
    const x0 = Math.max(lo[0], Math.floor((x - radius) * this.inv));
    const x1 = Math.min(hi[0], Math.floor((x + radius) * this.inv));
    const y0 = Math.max(lo[1], Math.floor((y - radius) * this.inv));
    const y1 = Math.min(hi[1], Math.floor((y + radius) * this.inv));
    const z0 = Math.max(lo[2], Math.floor((z - radius) * this.inv));
    const z1 = Math.min(hi[2], Math.floor((z + radius) * this.inv));
    if (!(x0 <= x1 && y0 <= y1 && z0 <= z1)) return out;
    const block = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
    // A block larger than the occupied cells reads every point instead: the
    // same set, by a different route. That is the one cost this index does
    // not bound: a query far larger than the level's cells that lands
    // INSIDE the occupied range (a lot-sized box over a sparse town of
    // bricks) reads the whole level, O(queries of that kind x targets).
    if (!(block <= this.cells)) {
      for (let k = 0; k < this.count; k++) {
        const dx = pos[k * 3] - x;
        const dy = pos[k * 3 + 1] - y;
        const dz = pos[k * 3 + 2] - z;
        if (dx * dx + dy * dy + dz * dz <= r2) out.push(k);
      }
      return out;
    }
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let iz = z0; iz <= z1; iz++) {
          let slot = cellHash(ix, iy, iz) & this.mask;
          let id = -1;
          for (;;) {
            const t = this.table[slot] - 1;
            if (t < 0) break;
            if (this.cx[t] === ix && this.cy[t] === iy && this.cz[t] === iz) {
              id = t;
              break;
            }
            slot = (slot + 1) & this.mask;
          }
          if (id < 0) continue;
          for (let q = this.start[id]; q < this.start[id + 1]; q++) {
            const k = this.items[q];
            const dx = pos[k * 3] - x;
            const dy = pos[k * 3 + 1] - y;
            const dz = pos[k * 3 + 2] - z;
            if (dx * dx + dy * dy + dz * dz <= r2) out.push(k);
          }
        }
      }
    }
    return out;
  }
}

/** A 32-bit mix of three integer cell coordinates. */
function cellHash(x: number, y: number, z: number): number {
  let h = Math.imul(x | 0, 0x8da6b343) ^ Math.imul(y | 0, 0xd8163841) ^ Math.imul(z | 0, 0xcb1ab31f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

/** One level of the target index: a grid over targets of similar size. */
export interface Level {
  /** Grid over this level's target centres. */
  readonly grid: CellIndex;
  /** Grid point index -> target index. */
  readonly members: Uint32Array;
  /** The largest bounding-sphere radius in the level. */
  readonly radius: number;
}

/**
 * THE TARGET INDEX: one uniform grid PER SIZE CLASS, the classes doubling
 * in bounding-sphere radius from the smallest positive one. A query asks
 * each level for the centres within (its own radius + the level's largest),
 * which is sound by the triangle inequality: two boxes meet only if their
 * centres are within the sum of their radii. Within a level the radii
 * differ by at most 2x, so the search radius stays tight for every target
 * in it, and a mix of sizes costs one grid per size class rather than a
 * linear scan of everything above the median (the first version's second
 * tier, which made two brick sizes quadratic). Each level's cell is its
 * largest radius plus the median query radius, so a typical query reads a
 * 3x3x3 block of cells per level. The levels change the COST of an answer,
 * never the answer.
 */
export function buildLevels(T: BoxTable, tRad: Float64Array, qRad: Float64Array, absSlack: number): Level[] {
  const m = T.count;
  if (m === 0) return [];
  let r0 = Infinity;
  for (let j = 0; j < m; j++) if (tRad[j] > 0 && tRad[j] < r0) r0 = tRad[j];
  const byLevel = new Map<number, number[]>();
  for (let j = 0; j < m; j++) {
    const r = tRad[j];
    const lv = r > r0 ? Math.ceil(Math.log2(r / r0)) : 0;
    let list = byLevel.get(lv);
    if (list === undefined) {
      list = [];
      byLevel.set(lv, list);
    }
    list.push(j);
  }
  const qSorted = Float64Array.from(qRad).sort();
  const qMedian = qSorted.length > 0 ? qSorted[(qSorted.length - 1) >> 1] : 0;
  const levels: Level[] = [];
  const order = Array.from(byLevel.keys()).sort((a, b) => a - b);
  for (const lv of order) {
    const list = byLevel.get(lv)!;
    let radius = 0;
    for (const j of list) if (tRad[j] > radius) radius = tRad[j];
    const members = Uint32Array.from(list);
    const positions = new Float64Array(members.length * 3);
    for (let k = 0; k < members.length; k++) {
      positions[k * 3] = T.centre[members[k] * 3];
      positions[k * 3 + 1] = T.centre[members[k] * 3 + 1];
      positions[k * 3 + 2] = T.centre[members[k] * 3 + 2];
    }
    // The cell is the median query's REACH, slack included and a hair over, so
    // that query reads 3x3x3 cells: sized at the bare radius sum, the slack
    // tipped every median query into a 5x5x5 block.
    const base = radius + qMedian;
    let cell = (base * (1 + SPHERE_SLACK) + absSlack) * (1 + 1e-6);
    if (!(base > 0) || !Number.isFinite(cell)) {
      // Point-sized boxes: size the cell from the spread of the centres.
      let ext = 0;
      for (let k = 0; k < 3; k++) {
        let lo = Infinity;
        let hi = -Infinity;
        for (let q = 0; q < members.length; q++) {
          const v = positions[q * 3 + k];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        ext = Math.max(ext, hi - lo);
      }
      cell = ext > 0 ? ext / Math.cbrt(members.length) : 1;
    }
    const grid = new CellIndex(positions, members.length, cell);
    levels.push({ grid, members, radius });
  }
  return levels;
}

/**
 * The columns {@link boxesMeet} reads. A {@link BoxTable} has them, and so
 * does `src/rig`'s live box store, which grows as it solves: one test for
 * both, so a solved rig and `boxContact` cannot disagree.
 */
export interface OrientedBoxes {
  /** World centre, 3 per box. */
  readonly centre: Float64Array;
  /** The box's own unit axes in the world, 9 per box (rows). */
  readonly axes: Float64Array;
  /** World half-extents along those axes, 3 per box. */
  readonly half: Float64Array;
  /** 1 where the axes are exactly the world axes. */
  readonly aligned: Uint8Array;
}

/**
 * A box cloud in the forms the pair tests want: SoA world centres, the
 * box's own axes as orthonormal rows and world half-extents along them
 * (regimes 2 and 3), the stored LOCAL centre and half-extents (regime 1),
 * and what decides a pair's regime: a frame id shared across both inputs
 * and two flags.
 */
export interface BoxTable extends OrientedBoxes {
  readonly count: number;
  /** World centre, 3 per box. */
  readonly centre: Float64Array;
  /**
   * Where the box's local +X, +Y, +Z land, 9 per box (rows): the rotated
   * axes, each turned round where its scale is negative.
   */
  readonly axes: Float64Array;
  /** World half-extents along those axes, 3 per box. */
  readonly half: Float64Array;
  /** 1 where the axes are exactly the world axes (the fast, exact path). */
  readonly aligned: Uint8Array;
  /** The stored box's own centre 0.5 * (lo + hi) and half-extents 0.5 * (hi - lo), 3 per box. */
  readonly localCentre: Float64Array;
  readonly localHalf: Float64Array;
  /** |scale| per axis, 3 per box: a margin in the box's units is this many world units. */
  readonly scaleAbs: Float64Array;
  /** The point's stored P (3), rot (4, as stored) and scale (3), for a pair point written in its frame. */
  readonly P: Float64Array;
  readonly rot: Float64Array;
  readonly scale: Float64Array;
  /** Equal ids = bit-identical P, rot and scale; numbered across BOTH inputs by one {@link FrameIds}. */
  readonly frame: Int32Array;
  /** 1 where no scale component is +-0, so the box's map is invertible. */
  readonly invertible: Uint8Array;
  /** 1 where rot normalizes to exactly the identity and scale is exactly (1, 1, 1): a pure translation. */
  readonly translation: Uint8Array;
  /** The largest |P| + |scale * local centre| component of any box: what a world centre's rounding is relative to. */
  readonly magnitude: number;
}

/** Frame ids by the exact stored numbers of P, rot and scale (-0 apart from +0), shared by both inputs. */
export type FrameIds = Map<string, number>;

const frameWord = (v: number): string => (Object.is(v, -0) ? "-0" : String(v));

function isF32Tuple(attr: Attribute | undefined, size: number): boolean {
  return attr !== undefined && attr.type === "f32" && attr.tupleSize === size;
}

/**
 * Build the box table of one input: every box read in its point's own
 * frame and mapped through P, rot and scale. A missing rot reads as the
 * identity and a missing scale as 1, as spawnInstances reads them.
 * `nodeType` and `pin` name the input in the errors.
 */
export function buildBoxes(nodeType: string, geo: Geometry, pin: string, ids: FrameIds): BoxTable {
  const pts = geo.attrs.point;
  const n = pts.count;
  const centre = new Float64Array(n * 3);
  const axes = new Float64Array(n * 9);
  const half = new Float64Array(n * 3);
  const aligned = new Uint8Array(n);
  const localCentre = new Float64Array(n * 3);
  const localHalf = new Float64Array(n * 3);
  const scaleAbs = new Float64Array(n * 3);
  const Pw = new Float64Array(n * 3);
  const rotW = new Float64Array(n * 4);
  const scaleW = new Float64Array(n * 3);
  const frame = new Int32Array(n);
  const invertible = new Uint8Array(n);
  const translation = new Uint8Array(n);
  let magnitude = 0;
  const table = (): BoxTable => ({
    count: n, centre, axes, half, aligned, localCentre, localHalf, scaleAbs,
    P: Pw, rot: rotW, scale: scaleW, frame, invertible, translation, magnitude,
  });
  if (n === 0) return table();

  const loAttr = pts.get("boundsMin");
  const hiAttr = pts.get("boundsMax");
  for (const [name, attr] of [
    ["boundsMin", loAttr],
    ["boundsMax", hiAttr],
  ] as const) {
    if (!isF32Tuple(attr, 3)) {
      throw new Error(
        `${nodeType}: the input on pin "${pin}" ${attr === undefined ? `has no "${name}" point attribute (it has: ${pts.names().join(", ") || "none"})` : `has "${name}" as ${attr.type} tupleSize ${attr.tupleSize}`}; a box is the standard f32 tuple-3 pair boundsMin/boundsMax. Give the points their boxes with setBounds first.`,
      );
    }
  }
  const lo = loAttr!.data as Float32Array;
  const hi = hiAttr!.data as Float32Array;

  const pAttr = pts.get("P");
  if (pAttr === undefined || pAttr.type !== "f32" || pAttr.tupleSize < 3) {
    throw new Error(
      `${nodeType}: a box is an extent in its point's own frame (world = P + rot * (scale * corner)), so every box needs its point's position, but the input on pin "${pin}" has ${pAttr === undefined ? "no P attribute" : `P as ${pAttr.type} tupleSize ${pAttr.tupleSize}`}. Give the points positions (every point cloud the library makes carries P).`,
    );
  }
  const P = pAttr.data;
  const pStride = pAttr.tupleSize;
  const rAttr = pts.get("rot");
  if (rAttr !== undefined && !isF32Tuple(rAttr, 4)) {
    throw new Error(
      `${nodeType}: the standard point attribute "rot" on pin "${pin}" is ${rAttr.type} tupleSize ${rAttr.tupleSize}, but a rotation is an f32 tuple-4 quaternion (x, y, z, w). Rename that column.`,
    );
  }
  const rot = rAttr?.data;
  const sAttr = pts.get("scale");
  if (sAttr !== undefined && !isF32Tuple(sAttr, 3)) {
    throw new Error(
      `${nodeType}: the standard point attribute "scale" on pin "${pin}" is ${sAttr.type} tupleSize ${sAttr.tupleSize}, but a scale is f32 tuple 3. Rename that column.`,
    );
  }
  const scale = sAttr?.data;

  const v: number[] = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    for (let k = 0; k < 3; k++) {
      const a = lo[o + k];
      const b = hi[o + k];
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        throw new Error(
          `${nodeType}: point ${i} on pin "${pin}" has a box that is not finite along ${"xyz"[k]} — boundsMin ${a}, boundsMax ${b}. Fix the setBounds that made it, or filter the point out first.`,
        );
      }
      if (a > b) {
        throw new Error(
          `${nodeType}: point ${i} on pin "${pin}" has an inside-out box along ${"xyz"[k]} — boundsMin ${a} is above boundsMax ${b}. A box has min <= max on every axis; fix the setBounds that made it (a zero-size box, min = max, is fine).`,
        );
      }
      // The old "world" reading's numbers, now the box's own: the same
      // f64 arithmetic on the same stored corners.
      localCentre[o + k] = 0.5 * (a + b);
      localHalf[o + k] = 0.5 * (b - a);
    }
    // The box [lo, hi] lives in the point's own frame, scaled, then
    // rotated, then moved to P — the matrix spawnInstances builds.
    let qx = 0;
    let qy = 0;
    let qz = 0;
    let qw = 1;
    if (rot !== undefined) {
      qx = rot[i * 4];
      qy = rot[i * 4 + 1];
      qz = rot[i * 4 + 2];
      qw = rot[i * 4 + 3];
      rotW[i * 4] = qx;
      rotW[i * 4 + 1] = qy;
      rotW[i * 4 + 2] = qz;
      rotW[i * 4 + 3] = qw;
      const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
      if (!Number.isFinite(len)) {
        throw new Error(
          `${nodeType}: point ${i} on pin "${pin}" has a non-finite "rot" (${qx}, ${qy}, ${qz}, ${qw}). Fix whatever wrote it, or filter the point out first.`,
        );
      }
      // A zero quaternion reads as identity; any other is normalized, so a
      // slightly non-unit rotation cannot skew the frame the tests need.
      if (len > 0) {
        qx /= len;
        qy /= len;
        qz /= len;
        qw /= len;
      } else {
        qx = qy = qz = 0;
        qw = 1;
      }
    } else {
      rotW[i * 4 + 3] = 1;
    }
    const sx = scale !== undefined ? scale[o] : 1;
    const sy = scale !== undefined ? scale[o + 1] : 1;
    const sz = scale !== undefined ? scale[o + 2] : 1;
    const p0 = P[i * pStride];
    const p1 = P[i * pStride + 1];
    const p2 = P[i * pStride + 2];
    if (![sx, sy, sz, p0, p1, p2].every(Number.isFinite)) {
      throw new Error(
        `${nodeType}: point ${i} on pin "${pin}" has a non-finite P (${p0}, ${p1}, ${p2}) or scale (${sx}, ${sy}, ${sz}). Fix whatever wrote it, or filter the point out first.`,
      );
    }
    Pw[o] = p0;
    Pw[o + 1] = p1;
    Pw[o + 2] = p2;
    scaleW[o] = sx;
    scaleW[o + 1] = sy;
    scaleW[o + 2] = sz;
    scaleAbs[o] = Math.abs(sx);
    scaleAbs[o + 1] = Math.abs(sy);
    scaleAbs[o + 2] = Math.abs(sz);
    const key = [p0, p1, p2, rotW[i * 4], rotW[i * 4 + 1], rotW[i * 4 + 2], rotW[i * 4 + 3], sx, sy, sz].map(frameWord).join(",");
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    frame[i] = id;
    invertible[i] = sx !== 0 && sy !== 0 && sz !== 0 ? 1 : 0;
    // q and -q are one rotation, so w = -1 is the identity too (and
    // rotates every vector exactly, as w = 1 does).
    translation[i] = qx === 0 && qy === 0 && qz === 0 && Math.abs(qw) === 1 && sx === 1 && sy === 1 && sz === 1 ? 1 : 0;
    // Each row is where the box's local +k lands in the world: the rotated
    // axis, turned round by a negative scale. So "the min side along k" is
    // always the side the boundsMin corner is on, which is what the
    // one-sided margins grow; the tests read the axes through abs and do
    // not care about the frame's handedness.
    const sgn = [sx < 0 ? -1 : 1, sy < 0 ? -1 : 1, sz < 0 ? -1 : 1];
    for (let k = 0; k < 3; k++) {
      rotateVec(v, qx, qy, qz, qw, k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0);
      axes[i * 9 + k * 3] = sgn[k] * v[0];
      axes[i * 9 + k * 3 + 1] = sgn[k] * v[1];
      axes[i * 9 + k * 3 + 2] = sgn[k] * v[2];
    }
    const mx = localCentre[o] * sx;
    const my = localCentre[o + 1] * sy;
    const mz = localCentre[o + 2] * sz;
    magnitude = Math.max(magnitude, Math.abs(p0) + Math.abs(mx), Math.abs(p1) + Math.abs(my), Math.abs(p2) + Math.abs(mz));
    rotateVec(v, qx, qy, qz, qw, mx, my, mz);
    centre[o] = p0 + v[0];
    centre[o + 1] = p1 + v[1];
    centre[o + 2] = p2 + v[2];
    // A negative scale mirrors the box; the mirrored box is the same set.
    half[o] = Math.abs(localHalf[o] * sx);
    half[o + 1] = Math.abs(localHalf[o + 1] * sy);
    half[o + 2] = Math.abs(localHalf[o + 2] * sz);
    const ax = axes;
    const b = i * 9;
    // Aligned: every row is a world axis, either way round (a mirror only).
    aligned[i] =
      Math.abs(ax[b]) === 1 && ax[b + 1] === 0 && ax[b + 2] === 0 &&
      ax[b + 3] === 0 && Math.abs(ax[b + 4]) === 1 && ax[b + 5] === 0 &&
      ax[b + 6] === 0 && ax[b + 7] === 0 && Math.abs(ax[b + 8]) === 1
        ? 1
        : 0;
  }
  return table();
}

/**
 * The exact AXIS-ALIGNED pair test, on centres `qc`/`tc` and half-extents
 * `qh`/`th` that share one set of axes: the world axes (two aligned world
 * boxes), or the one frame two boxes share (regime 1, on their stored
 * local numbers). No band: the comparison is the corners' own arithmetic.
 */
function alignedMeet(
  mode: ModeCode,
  qc: Float64Array,
  qh: Float64Array,
  i: number,
  tc: Float64Array,
  th: Float64Array,
  j: number,
): boolean {
  const i3 = i * 3;
  const j3 = j * 3;
  const ex = Math.abs(tc[j3] - qc[i3]);
  const ey = Math.abs(tc[j3 + 1] - qc[i3 + 1]);
  const ez = Math.abs(tc[j3 + 2] - qc[i3 + 2]);
  const ha0 = qh[i3];
  const ha1 = qh[i3 + 1];
  const ha2 = qh[i3 + 2];
  const hb0 = th[j3];
  const hb1 = th[j3 + 1];
  const hb2 = th[j3 + 2];
  switch (mode) {
    case OVERLAP:
      return ex < ha0 + hb0 && ey < ha1 + hb1 && ez < ha2 + hb2;
    case TOUCH:
      return ex <= ha0 + hb0 && ey <= ha1 + hb1 && ez <= ha2 + hb2;
    case CONTAIN:
      return ex + hb0 <= ha0 && ey + hb1 <= ha1 && ez + hb2 <= ha2;
    default:
      return ex + ha0 <= hb0 && ey + ha1 <= hb1 && ez + ha2 <= hb2;
  }
}

/**
 * The exact WORLD pair test (regimes 2 and 3): does query box `i` (centre, axes from `q`, half
 * extents `qh`, already grown by its margin and never negative) meet
 * target box `j` under `mode`? The mode is a CODE decided once in execute;
 * no string reaches this function.
 *
 * - OVERLAP: no separating axis with a gap >= 0 (strict: shared faces,
 *   edges and corners do not count).
 * - TOUCH: no separating axis with a gap > 0 (closed: they do).
 * - CONTAIN: the target lies in the query — its extent along each query
 *   axis, |d . A_a| + sum_b hb_b |A_a . B_b|, is <= the query's.
 * - INSIDE: the query lies in the target, the same test the other way.
 */
export function boxesMeet(
  mode: ModeCode,
  q: OrientedBoxes,
  qh: Float64Array,
  i: number,
  t: OrientedBoxes,
  j: number,
): boolean {
  const qc = q.centre;
  const tc = t.centre;
  const th = t.half;
  const i3 = i * 3;
  const j3 = j * 3;
  const dx = tc[j3] - qc[i3];
  const dy = tc[j3 + 1] - qc[i3 + 1];
  const dz = tc[j3 + 2] - qc[i3 + 2];
  const ha0 = qh[i3];
  const ha1 = qh[i3 + 1];
  const ha2 = qh[i3 + 2];
  const hb0 = th[j3];
  const hb1 = th[j3 + 1];
  const hb2 = th[j3 + 2];

  if (q.aligned[i] === 1 && t.aligned[j] === 1) return alignedMeet(mode, qc, qh, i, tc, th, j);

  // General: the oriented-box tests in the query's frame. R[a][b] = A_a . B_b.
  const A = q.axes;
  const B = t.axes;
  const ia = i * 9;
  const jb = j * 9;
  const R = SCRATCH_R;
  const AR = SCRATCH_AR;
  for (let a = 0; a < 3; a++) {
    const ax = A[ia + a * 3];
    const ay = A[ia + a * 3 + 1];
    const az = A[ia + a * 3 + 2];
    for (let b = 0; b < 3; b++) {
      const r = ax * B[jb + b * 3] + ay * B[jb + b * 3 + 1] + az * B[jb + b * 3 + 2];
      R[a * 3 + b] = r;
      AR[a * 3 + b] = Math.abs(r);
    }
  }
  const tA0 = dx * A[ia] + dy * A[ia + 1] + dz * A[ia + 2];
  const tA1 = dx * A[ia + 3] + dy * A[ia + 4] + dz * A[ia + 5];
  const tA2 = dx * A[ia + 6] + dy * A[ia + 7] + dz * A[ia + 8];
  const tB0 = dx * B[jb] + dy * B[jb + 1] + dz * B[jb + 2];
  const tB1 = dx * B[jb + 3] + dy * B[jb + 4] + dz * B[jb + 5];
  const tB2 = dx * B[jb + 6] + dy * B[jb + 7] + dz * B[jb + 8];
  const ha = SCRATCH_HA;
  const hb = SCRATCH_HB;
  const tA = SCRATCH_TA;
  ha[0] = ha0;
  ha[1] = ha1;
  ha[2] = ha2;
  hb[0] = hb0;
  hb[1] = hb1;
  hb[2] = hb2;
  tA[0] = tA0;
  tA[1] = tA1;
  tA[2] = tA2;
  const tB = SCRATCH_TB;
  tB[0] = tB0;
  tB[1] = tB1;
  tB[2] = tB2;

  const tol =
    BOUNDARY_REL *
    (Math.max(Math.abs(qc[i3]), Math.abs(qc[i3 + 1]), Math.abs(qc[i3 + 2]), Math.abs(tc[j3]), Math.abs(tc[j3 + 1]), Math.abs(tc[j3 + 2])) +
      ha0 + ha1 + ha2 + hb0 + hb1 + hb2);

  if (mode === CONTAIN) {
    for (let a = 0; a < 3; a++) {
      const ext = Math.abs(tA[a]) + hb0 * AR[a * 3] + hb1 * AR[a * 3 + 1] + hb2 * AR[a * 3 + 2];
      if (!(ext <= ha[a] + tol)) return false;
    }
    return true;
  }
  if (mode === INSIDE) {
    for (let b = 0; b < 3; b++) {
      const ext = Math.abs(tB[b]) + ha0 * AR[b] + ha1 * AR[3 + b] + ha2 * AR[6 + b];
      if (!(ext <= hb[b] + tol)) return false;
    }
    return true;
  }

  // Separating axes. `strict` (overlap) calls a zero gap a separation, so
  // boxes that only touch are apart; touch calls it contact. "Zero" is
  // within `tol` here (see BOUNDARY_REL).
  const strict = mode === OVERLAP;
  // The query's face normals.
  for (let a = 0; a < 3; a++) {
    const lhs = Math.abs(tA[a]);
    const rhs = ha[a] + hb0 * AR[a * 3] + hb1 * AR[a * 3 + 1] + hb2 * AR[a * 3 + 2];
    if (strict ? lhs >= rhs - tol : lhs > rhs + tol) return false;
  }
  // The target's face normals.
  for (let b = 0; b < 3; b++) {
    const lhs = Math.abs(tB[b]);
    const rhs = ha0 * AR[b] + ha1 * AR[3 + b] + ha2 * AR[6 + b] + hb[b];
    if (strict ? lhs >= rhs - tol : lhs > rhs + tol) return false;
  }
  // The nine edge-edge axes A_a x B_b, in the query's frame.
  for (let a = 0; a < 3; a++) {
    const a1 = (a + 1) % 3;
    const a2 = (a + 2) % 3;
    for (let b = 0; b < 3; b++) {
      const rab = R[a * 3 + b];
      const sin2 = 1 - rab * rab;
      if (sin2 < PARALLEL_EPS) continue;
      const b1 = (b + 1) % 3;
      const b2 = (b + 2) % 3;
      // Both sides are projections onto A_a x B_b, which has length sin of
      // the angle between the edges, so they are distances times that
      // length. The band is a distance, and is scaled the same way; unscaled
      // it would widen to tol / sin, ~1e6 times the stated band near parallel.
      const band = tol * Math.sqrt(sin2);
      const lhs = Math.abs(tA[a2] * R[a1 * 3 + b] - tA[a1] * R[a2 * 3 + b]);
      const rhs =
        ha[a1] * AR[a2 * 3 + b] + ha[a2] * AR[a1 * 3 + b] + hb[b1] * AR[a * 3 + b2] + hb[b2] * AR[a * 3 + b1];
      if (strict ? lhs >= rhs - band : lhs > rhs + band) return false;
    }
  }
  return true;
}

// Scratch for the general pair test: allocated once per module, so the
// per-pair path allocates nothing.
const SCRATCH_R = new Float64Array(9);
const SCRATCH_AR = new Float64Array(9);
const SCRATCH_HA = new Float64Array(3);
const SCRATCH_HB = new Float64Array(3);
const SCRATCH_TA = new Float64Array(3);
const SCRATCH_TB = new Float64Array(3);

/**
 * Per-element keys for the exclusion attribute, comparable ACROSS the two
 * inputs: numbers compare by value (any numeric type against any other),
 * strings by their text, mapped through the query's table once per table
 * entry rather than once per pair. A NaN key is never equal to anything,
 * and a target string the query side never holds gets a key no query has.
 */
export function exclusionKeys(
  qAttr: Attribute,
  tAttr: Attribute,
  qCount: number,
  tCount: number,
): { q: Float64Array; t: Float64Array } {
  const q = new Float64Array(qCount);
  const t = new Float64Array(tCount);
  if (qAttr.type !== "string") {
    for (let i = 0; i < qCount; i++) q[i] = qAttr.data[i];
    for (let j = 0; j < tCount; j++) t[j] = tAttr.data[j];
    return { q, t };
  }
  // The query table's strings to a canonical key: the first index holding
  // that text. A code past the table reads as "" (getString's rule).
  const canon = new Map<string, number>();
  const qTable = qAttr.stringTable;
  for (let k = 0; k < qTable.length; k++) if (!canon.has(qTable[k])) canon.set(qTable[k], k);
  if (!canon.has("")) canon.set("", qTable.length);
  const qKeyOf = Float64Array.from(qTable, (s) => canon.get(s)!);
  const qEmpty = canon.get("")!;
  for (let i = 0; i < qCount; i++) {
    const code = qAttr.data[i];
    q[i] = code < qKeyOf.length ? qKeyOf[code] : qEmpty;
  }
  const tTable = tAttr.stringTable;
  const tKeyOf = Float64Array.from(tTable, (s) => canon.get(s) ?? -1);
  const tEmpty = qEmpty;
  for (let j = 0; j < tCount; j++) {
    const code = tAttr.data[j];
    t[j] = code < tKeyOf.length ? tKeyOf[code] : tEmpty;
  }
  return { q, t };
}

/** The query side as TESTED, in both spaces: margins applied. */
export interface TestedBoxes {
  /** The box table the query was read into (its transform, frame and flags). */
  readonly Q: BoxTable;
  /** World centre and half-extents as tested, 3 per query. */
  readonly qc: Float64Array;
  readonly qh: Float64Array;
  /** Local (the box's own units) centre and half-extents as tested, 3 per query. */
  readonly lqc: Float64Array;
  readonly lqh: Float64Array;
  /** 1 where the margins shrank the box past nothing: it meets nothing. */
  readonly empty: Uint8Array;
  /** The bounding-sphere radius of the box as tested (0 where empty). */
  readonly radius: Float64Array;
  /** `Q` with the tested world centres and half-extents, as {@link boxesMeet} reads it. */
  readonly world: BoxTable;
}

/**
 * The boxes of `Q` as TESTED: each face moved out by its margin (the
 * symmetric one plus that side's own), which grows the half-extent by the
 * mean of the two and moves the centre by half their difference. The
 * margins are in the BOX'S OWN UNITS: applied to the stored box (lqc, lqh:
 * a shared frame reads these), and in the world (qc, qh) scaled by |scale|
 * along the axis the box's local +k lands on. At |scale| = 1 the world
 * numbers are the arithmetic of the old world-unit margins exactly.
 */
export function testedBoxes(Q: BoxTable, margin: Column, marginMin?: Column, marginMax?: Column): TestedBoxes {
  const n = Q.count;
  const qc = new Float64Array(n * 3);
  const qh = new Float64Array(n * 3);
  const lqc = new Float64Array(n * 3);
  const lqh = new Float64Array(n * 3);
  const empty = new Uint8Array(n);
  const radius = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let gone = false;
    qc[i * 3] = Q.centre[i * 3];
    qc[i * 3 + 1] = Q.centre[i * 3 + 1];
    qc[i * 3 + 2] = Q.centre[i * 3 + 2];
    for (let k = 0; k < 3; k++) {
      const sym = readComp(margin, i, k);
      const a = marginMin === undefined ? sym : sym + readComp(marginMin, i, k);
      const b = marginMax === undefined ? sym : sym + readComp(marginMax, i, k);
      const grow = 0.5 * (a + b);
      const shift = 0.5 * (b - a);
      const s = Q.scaleAbs[i * 3 + k];
      const lg = Q.localHalf[i * 3 + k] + grow;
      lqh[i * 3 + k] = lg;
      lqc[i * 3 + k] = Q.localCentre[i * 3 + k] + shift;
      if (lg < 0) gone = true;
      qh[i * 3 + k] = Q.half[i * 3 + k] + grow * s;
      const ws = shift * s;
      if (ws !== 0) {
        qc[i * 3] += ws * Q.axes[i * 9 + k * 3];
        qc[i * 3 + 1] += ws * Q.axes[i * 9 + k * 3 + 1];
        qc[i * 3 + 2] += ws * Q.axes[i * 9 + k * 3 + 2];
      }
    }
    empty[i] = gone ? 1 : 0;
    radius[i] = gone ? 0 : length3(qh[i * 3], qh[i * 3 + 1], qh[i * 3 + 2]);
  }
  return { Q, qc, qh, lqc, lqh, empty, radius, world: { ...Q, centre: qc, half: qh } };
}

/** The bounding-sphere radius of every box as stored. */
export function storedRadii(T: BoxTable): Float64Array {
  const out = new Float64Array(T.count);
  for (let j = 0; j < T.count; j++) out[j] = length3(T.half[j * 3], T.half[j * 3 + 1], T.half[j * 3 + 2]);
  return out;
}

/**
 * An absolute slack for the prefilter, from the largest magnitude in
 * play: rounding in a centre is relative to the TERMS it was summed
 * from (P and the rotated, scaled local centre, plus a margin's shift),
 * not to the radii and not to the centre itself, which can sit near 0
 * when a huge P cancels a huge local offset. Found by the independent
 * verification: P ~ 9e8 cancelling R S c left centres near the origin,
 * and a same-frame corner contact exactly on the sphere bound was
 * dropped by a slack taken from the centres alone.
 */
export function prefilterSlack(tq: TestedBoxes, T: BoxTable): number {
  const { Q, qc } = tq;
  let maxCoord = Math.max(Q.magnitude, T.magnitude);
  for (const c of [qc, T.centre]) for (let k = 0; k < c.length; k++) maxCoord = Math.max(maxCoord, Math.abs(c[k]));
  for (let k = 0; k < qc.length; k++) maxCoord = Math.max(maxCoord, Math.abs(qc[k] - Q.centre[k]));
  return 1e-12 * maxCoord;
}

/** How far to ask a level's grid for a query of bounding-sphere radius `radius`. */
export function levelReach(radius: number, level: Level, absSlack: number): number {
  return (radius + level.radius) * (1 + SPHERE_SLACK) + absSlack;
}

/**
 * Does query `i` as tested meet stored target `j`? One shared invertible
 * frame: the stored local numbers, exactly. Otherwise the world test. An
 * EMPTY query is the caller's to skip.
 */
export function pairMeets(mode: ModeCode, tq: TestedBoxes, i: number, T: BoxTable, j: number): boolean {
  const same = tq.Q.frame[i] === T.frame[j] && tq.Q.invertible[i] === 1;
  return same
    ? alignedMeet(mode, tq.lqc, tq.lqh, i, T.localCentre, T.localHalf, j)
    : boxesMeet(mode, tq.world, tq.qh, i, T, j);
}

/**
 * How far storing a unit quaternion's four components as f32 can turn a box,
 * in radians (2^-23), doubled: where two boxes share a plane each is judged
 * from the other's slightly turned axes as well as its own.
 */
export const ROT_ROUNDING = 2 ** -22;

/**
 * The same boxes, each LESS WHAT f32 STORAGE CAN HIDE: every half-extent,
 * stored and tested, pulled in by one f32 ulp of each number that places
 * that face. Two boxes meant to share a face overlap by a rounding error
 * about half the time, because the point each stands on was rounded on its
 * own; put through {@link pairMeets} after this, they are in contact.
 *
 * One ulp PER BOX is the two ulps between two coordinates every box node
 * calls exact (`ULP_TOL`): half for storing the number, half for the stored
 * numbers it was computed from. The allowance is a function of the box
 * alone, so a pair is judged alike whichever box asks and whichever cell
 * cooks it. In one shared frame only the corners differ, so only their ulps
 * count there. A box thinner than its own rounding goes negative, which the
 * test reads as the contact it is.
 */
export function lessRounding(boxes: BoxTable, tested: TestedBoxes): { boxes: BoxTable; tested: TestedBoxes } {
  const n = boxes.count;
  const half = boxes.half.slice();
  const localHalf = boxes.localHalf.slice();
  const qh = tested.qh.slice();
  const lqh = tested.lqh.slice();
  const { P, axes, scale, scaleAbs } = boxes;
  const far = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    // The farthest coordinate of the box per own axis, as stored or grown.
    for (let k = 0; k < 3; k++) far[k] = Math.abs(boxes.localCentre[o + k]) + Math.max(localHalf[o + k], lqh[o + k]);
    const turn =
      boxes.aligned[i] === 1
        ? 0
        : ROT_ROUNDING * length3(far[0] * scaleAbs[o], far[1] * scaleAbs[o + 1], far[2] * scaleAbs[o + 2]);
    const px = f32Ulp(P[o]);
    const py = f32Ulp(P[o + 1]);
    const pz = f32Ulp(P[o + 2]);
    for (let k = 0; k < 3; k++) {
      const corner = f32Ulp(far[k]);
      const a = i * 9 + k * 3;
      const place = Math.abs(axes[a]) * px + Math.abs(axes[a + 1]) * py + Math.abs(axes[a + 2]) * pz;
      const world = place + turn + corner * scaleAbs[o + k] + far[k] * f32Ulp(scale[o + k]);
      localHalf[o + k] -= corner;
      lqh[o + k] -= corner;
      half[o + k] -= world;
      qh[o + k] -= world;
    }
  }
  return {
    boxes: { ...boxes, half, localHalf },
    tested: { ...tested, qh, lqh, world: { ...tested.world, half: qh } },
  };
}

/** Most boxes a leaf of {@link BoxTree} holds. */
const LEAF = 4;

/**
 * How far {@link BoxTree} pads a box, relative to its size: past the gap
 * across which the separating-axis test can call two near-parallel boxes
 * overlapping ({@link PARALLEL_EPS}), so the tree never hides such a pair.
 */
const TREE_PAD = 1e-5;

/**
 * The boxes of one cloud in a bounding tree over their world extents, from
 * which boxes are REMOVED as a prune settles them: a query lists only the
 * boxes still standing that it could meet.
 *
 * `boxContact`'s grids bound a box by a sphere, which is right for cells and
 * wrong for a pipe: a long thin box is then a candidate for everything
 * within half its length. Here a pipe is as thin as it is, along a world
 * axis. Like the grids, this changes what an answer costs and never what it
 * is.
 */
export class BoxTree {
  /** Padded world extents, 3 per box: the larger of the stored and the tested box. */
  private readonly lo: Float64Array;
  private readonly hi: Float64Array;
  /** Box indices, each node of the tree a run of them; node k's children are 2k + 1 and 2k + 2. */
  private readonly items: Uint32Array;
  private readonly start: Int32Array;
  private readonly end: Int32Array;
  private readonly nodeLo: Float64Array;
  private readonly nodeHi: Float64Array;
  /** Boxes still standing under each node. */
  private readonly live: Int32Array;
  private readonly leafOf: Int32Array;
  private readonly gone: Uint8Array;
  private readonly stack: number[] = [];

  constructor(boxes: BoxTable, tested: TestedBoxes) {
    const n = boxes.count;
    const lo = new Float64Array(n * 3);
    const hi = new Float64Array(n * 3);
    const slack = prefilterSlack(tested, boxes);
    for (let i = 0; i < n; i++) {
      const h0 = Math.max(boxes.half[i * 3], tested.qh[i * 3]);
      const h1 = Math.max(boxes.half[i * 3 + 1], tested.qh[i * 3 + 1]);
      const h2 = Math.max(boxes.half[i * 3 + 2], tested.qh[i * 3 + 2]);
      const pad = TREE_PAD * (h0 + h1 + h2) + slack;
      for (let a = 0; a < 3; a++) {
        const A = boxes.axes;
        const ext = Math.abs(A[i * 9 + a]) * h0 + Math.abs(A[i * 9 + 3 + a]) * h1 + Math.abs(A[i * 9 + 6 + a]) * h2 + pad;
        lo[i * 3 + a] = boxes.centre[i * 3 + a] - ext;
        hi[i * 3 + a] = boxes.centre[i * 3 + a] + ext;
      }
    }
    let nodes = 1;
    for (let run = n; run > LEAF; run = Math.ceil(run / 2)) nodes = nodes * 2 + 1;
    this.lo = lo;
    this.hi = hi;
    this.items = new Uint32Array(n);
    for (let i = 0; i < n; i++) this.items[i] = i;
    this.start = new Int32Array(nodes);
    this.end = new Int32Array(nodes);
    this.nodeLo = new Float64Array(nodes * 3);
    this.nodeHi = new Float64Array(nodes * 3);
    this.live = new Int32Array(nodes);
    this.leafOf = new Int32Array(n);
    this.gone = new Uint8Array(n);
    this.build(0, 0, n, boxes.centre);
  }

  private build(node: number, start: number, end: number, centre: Float64Array): void {
    const { lo, hi, items, nodeLo, nodeHi } = this;
    this.start[node] = start;
    this.end[node] = end;
    this.live[node] = end - start;
    // Split the axis whose centres spread widest FOR the room the boxes take
    // up along it: parallel pipes are split across, never along.
    let axis = 0;
    let best = -1;
    for (let a = 0; a < 3; a++) {
      let l = Infinity;
      let h = -Infinity;
      let cl = Infinity;
      let ch = -Infinity;
      for (let q = start; q < end; q++) {
        const o = items[q] * 3 + a;
        if (lo[o] < l) l = lo[o];
        if (hi[o] > h) h = hi[o];
        if (centre[o] < cl) cl = centre[o];
        if (centre[o] > ch) ch = centre[o];
      }
      nodeLo[node * 3 + a] = l;
      nodeHi[node * 3 + a] = h;
      const spread = h > l ? (ch - cl) / (h - l) : 0;
      if (spread > best) {
        best = spread;
        axis = a;
      }
    }
    if (end - start <= LEAF) {
      for (let q = start; q < end; q++) this.leafOf[items[q]] = node;
      return;
    }
    // The median along that axis, by quickselect.
    const mid = (start + end) >> 1;
    let a = start;
    let b = end - 1;
    while (a < b) {
      const pivot = centre[items[(a + b) >> 1] * 3 + axis];
      let i = a;
      let j = b;
      while (i <= j) {
        while (centre[items[i] * 3 + axis] < pivot) i++;
        while (centre[items[j] * 3 + axis] > pivot) j--;
        if (i > j) break;
        const t = items[i];
        items[i++] = items[j];
        items[j--] = t;
      }
      if (mid <= j) b = j;
      else if (mid >= i) a = i;
      else break;
    }
    this.build(node * 2 + 1, start, mid, centre);
    this.build(node * 2 + 2, mid, end, centre);
  }

  /** Take box `i` out of every later query; removing it twice is fine. */
  remove(i: number): void {
    if (this.gone[i] === 1) return;
    this.gone[i] = 1;
    for (let node = this.leafOf[i]; ; node = (node - 1) >> 1) {
      this.live[node]--;
      if (node === 0) return;
    }
  }

  /** Every standing box whose extents meet box `i`'s, each once, in no order a caller may read. */
  query(i: number, out: number[]): number[] {
    out.length = 0;
    const { lo, hi, nodeLo, nodeHi, stack } = this;
    const x0 = lo[i * 3];
    const y0 = lo[i * 3 + 1];
    const z0 = lo[i * 3 + 2];
    const x1 = hi[i * 3];
    const y1 = hi[i * 3 + 1];
    const z1 = hi[i * 3 + 2];
    stack.length = 0;
    stack.push(0);
    while (stack.length > 0) {
      const node = stack.pop()!;
      const o = node * 3;
      if (this.live[node] === 0) continue;
      if (nodeLo[o] > x1 || nodeHi[o] < x0 || nodeLo[o + 1] > y1 || nodeHi[o + 1] < y0 || nodeLo[o + 2] > z1 || nodeHi[o + 2] < z0) continue;
      if (this.end[node] - this.start[node] > LEAF) {
        stack.push(node * 2 + 1, node * 2 + 2);
        continue;
      }
      for (let q = this.start[node]; q < this.end[node]; q++) {
        const j = this.items[q];
        const p = j * 3;
        if (this.gone[j] === 1) continue;
        if (lo[p] > x1 || hi[p] < x0 || lo[p + 1] > y1 || hi[p + 1] < y0 || lo[p + 2] > z1 || hi[p + 2] < z0) continue;
        out.push(j);
      }
    }
    return out;
  }
}
