/**
 * `boxContact`: the CONTEXT QUERY of a split grammar, as one node. For
 * every box in one set (the queries), does it overlap, touch, contain or
 * sit inside any box of another set (the targets)? The answer is written
 * onto the query points as attributes, and nothing else changes.
 *
 * WHAT IT REPLACES. The brick house asks "is anything standing in front of
 * this window?" with four nodes: a probe point moved half a stud out of the
 * wall, a direction attribute for the fan, a `pathCoverage` ray fan with
 * near = far = 0 (rays of no length, so a fan of containment tests), and an
 * occluder cloud whose P had to be moved to each box's centre because the
 * ray test reads boxes as P plus a size. The fan needed a ray per stud of
 * the widest opening, and `rayCount` takes no field, so it was sized for
 * the param's MAXIMUM. Those four are one box-against-boxes question, and
 * this node asks it directly: the bay's own box, its outward face pushed
 * half a stud out and the rest pulled in to the opening (`marginMin` /
 * `marginMax`, one face each), against the occluders' own boxes. Measured
 * on the house (graph 102 -> 99 nodes): with "touch" and those two margins
 * built from the old probe's own expression, 0 of 924 bays over 20 seeds
 * change, and the bricks, studs and pots are identical. The bay's whole
 * box grown symmetrically is NOT that query (it spans the storey, so a
 * lower roof under the sill blocks it: 44 of 924 bays change). The
 * chimney's "shadow" box stays: it is a keep-out volume on the TARGET side,
 * reaching below the stack, which no margin on the query can express.
 * "touch" is right for a zero-thickness probe; for a solid query box,
 * "overlap", or a box stacked on the one below touches it.
 *
 * ONE READING OF A BOX. boundsMin/boundsMax are an extent in the point's
 * own frame, placed by P, rot and scale exactly as spawnInstances places a
 * mesh (world = P + rot * (scale * corner)). There is no other frame to
 * choose: the `queryFrame` / `targetFrame` params that once offered a
 * "world" reading (corners as world coordinates, the transform ignored)
 * are gone, and a graph that still sets them is refused naming the
 * removal. Three regimes per pair, decided per pair from the two points'
 * stored transforms, never from a param:
 *
 * 1. SAME FRAME: bit-identical P, rot and scale, no scale component 0 —
 *    every piece of one grammar root. Overlap, touch, contain and inside
 *    are invariant under one shared invertible affine map, so the pair is
 *    tested on the STORED LOCAL corners with the aligned arithmetic and no
 *    band, exactly, whatever the shared rotation and (non-uniform) scale;
 *    its `pairs` region and face frame are written in that frame. A zero
 *    scale is singular (boxes apart in local can coincide in the world),
 *    so such a pair goes to regime 2.
 * 2. DIFFERENT FRAMES: the world test below, on world centres and axes.
 *    Where both transforms are pure translations (rot normalizes to exactly
 *    the identity, scale exactly 1) the pair also gets a region and a face
 *    frame, written in the QUERY's frame: the target's corners moved by
 *    P_t - P_q in f64 and rounded once — two lots meeting at a party wall.
 * 3. Any other pair has no region (two oriented boxes meet in a polytope).
 *
 * MARGINS are in the box's OWN units, applied to the stored box before its
 * transform, so a scale scales them — offsetBox's margins, which are
 * "boxContact's margins applied to the box itself". At scale +-1, every
 * grammar's case, the world arithmetic is bit-identical to the old
 * world-unit margins. The NEAREST target is always measured between WORLD
 * centres, since one query's hits can mix regimes.
 *
 * THE TESTS ARE EXACT, rotated boxes included: the overlap and touch modes
 * are the separating-axis test on all fifteen axes of two oriented boxes,
 * and the containment modes are the support-extent test along the outer
 * box's three axes, which is exact for a box in a box. Two
 * approximations exist on the ORIENTED path only, each stated where it
 * lives, in `boxTable.ts` with the tests themselves (`pruneBoxes` shares
 * them): near-parallel edge axes (`PARALLEL_EPS`) and the boundary band
 * that reads a contact as a contact through rounding (`BOUNDARY_REL`).
 *
 * ACCELERATION is a uniform grid per size class of target (`buildLevels`),
 * so a mix of sizes stays near linear. It is `boxTable.ts`'s own `CellIndex`
 * rather than `src/spatial`'s `UniformGrid`: that one keys its cells by
 * STRING, and at 160k boxes its lookups were 68% of the cook and grew
 * faster than the count (measured: x2.5 to x3 per doubling); numeric keys
 * in an open-addressed table with the members laid out per cell do not.
 * KNOWN COST: a query whose reach is far beyond a level's cell (sized from
 * the MEDIAN query) and which lands inside that level's occupied range
 * reads every target of the level, so many giant queries among many small
 * targets are O(giant queries x targets). Over empty space they cost
 * nothing: the walk is clamped to the occupied cells' range.
 * The grids change what an answer COSTS and never what it is — the
 * prefilter is a bounding-sphere inequality, sound by the triangle
 * inequality, with a slack that only ever admits more candidates.
 *
 * DETERMINISM. Nothing is drawn and nothing is accumulated in floating
 * point. A query's count is the number of distinct targets that pass, and
 * its nearest target is the lowest index among the hits within a tie band
 * of the least centre distance (`NEAREST_TIE_REL`), so neither depends on
 * the order the grids hand candidates over.
 *
 * THE PAIRS. `targetAttr` names ONE target per query, so a floor plan
 * cannot ask "which wall do these two rooms share" of it. The `pairs` pin
 * (on demand: built only when wired or declared, see `PinDef.onDemand`)
 * is the whole relation, one point per (query, target) hit, sorted by
 * query and then target index so the grids' order never shows. Where a
 * pair has a region (regimes 1 and 2's translations, above) its box is the
 * intersection of the two boxes as tested, in the QUERY's frame, and under
 * "touch" a contact across exactly one face carries that face's frame in
 * shellSplit's vocabulary, so placeBox's "face" frame puts a door on every
 * shared wall (`writePairs`). Other pairs write no region: two oriented
 * boxes intersect in a convex polytope, which a box would misstate. `out`
 * is computed before and apart from any of this, so it is the same bytes
 * whether `pairs` is read or not.
 */
import { canonicalOneOf } from "../diagnostics/canonical.js";
import { Geometry } from "../data/index.js";
import { resizeForOverwrite } from "../data/overwrite.js";
import { STANDARD_POINT_ATTRS } from "../data/points.js";
import { deriveGeometry } from "../data/derive.js";
import { makeGeometryItem } from "../graph/index.js";
import { hashCombine } from "../random/index.js";
import {
  type BoxTable,
  type FrameIds,
  type ModeCode,
  TOUCH,
  type TestedBoxes,
  buildBoxes,
  buildLevels,
  exclusionKeys,
  levelReach,
  pairMeets,
  prefilterSlack,
  storedRadii,
  testedBoxes,
} from "./boxTable.js";
import { FACE_ALONG, FACE_ALONG_SIGN, faceCodeOf } from "./faceFrame.js";
import type {
  BoxContactInputs,
  BoxContactOutputs,
  BoxContactParams,
} from "./params.generated.js";
import { standardNode } from "./registry.js";
import {
  CANCEL_STRIDE,
  requireFinitePlainParam,
  requireGeometry,
  requireReportSlot,
  requireVec3Column,
  resolveOn,
} from "./util.js";

// Generated from the param schemas below; see params.generated.ts.
export type { BoxContactParams } from "./params.generated.js";

const NODE = "boxContact";

/** In the order of `boxTable.ts`'s mode codes: a mode's index here is its code. */
const MODES = ["overlap", "touch", "contain", "inside"] as const;

/**
 * Params this node no longer has, each with why and what to do: the
 * registry's `removedParams`, so a graph file that still sets one is
 * refused on load naming the removal, and the direct-call check in
 * execute.
 */
const REMOVED_PARAMS = {
  queryFrame:
    'boxContact reads every box one way now, as an extent in its point\'s own frame (world = P + rot * (scale * corner)), the reading of every box node. "local" was that reading; "world" (corners as world coordinates, P, rot and scale ignored) reads the same for a point at the origin with no rotation or scale. Delete the param. A box whose corners were WORLD corners (the old "world" reading) on a point at P with the identity rot and scale 1 is re-expressed about P with transformBox translate mul(-1, attribute("P", 3)), or by setting P to [0, 0, 0]; one whose point also carries a rot or a scale needs them reset to the identity and [1, 1, 1] as well, since "world" ignored them.',
  targetFrame:
    'boxContact reads every box one way now, as an extent in its point\'s own frame (world = P + rot * (scale * corner)), the reading of every box node. "local" was that reading; "world" (corners as world coordinates, P, rot and scale ignored) reads the same for a point at the origin with no rotation or scale. Delete the param. A box whose corners were WORLD corners (the old "world" reading) on a point at P with the identity rot and scale 1 is re-expressed about P with transformBox translate mul(-1, attribute("P", 3)), or by setting P to [0, 0, 0]; one whose point also carries a rot or a scale needs them reset to the identity and [1, 1, 1] as well, since "world" ignored them.',
} as const;

/**
 * NEAREST-TARGET TIES. Two targets at the same true distance from a rotated
 * query come out of the rotation ~1e-16 apart, so "ties go to the lowest
 * index" needs a band, and the band is scaled like the error it absorbs. A
 * centre coordinate of magnitude C carries a rounding error d ~ eps * C, so
 * a squared distance D = |delta|^2 is off by about 2 * sqrt(D) * d + d^2.
 * The band is therefore REL * (D + 2 * C * sqrt(D)) + (REL * C)^2, with
 * D the least squared distance, C the largest coordinate of the query's
 * centre, and REL = 1e-12, some 4500 times eps. Squared distances inside it
 * count as equal, and the lowest index among them wins. A band of
 * REL * (D + C^2) was too wide: it grew with C^2 rather than C * sqrt(D),
 * so at C = 1000 a target 50% farther, a tenth of a millimetre out, tied
 * with the nearer one and could win.
 */
const NEAREST_TIE_REL = 1e-12;

/**
 * The ceiling on the `pairs` output, in pairs, set by BYTES: the same
 * memory the library already lets one node emit as a point cloud.
 * repeatPoints, splitBox, boxesToMesh and applyRules cap their output at
 * 2^22 points, at least 88 bytes each (the standard columns: P 12,
 * rot 16, scale 12, density 4, boundsMin 12, boundsMax 12, color 16,
 * seed 4), so ~369 MB at the least. A pair point is those 88 plus, at
 * most (under "touch", where every pair carries the frame), the six columns this
 * node adds: queryIndex and targetIndex i32 (8), outward
 * f32 x 3 (12), outAxis, alongAxis and alongSign i32 (12) — 120 bytes.
 * 3 * 2^20 pairs is therefore ~377 MB of output, plus the PairBuffer's
 * two i32 columns while it collects (8 bytes a pair, its doubling clamped
 * to this ceiling so it never over-allocates past it): ~400 MB at most.
 *
 * It was 2^20, segmentCrossings' cap, which refused an ordinary input: a
 * 40 x 40 x 40 lattice of touching unit cubes under "touch" with
 * excludeSelf is (3 * 40 - 2)^3 - 40^3 = 1,579,032 ordered pairs (26
 * neighbours an interior cell, fewer on the shell). This admits that
 * lattice up to 50 x 50 x 50 (3,116,792 pairs). Indices stay well inside
 * i32, and every per-pair loop is linear, so nothing else assumed 2^20.
 */
const MAX_PAIRS = 3 * 1_048_576;

/** The `pairs` columns' default names; the frame four are shellSplit's. */
const PAIR_DEFAULT_NAMES = {
  pairQueryAttr: "queryIndex",
  pairTargetAttr: "targetIndex",
  pairOutwardAttr: "outward",
  pairOutAxisAttr: "outAxis",
  pairAlongAxisAttr: "alongAxis",
  pairAlongSignAttr: "alongSign",
} as const;

/** A growable i32 column for the pair list (SoA, never per-pair objects). */
class PairBuffer {
  q = new Int32Array(1024);
  t = new Int32Array(1024);
  count = 0;

  /** Append query `i`'s hits, SORTED by target index: the grids' order never shows. */
  push(i: number, hits: readonly number[]): void {
    const c = hits.length;
    const need = this.count + c;
    if (need > this.q.length) {
      let cap = this.q.length;
      while (cap < need) cap *= 2;
      // Doubling would overshoot the ceiling (4 Mi slots for a 3 Mi cap);
      // the caller refuses past MAX_PAIRS before pushing, so clamp to it.
      cap = Math.max(need, Math.min(cap, MAX_PAIRS));
      const q = new Int32Array(cap);
      const t = new Int32Array(cap);
      q.set(this.q.subarray(0, this.count));
      t.set(this.t.subarray(0, this.count));
      this.q = q;
      this.t = t;
    }
    this.t.set(hits, this.count);
    this.t.subarray(this.count, need).sort();
    this.q.fill(i, this.count, need);
    this.count = need;
  }
}

/**
 * The refusal past {@link MAX_PAIRS}, stating what the scan had found when
 * it stopped: `reached` pairs over the first `seen` of `n` queries, a LOWER
 * BOUND on the total (the rest are not scanned). It says boxes meet nearly
 * every target only of the queries it SCANNED, and only when those meet
 * more than nine in ten of the targets on average: a dense lattice of
 * neighbours reaches the ceiling with a few dozen targets a query, and one
 * huge query box early in the order says nothing about the queries after
 * it. A stricter mode is offered only under "touch", the one mode with a
 * stricter form of the same question.
 */
function pairCeilingError(reached: number, seen: number, n: number, m: number, touch: boolean, modeName: string): Error {
  const perQuery = reached / seen;
  const nearlyAll =
    perQuery > 0.9 * m
      ? ` — nearly all ${m} targets for each query scanned, which a margin on the scale of the layout produces`
      : "";
  const stricter = touch
    ? `, or mode "overlap" rather than "touch", which drops neighbours that only share a face, an edge or a corner`
    : "";
  return new Error(
    `${NODE}: output "pairs" refused: at least ${reached} (query, target) pairs, past its ceiling of ${MAX_PAIRS} (one point of up to 120 bytes a pair), found over the first ${seen} of ${n} query boxes on "in" against ${m} target boxes on "targets" in mode "${modeName}", ${perQuery.toFixed(1)} targets met per query on average${nearlyAll}. ` +
      `To fit: narrow what is tested — filter "in" or "targets" upstream (filterByExpression), or skip same-id pairs with "excludeAttr"; split the input into smaller regions and run one boxContact per region; ask a tighter question — a smaller "margin", "marginMin" or "marginMax"${stricter}; or, if per-query counts suffice, leave "pairs" unwired, set "countAttr" (or "targetAttr") and read it on "out".`,
  );
}

/** The pair columns' names, as the params carry them; "" writes none (the frame four only). */
type PairNames = Pick<
  BoxContactParams,
  "pairQueryAttr" | "pairTargetAttr" | "pairOutwardAttr" | "pairOutAxisAttr" | "pairAlongAxisAttr" | "pairAlongSignAttr"
>;

/**
 * The `pairs` cloud: one point per (query, target) hit, in the buffer's
 * order (query index, then target index). `frame` (mode "touch", decided
 * once in execute) writes the face-frame columns on EVERY pair, with the
 * no-face values where a pair has no single face.
 *
 * THE REGION, per pair, by its regime (see the file header): in regime 1
 * (one shared frame) the region is the intersection of the query box AS
 * TESTED (margins applied) and the target box, per axis [max of the mins,
 * min of the maxes], on their stored local numbers, and the pair point
 * carries the QUERY's P, rot and scale; in regime 2 between two pure
 * translations the same, in the QUERY's frame, the target's corners moved
 * by P_t - P_q in f64 and rounded once, with the flush decision taken from
 * the world test's own numbers. An axis is FLUSH when the test's own
 * comparison sat at equality there, |d| = ha + hb with ha + hb > 0 (the
 * same numbers the aligned test compared, so the region and the answer
 * cannot disagree): the boxes meet on a plane, and the region is put ON
 * the TARGET's face, read from its stored f32 corner (shifted, in regime
 * 2), so it is flat however the query's margins rounded. The flush
 * DECISION is the test's rounded f64 arithmetic, exact while the terms on
 * an axis (P, the corners, the margins) lie within about 2^29 of each
 * other; past that it can read an exact shared face as apart or a one-ulp
 * gap as touching, and the pair and its frame follow the test, not the
 * reals. Two flat boxes in one plane (ha + hb = 0) are not flush there:
 * neither lies beside the other. Rounding a margin cannot invert a region
 * by more than an ulp, and such an axis collapses to its midpoint rather
 * than being written inside out.
 *
 * THE FACE FRAME exists exactly when a pair has a region and ONE axis is
 * flush, the query's face on that side touching the target across it:
 * outward = the query's face normal toward the target, and along as
 * shellSplit gives the wall facing that way (x for the z walls, the floor
 * and the ceiling; z for the x walls; signed so along x up = outward), so
 * placeBox's "face" frame reads it as it reads a shellSplit wall — in the
 * pair point's frame, the query's. Two or three flush axes are an edge or
 * a corner, and none is boxes that cross: [0, 0, 0], -1, -1, 0, as
 * shellSplit writes on a cell with no face.
 *
 * ANY OTHER PAIR (different frames, not both translations) has no region:
 * a zero box at the midpoint of the two world centres as tested, identity
 * rot and unit scale.
 */
function writePairs(
  pairs: PairBuffer,
  names: PairNames,
  frame: boolean,
  tq: TestedBoxes,
  T: BoxTable,
  targets: Geometry,
  seed: number,
  checkCancelled: () => void,
): Geometry {
  const { Q, qc, qh, lqc, lqh } = tq;
  // A non-empty pair list implies a non-empty target cloud, whose bounds
  // columns buildBoxes checked to be f32 tuple 3.
  const tBoundsLo = (T.count > 0 ? targets.attrs.point.require("boundsMin").data : new Float32Array(0)) as Float32Array;
  const tBoundsHi = (T.count > 0 ? targets.attrs.point.require("boundsMax").data : new Float32Array(0)) as Float32Array;
  const k = pairs.count;
  // createPointCloud(k) at EXACT capacity: `resize` doubles, which would
  // leave up to half of every column unused (1,579,032 pairs took 2^21 slots,
  // 159 bytes a pair rather than 120). The set holds no column when it is
  // sized, so resizeForOverwrite only fixes the number, and each `add`
  // below fills its default over all k elements as createPointCloud does.
  const geo = new Geometry();
  resizeForOverwrite(geo.attrs.point, k);
  for (const spec of STANDARD_POINT_ATTRS) geo.attrs.point.add(spec.name, spec.type, spec.tupleSize, spec.defaultValue);
  const pts = geo.attrs.point;
  const P = pts.require("P").writable() as Float32Array;
  const rotOut = pts.require("rot").writable() as Float32Array;
  const scaleOut = pts.require("scale").writable() as Float32Array;
  const lo = pts.require("boundsMin").writable() as Float32Array;
  const hi = pts.require("boundsMax").writable() as Float32Array;
  const seeds = pts.require("seed").writable() as Uint32Array;
  const qOut = pts.replace(names.pairQueryAttr, "i32", 1, -1).writable() as Int32Array;
  const tOut = pts.replace(names.pairTargetAttr, "i32", 1, -1).writable() as Int32Array;
  const outw = frame && names.pairOutwardAttr !== "" ? (pts.replace(names.pairOutwardAttr, "f32", 3, [0, 0, 0]).writable() as Float32Array) : null;
  const oAxis = frame && names.pairOutAxisAttr !== "" ? (pts.replace(names.pairOutAxisAttr, "i32", 1, -1).writable() as Int32Array) : null;
  const aAxis = frame && names.pairAlongAxisAttr !== "" ? (pts.replace(names.pairAlongAxisAttr, "i32", 1, -1).writable() as Int32Array) : null;
  const aSign = frame && names.pairAlongSignAttr !== "" ? (pts.replace(names.pairAlongSignAttr, "i32", 1, 0).writable() as Int32Array) : null;
  const tc = T.centre;
  const th = T.half;
  for (let w = 0; w < k; w++) {
    if ((w & (CANCEL_STRIDE - 1)) === 0) checkCancelled();
    const i = pairs.q[w];
    const j = pairs.t[w];
    qOut[w] = i;
    tOut[w] = j;
    seeds[w] = hashCombine(seed, i, j);
    const i3 = i * 3;
    const j3 = j * 3;
    const same = Q.frame[i] === T.frame[j] && Q.invertible[i] === 1;
    const shifted = !same && Q.translation[i] === 1 && T.translation[j] === 1;
    if (!same && !shifted) {
      // Oriented boxes in different frames: no region. A zero box at the
      // midpoint of the two world centres as tested, identity rot and unit
      // scale (the cloud's defaults).
      for (let a = 0; a < 3; a++) P[w * 3 + a] = Math.fround(0.5 * (qc[i3 + a] + tc[j3 + a]));
      continue;
    }
    // The pair point is in the QUERY's frame.
    for (let a = 0; a < 3; a++) {
      P[w * 3 + a] = Q.P[i3 + a];
      scaleOut[w * 3 + a] = Q.scale[i3 + a];
    }
    for (let a = 0; a < 4; a++) rotOut[w * 4 + a] = Q.rot[i * 4 + a];
    let flushCount = 0;
    let faceAxis = -1;
    let faceSide = 0;
    for (let a = 0; a < 3; a++) {
      // The test's own numbers: d = tc - qc and ha + hb — local in regime 1,
      // world in regime 2 (where, both being translations, world = local + P).
      const d = same ? T.localCentre[j3 + a] - lqc[i3 + a] : tc[j3 + a] - qc[i3 + a];
      const ha = same ? lqh[i3 + a] : qh[i3 + a];
      const hb = same ? T.localHalf[j3 + a] : th[j3 + a];
      const reach = ha + hb;
      // The target's STORED corners, not tc -/+ hb: lo + hi is not exact in
      // f64 once the two differ by ~29 bits of magnitude, so the rebuilt
      // face could miss the stored one (found by the independent review:
      // x [1e-7, 1000] came back at 9.999996564e-8). In regime 2 they are
      // moved into the query's frame by the difference of the two P.
      const shift = same ? 0 : T.P[j3 + a] - Q.P[i3 + a];
      const tLo = same ? tBoundsLo[j3 + a] : tBoundsLo[j3 + a] + shift;
      const tHi = same ? tBoundsHi[j3 + a] : tBoundsHi[j3 + a] + shift;
      let l = Math.max(lqc[i3 + a] - lqh[i3 + a], tLo);
      let h = Math.min(lqc[i3 + a] + lqh[i3 + a], tHi);
      if (reach > 0 && Math.abs(d) === reach) {
        flushCount++;
        faceAxis = a;
        faceSide = d > 0 ? 1 : -1;
        l = h = d > 0 ? tLo : tHi;
      } else if (h < l) {
        l = h = 0.5 * (l + h);
      }
      lo[w * 3 + a] = Math.fround(l);
      hi[w * 3 + a] = Math.fround(h);
    }
    if (!frame) continue;
    const face = flushCount === 1;
    if (outw !== null && face) outw[w * 3 + faceAxis] = faceSide;
    if (oAxis !== null) oAxis[w] = face ? faceAxis : -1;
    // shellSplit's along for the wall facing that way (faceFrame.ts' face
    // table): x for the z walls (sign = the side: south -1, north +1), z
    // for the x walls (west +1, east -1), x for the floor and the ceiling
    // (+1) — along x up = outward on every face.
    const code = face ? faceCodeOf(faceAxis, faceSide) : -1;
    if (aAxis !== null) aAxis[w] = face ? FACE_ALONG[code] : -1;
    if (aSign !== null) aSign[w] = face ? FACE_ALONG_SIGN[code] : 0;
  }
  return geo;
}

/** Per-query contact with a set of target boxes: hit flag, count, nearest. */
export const boxContact = standardNode<BoxContactParams, BoxContactInputs, BoxContactOutputs>({
  type: NODE,
  category: "point op",
  removedParams: REMOVED_PARAMS,
  description:
    "Asks, for every BOX on the `in` pin (the QUERIES), whether it meets any box on the `targets` pin, and writes the answer onto the query points as attributes: `hitAttr` a bool (any target met), `countAttr` an i32 (how many distinct targets), `targetAttr` an i32 (the index of the met target whose WORLD centre is nearest the world centre of the query box as tested, -1 for none). Nothing else changes — same points, same order, same topology, every attribute carried — so the usual next step is a filter or a relabel on the flag (to keep only the winner where the boxes of ONE cloud overlap each other, use pruneBoxes, which resolves the contest by priority with this node's own overlap test). This is the CONTEXT QUERY of a split grammar (the occlusion query of the shape-grammar literature, and the box form of a point-in-volume or group-by-bounding-object test): is this window blocked by a neighbour or a chimney, does this bay cross any box of another set, is this room inside the lot. A BOX is a point's standard `boundsMin`/`boundsMax`, an extent in the point's OWN frame — the one reading every box node gives it — mapped through P, rot and scale exactly as spawnInstances places a mesh (world = P + rot * (scale * corner)), so a rotated box is tested as the ORIENTED box it is (rot is normalized first, so a non-unit quaternion places the box rigidly where spawnInstances' matrix would also scale it; a missing rot is the identity and a missing scale 1). TWO BOXES IN ONE FRAME — their points' P, rot and scale bit-identical, with no scale component 0, which is every pair of pieces of one grammar root — are compared IN THAT FRAME, on their stored corners, exactly and with no tolerance band, whatever the shared rotation and scale (overlap, touch, contain and inside do not change under one shared invertible map), so a rotated building's rooms meet as they do unrotated. Boxes in different frames are compared in the world. THE MODE (`mode`) is the question: \"overlap\" — the two boxes CROSS: on every separating direction their extents overlap by more than zero, so boxes that only share a face, an edge or a corner do NOT overlap (two neighbouring grammar cells are not overlapping), while a zero-thickness box passing through a solid one does; \"touch\" — the same test closed, so sharing a face, edge or corner COUNTS (the party-wall neighbour); \"contain\" — the target lies wholly inside the query, boundary included; \"inside\" — the query lies wholly inside the target, boundary included. THE TESTS ARE EXACT for oriented boxes too — the separating-axis test on all fifteen axes for overlap and touch, the support extent along the outer box's three axes for contain and inside — with two stated approximations that apply only to a pair in DIFFERENT frames where a box is ROTATED: a cross axis of two edges within 1e-6 rad of parallel is skipped as rounding noise, which can only turn \"apart\" into \"meet\", across a gap of at most about 1e-6 of the boxes' size; and a gap or an overlap within 1e-12 of the pair's scale (its largest centre coordinate plus both boxes' half-extents), on any axis, is read as EXACT contact in both directions — \"touch\" accepts it and \"overlap\" rejects it — so two boxes under one P and rot that share a face share it under every rotation rather than as rounding decides. Same-frame pairs, and pairs whose boxes both lie along the world axes (no rotation, or a half turn), are compared with no tolerance band, in f64 from each box's centre and half-extent: exact while the terms summed on an axis (P, the corners, the margins) lie within about 2^29 of each other; past that, rounding can read an exact shared face as apart, or a one-ulp gap as touching. THE MARGINS move the QUERY box's faces before the test, per query point, in the BOX'S OWN UNITS along its own three axes — applied to the stored box before its transform, so a scale scales them, as offsetBox's margins (offsetBox margin m and then this node with margin 0 asks what margin m asks here) — and leave the point's own bounds untouched. `margin` GROWS BOTH faces of each axis: margin 0.5 with \"touch\" asks \"is any target within half a unit of this box, measured per axis\" — a box-shaped neighbourhood, not a rounded one; a vec3 gives each axis its own reach, and a scalar field broadcasts to all three. `marginMin` and `marginMax` move ONE face each — the face on the boundsMin side and the face on the boundsMax side — signed, so they reach out of one face only (a wall whose outside is -z: marginMin vec(0, 0, 2) looks two units out of the front and not into the house behind it), shift the box (marginMin -d with marginMax +d moves it d), or carve the query down to a probe of its own: the window test is the bay's box with its outward face pushed half a stud out, its inward face pulled to meet it, and its sides and height pulled in to the opening, all as fields reading the bay's box names and attributes. The three add: the min face moves out by margin + marginMin, the max face by margin + marginMax. A NEGATIVE total shrinks the query, which is how a containment test tolerates a sliver (\"inside\" with margin -0.01), and a query shrunk past nothing on any axis is EMPTY and meets nothing in every mode. EXCLUSION: `excludeAttr` names a tuple-1 attribute present on BOTH inputs, and a target whose value EQUALS the query's is skipped — the bay that must not count its own wall carries its wall's id (write one with setAttribute before the split; splitBox carries every attribute onto its pieces), and siblings or one parent are excluded the same way. Numbers compare by value whatever their numeric type (NaN never equals anything); strings compare by text, so the two inputs' string tables may differ. `excludeSelf` skips target i for query i, for one cloud wired to BOTH pins (\"does this box overlap any OTHER box of its set\"); it is refused when the two inputs have different point counts, since they cannot then be one cloud. STAGING: query against an EARLIER stage — another branch's finished output, or an applyRules `trail` (the consumed ancestors, whose boxes are the blocks and storeys a later stage needs) — never against the frontier still being rewritten. DETERMINISM: nothing is drawn, nothing is accumulated, and the nearest target is the LOWEST INDEX among the hits whose squared WORLD centre distance ties with the least (world always, since one query's hits may be in several frames), within a band scaled like the rounding a centre carries (1e-12 of the least squared distance plus 2e-12 of it times the query centre's largest coordinate), so the answers do not depend on the order the targets arrive in beyond that index, and a rotation's rounding cannot break a true tie. COST: near linear in the two counts for any mix of sizes — the targets are binned by centre into one uniform grid per SIZE CLASS (radii doubling), and each query reads each class's grid within its own half-diagonal plus that class's largest, a bounding-sphere bound (two boxes can meet only if their centres are within the sum of their half-diagonals) that changes the cost, never the answer. Under a partitioned cook it is exact given every target whose centre lies within the query's half-diagonal (margins included, measured from the moved centre) plus the largest target's half-diagonal. ERRORS name the pin and point: a box that is not finite or is inside out (min above max), a missing bounds pair, points without P; a graph that still sets the removed `queryFrame` or `targetFrame` is refused naming the removal. CPU ONLY, and deliberately not a GPU adopter: the margin is a value that decides a contact, and a device-rounded margin one ulp off flips a touching pair — the same reason filterByExpression keeps its predicate on the CPU. THE PAIRS: `targetAttr` names ONE met target per query, which cannot say WHICH wall two rooms share; the second output `pairs` is the whole relation — ONE POINT PER (query, target) PAIR that met, exactly the pairs `countAttr` counts (so there are as many as its sum), ORDERED by query index and then target index whatever order the grids found them in, each carrying the two indices as i32 (`pairQueryAttr`, `pairTargetAttr`; transferByIndex with either as its `index` reads that box's own attributes onto the pair) and a `seed` hashed from this node's seed and the two indices. When the two boxes SHARE A FRAME the pair point carries the QUERY's P, rot and scale and its BOX (boundsMin/boundsMax, in that frame) is the INTERSECTION of the query box as tested (margins applied) and the target box: under \"overlap\" the shared volume; under \"touch\" the SHARED REGION — the wall two rooms share comes out as that wall, FLAT on the axis they touch along and placed exactly on the target's face, a shared edge as a segment, a shared corner as a point; under \"contain\" the target's box, under \"inside\" the tested query's. Two boxes in DIFFERENT frames whose points are both pure translations (rot exactly the identity once normalized, scale exactly 1 — two lots meeting at a party wall) get the same region, in the QUERY's frame: the target's corners moved by the difference of the two P in f64 and rounded once. Under \"touch\" a pair with a region that meets across exactly ONE face — flush on one axis, by the test's own comparison — also carries that face's frame in shellSplit's vocabulary, FROM THE QUERY'S SIDE: `pairOutwardAttr` the query's outward face normal toward the target ([1, 0, 0] when the target lies on the query's +x side), `pairOutAxisAttr` its axis, and `pairAlongAxisAttr` / `pairAlongSignAttr` the along run shellSplit gives a wall facing that way, so placeBox in its \"face\" frame centres a door on every shared wall; an edge or a corner contact, or boxes that cross, carry [0, 0, 0], -1, -1 and 0, as shellSplit writes on a cell with no face. Any other pair in different frames has NO REGION — two oriented boxes intersect in a convex polytope, not a box — so its point sits at the midpoint of the two boxes' world centres as tested, with a zero box (boundsMin = boundsMax = [0, 0, 0], the zero box at its P), identity rot, unit scale and the no-face values. ONE CLOUD ON BOTH PINS (excludeSelf): under \"overlap\" and \"touch\" each unordered pair appears TWICE, as (i, j) and (j, i), each seen from its own query's side, and filterByExpression on lt(attribute(\"queryIndex\"), attribute(\"targetIndex\")) keeps each once — exact for boxes in one frame with no margins, where the test is one comparison mirrored; under \"contain\" and \"inside\" the relation is one-way, (i, j) without (j, i) unless the two boxes are equal, so that filter would drop every pair with i > j and is not the way to dedupe there. `pairs` is built only when something reads it (a connection or a declared output), and `out` is the same bytes either way. More than 3,145,728 pairs (about 377 MB at up to 120 bytes a pair, near the 369 MB of the 2^22-point ceiling repeatPoints and splitBox keep; a 50 x 50 x 50 lattice of touching cubes is 3,116,792 pairs under \"touch\" with excludeSelf) is refused, stating the pairs found so far, the ceiling, the two box counts and the mode, and the ways to fit: filter or split the input, a smaller margin, \"overlap\" in place of \"touch\", or `countAttr` on `out` in place of `pairs`.",
  inputs: [
    { name: "in", kind: "geometry" },
    { name: "targets", kind: "geometry" },
  ],
  outputs: [
    { name: "out", kind: "geometry" },
    { name: "pairs", kind: "geometry", onDemand: true },
  ],
  params: {
    mode: {
      type: "enum",
      enum: [...MODES],
      default: "overlap",
      description:
        'The question asked of each (query, target) pair. "overlap": the boxes CROSS — sharing only a face, an edge or a corner is NOT an overlap, so neighbouring grammar cells that tile a block do not overlap each other. "touch": the closed test — they overlap OR share a face, edge or corner; with a margin, "within that distance along each of the query\'s axes". "contain": the target lies wholly inside the (grown) query, boundary included. "inside": the (grown) query lies wholly inside the target, boundary included. Decided once per cook.',
    },
    margin: {
      type: "vec3",
      default: [0, 0, 0],
      acceptsField: true,
      description:
        "How far the QUERY box is GROWN on BOTH sides along each of its own three axes before the test, in the box's OWN units [x, y, z]: applied to the stored box before its point's transform, so a scale scales it (offsetBox's margin, with its meaning). 0 tests the box as it is. As a FIELD it is resolved per QUERY point — a scalar broadcasts to all three axes — so each query can reach as far as it needs. vec(0, 0, 2) on a wall running along x grows both its faces, the inside one too; to reach out of ONE face, use marginMin or marginMax instead. NEGATIVE shrinks the query: \"inside\" with a small negative margin tolerates a sliver of overhang, and \"overlap\" with one ignores a contact shallower than it. Adds to marginMin and marginMax. A query whose size after all three is below zero on any axis is EMPTY and meets nothing, in every mode. Must be finite.",
    },
    marginMin: {
      type: "vec3",
      default: [0, 0, 0],
      acceptsField: true,
      description:
        "How far the query box's MIN-SIDE face — the one its boundsMin corner is on, along each of its own axes — moves OUT before the test, in the box's own units [x, y, z] (scaled with it), on top of `margin`. Signed: positive reaches out of that face only, negative pulls it in, and with marginMax it can shift the box (marginMin -d, marginMax +d moves it d along the axis) or carve a probe out of it. A wall whose outside is -z looks two units out of its front, and not into the house, with marginMin vec(0, 0, 2). As a FIELD it is resolved per QUERY point and may read the query's box names: the window probe half a stud in front of a south wall, flattened onto the outside, is marginMin vec(0, 0, 0.5) with marginMax vec(0, 0, -0.5 - box(\"sz\")), plus whatever pulls the sides in to the opening. The side is the box's own, before its scale's sign: under a negative scale the boundsMin side is still the one this moves. Must be finite.",
    },
    marginMax: {
      type: "vec3",
      default: [0, 0, 0],
      acceptsField: true,
      description:
        "How far the query box's MAX-SIDE face — the one its boundsMax corner is on, along each of its own axes — moves OUT before the test, in the box's own units [x, y, z] (scaled with it), on top of `margin`. Signed, with the same readings as marginMin, mirrored: a wall whose outside is +z reaches out of its front with marginMax vec(0, 0, 2). As a FIELD it is resolved per QUERY point. Must be finite.",
    },
    excludeAttr: {
      type: "string",
      default: "",
      description:
        'OPT-IN: the name of a tuple-1 point attribute present on BOTH inputs; a target whose value EQUALS the query\'s is skipped, as if absent. This is how a bay does not count its own wall (give the wall an id before splitting it — splitBox carries every attribute onto its pieces — and give the targets the same column), and how siblings or the children of one parent ignore each other. Numbers compare by value across numeric types (i32, u32, f32, bool), and NaN never equals anything; strings compare by TEXT, so the two inputs\' string tables need not agree. A string on one side and a number on the other is refused. Empty (the default) excludes nothing.',
    },
    excludeSelf: {
      type: "bool",
      default: false,
      description:
        "Skip target i for query i: for ONE cloud wired to both pins, asking whether each box meets any OTHER box of its own set. Refused when the two inputs have different point counts, since they cannot then be one cloud. With two different clouds of equal size it silently pairs them by index, so leave it off there.",
    },
    hitAttr: {
      type: "string",
      default: "contact",
      description:
        "Name of the bool point attribute (tuple 1) receiving whether the query met at least one target. A REPORTING SLOT: an existing bool tuple-1 column of that name is reset and rewritten, one of any other shape is refused rather than destroyed. Empty writes no flag (then countAttr or targetAttr must be set).",
    },
    countAttr: {
      type: "string",
      default: "",
      description:
        "OPT-IN: name of the i32 point attribute (tuple 1) receiving how many DISTINCT targets the query met (exclusions not counted). Worth writing when the question is how crowded a box is rather than whether it is clear. A reporting slot on the same terms as hitAttr. Empty (the default) writes none.",
    },
    targetAttr: {
      type: "string",
      default: "",
      description:
        "OPT-IN: name of the i32 point attribute (tuple 1) receiving the INDEX, in the targets input, of the met target whose box's WORLD centre is nearest the world centre of the query box AS TESTED (after its margins), ties — distances equal within a band scaled like the centres' rounding (see the node description), so a rotation's rounding cannot decide one — to the lowest index, or -1 when none was met. Feed it to transferByIndex as `index` to read that target's own attributes — its label, its id, its colour. A reporting slot on the same terms as hitAttr. Empty (the default) writes none.",
    },
    pairQueryAttr: {
      type: "string",
      default: PAIR_DEFAULT_NAMES.pairQueryAttr,
      description:
        "Name of the i32 point attribute on the `pairs` output receiving each pair's QUERY index — the ordinal of its box on the `in` pin. Required: the two indices are what a pair IS. The pairs are sorted by it first. Feed it to transferByIndex as `index`, with the queries as `source`, to read the query's own attributes (a room's label, its id). It may not be one of the standard point columns the cloud already carries (P, rot, scale, density, boundsMin, boundsMax, color, seed), nor a name another pair param uses.",
    },
    pairTargetAttr: {
      type: "string",
      default: PAIR_DEFAULT_NAMES.pairTargetAttr,
      description:
        "Name of the i32 point attribute on the `pairs` output receiving each pair's TARGET index — the ordinal of its box on the `targets` pin; within one query the pairs run in increasing target index. Required, and on the same terms as pairQueryAttr. With one cloud on both pins under \"overlap\" or \"touch\", lt(attribute(\"queryIndex\"), attribute(\"targetIndex\")) in a filterByExpression keeps each unordered pair once (\"contain\" and \"inside\" are one-way, so there it would drop pairs).",
    },
    pairOutwardAttr: {
      type: "string",
      default: PAIR_DEFAULT_NAMES.pairOutwardAttr,
      description:
        "Written under \"touch\", on every pair (a pair with no region, or not across one face, gets the no-face value): name of the f32 tuple-3 point attribute on the `pairs` output receiving the QUERY's outward face normal toward the target when the two meet across exactly one face — one signed axis, [0, 0, 1] when the target lies on the query's +z side — and [0, 0, 0] for an edge or corner contact or boxes that cross. shellSplit's `outwardAttr` default and meaning, so placeBox and offsetBox read it in their \"face\" frame. Empty writes none.",
    },
    pairOutAxisAttr: {
      type: "string",
      default: PAIR_DEFAULT_NAMES.pairOutAxisAttr,
      description:
        "Written under \"touch\", on every pair (a pair with no region, or not across one face, gets the no-face value): name of the i32 point attribute on the `pairs` output receiving the axis the two boxes touch across, 0 = x, 1 = y, 2 = z — the axis the shared region is flat on — or -1 when they do not meet across exactly one face. shellSplit's `outAxisAttr` default: 1 is a floor or a ceiling, so a filter on ne(attribute(\"outAxis\"), 1) * ge(attribute(\"outAxis\"), 0) keeps the walls. Empty writes none.",
    },
    pairAlongAxisAttr: {
      type: "string",
      default: PAIR_DEFAULT_NAMES.pairAlongAxisAttr,
      description:
        "Written under \"touch\", on every pair (a pair with no region, or not across one face, gets the no-face value): name of the i32 point attribute on the `pairs` output receiving the shared face's ALONG axis as shellSplit writes it on a face of that orientation — x for a face across z, a floor or a ceiling; z for a face across x — or -1 with no single face. With pairAlongSignAttr and pairOutwardAttr it is the frame placeBox's \"face\" frame reads. Empty writes none.",
    },
    pairAlongSignAttr: {
      type: "string",
      default: PAIR_DEFAULT_NAMES.pairAlongSignAttr,
      description:
        "Written under \"touch\", on every pair (a pair with no region, or not across one face, gets the no-face value): name of the i32 point attribute on the `pairs` output receiving the sign along runs, +1 or -1, as shellSplit writes it so that along x up = the query's outward — left to right as seen from the TARGET's side of the shared face, looking back at the query — or 0 with no single face. Empty writes none.",
    },
  },
  execute({ inputs, params, seed, checkCancelled, readOutputs }) {
    // ---- params, decided ONCE: every string becomes a code here, and no
    // string reaches the pair loop.
    const modeName = canonicalOneOf(MODES, params.mode);
    if (modeName === undefined) {
      throw new Error(`${NODE}: param "mode" is ${JSON.stringify(params.mode)}; valid: ${MODES.join(", ")}.`);
    }
    const mode = MODES.indexOf(modeName as (typeof MODES)[number]) as ModeCode;
    // A direct call (a graph file is refused on load, by the registry's
    // `removedParams`) that still passes a deleted frame param.
    for (const gone of Object.keys(REMOVED_PARAMS)) {
      if (Object.hasOwn(params as object, gone)) {
        throw new Error(`${NODE}: param "${gone}" was removed — ${REMOVED_PARAMS[gone as keyof typeof REMOVED_PARAMS]}`);
      }
    }
    const excludeSelf = params.excludeSelf === true;
    for (const name of ["margin", "marginMin", "marginMax"] as const) {
      requireFinitePlainParam(
        params[name],
        NODE,
        name,
        "A margin is a finite distance per axis (negative pulls the face in). Write [0, 0, 0] for none.",
      );
    }

    const slots = [
      ["hitAttr", params.hitAttr, "bool", "contactHit"],
      ["countAttr", params.countAttr, "i32", "contactCount"],
      ["targetAttr", params.targetAttr, "i32", "contactTarget"],
    ] as const;
    if (slots.every(([, name]) => name === "")) {
      throw new Error(
        `${NODE}: nothing to write — "hitAttr", "countAttr" and "targetAttr" are all empty. Set hitAttr (a bool: met any target), countAttr (an i32: how many) or targetAttr (an i32: the nearest met target's index), or more than one.`,
      );
    }
    for (let p = 0; p < 3; p++) {
      for (let r = p + 1; r < 3; r++) {
        if (slots[p][1] !== "" && slots[p][1] === slots[r][1]) {
          throw new Error(
            `${NODE}: params "${slots[p][0]}" and "${slots[r][0]}" are both "${slots[p][1]}"; they are different facts and need different attributes, or one would overwrite the other with no complaint. Rename one, or clear it to write nothing.`,
          );
        }
      }
    }

    // ---- the pairs, decided once: absent `readOutputs` (a direct execute
    // call) builds every output, so skipping `pairs` is never the default.
    // The names are checked whether or not the pin is read, so wiring it
    // cannot turn a cooking graph into a refusal.
    const buildPairs = readOutputs === undefined || readOutputs.has("pairs");
    const pairParams = [
      ["pairQueryAttr", params.pairQueryAttr],
      ["pairTargetAttr", params.pairTargetAttr],
      ["pairOutwardAttr", params.pairOutwardAttr],
      ["pairOutAxisAttr", params.pairOutAxisAttr],
      ["pairAlongAxisAttr", params.pairAlongAxisAttr],
      ["pairAlongSignAttr", params.pairAlongSignAttr],
    ] as const;
    for (const [param, name] of pairParams.slice(0, 2)) {
      if (name === "") {
        throw new Error(
          `${NODE}: param "${param}" is empty; the query and target indices are what a pair IS, so both are always written on the "pairs" output — give it a name (the default is "${PAIR_DEFAULT_NAMES[param]}").`,
        );
      }
    }
    for (let p = 0; p < pairParams.length; p++) {
      const [param, name] = pairParams[p];
      if (name !== "" && STANDARD_POINT_ATTRS.some((a) => a.name === name)) {
        throw new Error(
          `${NODE}: param "${param}" is "${name}", one of the standard point columns every "pairs" point already carries (${STANDARD_POINT_ATTRS.map((a) => a.name).join(", ")}) — writing the pair's ${param} there would overwrite what "${name}" means to every node downstream. Give it a name of its own, e.g. "${PAIR_DEFAULT_NAMES[param]}".`,
        );
      }
      for (let r = p + 1; r < pairParams.length; r++) {
        if (name !== "" && name === pairParams[r][1]) {
          throw new Error(
            `${NODE}: params "${param}" and "${pairParams[r][0]}" both name "${name}"; they are different columns of the "pairs" output and one name cannot hold both. Give one of them another name, or clear the optional one to write nothing.`,
          );
        }
      }
    }
    // Under "touch" a one-face contact with a region has a frame; the
    // columns are written on every pair so their set never depends on data.
    const pairFrame = mode === TOUCH;

    // ---- geometry
    const src = requireGeometry(inputs, "in", NODE);
    const tgt = requireGeometry(inputs, "targets", NODE);
    const n = src.attrs.point.count;
    const m = tgt.attrs.point.count;
    for (const [param, name, type, suggestion] of slots) {
      if (name === "") continue;
      requireReportSlot({ attrs: src.attrs.point, nodeType: NODE, param, name, type, tupleSize: 1, domain: "point", suggestion });
    }
    if (excludeSelf && n !== m) {
      throw new Error(
        `${NODE}: "excludeSelf" is on, which skips target i for query i and so means ONE cloud wired to both pins, but "in" has ${n} point(s) and "targets" has ${m}. Wire the same geometry to both, or turn excludeSelf off and exclude by an id with "excludeAttr".`,
      );
    }

    let qKey: Float64Array | undefined;
    let tKey: Float64Array | undefined;
    const exName = params.excludeAttr;
    if (exName !== "") {
      const qa = src.attrs.point.get(exName);
      const ta = tgt.attrs.point.get(exName);
      for (const [pin, attr, geo] of [
        ["in", qa, src],
        ["targets", ta, tgt],
      ] as const) {
        if (attr === undefined) {
          throw new Error(
            `${NODE}: "excludeAttr" is "${exName}", but the input on pin "${pin}" has no such point attribute (it has: ${geo.attrs.point.names().join(", ") || "none"}). The attribute must be on BOTH inputs — write it with setAttribute on each, or clear excludeAttr.`,
          );
        }
        if (attr.tupleSize !== 1) {
          throw new Error(
            `${NODE}: "excludeAttr" "${exName}" on pin "${pin}" has tupleSize ${attr.tupleSize}; an exclusion key is ONE value per point (an id, a label). Write a tuple-1 id with setAttribute.`,
          );
        }
      }
      if ((qa!.type === "string") !== (ta!.type === "string")) {
        throw new Error(
          `${NODE}: "excludeAttr" "${exName}" is ${qa!.type} on pin "in" but ${ta!.type} on pin "targets"; a string never equals a number, so nothing would ever be excluded. Make both sides strings or both numbers.`,
        );
      }
      const keys = exclusionKeys(qa!, ta!, n, m);
      qKey = keys.q;
      tKey = keys.t;
    }

    const marginCols = (["margin", "marginMin", "marginMax"] as const).map((name) =>
      requireVec3Column(
        resolveOn(src, "point", params[name], seed, NODE, name),
        NODE,
        name,
        "query point",
        "a margin is a distance per axis of the query box",
      ),
    );
    const [marginCol, minCol, maxCol] = marginCols;

    const frameIds: FrameIds = new Map();
    const Q = buildBoxes(NODE, src, "in", frameIds);
    const T = buildBoxes(NODE, tgt, "targets", frameIds);

    const tq = testedBoxes(Q, marginCol, minCol, maxCol);
    const { qc, empty: qEmpty, radius: qRad } = tq;
    const absSlack = prefilterSlack(tq, T);

    const levels = n > 0 ? buildLevels(T, storedRadii(T), qRad, absSlack) : [];

    // ---- the queries
    const hit = new Uint8Array(n);
    const count = new Int32Array(n);
    const nearest = new Int32Array(n).fill(-1);
    const cand: number[] = [];
    const hitJ: number[] = [];
    const hitD: number[] = [];
    const pairs = buildPairs ? new PairBuffer() : null;
    for (let i = 0; i < n; i++) {
      if ((i & (CANCEL_STRIDE - 1)) === 0) checkCancelled();
      if (qEmpty[i] === 1 || m === 0) continue;
      const cx = qc[i * 3];
      const cy = qc[i * 3 + 1];
      const cz = qc[i * 3 + 2];
      hitJ.length = 0;
      hitD.length = 0;
      for (const level of levels) {
        level.grid.queryUnordered(cx, cy, cz, levelReach(qRad[i], level, absSlack), cand);
        for (let k = 0; k < cand.length; k++) {
          const j = level.members[cand[k]];
          if (excludeSelf && j === i) continue;
          if (qKey !== undefined && qKey[i] === tKey![j]) continue;
          if (!pairMeets(mode, tq, i, T, j)) continue;
          const dx = T.centre[j * 3] - cx;
          const dy = T.centre[j * 3 + 1] - cy;
          const dz = T.centre[j * 3 + 2] - cz;
          hitJ.push(j);
          hitD.push(dx * dx + dy * dy + dz * dz);
        }
      }
      const c = hitJ.length;
      hit[i] = c > 0 ? 1 : 0;
      count[i] = c;
      if (c === 0) continue;
      if (pairs !== null) {
        if (pairs.count + c > MAX_PAIRS) throw pairCeilingError(pairs.count + c, i + 1, n, m, mode === TOUCH, modeName);
        // Copied and sorted inside the buffer: hitJ itself is left in the
        // grids' order, which the nearest pass below reads with hitD.
        pairs.push(i, hitJ);
      }
      // Nearest, in two passes so the answer is a function of the SET of
      // hits and never of the order they were found in: the least distance,
      // then the lowest index among the hits within the tie band of it.
      let dMin = Infinity;
      for (let k = 0; k < c; k++) if (hitD[k] < dMin) dMin = hitD[k];
      const cMax = Math.max(Math.abs(cx), Math.abs(cy), Math.abs(cz));
      const tieAbs = NEAREST_TIE_REL * cMax;
      const within = dMin + NEAREST_TIE_REL * (dMin + 2 * cMax * Math.sqrt(dMin)) + tieAbs * tieAbs;
      let best = -1;
      for (let k = 0; k < c; k++) if (hitD[k] <= within && (best < 0 || hitJ[k] < best)) best = hitJ[k];
      nearest[i] = best;
    }

    // ---- write: every field was resolved above, before any column moved.
    const out = deriveGeometry(src);
    const set = out.attrs.point;
    if (params.hitAttr !== "") (set.replace(params.hitAttr, "bool", 1, 0).writable() as Uint8Array).set(hit);
    if (params.countAttr !== "") (set.replace(params.countAttr, "i32", 1, 0).writable() as Int32Array).set(count);
    if (params.targetAttr !== "") (set.replace(params.targetAttr, "i32", 1, -1).writable() as Int32Array).set(nearest);
    return {
      out: [makeGeometryItem(out)],
      pairs:
        pairs === null
          ? []
          : [makeGeometryItem(writePairs(pairs, params, pairFrame, tq, T, tgt, seed, checkCancelled))],
    };
  },
});
