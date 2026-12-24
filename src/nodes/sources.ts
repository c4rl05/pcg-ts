/**
 * Source nodes: create point clouds from nothing (no geometry inputs).
 * All emit standard point clouds (P, rot, scale, density, bounds, color,
 * seed) with per-point seeds derived from the node seed.
 */
import { STANDARD_POINT_ATTRS, createPointCloud } from "../data/index.js";
import { canonicalOneOf } from "../diagnostics/canonical.js";
import { suggestNames } from "../diagnostics/didYouMean.js";
import { makeGeometryItem } from "../graph/index.js";
import { deferredSources } from "../graph/deferred.js";
import { deferGrid, gridConsumers } from "./gridFilter.js";
import { hashCombine, hashFloat } from "../random/index.js";
import { standardNode } from "./registry.js";
import type {
  PointGridInputs,
  PointGridOutputs,
  PointGridParams,
  PointListInputs,
  PointListOutputs,
  PointListParams,
  PointLineInputs,
  PointLineOutputs,
  PointLineParams,
  PointScatterInBoundsInputs,
  PointScatterInBoundsOutputs,
  PointScatterInBoundsParams,
  PointScatterInWorldInputs,
  PointScatterInWorldOutputs,
  PointScatterInWorldParams,
} from "./params.generated.js";

// Generated from the param schemas below; see params.generated.ts.
export type {
  PointGridParams,
  PointListParams,
  PointLineParams,
  PointScatterInBoundsParams,
  PointScatterInWorldParams,
} from "./params.generated.js";

/**
 * Regular grid of points: `countX * countY * countZ` points starting at
 * `origin`, stepped by `spacing`. X varies fastest, then Y, then Z.
 */
export const pointGrid = standardNode<PointGridParams, PointGridInputs, PointGridOutputs>({
  type: "pointGrid",
  category: "source",
  description:
    "Creates a regular grid of points: countX * countY * countZ points starting at origin, stepped by spacing per axis. Point order is X fastest, then Y, then Z. Emits a standard point cloud; per-point seed is hashed from the node seed and point index.",
  inputs: [],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    countX: { type: "i32", default: 10, min: 1, description: "Number of points along X. Minimum 1." },
    countY: { type: "i32", default: 1, min: 1, description: "Number of points along Y. Minimum 1." },
    countZ: { type: "i32", default: 10, min: 1, description: "Number of points along Z. Minimum 1." },
    spacing: {
      type: "vec3",
      default: [1, 1, 1],
      description: "Distance between neighboring points along each axis, in world units.",
    },
    origin: {
      type: "vec3",
      default: [0, 0, 0],
      description: "World position of the first point (index 0,0,0).",
    },
  },
  execute({ params, seed }) {
    const geo = buildGrid(params, seed);
    return { out: [makeGeometryItem(geo)] };
  },
});

deferredSources.set(pointGrid, (params, seed, consumer) => {
  if (!gridConsumers.has(consumer.def)) return undefined;
  const grid = params as unknown as PointGridParams;
  const n = grid.countX * grid.countY * grid.countZ;
  if (n < 1024 || n > 0x3fffffff || ![grid.countX, grid.countY, grid.countZ].every(v => Number.isSafeInteger(v) && v > 0)) return undefined;
  return deferGrid(grid, seed, buildGrid, consumer.params.predicate);
});

function buildGrid(params: PointGridParams, seed: number) {
  const { countX, countY, countZ } = params;
  const [sx, sy, sz] = params.spacing;
  const [ox, oy, oz] = params.origin;
  const n = countX * countY * countZ;
  const geo = createPointCloud(n);
  const P = geo.attrs.point.require("P").writable();
  const seeds = geo.attrs.point.require("seed").writable();
  let i = 0;
  for (let z = 0; z < countZ; z++) {
    for (let y = 0; y < countY; y++) {
      for (let x = 0; x < countX; x++) {
        P[i * 3] = ox + x * sx;
        P[i * 3 + 1] = oy + y * sy;
        P[i * 3 + 2] = oz + z * sz;
        seeds[i] = hashCombine(seed, i);
        i++;
      }
    }
  }
  return geo;
}

/**
 * The column types `pointList` accepts, in the order its description lists
 * them. The storage vocabulary of `src/data` (`f32`, `i32`, `u32`, `bool`)
 * plus the param vocabulary's spelling of an f32 vector (`vec2`..`vec4`),
 * which is what an author writes for a direction or a colour. `string` is
 * absent on purpose: the values are one flat NUMBER list, and a string
 * column is setAttribute's `values` table indexed by an i32 column.
 */
const POINT_LIST_COLUMN_TYPES = ["f32", "i32", "u32", "bool", "vec2", "vec3", "vec4"] as const;

/** A column type, decided once where the params are read. */
const ColumnKind = { F32: 0, I32: 1, U32: 2, Bool: 3 } as const;
type ColumnKind = (typeof ColumnKind)[keyof typeof ColumnKind];

interface ColumnPlan {
  readonly name: string;
  /** The type as the author spelled it, for messages only. */
  readonly spelled: string;
  readonly kind: ColumnKind;
  readonly storage: "f32" | "i32" | "u32" | "bool";
  readonly tupleSize: number;
  /** Where the column starts in `columnValues`. */
  readonly offset: number;
}

/** Largest finite f32; a value past it (after rounding) stores as Infinity. */
const F32_MAX = 3.4028234663852886e38;

/**
 * Why `v` cannot be stored in a column of `kind`, or undefined. The rule
 * per kind is the rule the typed array would otherwise break silently:
 * an Int32Array wraps 2^31 to -2^31, a Uint32Array wraps -1 to 4294967295,
 * a Float32Array rounds 1e39 to Infinity, and a bool column would read 2
 * as a value its type cannot hold.
 */
function columnValueError(kind: ColumnKind, v: number): string | undefined {
  if (!Number.isFinite(v)) return "is not a finite number";
  switch (kind) {
    case ColumnKind.F32:
      return Math.abs(Math.fround(v)) > F32_MAX
        ? `is outside the f32 range (±${F32_MAX}) and would store as Infinity`
        : undefined;
    case ColumnKind.I32:
      return Number.isInteger(v) && v >= -2147483648 && v <= 2147483647
        ? undefined
        : "is not an integer in the i32 range [-2147483648, 2147483647]";
    case ColumnKind.U32:
      return Number.isInteger(v) && v >= 0 && v <= 4294967295
        ? undefined
        : "is not an integer in the u32 range [0, 4294967295]";
    case ColumnKind.Bool:
      return v === 0 || v === 1 ? undefined : "is not 0 or 1, the only values a bool column holds";
  }
}

/**
 * A literal table of points: positions and named per-point columns written
 * into the graph itself. The serializable replacement for a `pointGrid`
 * with one `ramp(index(), stops)` setAttribute per column.
 */
export const pointList = standardNode<PointListParams, PointListInputs, PointListOutputs>({
  type: "pointList",
  category: "source",
  description:
    "Creates one point per [x, y, z] triple in `positions`, in list order, and writes named per-point columns from literal values: a TABLE of points carried in the graph file itself. Use it for authored or surveyed coordinates — a measured outline, a star catalogue, the stations a drawing gives — that no rule produces. Use pointGrid, pointLine or a scatter when a rule places the points (they cost a few params, not one number per point), and dataInput when the host supplies points at runtime (its item list is injected per cook and serializes empty; this node's values ARE the graph). Columns are three parallel lists: `columnNames`, `columnTypes` (f32, i32, u32, bool, or vec2 / vec3 / vec4 for f32 vectors; empty means every column is f32) and `columnValues`, which holds the columns one after another in `columnNames` order, each as count * tupleSize numbers (a vec3 column is x0, y0, z0, x1, ...). P stores the f32 of each literal, a column stores its value in its type, and per-point seed is hashCombine(node seed, point index) — the SAME formula as pointGrid, so a pointGrid with countX = n plus one setAttribute per column reading ramp(index(), [[0, v0], [1, v1], ...]) cooks to the same data bytes as this node with the same id, every column and P included: a ramp read exactly on a stop answers the f32 of that stop's value, which is what this node stores. The one exception is an integer column holding a value an f32 cannot (past 2^24): a ramp writes an f32 column, so i32 2147483647 wraps to -2147483648 through it, where this node stores the literal itself, so it is the exact one of the two. A standard attribute it overwrites also keeps its standard default (color [1, 1, 1, 1], density 1), where setAttribute resets the default to 0. Refused by name rather than stored wrong: `positions` not whole triples; a column name that is empty, repeated, \"P\" (write positions) or \"seed\" (computed, as on every source); a standard attribute (rot, scale, density, boundsMin, boundsMax, color) declared with a type other than its own; an unknown column type; a `columnValues` length that is not what the columns declare (the message lists every column's slice); and a value its column cannot hold (non-finite, past the f32 range, a fractional or out-of-range integer, a bool other than 0 or 1), naming the column and the point. Not field-capable: every param is data, so there is nothing per element to evaluate. Emits a standard point cloud with no primitives; pointsToPath turns it into a polyline.",
  inputs: [],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    positions: {
      type: "numberList",
      default: [],
      description:
        "Point positions as a flat list [x0, y0, z0, x1, y1, z1, ...]: one point per triple, in list order, stored as f32. The length must be a multiple of 3; the point count is length / 3, and an empty list emits an empty cloud. Every value must be finite and within the f32 range.",
    },
    columnNames: {
      type: "stringList",
      default: [],
      description:
        'Names of the per-point columns to write, in the order their values appear in `columnValues`. Each name is non-empty and unique. "P" is refused (the positions are `positions`) and so is "seed" (computed per point from the node seed, as on every source — keep an authored id under another name). The standard attributes rot, scale, density, boundsMin, boundsMax and color may be named, which OVERWRITES their defaults, but only with their own type: rot and color are vec4, scale, boundsMin and boundsMax vec3, density f32. Empty (the default) writes positions only.',
    },
    columnTypes: {
      type: "stringList",
      default: [],
      description:
        "One type per entry of `columnNames`: f32, i32, u32 or bool (one number per point), or vec2, vec3, vec4 (an f32 column of that many components per point). Empty (the default) means every column is f32; otherwise the list must be exactly as long as `columnNames`. i32 and u32 values must be whole numbers in their type's range, and bool values 0 or 1, since a literal the column cannot hold is refused rather than wrapped or rounded.",
    },
    columnValues: {
      type: "numberList",
      default: [],
      description:
        "Every column's values, one column after another in `columnNames` order. A column takes count * tupleSize numbers (count = positions.length / 3; tupleSize 1 for f32, i32, u32 and bool, 2, 3 or 4 for the vectors), point-major within the column, so a vec3 column is [x0, y0, z0, x1, y1, z1, ...]. The total must be exactly the sum over the columns — a length that is not is refused with each column's expected slice, which is where to look.",
    },
  },
  execute({ params, seed }) {
    const who = "pointList";
    const positions = params.positions;
    if (positions.length % 3 !== 0) {
      const lo = positions.length - (positions.length % 3);
      throw new Error(
        `${who}: param "positions" holds ${positions.length} number${positions.length === 1 ? "" : "s"}, which is not whole [x, y, z] triples — ${lo / 3} point${lo === 3 ? "" : "s"} take${lo === 3 ? "s" : ""} ${lo} and ${lo / 3 + 1} take ${lo + 3}; check for a dropped or extra coordinate`,
      );
    }
    const n = positions.length / 3;
    for (let j = 0; j < positions.length; j++) {
      const bad = columnValueError(ColumnKind.F32, positions[j]!);
      if (bad !== undefined) {
        throw new Error(
          `${who}: param "positions" entry ${j} (point ${Math.floor(j / 3)}, ${"xyz"[j % 3]}) is ${positions[j]}, which ${bad}`,
        );
      }
    }
    const names = params.columnNames;
    const types = params.columnTypes;
    if (types.length !== 0 && types.length !== names.length) {
      throw new Error(
        `${who}: param "columnTypes" lists ${types.length} type${types.length === 1 ? "" : "s"} for ${names.length} column${names.length === 1 ? "" : "s"} in "columnNames"; give one type per column, in the same order, or leave columnTypes empty to make every column f32`,
      );
    }
    // Every string is decided HERE, once, into a plan of kinds and
    // offsets; the value loops below compare no string.
    const standard = new Map(STANDARD_POINT_ATTRS.map((s) => [s.name, s] as const));
    const seen = new Set<string>();
    const plans: ColumnPlan[] = [];
    let offset = 0;
    for (let c = 0; c < names.length; c++) {
      const name = names[c]!;
      if (name === "") {
        throw new Error(`${who}: param "columnNames" entry ${c} is empty; every column needs a name`);
      }
      if (name === "P") {
        throw new Error(
          `${who}: column "P" is refused — the positions are param "positions", a flat [x, y, z, ...] list; move these values there, or name the column something else to keep them as a second position`,
        );
      }
      if (name === "seed") {
        throw new Error(
          `${who}: column "seed" is refused — the per-point seed is computed as hashCombine(node seed, point index), exactly as pointGrid computes it, so graph reseeding reaches it; keep an authored id under another name (e.g. "id", type i32 or u32)`,
        );
      }
      if (seen.has(name)) {
        throw new Error(
          `${who}: column "${name}" is named twice in "columnNames" (entries ${names.indexOf(name)} and ${c}); each column is written once — merge the two or rename one`,
        );
      }
      seen.add(name);
      const spelledRaw = types.length === 0 ? "f32" : types[c]!;
      const spelled = canonicalOneOf(POINT_LIST_COLUMN_TYPES, spelledRaw);
      if (spelled === undefined) {
        const near = suggestNames(spelledRaw, POINT_LIST_COLUMN_TYPES);
        throw new Error(
          `${who}: column "${name}" has unknown type ${JSON.stringify(spelledRaw)} (param "columnTypes" entry ${c}); ${near.clause}valid types: ${POINT_LIST_COLUMN_TYPES.join(", ")}`,
        );
      }
      const vec = spelled === "vec2" ? 2 : spelled === "vec3" ? 3 : spelled === "vec4" ? 4 : 1;
      const storage = vec > 1 ? "f32" : (spelled as "f32" | "i32" | "u32" | "bool");
      const kind =
        storage === "f32"
          ? ColumnKind.F32
          : storage === "i32"
            ? ColumnKind.I32
            : storage === "u32"
              ? ColumnKind.U32
              : ColumnKind.Bool;
      const std = standard.get(name);
      if (std !== undefined && (std.type !== storage || std.tupleSize !== vec)) {
        const own = std.tupleSize === 1 ? std.type : `vec${std.tupleSize}`;
        throw new Error(
          `${who}: column "${name}" is declared ${spelled}, but "${name}" is a standard point attribute stored as ${own}; declare it "${own}" to overwrite its default, or rename the column to keep both`,
        );
      }
      plans.push({ name, spelled, kind, storage, tupleSize: vec, offset });
      offset += n * vec;
    }
    const values = params.columnValues;
    if (values.length !== offset) {
      const slices = plans
        .map((p) => `"${p.name}" (${p.spelled}) [${p.offset}, ${p.offset + n * p.tupleSize})`)
        .join(", ");
      throw new Error(
        `${who}: param "columnValues" holds ${values.length} number${values.length === 1 ? "" : "s"}, but ${n} point${n === 1 ? "" : "s"} and ${plans.length} column${plans.length === 1 ? "" : "s"} take ${offset}` +
          (plans.length > 0
            ? ` — each column is ${n} * its tuple size, one after another: ${slices}; a column that is short or long shifts every column after it`
            : ` — there are no columns in "columnNames", so columnValues must be empty`),
      );
    }
    for (const p of plans) {
      const end = p.offset + n * p.tupleSize;
      for (let j = p.offset; j < end; j++) {
        const bad = columnValueError(p.kind, values[j]!);
        if (bad !== undefined) {
          const local = j - p.offset;
          const at =
            p.tupleSize === 1
              ? `point ${local}`
              : `point ${Math.floor(local / p.tupleSize)}, component ${local % p.tupleSize}`;
          throw new Error(
            `${who}: column "${p.name}" (${p.spelled}) value for ${at} (columnValues entry ${j}) is ${values[j]}, which ${bad}`,
          );
        }
      }
    }
    const geo = createPointCloud(n);
    const points = geo.attrs.point;
    const P = points.require("P").writable();
    const seeds = points.require("seed").writable();
    for (let i = 0; i < n * 3; i++) P[i] = positions[i]!;
    for (let i = 0; i < n; i++) seeds[i] = hashCombine(seed, i);
    for (const p of plans) {
      // A standard attribute keeps its column (and place); anything else
      // is appended in list order with a zero default, as setAttribute
      // would append it.
      const attr = standard.has(p.name)
        ? points.require(p.name)
        : points.add(p.name, p.storage, p.tupleSize);
      const data = attr.writable();
      const count = n * p.tupleSize;
      for (let k = 0; k < count; k++) data[k] = values[p.offset + k]!;
    }
    return { out: [makeGeometryItem(geo)] };
  },
});

/**
 * Evenly spaced points on the line through `start` and `end`.
 *
 * Two modes, named for what the AUTHOR states and not for what the node
 * derives — the sibling `pathResample` splits the same question the same
 * way ('count' vs 'spacing'), and the divergence in the first name is
 * deliberate: there, `count` is the discriminator because a spacing
 * resample derives its own count. Here `count` is read in BOTH modes (it
 * is the number of points, which nothing else can supply), so the thing
 * that actually differs is which end of the line is authored: 'endpoints'
 * pins both and derives the step, 'spacing' states the step and derives
 * the far end. Calling the default mode "count" would name a param that
 * is never ignored, which is the one reading a `pathResample` author
 * would carry over and the one that is false.
 */
export const pointLine = standardNode<PointLineParams, PointLineInputs, PointLineOutputs>({
  type: "pointLine",
  category: "source",
  description:
    "Creates `count` evenly spaced points on a straight line. mode 'endpoints' (the default) pins both ends: the points spread between start and end, so the STEP is derived and changes whenever the count does. mode 'spacing' states the step instead: the points run from start toward end, exactly `spacing` world units apart, so the FAR END is derived (start + spacing * (count - 1) along the direction) and raising the count APPENDS points rather than re-spacing the ones already there — which is what any consumer keyed on position needs (a forEach item key, a nearest-neighbour transfer), and what forces an author of the default mode to restate count - 1 inside `end` to keep a known step. In 'endpoints' mode both endpoints are included by default, so the last point sits exactly on end; set includeEnd false to sample the half-open range instead, stopping one step short of end — which is what a sweep that wraps back on itself needs so its first and last samples are not the same place. count 1 places a single point at start in every mode. Emits a standard point cloud; per-point seed is hashed from the node seed and point index.",
  inputs: [],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    mode: {
      type: "enum",
      default: "endpoints",
      enum: ["endpoints", "spacing"],
      description:
        "Which end of the line the author states: 'endpoints' places `count` points between start and end, deriving the step; 'spacing' places `count` points stepping `spacing` units from start toward end, deriving the far end. `count` is read in both.",
    },
    count: {
      type: "i32",
      default: 10,
      min: 1,
      description:
        "Number of points to place, in both modes — it is never the derived quantity here. Minimum 1.",
    },
    start: {
      type: "vec3",
      default: [0, 0, 0],
      description: "World position of the first point, in both modes.",
    },
    end: {
      type: "vec3",
      default: [10, 0, 0],
      description:
        "World position of the last point in 'endpoints' mode. In 'spacing' mode only the DIRECTION from start to end is read: the line runs that way and its far end is derived as start + spacing * (count - 1) along it, so the distance from start is not read and the last point generally does NOT sit on end — put end anywhere along the direction you want (one unit away is the clearest way to write it). Must not coincide with start in 'spacing' mode: two identical positions name no direction to step along.",
    },
    includeEnd: {
      type: "bool",
      default: true,
      description:
        "Whether `end` is one of the emitted positions, in 'endpoints' mode. true (the default) samples the closed range [start, end]: `count` points stepping (end - start) / (count - 1), the first on start and the last exactly on end — use it for a run of points with both ends pinned, such as a fence between two posts. false samples the half-open range [start, end): `count` points stepping (end - start) / count, the last one step short of end — use it when the segment is a parameter that wraps, so a closed shape gets `count` distinct positions and no duplicate seam. count 1 emits a single point at start in both modes; count 0 emits nothing. 'spacing' mode has no authored endpoint to include or exclude — its derived far end IS the last point, and the same run is equally the half-open sampling of [start, start + count * spacing) — so the choice does not arise there and false is REFUSED rather than accepted as a setting that moves nothing.",
    },
    spacing: {
      type: "f32",
      default: 1,
      min: 0,
      description:
        "Distance between consecutive points in world units when mode is 'spacing'. The step is EXACT and independent of the count: point i sits at start + i * spacing along the direction, a function of i alone, so raising `count` leaves every point already placed byte-identical and appends the new ones. That is the whole difference from 'endpoints' mode, where the count and the step are one number seen from two sides and one more point re-spaces the entire line. Must be > 0 and finite. Ignored in 'endpoints' mode.",
    },
  },
  execute({ params, seed }) {
    // Params before points, the way pathResample validates before it
    // reads geometry: a bad step reported as a stray position sends the
    // author to debug whatever node is standing over the mess.
    if (params.mode !== "endpoints" && params.mode !== "spacing") {
      throw new Error(
        `pointLine: unknown mode "${params.mode}"; valid modes: endpoints, spacing`,
      );
    }
    const n = params.count;
    const [ax, ay, az] = params.start;
    const [bx, by, bz] = params.end;
    const spacingMode = params.mode === "spacing";
    // Unit direction for 'spacing' mode. Math.sqrt and not Math.hypot:
    // sqrt is correctly rounded by IEEE-754 on every platform, hypot is
    // implementation-defined, and determinism is not negotiable.
    let ux = 0;
    let uy = 0;
    let uz = 0;
    if (spacingMode) {
      // Both guards fire whatever the count is, including counts of 0 and
      // 1 that take no step at all: `count` is a knob (the whole reason
      // this mode exists), so a spacing that is wrong is wrong now rather
      // than at whatever value the author turns the knob to next.
      if (!(params.spacing > 0) || !Number.isFinite(params.spacing)) {
        throw new Error(
          `pointLine: spacing must be a finite number > 0 in 'spacing' mode, got ${params.spacing}; state the distance you want between consecutive points, or switch mode to 'endpoints' to spread count points between start and end instead`,
        );
      }
      const dx = bx - ax;
      const dy = by - ay;
      const dz = bz - az;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (!(len > 0) || !Number.isFinite(len)) {
        throw new Error(
          `pointLine: 'spacing' mode takes its direction from start to end, but start [${ax}, ${ay}, ${az}] and end [${bx}, ${by}, ${bz}] are ${len === 0 ? "the same position" : `${len} apart`}, so there is no direction to step along; move end off start — only its DIRECTION is read in this mode, the distance being derived as spacing * (count - 1) — or switch mode to 'endpoints'`,
        );
      }
      ux = dx / len;
      uy = dy / len;
      uz = dz / len;
      // A non-default includeEnd in this mode would be a bool sitting in
      // the graph file changing no byte — invisible to a fingerprint, to
      // --params and to a reader, which is the class of hazard this whole
      // node change exists to remove. The DEFAULT is the author saying
      // nothing, so it passes; false is a statement the mode cannot honor.
      if (!params.includeEnd) {
        throw new Error(
          `pointLine: includeEnd false is not available in 'spacing' mode, because there is no authored endpoint to exclude: the far end is derived as start + spacing * (count - 1), so the run is already both closed on its last point and half-open below start + count * spacing. Drop includeEnd (its default, true, is the only setting this mode can honor), or switch mode to 'endpoints' to sample the half-open range between start and end`,
        );
      }
    }
    const geo = createPointCloud(n);
    const P = geo.attrs.point.require("P").writable();
    const seeds = geo.attrs.point.require("seed").writable();
    // 'endpoints': inclusive divides by the number of GAPS (n - 1), so the
    // last point lands on `end`; exclusive divides by the number of
    // SAMPLES (n), so the last point stops one step short. Only the
    // inclusive branch can divide by zero, and it keeps its original
    // n === 1 guard so its output is bit-identical to the pre-includeEnd
    // node — and to the pre-mode node, since nothing in this branch reads
    // a param that did not exist then.
    for (let i = 0; i < n; i++) {
      if (spacingMode) {
        // i * spacing, never a running sum: no accumulated drift, and —
        // the point of the mode — position i is a function of i alone, so
        // a larger count cannot move a point that is already there.
        const d = i * params.spacing;
        P[i * 3] = ax + ux * d;
        P[i * 3 + 1] = ay + uy * d;
        P[i * 3 + 2] = az + uz * d;
      } else {
        const t = params.includeEnd ? (n === 1 ? 0 : i / (n - 1)) : i / n;
        P[i * 3] = ax + (bx - ax) * t;
        P[i * 3 + 1] = ay + (by - ay) * t;
        P[i * 3 + 2] = az + (bz - az) * t;
      }
      seeds[i] = hashCombine(seed, i);
    }
    return { out: [makeGeometryItem(geo)] };
  },
});

/** Uniform random points inside an axis-aligned box, hash-seeded. */
export const pointScatterInBounds = standardNode<
  PointScatterInBoundsParams,
  PointScatterInBoundsInputs,
  PointScatterInBoundsOutputs
>({
  type: "pointScatterInBounds",
  category: "source",
  description:
    "Scatters `count` points uniformly inside the axis-aligned box [boundsMin, boundsMax]. Each coordinate is an independent deterministic hash of (seed, point index, axis) — same seed always reproduces the same points, independent of evaluation order. Emits a standard point cloud.",
  inputs: [],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    count: { type: "i32", default: 100, min: 0, description: "Number of points to scatter. Minimum 0." },
    boundsMin: {
      type: "vec3",
      default: [0, 0, 0],
      description: "Minimum corner of the box, in world units.",
    },
    boundsMax: {
      type: "vec3",
      default: [1, 1, 1],
      description: "Maximum corner of the box, in world units. Should be >= boundsMin per component.",
    },
    seed: {
      type: "u32",
      default: 0,
      description: "Extra seed folded into the node seed; change it to re-roll the scatter.",
    },
  },
  execute({ params, seed: nodeSeed }) {
    const seed = hashCombine(nodeSeed, params.seed);
    const n = params.count;
    const [ax, ay, az] = params.boundsMin;
    const [bx, by, bz] = params.boundsMax;
    const geo = createPointCloud(n);
    const P = geo.attrs.point.require("P").writable();
    const seeds = geo.attrs.point.require("seed").writable();
    for (let i = 0; i < n; i++) {
      P[i * 3] = ax + (bx - ax) * hashFloat(hashCombine(seed, i, 0));
      P[i * 3 + 1] = ay + (by - ay) * hashFloat(hashCombine(seed, i, 1));
      P[i * 3 + 2] = az + (bz - az) * hashFloat(hashCombine(seed, i, 2));
      seeds[i] = hashCombine(seed, i, 3);
    }
    return { out: [makeGeometryItem(geo)] };
  },
});

/**
 * Ceiling on the lattice cells one query may visit. Not a semantic limit
 * — it changes no point the node emits — but a guard against a window
 * that would take unbounded time to walk (a kilometre-wide query at a
 * centimetre lattice). Raising it later is always compatible; the error
 * names the numbers so an author can fix the query instead.
 */
const MAX_LATTICE_CELLS = 1 << 22;

/**
 * Ceiling on the points one query may generate before clipping. Same
 * character as {@link MAX_LATTICE_CELLS}: a guard on the allocation, not
 * on the model.
 */
const MAX_LATTICE_POINTS = 1 << 22;

/** Lowest lattice cell index whose slab can hold a point at or above `v`. */
function latticeLo(v: number, size: number): number {
  return Math.floor(v / size);
}

/**
 * Highest lattice cell index whose slab can hold a point strictly below
 * `v`. `ceil - 1` rather than `floor` so a window ending exactly on a
 * cell boundary does not walk a cell whose every point the half-open clip
 * would discard.
 */
function latticeHi(v: number, size: number): number {
  return Math.ceil(v / size) - 1;
}

/**
 * How far a coordinate can move on its way into the f32 column the cloud
 * stores it in, anywhere in a window spanning `lo`..`hi`.
 *
 * The clip below compares the value it is about to STORE, so the stored
 * position is always inside the window — but that same rounding can carry
 * a point OUT of the lattice slab it was generated in. A point whose
 * unrounded X sits a hair below a cell boundary can store as the boundary
 * itself, which belongs to the next cell along; the window that owns it
 * would never have visited the cell that generates it, and the point would
 * vanish from every window in the world. So the cell range is widened by
 * this margin and the per-point clip, which is exact, does the deciding.
 *
 * `ulp(v) <= |v| * 2^-23` for every normal f32, so one ulp at the larger
 * endpoint bounds the whole window. That is twice the half-ulp a round-to-
 * nearest can actually move a value, and the slack also absorbs the f64
 * rounding in computing the position itself.
 *
 * What it costs: nothing at all when a face lands strictly inside a
 * lattice cell, because floor/ceil of a value moved by a whisker is the
 * same cell — and one extra cell on that face when the window is aligned
 * to the lattice, which round numbers often are. That is a boundary cost,
 * so it fades as the window grows (a 24x24-cell window pays ~17%, a
 * 100x100 one ~4%), and almost every point it generates is discarded by
 * one comparison. Near the origin the margin is a whisker and buys
 * nothing measurable; a few million units out, where the f32 spacing
 * approaches the lattice spacing, it is the difference between a
 * partition and a leak.
 */
function f32ClipMargin(lo: number, hi: number): number {
  return Math.max(Math.abs(lo), Math.abs(hi)) * 2 ** -23;
}

/**
 * Points as a pure function of world position, queried through a window:
 * the world-anchored counterpart of {@link pointScatterInBounds}.
 */
export const pointScatterInWorld = standardNode<
  PointScatterInWorldParams,
  PointScatterInWorldInputs,
  PointScatterInWorldOutputs
>({
  type: "pointScatterInWorld",
  category: "source",
  description:
    "Scatters points over an INFINITE lattice anchored to world coordinates, then returns the ones inside the query window [boundsMin, boundsMax). A point's position and per-point seed are a pure function of (seed, latticeMode, cellSize) and its own lattice cell and index — never of the window, and density only decides how many points a cell holds — so the same world position always yields the same point under ANY query. Note what is NOT in that list: the graph seed. Alone among the nodes here, this one ignores it (see the `seed` param), because a lattice that moved with the graph seed could be de-anchored silently by an author reseeding a level graph per cell. That is what makes a halo just a wider query, lets a region cooked whole and the same region cooked in pieces agree byte for byte, and lets two cells on a boundary agree on what is there; pointScatterInBounds computes positions from the bounds and can promise none of it. Expected population is exactly `density * area` of the window in \"xz\" mode and `density * volume` in \"xyz\" mode, so an author can predict the count without cooking. Points are ordered by lattice cell (Z outer, then Y, then X) and by index within a cell, so any two windows list their shared points in the same relative order. Windows need not align to the lattice: partial cells are generated whole and clipped per point. The clip is half-open — a point on the min face belongs to this window, a point on the max face belongs to the next one — so abutting windows partition the world with no gap and no duplicate. The coordinate the clip tests is the f32 the point cloud STORES, not the wider intermediate it was computed from, so \"inside the window\" is a statement about the position you can actually read back: far from the origin, where the f32 spacing grows toward the lattice spacing, the two differ, and testing the intermediate would emit points whose stored position lies outside the window and have two abutting windows both disown the same point. Emits a standard point cloud.",
  inputs: [],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    density: {
      type: "f32",
      default: 0.01,
      min: 0,
      description:
        "Points per square world unit in \"xz\" mode, per cubic world unit in \"xyz\" mode. The expected number of points in a window is exactly density * area (or density * volume), for any window: a cell holds floor(lambda) points plus one more with probability frac(lambda), where lambda = density * cellSize^2 (or ^3). Raising density only ADDS points — the ones already there keep their positions and their per-point seeds — so it is safe to tune against a fixed layout. 0 emits nothing.",
    },
    cellSize: {
      type: "f32",
      default: 10,
      min: 0,
      description:
        "Edge length, in world units, of this node's own lattice cell — the patch over which the point count is quantized. It controls clumping, not population: population is set by density alone, while cellSize decides how evenly the points are spread (small cells spread them out, large cells let counts vary more). Must be > 0. Set it from the content's scale and NEVER from a World level's cellSize: tying the two would make the generated content a function of the runtime's partitioning, so re-tuning a level's streaming, or cooking the same region at two levels, would change the world.",
    },
    latticeMode: {
      type: "enum",
      default: "xz",
      enum: ["xz", "xyz"],
      description:
        "\"xz\" (default): a 2D lattice on the XZ plane, every point at Y = height, with the Y components of boundsMin/boundsMax IGNORED (they may be infinite, matching an \"xz\" World cell, which is unbounded in Y). \"xyz\": a 3D lattice, with Y coming from the lattice and the full box clipped. The two modes are independent point sets, not slices of one — switching modes re-rolls the layout.",
    },
    height: {
      type: "f32",
      default: 0,
      description:
        "World Y of every point in \"xz\" mode. Ignored in \"xyz\" mode. The 2D lattice is deliberately flat rather than spread over the query's Y range: deriving Y from the window is exactly what makes a source non-anchored. To put points on a surface, displace Y afterwards from a position-anchored field (e.g. setAttribute on P with a noise field) — that stays a function of world position, so it survives any query window.",
    },
    boundsMin: {
      type: "vec3",
      default: [0, 0, 0],
      acceptsInfinite: true,
      description:
        "Minimum corner of the query window, in world units — INCLUSIVE. Read only to choose which lattice cells to visit and to clip; it never moves a point. In \"xz\" mode the Y component is ignored, and -Infinity is the honest thing to write there: a World \"xz\" cell is a column with no vertical extent. An axis this mode DOES read must still be finite — the window chooses which cells to visit, so it has to be bounded — and an infinity never survives JSON, so a graph that must serialize needs a finite window.",
    },
    boundsMax: {
      type: "vec3",
      default: [100, 100, 100],
      acceptsInfinite: true,
      description:
        "Maximum corner of the query window, in world units — EXCLUSIVE, so abutting windows neither drop nor duplicate a point on their shared face. Read only to choose which lattice cells to visit and to clip. In \"xz\" mode the Y component is ignored and may be +Infinity, subject to the notes on boundsMin. A window with max <= min on a read axis emits nothing.",
    },
    seed: {
      type: "u32",
      default: 0,
      description:
        "THE seed of the world this node lays down, and its ONLY source of randomness: the graph seed does not reach it, which is unlike every other node in this library and is the point. Change THIS to re-roll the world; changing the graph seed, calling graph.setSeed inside a level's bind, passing a CLI seed override, or renaming the node all leave the lattice byte-identical, so anchoring cannot be lost by accident. It must be the SAME for every query that has to agree — in a World, bind it from the cell-INVARIANT `ctx.worldSeed` or `ctx.levelSeed`, never from the per-cell `ctx.seed`, which would make each cell an unrelated world and the guarantee empty. The cost of all this, which you have to plan for: two nodes of this type with identical params scatter IDENTICAL points, exactly as two noise fields with one spec are one field — so give each layer its own value here (e.g. hashCombine(ctx.worldSeed, 1) for trees and hashCombine(ctx.worldSeed, 2) for rocks) rather than relying on the node id to separate them.",
    },
  },
  execute({ params, checkCancelled }) {
    const mode = params.latticeMode;
    if (mode !== "xz" && mode !== "xyz") {
      throw new Error(
        `pointScatterInWorld: latticeMode must be "xz" or "xyz", got ${JSON.stringify(mode)}`,
      );
    }
    // Settled here, once, rather than for every candidate point in the
    // window — see the note in `src/noise/worley.ts`.
    const is3d = mode === "xyz";
    const dims = is3d ? 3 : 2;
    const cellSize = params.cellSize;
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new Error(
        `pointScatterInWorld: cellSize must be a positive finite number, got ${cellSize}; it is this node's own lattice spacing in world units (set it from the content's scale, never from a World level's cellSize)`,
      );
    }
    const density = params.density;
    if (!Number.isFinite(density) || density < 0) {
      throw new Error(
        `pointScatterInWorld: density must be a finite number >= 0, got ${density}; it is points per square world unit in "xz" mode and per cubic world unit in "xyz" mode`,
      );
    }
    // Expected points per lattice cell. Split into a guaranteed part and a
    // probability, so the population is exactly density * area in
    // expectation for ANY lambda, not just integral ones.
    const lambda = density * cellSize ** dims;
    if (!Number.isFinite(lambda)) {
      throw new Error(
        `pointScatterInWorld: density ${density} at cellSize ${cellSize} overflows (density * cellSize^${dims} is not finite); lower one of them`,
      );
    }
    const kBase = Math.floor(lambda);
    const kFrac = lambda - kBase;

    const [minX, minY, minZ] = params.boundsMin;
    const [maxX, maxY, maxZ] = params.boundsMax;
    // Only the axes this mode actually reads are required to be finite:
    // an "xz" World cell is unbounded in Y and binds ±Infinity there.
    const axes: readonly (readonly [string, number, number])[] =
      mode === "xyz"
        ? [
            ["x", minX, maxX],
            ["y", minY, maxY],
            ["z", minZ, maxZ],
          ]
        : [
            ["x", minX, maxX],
            ["z", minZ, maxZ],
          ];
    for (const [axis, lo, hi] of axes) {
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
        throw new Error(
          `pointScatterInWorld: boundsMin/boundsMax ${axis} must be finite in "${mode}" mode, got ${lo} and ${hi}; the window selects which lattice cells to visit, so it must be bounded${mode === "xz" ? " (only the Y components are ignored in this mode)" : ""}`,
        );
      }
    }

    // Widened by the f32 rounding margin on each face: a cell just outside
    // the window can still hold a point that STORES inside it, and the
    // per-point clip below discards whatever does not. See f32ClipMargin.
    const mx = f32ClipMargin(minX, maxX);
    const mz = f32ClipMargin(minZ, maxZ);
    const c0x = latticeLo(minX - mx, cellSize);
    const c1x = latticeHi(maxX + mx, cellSize);
    const c0z = latticeLo(minZ - mz, cellSize);
    const c1z = latticeHi(maxZ + mz, cellSize);
    // The 2D lattice still hashes a Y coordinate, pinned to 0, so the two
    // modes share one hashing scheme; `dims` in the seed keeps their point
    // sets independent anyway.
    const my = is3d ? f32ClipMargin(minY, maxY) : 0;
    const c0y = is3d ? latticeLo(minY - my, cellSize) : 0;
    const c1y = is3d ? latticeHi(maxY + my, cellSize) : 0;
    const nx = c1x - c0x + 1;
    const ny = c1y - c0y + 1;
    const nz = c1z - c0z + 1;
    if (nx <= 0 || ny <= 0 || nz <= 0) return { out: [makeGeometryItem(createPointCloud(0))] };
    const cells = nx * ny * nz;
    if (cells > MAX_LATTICE_CELLS) {
      throw new Error(
        `pointScatterInWorld: the window spans ${cells} lattice cells (${nx}x${ny}x${nz}), over the ${MAX_LATTICE_CELLS} limit; raise cellSize or query a smaller window`,
      );
    }

    // The node seed is DELIBERATELY not an input here, and this is the
    // only node in the library that ignores it. A node seed is
    // hashCombine(graphSeed, nodeId), so anything that moves the graph
    // seed — `graph.setSeed` inside a level's bind (a sanctioned per-cell
    // variation pattern), a CLI --seed override, renaming the node —
    // would re-roll the lattice. Every window would still be internally
    // consistent and still deterministic; it would simply be a DIFFERENT
    // world from the one the neighbouring cell derived, so halos and
    // seams stop agreeing while the cook succeeds and the output still
    // looks plausible. Making the lattice a function of this node's own
    // params is what turns that from documented into impossible. The
    // lattice is a field, and fields carry their seeds in their specs.
    //
    // Lattice cell coordinates are always integers here (Math.floor /
    // Math.ceil of a finite quotient), which hashCombine requires — it
    // truncates floats toward zero, which would alias neighbouring cells.
    // `dims` decorrelates the two lattice modes.
    const seed = hashCombine(params.seed, dims);

    // Pass one counts the points the visited cells hold before clipping,
    // so the cloud is allocated once. It repeats the per-cell hash in pass
    // two rather than storing a count per cell: one extra hash per cell is
    // cheaper than an array as wide as the window.
    let total = 0;
    let sinceCheck = 0;
    for (let cz = c0z; cz <= c1z; cz++) {
      for (let cy = c0y; cy <= c1y; cy++) {
        for (let cx = c0x; cx <= c1x; cx++) {
          const h = hashCombine(seed, cx, cy, cz);
          total += kBase + (hashFloat(hashCombine(h, 0)) < kFrac ? 1 : 0);
        }
      }
      if ((sinceCheck += nx * ny) >= 4096) {
        sinceCheck = 0;
        checkCancelled();
      }
    }
    if (total > MAX_LATTICE_POINTS) {
      throw new Error(
        `pointScatterInWorld: the window would generate ${total} points before clipping, over the ${MAX_LATTICE_POINTS} limit; lower density (expected count = density * ${dims === 2 ? "area" : "volume"} of the window) or query a smaller window`,
      );
    }

    // Pass two places the points and clips them. Positions depend on
    // (cell, index) only — the window decides which cells are visited and
    // which points survive, never where a point is. The cloud is sized to
    // the pre-clip total and shrunk once at the end (resize down keeps the
    // written prefix), so the survivors are written in place.
    const geo = createPointCloud(total);
    const px = geo.attrs.point.require("P").writable();
    const ps = geo.attrs.point.require("seed").writable();
    let n = 0;
    sinceCheck = 0;
    for (let cz = c0z; cz <= c1z; cz++) {
      for (let cy = c0y; cy <= c1y; cy++) {
        for (let cx = c0x; cx <= c1x; cx++) {
          const h = hashCombine(seed, cx, cy, cz);
          const k = kBase + (hashFloat(hashCombine(h, 0)) < kFrac ? 1 : 0);
          for (let j = 0; j < k; j++) {
            // Rounded to f32 BEFORE the clip, so the value tested is the
            // value stored — clip the bytes you keep. Testing the f64 and
            // storing its rounding lets the two straddle a face: far from
            // the origin (where the f32 spacing grows to lattice scale)
            // that emitted points whose STORED position was outside the
            // window they were asked for, and abutting windows both
            // disowned the same point.
            const x = Math.fround((cx + hashFloat(hashCombine(h, j, 0))) * cellSize);
            const z = Math.fround((cz + hashFloat(hashCombine(h, j, 2))) * cellSize);
            if (x < minX || x >= maxX || z < minZ || z >= maxZ) continue;
            let y = Math.fround(params.height);
            if (is3d) {
              y = Math.fround((cy + hashFloat(hashCombine(h, j, 1))) * cellSize);
              if (y < minY || y >= maxY) continue;
            }
            px[n * 3] = x;
            px[n * 3 + 1] = y;
            px[n * 3 + 2] = z;
            ps[n] = hashCombine(h, j, 3);
            n++;
          }
        }
      }
      if ((sinceCheck += nx * ny) >= 4096) {
        sinceCheck = 0;
        checkCancelled();
      }
    }

    geo.attrs.point.resize(n);
    return { out: [makeGeometryItem(geo)] };
  },
});
