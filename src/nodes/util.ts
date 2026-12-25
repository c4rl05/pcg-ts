/**
 * Internal helpers shared by the standard node library: input plumbing,
 * position views, field resolution, element copying, point and primitive
 * gathering, and quaternion math. Not part of the public API.
 */
import {
  AttributeNotFoundError,
  Geometry,
  PRIMTYPE_ATTR,
  STANDARD_POINT_ATTRS,
  type AttrData,
  type AttrType,
  type Attribute,
  type AttributeSet,
  type ReadonlyAttrData,
} from "../data/index.js";
// By path: the no-copy topology hand-over and the overwrite sizing are
// internal to the library and no barrel re-exports them (see the module
// docs there).
import { adoptTopology } from "../data/adoptTopology.js";
import { shareColumn } from "../data/derive.js";
import { addForOverwrite, addUniformDefault, isUniformDefault, resizeForOverwrite } from "../data/overwrite.js";
import {
  type Column,
  type Field,
  type FieldLike,
  type GpuFieldResolver,
  evaluateField,
  isField,
  resolveField,
} from "../fields/index.js";
// Directly, not through `../fields/index.js`: the scan is internal to the
// library (see the module doc there), and the seams that own the POLICY
// are this file and the fused-run terminal in `src/graph/execute.ts`.
import { countNonFiniteElements, firstNonFinite } from "../fields/finite.js";
// Directly for a different reason: the fold is built ON the field grammar,
// which `../fields/index.js` deliberately does not re-export (importing it
// there would close a cycle — see that barrel).
import { foldDomainConstants } from "../fields/fold.js";
import { MIN_FUSION_ELEMENTS, type Selection, fuseScalar, selectFused } from "../fields/fusion.js";
import { nodeFieldPlan } from "../fields/types.js";
import type { DataCollection, GeometryItem } from "../graph/index.js";
import type { PositionView } from "../spatial/index.js";

/** All geometry items on a pin, in connection order. */
export function geometryItems(collection: DataCollection): GeometryItem[] {
  return collection.filter((item): item is GeometryItem => item.kind === "geometry");
}

/**
 * The message for a single-geometry node handed a whole collection.
 *
 * This case used to be silent: the node took item[0] and discarded the
 * rest, so a four-group partition cooked "successfully" into one group.
 * That is the worst failure mode available — plausible output — and it
 * violates both the determinism and the introspectability pillars, so it
 * is now an error. The text has to leave an agent knowing its next move
 * without reading source, hence the named alternatives.
 */
function multiGeometryMessage(nodeType: string, pin: string, count: number): string {
  return (
    `${nodeType}: input pin "${pin}" received ${count} geometries, but ${nodeType} processes ` +
    `exactly ONE. Using the first and discarding the other ${count - 1} would look like a ` +
    "successful cook, so it is an error instead. A pin carries a COLLECTION, and a SINGLE " +
    "connection can put many geometries on it: partitionByAttribute emits one per distinct " +
    "value, and a subgraph or dataInput forwards however many it holds. Fixes: (1) insert " +
    `mergePoints between the source and ${nodeType} to concatenate the ${count} back into one ` +
    "cloud — mergePoints is points-only, so rebuild any path after it with pointsToPath; (2) " +
    `move ${nodeType} UPSTREAM of the split, so it runs once on the whole cloud before it is ` +
    `partitioned; (3) to process each geometry SEPARATELY, put ${nodeType} inside a forEach — ` +
    "forEachNode(body, [{ name: \"each\", ... }], outputs) cooks its body once per item, seeded " +
    "on each item's own content, and concatenates the results. From TypeScript you can also " +
    'walk the collection directly: collection.filter((item) => item.kind === "geometry") gives ' +
    'you all of them and filterByTag(collection, "<attr>=<value>") picks one by the tag ' +
    "partitionByAttribute wrote."
  );
}

/**
 * The one geometry connected to a pin. Throws an actionable error naming
 * the node type and pin when none is connected, and refuses a collection
 * of several ({@link multiGeometryMessage}) rather than silently
 * processing the first.
 *
 * Non-geometry items sharing the pin are ignored, not counted — a value
 * item riding alongside one geometry is still one geometry.
 */
export function requireGeometry(
  inputs: Record<string, DataCollection>,
  pin: string,
  nodeType: string,
): Geometry {
  return requireGeometryItem(inputs, pin, nodeType).geo;
}

/**
 * As {@link requireGeometry}, but yields the whole item — for nodes that
 * also need its tags or pass the item through to keep its rev (and so
 * downstream caches) intact.
 */
export function requireGeometryItem(
  inputs: Record<string, DataCollection>,
  pin: string,
  nodeType: string,
): GeometryItem {
  const items = geometryItems(inputs[pin] ?? []);
  if (items.length === 0) {
    throw new Error(`${nodeType}: input pin "${pin}" has no geometry connected`);
  }
  if (items.length > 1) throw new Error(multiGeometryMessage(nodeType, pin, items.length));
  return items[0];
}

/**
 * The geometry connected to an OPTIONAL pin: `undefined` when nothing is
 * connected (the caller falls back to params), the geometry when exactly
 * one is, and the same loud error as {@link requireGeometry} when several
 * are. Optional does not mean lenient — a node that cannot say what four
 * inputs mean must not pick one.
 */
export function optionalGeometry(
  inputs: Record<string, DataCollection>,
  pin: string,
  nodeType: string,
): Geometry | undefined {
  const items = geometryItems(inputs[pin] ?? []);
  if (items.length === 0) return undefined;
  if (items.length > 1) throw new Error(multiGeometryMessage(nodeType, pin, items.length));
  return items[0].geo;
}

/**
 * The `P` attribute as a {@link PositionView}, with the three failures a
 * spatial query would otherwise hit deep inside the index reported here
 * instead, naming the node the author has to fix and the pin the geometry
 * arrived on.
 *
 * Defined once for every node that runs a distance query, because these
 * messages ARE the agent API: a second copy is a second wording to drift,
 * and an author reading two different answers to "what does P have to be"
 * has to guess which node meant which.
 */
export function positionView(geo: Geometry, nodeType: string, pin: string): PositionView {
  const P = geo.attrs.point.get("P");
  if (!P) {
    throw new Error(
      `${nodeType}: input "${pin}" has no point attribute "P"; every point cloud in this library carries one — available: ${geo.attrs.point.names().join(", ") || "(none)"}`,
    );
  }
  if (P.type === "string") {
    throw new Error(
      `${nodeType}: input "${pin}" has a string attribute "P"; positions must be numeric (f32, tupleSize 3)`,
    );
  }
  if (P.tupleSize < 3) {
    throw new Error(
      `${nodeType}: input "${pin}" has point attribute "P" with tupleSize ${P.tupleSize}, but distances need x, y and z (tupleSize 3); something upstream overwrote P with a narrower attribute`,
    );
  }
  return { data: P.data, stride: P.tupleSize, count: geo.pointCount };
}

/** A param value that may be a plain value or a Field. */
export type FieldParam = FieldLike;

/**
 * The refusal a field-capable param raises when it lands on a domain as
 * NaN or ±Infinity, and the reason this seam exists at all.
 *
 * A declared `min`/`max` binds a PLAIN param value — a field is a recipe
 * with no number to check until it is evaluated — so a division by zero,
 * an overflow, or an `asin` outside [-1, 1] used to travel all the way
 * into a column and cook `ok: true` with nothing drawable in it. The
 * policy is not new: `toBufferGeometry` already throws for exactly this
 * condition and already blames "a field divided by zero or overflowed
 * upstream" (`src/three/convert.ts`). This is that policy moved UPSTREAM
 * to the node that caused it, where a headless `pcg cook`, a worker cook
 * and an export can all see it, and where the PARAM can still be named —
 * which no downstream placement can do.
 *
 * Never clamped. A clamp cannot handle NaN without INVENTING a value, and
 * every candidate (0, the schema's `min`, the previous element) is a
 * number the author did not ask for, producing the plausible-looking cook
 * that {@link requireReportSlot} and {@link multiGeometryMessage} both
 * exist to refuse. `f8dbfbd` already ran the experiment: `max(param,
 * least)` is a floor and `Math.max(NaN, x)` is NaN.
 *
 * Thrown as a plain Error from inside a node's `execute`, which the
 * executor wraps in `NodeExecutionError` — so it carries `nodeId`, and
 * crosses the worker wire with it intact.
 */
function nonFiniteParamError(col: Column, nodeType: string, param: string, at: number): Error {
  const ts = col.tupleSize;
  const value = col.data[at];
  const spelling = Number.isNaN(value) ? "NaN" : value > 0 ? "+Infinity" : "-Infinity";
  const bad = countNonFiniteElements(col.data, col.data.length, ts);
  const total = col.data.length / ts;
  // A vec param's offender is one COMPONENT of one element, and saying
  // which costs nothing: "element 0" alone sends an author to look at all
  // three.
  const where = ts === 1 ? `element ${at}` : `element ${Math.floor(at / ts)}, component ${at % ts}`;
  return new Error(
    `${nodeType}: param "${param}" resolved to ${spelling} at ${where} — ` +
      `${bad} of ${total} elements are non-finite. A FIELD param is not range-checked: a schema's ` +
      "min/max bind a plain value, and a field is a recipe with no number to check until it lands " +
      "on a domain, so a division by zero, an overflow, or an asin() outside [-1, 1] arrives here " +
      "as NaN or ±Infinity and draws nothing downstream. Guard the expression itself — max(x, " +
      `1e-6) under a div, clamp before an asin — or set "${param}" to a plain number, which IS ` +
      "checked wherever a graph is loaded, patched, or exposed as a subgraph param.",
  );
}

/**
 * Refuse a resolved column holding a non-finite value, naming the node and
 * the param ({@link nonFiniteParamError}). Read-only: a graph that
 * produces no non-finite value cooks byte-identically, and for one that
 * does the throw is as deterministic as the output was.
 */
function requireFiniteColumn(col: Column, nodeType: string, param: string): Column {
  const at = firstNonFinite(col.data, col.data.length);
  if (at < 0) return col;
  throw nonFiniteParamError(col, nodeType, param, at);
}

/**
 * Resolve a field-capable param against a geometry domain, refusing a
 * FIELD that evaluates to NaN or ±Infinity ({@link nonFiniteParamError}).
 * Plain numbers and tuples become constants; Fields evaluate with the
 * given seed.
 *
 * GATED ON `isField`, and the gate is worth its line. `constant()`
 * materializes a full `count * tupleSize` column, so scanning plain values
 * too would cost about 6x more on the rig for zero coverage: a plain
 * value's finiteness is decidable from the 1-4 raw numbers it is made of,
 * and the schema check already decides it at every door a plain value has
 * — deserialization, exposed params, World patches, and since the check
 * moved onto the mutation itself, `Graph.add` and `Graph.setParam` too.
 * That last one used to be the gap this comment named, and closing it
 * there rather than here is why: a 4-number check belongs where the 4
 * numbers are written, not behind a full column scan standing in for one.
 *
 * Use {@link resolveOnAllowingNonFinite} for the params whose non-finite
 * values are DATA rather than a broken recipe.
 */
export function resolveOn(
  geo: Geometry,
  domain: "point" | "vertex" | "primitive" | "detail",
  value: FieldLike,
  seed: number,
  nodeType: string,
  param: string,
): Column {
  const col = resolveOnAllowingNonFinite(geo, domain, value, seed, nodeType, param);
  return isField(value) ? requireFiniteColumn(col, nodeType, param) : col;
}

/**
 * {@link resolveOn} for the params where a non-finite value is DEFINED
 * behavior rather than a broken expression. Finiteness is a property of
 * the PARAM, not of the number, so the opt-out is a named call at the
 * seven sites whose NaN semantics are DOCUMENTED IN THE PARAM'S OWN
 * DESCRIPTION and pinned by tests — ten params in all, each quoting the
 * semantics it preserves:
 *
 * - `filterByExpression.predicate` — NaN means DROP THIS POINT, stated in
 *   the node's own description and implemented as the `> 0 || < 0` test.
 * - `setAttribute.select`, the weighted-table FRACTION selector, on the
 *   same totality rule as the index selector beside it: NaN and -Infinity
 *   take the first entry with a nonzero weight, +Infinity the last, and
 *   no element ever throws.
 * - `setAttribute.value` in string value-list mode — NaN and -Infinity
 *   select entry 0, +Infinity the last, "never a per-element throw". The
 *   NUMERIC mode of the same param is guarded.
 * - `selfPrune.minDistance` and `selfPrune.priority` (one shared helper) —
 *   "a per-point radius that is 0, negative or NaN claims no room of its
 *   own" and "NaN ranks lowest", both in those descriptions and both
 *   pinned by `filtering.test.ts`. `pruneBoxes.priority` is that same rank
 *   under the same rule, pinned by `pruneBoxes.test.ts`.
 * - `pointNeighborhood.radius` — "0 searches nothing ... and a radius
 *   that is negative or NaN is read the same way", and an INFINITE one
 *   reaches the whole cloud, which is also the one radius that cannot be
 *   partitioned: no finite halo covers it. Stated in that description and
 *   pinned by `neighborhood.test.ts`.
 *
 * - `filterByBounds.boundsMin`/`boundsMax` and
 *   `filterPrimitivesByBounds.boundsMin`/`boundsMax` — both schemas carry
 *   `acceptsInfinite: true` and both descriptions name ±Infinity as the
 *   way to leave an AXIS UNBOUNDED. A guard would delete that meaning, and
 *   it is the one case here where the non-finite value is the ordinary
 *   spelling rather than the edge case.
 *
 * That documented-and-tested pair IS the bar. Adding another param means
 * the same argument in the same shape: a stated meaning for NaN that a
 * throw would delete. Absent that, the param is guarded.
 *
 * This is also the single funnel EVERY CPU field resolve goes through
 * ({@link resolveOn} calls it and then guards the column), which is why
 * the domain-constant fold is applied here and nowhere else: one seam to
 * reason about, and one place where "the field the CPU resolves" is
 * decided. The fold is bit-exact by construction and returns the field
 * unchanged whenever there is nothing to fold, so this line changes what
 * a resolve COSTS and never what it produces — see `src/fields/fold.ts`.
 *
 * And it is where a field reader's {@link AttributeNotFoundError} learns
 * which node and param it came from: the reader knows only the geometry
 * and the name, so the error is re-thrown here opened by
 * `<nodeType>: param "<param>": ` — the prefix {@link nonFiniteParamError}
 * uses — with `param` on its record. Only that class is re-worded; every
 * other error passes through exactly as thrown.
 */
export function resolveOnAllowingNonFinite(
  geo: Geometry,
  domain: "point" | "vertex" | "primitive" | "detail",
  value: FieldLike,
  seed: number,
  nodeType: string,
  param: string,
): Column;
/** With a selection destination, undefined means the predicate already
 * populated the indices. Otherwise the caller consumes the returned column. */
export function resolveOnAllowingNonFinite(
  geo: Geometry,
  domain: "point",
  value: FieldLike,
  seed: number,
  nodeType: "filterByExpression",
  param: "predicate",
  selection: Selection,
): Column | undefined;
export function resolveOnAllowingNonFinite(
  geo: Geometry,
  domain: "point" | "vertex" | "primitive" | "detail",
  value: FieldLike,
  seed: number,
  nodeType: string,
  param: string,
  selection?: Selection,
): Column | undefined {
  try {
    const count = geo.attrs[domain].count;
    const field: Field = isField(value)
      ? foldDomainConstants(value, seed, count)
      : resolveField(value);
    const ctx = { geo, domain, seed, [nodeFieldPlan]: count >= MIN_FUSION_ELEMENTS ? fuseScalar : undefined };
    if (selection && selectFused(field, ctx, selection)) return undefined;
    return evaluateField(field, ctx);
  } catch (err) {
    if (err instanceof AttributeNotFoundError) {
      throw err.withPrefix(`${nodeType}: param "${param}": `, param);
    }
    throw err;
  }
}

/**
 * Try to resolve a field-capable param on the GPU. Returns the resolved
 * column, or `null` when the param is a plain value (constants are
 * cheaper on the CPU than a dispatch) or the resolver declares the field
 * ineligible — the caller then falls back to {@link resolveOn}, which
 * must produce the same bytes the GPU path would have. Counter recording
 * happens inside the resolver (the cook's stats view).
 *
 * Guarded like the CPU seam, and it costs no readback to be: the resolver
 * contracts to return "a freshly allocated column", so the bytes are
 * already here when the scan runs. Only a FUSED run escapes this seam (it
 * never calls it at all), and that is what the run terminal's scan in
 * `src/graph/execute.ts` reports.
 */
export async function tryResolveOnGpu(
  gpu: GpuFieldResolver,
  geo: Geometry,
  domain: "point" | "vertex" | "primitive" | "detail",
  value: FieldLike,
  seed: number,
  nodeType: string,
  param: string,
): Promise<Column | null> {
  if (!isField(value)) return null;
  const pending = gpu.resolveField(value, { geo, domain, seed });
  if (pending === null) return null;
  return requireFiniteColumn(await pending, nodeType, param);
}

/**
 * The standard optional-GPU resolution pattern for adopting nodes
 * (`NodeDef.gpu: "fields"`): try the resolver when the cook carries one
 * ({@link tryResolveOnGpu}), otherwise — or on ineligibility — fall
 * back to the CPU {@link resolveOn} with the exact same geometry,
 * domain, and seed, so fallback bytes are what the CPU-only cook
 * produces. GPU columns are freshly allocated where CPU columns may be
 * zero-copy views of attribute storage; callers must therefore resolve
 * every field-capable param BEFORE mutating any attribute a param
 * could read (all adopters do — see their execute bodies).
 */
export async function resolveOnMaybeGpu(
  gpu: GpuFieldResolver | undefined,
  geo: Geometry,
  domain: "point" | "vertex" | "primitive" | "detail",
  value: FieldLike,
  seed: number,
  nodeType: string,
  param: string,
): Promise<Column> {
  if (gpu !== undefined) {
    const col = await tryResolveOnGpu(gpu, geo, domain, value, seed, nodeType, param);
    if (col !== null) return col;
  }
  return resolveOn(geo, domain, value, seed, nodeType, param);
}

/**
 * Require the column's tuple size to be one of `allowed`; error names the
 * node type and param.
 */
export function requireTuple(
  col: Column,
  allowed: readonly number[],
  nodeType: string,
  param: string,
): Column {
  if (!allowed.includes(col.tupleSize)) {
    throw new Error(
      `${nodeType}: param "${param}" must evaluate to tupleSize ${allowed.join(" or ")}, got ${col.tupleSize}`,
    );
  }
  return col;
}

/**
 * Require a resolved column to hold exactly ONE number per element, with
 * the wording every scalar field-capable param in the node library shares.
 * `domain` is the word the message uses for one element ("point",
 * "primitive", "path"), which is not always the domain name the column was
 * resolved on; `what` names the value, e.g. `"a radius"`.
 *
 * GUARD ONLY, and deliberately so: WHICH resolver produced `col` —
 * {@link resolveOn} or {@link resolveOnAllowingNonFinite} — is a property
 * of the PARAM, not of the width check. `selfPrune.minDistance` and
 * `pointNeighborhood.radius` document what a NaN radius means and must not
 * be guarded, while a density threshold or a resample spacing has no
 * reading for one at all. Each call site therefore resolves its own way and
 * then comes here; folding the resolve in would force one finiteness policy
 * on all of them.
 *
 * One wording rather than five, for the reason {@link positionView} gives:
 * these messages ARE the agent API, and an author reading two answers to
 * "what may this param evaluate to" has to guess which node meant which.
 */
export function requireScalarColumn(
  col: Column,
  nodeType: string,
  param: string,
  domain: string,
  what: string,
): Column {
  if (col.tupleSize !== 1) {
    throw new Error(
      `${nodeType}: param "${param}" must evaluate to ONE number per ${domain} (tupleSize 1), got tupleSize ${col.tupleSize} — ${what} is a single number, and fields broadcast elementwise, so a vec3 such as attribute("scale") yields three numbers per ${domain}. Reduce it to a scalar first, e.g. component(attribute("scale"), 0).`,
    );
  }
  return col;
}

/**
 * The width check every VEC3 field-capable param shares: a corner or a
 * direction is three numbers, and a scalar broadcasts to all three exactly
 * as a plain scalar written in a graph does.
 *
 * Guard only, for the reason {@link requireScalarColumn} gives — the bounds
 * params document ±Infinity as the way to leave an axis unbounded and so
 * must resolve unguarded, while `projectToPlane`'s plane has no meaning for
 * a non-finite component at all.
 *
 * Not the same rule as a param that refuses a scalar OUTRIGHT
 * (`setBounds.boundsMin`): there, broadcasting would quietly hand every
 * point a cube when a box was asked for, so tupleSize 1 is an error rather
 * than a broadcast, and that param keeps its own check and its own message.
 */
export function requireVec3Column(
  col: Column,
  nodeType: string,
  param: string,
  domain: string,
  what: string,
): Column {
  if (col.tupleSize !== 1 && col.tupleSize !== 3) {
    throw new Error(
      `${nodeType}: param "${param}" must evaluate to three components [x, y, z] (tupleSize 3) per ${domain}, or to one number broadcast to all three (tupleSize 1), got tupleSize ${col.tupleSize} — ${what}. Build it with vec(x, y, z), e.g. vec(attribute("minX"), -1000, attribute("minZ")).`,
    );
  }
  return col;
}

/**
 * Uniform-grid cell size for a query whose radius is PER ELEMENT: the
 * widest FINITE positive claim in the column, or 1 when there is none.
 *
 * Cell size never decides an answer, only how many cells a query touches —
 * the pair tests are exact whatever it is. The largest FINITE claim makes
 * the usual case (radii within a small factor of each other) a 3x3x3 block;
 * an all-zero or all-infinite set has no informative size, so 1 stands in
 * and every query full-scans anyway. 0, negative and NaN claims are all
 * skipped, since none of them reaches anything.
 *
 * Shared by `selfPrune` and `pointNeighborhood`, which ask exactly this.
 * `connectPoints` does NOT: its widest radius is a query REACH that must
 * include an infinite one and has no fallback, so it stays its own loop.
 */
export function cellSizeFromClaims(col: Column): number {
  const data = col.data;
  let widest = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    // `widest` starts at 0, so `v > widest` already excludes 0, negative
    // and NaN — the clamp the callers used to apply inline is implied.
    if (v > widest && v < Number.POSITIVE_INFINITY) widest = v;
  }
  return widest > 0 ? widest : 1;
}

/** Read component k of element i, broadcasting scalar columns. */
export function readComp(col: Column, i: number, k: number): number {
  return col.tupleSize === 1 ? col.data[i] : col.data[i * col.tupleSize + k];
}

/** `f32x3`, or just `bool` when the tuple is 1 — the golden's spelling. */
function shapeLabel(type: AttrType, tupleSize: number): string {
  return tupleSize === 1 ? type : `${type}x${tupleSize}`;
}

/**
 * Refuses a name param that would WRITE one of the standard point
 * attributes (P, rot, scale, density, boundsMin, boundsMax, color, seed),
 * whose meaning every node downstream relies on: the message names the
 * node, the param and the list, says `why` (by default that very
 * reliance), and suggests `suggestion`. A name that is not standard,
 * "" included, passes.
 */
export function refuseStandardPointName(
  node: string,
  param: string,
  name: string,
  suggestion: string,
  why = "whose meaning every other node relies on",
): void {
  if (!STANDARD_POINT_ATTRS.some((std) => std.name === name)) return;
  throw new Error(
    `${node}: param "${param}" cannot write "${name}" — it is a standard point attribute (${STANDARD_POINT_ATTRS.map((std) => std.name).join(", ")}), ${why}. Name an attribute of your own instead (e.g. "${suggestion}").`,
  );
}

/**
 * The `why` of {@link refuseStandardPointName} for a node that writes a
 * fresh seed and a box on every piece it cuts (`splitBox`, `shellSplit`):
 * those two names are this node's own columns, not only the library's;
 * `undefined` for any other name.
 */
export function pieceColumnClash(name: string): string | undefined {
  if (name === "seed") return "and this node writes a fresh seed on every piece, so the two would fight over one column";
  if (name === "boundsMin" || name === "boundsMax") return "and this node writes every piece's box there";
  return undefined;
}

/** One reporting slot to check — see {@link requireReportSlot}. */
export interface ReportSlot {
  /** Attribute set the slot is written to (NOT always the one it reads). */
  readonly attrs: AttributeSet;
  /** Node type, for the message. */
  readonly nodeType: string;
  /** Param that named the slot, for the message (e.g. "hitAttr"). */
  readonly param: string;
  /** Attribute name the param resolved to. */
  readonly name: string;
  /** Type the node writes there. */
  readonly type: AttrType;
  /** Tuple size the node writes there. */
  readonly tupleSize: number;
  /** Domain of {@link attrs}, for the message (e.g. "point"). */
  readonly domain: string;
  /** A name that would not collide, offered as the fix. */
  readonly suggestion: string;
  /**
   * The column this node just READ and is rewriting from its own
   * contents, when the slot can legitimately land on it — an in-place
   * conversion, not a clobber. Omit for a pure report.
   */
  readonly source?: Attribute | undefined;
  /**
   * WHICH GEOMETRY {@link attrs} belongs to, for the message only.
   *
   * `"input"` (the default) means the set came in on a pin — the raw input
   * or a clone of it — so the colliding column is the author's own and
   * "remove it from the input" is a real fix. That is the common case, and
   * the case every caller had until a node started checking a set it had
   * just built itself.
   *
   * `"output"` means the set is one THIS NODE created: `pathSegments`
   * builds a fresh cloud, and `pathResample` re-checks after
   * `setPolylineTopology` has stamped a primitive domain the input may
   * never have had. There the input is not where the column lives, and
   * telling an author to remove it from the input sends them after a
   * column that is not there — `pathSegments.segmentIndexAttr: "P"` was
   * refused for the input's `P`, which never reaches the output at all.
   *
   * A FLAG RATHER THAN A SECOND FUNCTION: the rule itself — same shape is
   * reused, different shape is refused, `source` is exempt — is identical
   * on both sides and is the thing that must never drift, so it stays in
   * one body. Only two clauses of the message vary. Defaulting to
   * `"input"` is what keeps the seventeen callers that were always right
   * (and the tests pinning their wording) untouched: a caller states this
   * only when it is checking a geometry it built.
   */
  readonly on?: "input" | "output" | undefined;
}

/**
 * The library's rule for REPORTING SLOTS: a param that names an attribute
 * whose SHAPE the node picks, not the data (a bool hit flag, a u32 count,
 * an f32 distance, an i32 index, a reduction, a remap result).
 * `AttributeSet.replace` resets a column of the same shape but DELETES and
 * re-adds one of any other shape, so a slot pointed at an existing column
 * of a different shape quietly destroyed it: `hitAttr: "P"` turned every
 * position into a bool flag and returned a geometry that still cooked and
 * still had the right point count, minus its positions. A
 * plausible-looking cook is the worst failure this library can produce, so
 * the destructive case is refused here instead.
 *
 * Only that case. An existing column of the SAME shape is still reused and
 * reset in place — that is what makes re-running a node over its own
 * output ordinary, and what lets `averageOutAttr` name `averageAttr` and
 * average in place.
 *
 * Two kinds of slot are deliberately NOT covered. A COPY TARGET
 * (`transferAttribute.name`, `sampleNearestPoint.outAttribute`) takes its
 * shape from the source attribute, and overwriting is what a copy IS. And
 * an IN-PLACE rewrite passes `source`: when the existing column is the very
 * column the node read, replacing it destroys nothing that was not about
 * to be rewritten from its own values — `attributeRemap` with an empty
 * `outName` converting an i32 attribute to f32 is the documented case.
 * Identity, not name equality, is the test: an attribute of the same name
 * on another domain is a different column and stays refused.
 */
export function requireReportSlot(slot: ReportSlot): void {
  const existing = slot.attrs.get(slot.name);
  if (existing === undefined) return;
  if (existing.type === slot.type && existing.tupleSize === slot.tupleSize) return;
  if (slot.source !== undefined && existing === slot.source) return;
  const want = shapeLabel(slot.type, slot.tupleSize);
  // The two clauses that name the GEOMETRY THE COLLISION IS ON — see
  // `ReportSlot.on`. Everything between them is the same sentence either
  // way, because the hazard is the same either way.
  const output = slot.on === "output";
  const where = output
    ? `on the output's ${slot.domain} domain — the geometry ${slot.nodeType} builds for itself, ` +
      `not the input's —`
    : `on the input's ${slot.domain} domain`;
  const alsoTry = output
    ? ` — removeAttribute upstream cannot help here, because the "${slot.name}" column is not the ` +
      `input's: ${slot.nodeType} writes it on the geometry it emits`
    : `, or remove "${slot.name}" from the input first with removeAttribute if it is genuinely dead`;
  throw new Error(
    `${slot.nodeType}: ${slot.param} "${slot.name}" already exists ${where} ` +
      `as ${shapeLabel(existing.type, existing.tupleSize)}, but ` +
      `${slot.param} is written as ${want} — writing it would DELETE the "${slot.name}" column ` +
      `and everything in it, and the cook would look fine afterwards. Give ${slot.param} a name ` +
      `of its own (e.g. "${slot.suggestion}" — a "__" prefix marks a name internal)${alsoTry}. ` +
      `A name that already holds ${want} is fine: that column is reset, not deleted.`,
  );
}

/** The message {@link Attribute.copyFrom} raises for an index it cannot read. */
function copyRangeError(name: string): Error {
  return new Error(`attribute "${name}": copyFrom range out of bounds`);
}

/**
 * The first slot of `indices[0, count)` naming an element a source of
 * `srcCount` elements does not have, or -1 when every one of them is
 * readable. One pass, in ascending slot order, so the slot it reports is
 * the one a test made per copied element would have reached first.
 *
 * THE TEST IS HERE AND NOT IN THE COPY LOOPS. A conditional that can
 * THROW cannot leave the loop it guards: it may not be hoisted out or
 * reordered around the stores, so every element of every column paid a
 * compare and a branch the copy itself does not need, and the body stayed
 * a load-test-store chain instead of straight-line loads and stores.
 * Decided once, ahead of the columns, it is paid once per CALL — every
 * column of a call shares this index map, and an average call carries
 * 4.3 of them.
 *
 * NO RATIO FOR THE LOOP ALONE IS QUOTED HERE, AND THAT IS DELIBERATE.
 * Three independently written microbenchmarks of this loop disagreed
 * about it on the same machine on 2026-09-20, spanning 0.54 to 0.85 of
 * the old loop at tupleSize 3, and the spread is a property of the
 * measurement rather than of the code: the OLD loop needs hundreds of
 * CALLS to reach its optimizing tier where this one arrives almost at
 * once, so a lightly warmed harness times the warm-up, and a heavily
 * warmed one is sensitive to how the batch, the index map and the
 * working-set size were chosen. A number in a comment in this repository
 * gets quoted, so the honest figure to quote is the END-TO-END one, which
 * all three agreed on and which is what a caller actually gets: a 4-6%
 * shorter eiffel cook, and 36-41% off the share of cook CPU these loops
 * hold (median of 5 CPU profiles a side, the corpus unmoved because the
 * gather is 1.2% of it). Re-measure end to end, never here.
 *
 * WHAT IT DOES NOT DO is reject a fractional or NaN index that lies in
 * range, exactly as the per-element test did not: `indices` is typed as
 * `ArrayLike<number>` and a plain array can hold one. Such an index reads
 * `undefined` out of the source's storage and lands as the typed array's
 * own conversion of it, which is the behaviour every caller has had and
 * is not this scan's business to change.
 *
 * It DOES run for a source holding no columns, where nothing will be
 * copied and so nothing can be out of range. Left that way because the
 * alternative is a test on every call to save four calls over 11.6k
 * elements on the whole corpus and none at all in the eiffel demo.
 */
function firstOutOfRange(indices: ArrayLike<number>, count: number, srcCount: number): number {
  for (let j = 0; j < count; j++) {
    const s = indices[j];
    if (s < 0 || s >= srcCount) return j;
  }
  return -1;
}

function allIntegerIndices(indices: ArrayLike<number>, count: number): boolean {
  for (let i = 0; i < count; i++) {
    if (!Number.isInteger(indices[i])) return false;
  }
  return true;
}

/*
 * ONE GATHER LOOP PER TUPLE WIDTH, and they are as dull as they look.
 *
 * `tupleSize` is a runtime value, so the `for (let k = 0; k < ts; k++)`
 * the general case needs is a loop whose trip count the compiler cannot
 * see: three components become a loop with a compare, an increment and
 * two index computations around each pair of accesses. The widths that
 * exist are few and known — a census of the eiffel demo and the whole
 * graph corpus on 2026-09-20 found tupleSize 1, 2, 3 and 4 and nothing
 * else, with 3 and 4 alone carrying 78% of the scalars moved — so each
 * gets its body written out and `gatherWide` keeps the general case for
 * a width nobody has shipped yet.
 *
 * SEPARATE FUNCTIONS RATHER THAN BRANCHES IN ONE LOOP because the point
 * is the loop body, not the dispatch: one call per COLUMN (4.3 per
 * gather) is free, while a width test per ELEMENT is the thing being
 * removed. They are NOT specialized per array type as well: doing that
 * monomorphically costs eight near-identical copies of each body, or a
 * `new Function` no browser Content-Security-Policy would run, and every
 * harness that measured it put the gain in the low single digits — forty
 * functions for it, so the shared bodies stay. The same caution as
 * {@link firstOutOfRange} applies to that comparison: it is a
 * microbenchmark figure, and the reason to believe THIS split is the
 * end-to-end number, not the isolated one.
 *
 * Every one assumes its indices are in range: {@link firstOutOfRange} has
 * already said so.
 *
 * Fragmented maps (including most of the eiffel demo) stay on these
 * loops. Long stretches of consecutive indices can use bulk copies.
 */
function gather1(
  out: AttrData,
  src: ReadonlyAttrData,
  indices: ArrayLike<number>,
  count: number,
): void {
  for (let j = 0; j < count; j++) out[j] = src[indices[j]];
}

function gather2(
  out: AttrData,
  src: ReadonlyAttrData,
  indices: ArrayLike<number>,
  count: number,
): void {
  for (let j = 0, d = 0; j < count; j++, d += 2) {
    const o = indices[j] * 2;
    out[d] = src[o];
    out[d + 1] = src[o + 1];
  }
}

function gather3(
  out: AttrData,
  src: ReadonlyAttrData,
  indices: ArrayLike<number>,
  count: number,
): void {
  for (let j = 0, d = 0; j < count; j++, d += 3) {
    const o = indices[j] * 3;
    out[d] = src[o];
    out[d + 1] = src[o + 1];
    out[d + 2] = src[o + 2];
  }
}

function gather4(
  out: AttrData,
  src: ReadonlyAttrData,
  indices: ArrayLike<number>,
  count: number,
): void {
  for (let j = 0, d = 0; j < count; j++, d += 4) {
    const o = indices[j] * 4;
    out[d] = src[o];
    out[d + 1] = src[o + 1];
    out[d + 2] = src[o + 2];
    out[d + 3] = src[o + 3];
  }
}

function gatherWide(
  out: AttrData,
  src: ReadonlyAttrData,
  indices: ArrayLike<number>,
  count: number,
  ts: number,
): void {
  for (let j = 0, d = 0; j < count; j++, d += ts) {
    const o = indices[j] * ts;
    for (let k = 0; k < ts; k++) out[d + k] = src[o + k];
  }
}

/**
 * Exclusive destination ends, shared by every numeric column. Only a +1
 * step can extend a run. Blocks may repeat, overlap or arrive out of order.
 * Keep non-integral indices on the gather loops: subarray would round them.
 *
 * Each block costs one temporary view per column. Budget one block per
 * 64 selected elements (see bench:compact). Allow a few early breaks
 * but abandon a fragmented prefix before building a large throwaway list.
 */
function contiguousEnds(indices: ArrayLike<number>, count: number): number[] | undefined {
  if (count < 256 || !Number.isInteger(indices[0])) return undefined;
  const limit = Math.ceil(count / 64);
  const ends: number[] = [];
  let previous = indices[0];
  for (let i = 1; i < count; i++) {
    const next = indices[i];
    if (next !== previous + 1) {
      if (!Number.isInteger(next) || ends.length + 1 >= limit) return undefined;
      if (ends.length >= 8 + i / 64) return undefined;
      ends.push(i);
    }
    previous = next;
  }
  ends.push(count);
  return ends;
}

function gatherRuns(
  out: AttrData,
  src: ReadonlyAttrData,
  indices: ArrayLike<number>,
  ends: readonly number[],
  ts: number,
): void {
  let start = 0;
  for (const end of ends) {
    const offset = indices[start] * ts;
    out.set(src.subarray(offset, offset + (end - start) * ts), start * ts);
    start = end;
  }
}

/**
 * Copy `count` elements of every attribute in `from` into `to`, creating
 * the columns (types, tuple sizes, defaults and string tables) as it goes.
 * `indices` selects which source element lands at each destination slot;
 * `undefined` means the identity, which is one bulk copy per column rather
 * than one call per element.
 *
 * `from` is an `AttributeSet` at nearly every call site, and an ARRAY of
 * columns is accepted only so a caller can hand over a FILTERED SUBSET of
 * one without copying any data — {@link carryPrimitiveAttributes} passes
 * the primitive columns minus `primtype`. That form states its source's
 * element count as `sourceCount`, which a set carries itself; every source
 * index is checked against it. It is iterated twice (create, then fill), so
 * a one-shot generator is not a valid argument; pass an array.
 *
 * `to` is resized only when it is not already the right size — the vertex
 * and primitive sets are sized when the topology is installed, and resizing
 * them again would be a no-op at best. When `to` holds no columns yet its
 * capacity is set to exactly `count`, since the result is built once at a
 * known size.
 *
 * Untouched uniform defaults can be copied as a single tuple for any
 * valid integer selection. Other new columns are written whole without
 * a prior default fill. Columns `to` already held are none of this
 * function's business and keep `resize`'s defaults on any new range.
 *
 * The gather reads and writes the raw storage rather than calling
 * `Attribute.copyFrom` once per element. That call re-checks the pair's
 * shape and allocates a `subarray` VIEW for every element of every column,
 * which is precisely the per-element allocation the SoA rule exists to
 * forbid: half a million points cost half a million transient objects. The
 * shape is checked once here instead — each destination column was just
 * created from its source's own type and tuple size, so the two always
 * match — and so, since 2026-09-20, is the SOURCE INDEX: one pass over the
 * index map ahead of the columns ({@link firstOutOfRange}) decides what a
 * test inside every copy loop used to, and raises exactly what `copyFrom`
 * would have, naming the same column. Numeric columns use bulk copies
 * for long runs and otherwise a loop per tuple width. String columns
 * keep the `copyFrom` path: their values are indices into a per-attribute
 * table and have to be re-interned into the destination's, which is
 * knowledge the attribute owns — and they are 0.6% of the corpus' gathered
 * scalars and none of the eiffel demo's, so nothing here is shaped around
 * them.
 *
 * ON A RANGE ERROR `to` IS LEFT WITH ITS COLUMNS CREATED AND SIZED BUT
 * NOT ONE ELEMENT WRITTEN, AND THAT IS A PRECONDITION ON CALLERS RATHER
 * THAN A PROMISE TO THEM. It is the one behaviour that moved when the
 * source-index test came out of the copy loops: the per-element test
 * threw partway through the FIRST column, so slots 0 to the offending one
 * held gathered values and a string column had already interned them into
 * `to`'s table. Nothing observes the difference today, because all 15
 * call sites build a fresh destination for the gather and none of them
 * catches the error and carries on — the throw reaches the executor,
 * which wraps it and discards the geometry. A caller that gathered into a
 * destination it meant to keep, or that caught this and read `to`
 * afterwards, would be relying on a partial write that no longer happens;
 * such a caller has to size and fill `to` itself.
 */
export function copyElements(
  from: AttributeSet,
  to: AttributeSet,
  indices: ArrayLike<number> | undefined,
  count: number,
): void;
export function copyElements(
  from: readonly Attribute[],
  to: AttributeSet,
  indices: ArrayLike<number> | undefined,
  count: number,
  sourceCount: number,
): void;
export function copyElements(
  from: AttributeSet | readonly Attribute[],
  to: AttributeSet,
  indices: ArrayLike<number> | undefined,
  count: number,
  sourceCount?: number,
): void {
  // Every source index is bounded by the source's ELEMENT COUNT, never by
  // its capacity: capacity is allocation and depends on how the source was
  // built (exactly its count for a clone or a merge, rounded up by
  // doubling for a cloud that grew), so bounding by it would let an index
  // past the last element read a dead slot on one source and throw on
  // another. A set knows its count; an array of columns is handed it.
  //
  // Which of the two it is, asked as `"count" in from` rather than
  // `instanceof`: two copies of this library in one process (a duplicate
  // in a dependency tree, a bundle beside a dist import) have two
  // `AttributeSet` classes, and a set from the other one is not an
  // instance of this one — while an array of columns has no `count`
  // under any of them.
  const srcCount = "count" in from ? from.count : sourceCount;
  if (srcCount === undefined) {
    throw new Error(
      "copyElements: internal — an array of columns must state its source element count",
    );
  }
  // SIZED BEFORE THE COLUMNS EXIST, and the columns created uninitialized,
  // because every column created here is written whole below: the
  // identity is one `copyFrom` over `[0, count)`, and a gather writes slot
  // `j` for every `j < count` — so the default fill `add` and `resize`
  // would run first is overwritten element for element before anything
  // reads it. A set that holds no columns yet is sized at exactly `count`;
  // one that already holds columns of its own (a sampler's output cloud,
  // handed to `carryPrimitiveAttributes`) goes through `resize`, which
  // gives THOSE the default over any new range, since nothing here writes
  // them.
  if (to.size === 0) resizeForOverwrite(to, count);
  else if (to.count !== count) to.resize(count);
  // THE SOURCE INDICES ARE CHECKED ONCE HERE, NOT ONCE PER ELEMENT COPIED
  // — see {@link firstOutOfRange} for why, and for why no isolated speed
  // figure is quoted for it. Raised from inside the column loop rather
  // than from here so that the error still NAMES A COLUMN, and names the
  // same one it always did: every column shares this index map, so the
  // first column copied is the one a per-element test reached the
  // offending slot in. A `from` holding no columns copies nothing and so
  // still raises nothing — it is scanned all the same, which costs four
  // calls on the whole corpus and is not worth a test to avoid.
  //
  // Nothing is written before this decides, which is the one behaviour
  // that moved; the doc comment above states it as the precondition it
  // now is.
  const bad = indices === undefined ? -1 : firstOutOfRange(indices, count, srcCount);
  // Equal sizes alone don't rule out a permutation or duplicate indices.
  // Share only full domains, never a prefix retaining a larger selection.
  let identity = bad < 0 && count > 0 && count === srcCount && count === to.capacity;
  if (identity && indices !== undefined) {
    for (let i = 0; i < count; i++) {
      if (indices[i] !== i) {
        identity = false;
        break;
      }
    }
  }
  const ends = !identity && indices !== undefined && bad < 0 ? contiguousEnds(indices, count) : undefined;
  // Fractional or NaN indices follow the ordinary typed-array read rules.
  // A successful run scan already proves integrality. Check other maps at
  // most once, and only if a uniform column can actually use the answer.
  let whole = identity ? true : indices === undefined ? count <= srcCount : undefined;
  for (const attr of from) {
    if (bad < 0 && count >= 2 && count === to.capacity && isUniformDefault(attr)) {
      whole ??= ends !== undefined || (indices !== undefined && allIntegerIndices(indices, count));
      if (whole) {
        addUniformDefault(to, attr.name, attr.type, attr.tupleSize, attr.defaultValue);
        continue;
      }
    }
    // Strings still need their own compacted intern table.
    if (identity && attr.type !== "string") shareColumn(to, attr, count);
    else addForOverwrite(to, attr.name, attr.type, attr.tupleSize, attr.defaultValue);
  }
  for (const attr of from) {
    const dst = to.require(attr.name);
    if (bad >= 0) throw copyRangeError(dst.name);
    if (isUniformDefault(dst) || (identity && attr.type !== "string")) continue;
    if (indices === undefined) {
      if (count > srcCount) throw copyRangeError(dst.name);
      dst.copyFrom(attr, 0, 0, count);
      continue;
    }
    if (attr.type === "string") {
      for (let j = 0; j < count; j++) dst.copyFrom(attr, indices[j], j, 1);
      continue;
    }
    const src = attr.data;
    const out = dst.writable();
    const ts = attr.tupleSize;
    if (ends) gatherRuns(out, src, indices, ends, ts);
    else if (ts === 1) gather1(out, src, indices, count);
    else if (ts === 2) gather2(out, src, indices, count);
    else if (ts === 3) gather3(out, src, indices, count);
    else if (ts === 4) gather4(out, src, indices, count);
    else gatherWide(out, src, indices, count, ts);
  }
}

/** A name a carried primitive column could take instead, offered as the fix. */
function carrySuggestion(name: string): string {
  return `prim${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/**
 * Carry a SOURCE PRIMITIVE's attributes onto elements a sampler just
 * produced: `srcPrim[j]` names the primitive destination element `j` came
 * from, and every primitive column except `primtype` is gathered through
 * it. This is the road's `roadWidth` reaching the lamps standing on it.
 *
 * Every node that samples a primitive down onto points builds a FRESH
 * cloud and reads nothing from `attrs.primitive`, so before this helper a
 * per-edge value died at the sampler and no manual workaround existed
 * either. The carry is AUTOMATIC and has no opt-out param on purpose: the
 * author who wrote `roadWidth` must get it without knowing a knob exists,
 * and `place/along-curve` would otherwise have to re-expose one.
 *
 * Deliberately NO index column rides along with the values. Primitive
 * numbering is per-partition, so a shipped `sourcePrimitive` would differ
 * between one cell and the whole region and redden split-equals-whole,
 * which compares every point attribute float-exact. Values carry; identity
 * does not.
 *
 * `primtype` is excluded because it is a type TAG rather than a value —
 * `"polyline"` says nothing about a point, and the library already
 * special-cases the name where a node writes the primitive domain.
 *
 * COLLISIONS ARE REFUSED, never merged, renamed or silently dropped. A
 * sampler carries no input POINT attributes, so the only name a carried
 * column can hit is one the node itself just wrote (`P`, `tangent`,
 * `curveU`, `seed`, ...), and landing on it would DELETE what the node
 * wrote and still return a plausible cook — the failure
 * {@link requireReportSlot} exists to refuse. `AttributeSet.add` would
 * raise `attribute "P" already exists`, which names neither the node nor
 * the fix, so the refusal is made here instead.
 *
 * The accepted cost, recorded so nobody rediscovers it as a bug: every
 * upstream primitive attribute is now part of a sampler's output
 * contract, so an unrelated `connectPoints` `lengthAttr` widens the
 * samples too. The widening is bounded — only `connectPoints` and
 * `promoteAttribute` produce primitive columns — and losing the value
 * silently is worse.
 */
export function carryPrimitiveAttributes(
  from: AttributeSet,
  to: AttributeSet,
  srcPrim: ArrayLike<number>,
  nodeType: string,
  toDomain: "point" | "primitive",
): void {
  // The destination is sized by its own node (a fresh cloud, or
  // setTopology). A mismatch here would make copyElements RESIZE it,
  // which on the primitive domain would silently desync it from the
  // topology — exactly the plausible-looking cook this library refuses.
  if (to.count !== srcPrim.length) {
    throw new Error(
      `${nodeType}: internal — carrying primitive attributes onto ${srcPrim.length} ${toDomain} elements, but that domain holds ${to.count}`,
    );
  }
  const carried: Attribute[] = [];
  for (const attr of from) {
    if (attr.name === PRIMTYPE_ATTR) continue;
    const existing = to.get(attr.name);
    if (existing !== undefined) {
      throw new Error(
        `${nodeType}: the input's primitive attribute "${attr.name}" ` +
          `(${shapeLabel(attr.type, attr.tupleSize)}) is carried onto this node's samples, but ` +
          `"${attr.name}" is already the ${shapeLabel(existing.type, existing.tupleSize)} ` +
          `${toDomain} attribute this node writes itself — carrying it would DELETE that column ` +
          `and the cook would look fine afterwards. Primitive attributes come along ` +
          `automatically and there is no opt-out, so give this one a name of its own where it ` +
          `is written (the "name" param of the setAttribute or promoteAttribute that produced ` +
          `it, e.g. "${carrySuggestion(attr.name)}"), or drop it upstream with removeAttribute ` +
          `(domain "primitive", names ["${attr.name}"]) if it is dead. The names this node owns ` +
          `on its ${toDomain} domain are: ${to.names().join(", ")}. "${PRIMTYPE_ATTR}" is the ` +
          `one primitive attribute never carried — it is a type tag, not a value.`,
      );
    }
    carried.push(attr);
  }
  if (carried.length === 0) return;
  copyElements(carried, to, srcPrim, srcPrim.length, from.count);
}

/**
 * Build a points-only geometry holding the selected point indices of
 * `src`, carrying every point attribute (types, tuple sizes, defaults,
 * string tables). Topology is not carried — the result is a point cloud.
 */
/**
 * How little of a segment may lie along a slab axis before the slab counts
 * as parallel to it, as a FRACTION of the segment's own length.
 *
 * Relative, never absolute, because "little" has nothing else to be
 * measured against here. {@link segmentHitsBox} asks whether the segment
 * has any extent along an axis before dividing by that extent, and the
 * same 1e-9 of projection is a dead-parallel ray on a chord tens of units
 * long and an ordinary crossing on a chord that short. An absolute epsilon
 * small enough for the short chord is below what f32 can hold at world
 * scale, so the branch would never be taken and a grazing chord would
 * divide by something indistinguishable from zero.
 *
 * 1e-6 is about eight f32 spacings and changes nothing in f64: for a
 * near-parallel chord the two branches already AGREE in the limit —
 * outside the slab the two enormous roots share a sign and fail
 * `tMin > tMax`, which is the parallel branch's `return false`; inside it
 * they straddle and leave the interval alone, which is its `continue`.
 * This computes that answer instead of arriving at it through 1e12.
 */
export const PARALLEL_FRACTION = 1e-6;

/**
 * Does the segment from (fx, fy, fz) to (tx, ty, tz) pass through the box
 * whose centre, axes and half extents sit at the given offsets?
 *
 * The slab method IN THE BOX'S OWN FRAME, not the world frame. A box in
 * this library is oriented by a quaternion and is axis-aligned in nobody's
 * frame but its own, so the segment is projected onto the box's three axes
 * and the interval test runs there. A world-space AABB test would be a
 * different — and always larger — box, which on a banked or rolled
 * placement reports a hit that is not there. On a straight the two agree
 * and through a bend they do not, which is precisely where it matters.
 *
 * OFFSETS FOR THE TABLES, SCALARS FOR THE CENTRE, because this runs once
 * per (point, box, ray) triple and a per-call `[x, y, z]` is exactly the
 * per-element allocation the hot-path rule forbids. A caller holding one
 * box in scratch passes offset 0; a caller walking an SoA table passes
 * `b * 9` and `b * 3`. The centre is three scalars rather than a third
 * table because one caller MOVES it — `occlusionCull` re-tests the same
 * box at each rung of its push ladder — and a table would have to be
 * rewritten per attempt to say the same thing.
 *
 * `<=` in the parallel test rather than `<` so that a degenerate
 * zero-length segment — a point, which `near === far` with `spread === 0`
 * produces, and which an eye with nowhere to look produces — takes the
 * parallel branch on all three axes and is tested for CONTAINMENT instead
 * of dividing by zero. That is the only reading a degenerate segment has.
 *
 * TWO NODES SHARE THIS AND THEY DID NOT ALWAYS. `occlusionCull` and
 * `pathCoverage` each carried a copy, and the copies had already drifted
 * apart inside one change: one measured the segment with `Math.hypot` and
 * the other with `Math.sqrt` of the sum of squares, which are not the same
 * f64 and so gave the two nodes different parallel thresholds. A slab test
 * is delicate enough that one copy is the only maintainable number.
 */
export function segmentHitsBox(
  fx: number,
  fy: number,
  fz: number,
  tx: number,
  ty: number,
  tz: number,
  cx: number,
  cy: number,
  cz: number,
  axes: ArrayLike<number>,
  axesOffset: number,
  half: ArrayLike<number>,
  halfOffset: number,
): boolean {
  const ox = fx - cx;
  const oy = fy - cy;
  const oz = fz - cz;
  const dx = tx - fx;
  const dy = ty - fy;
  const dz = tz - fz;
  // `Math.sqrt` of the sum rather than `Math.hypot`: hypot carries an
  // overflow guard this does not need — these are world coordinates, not
  // values within a factor of two of the f64 ceiling — and it costs about
  // ten times as much in the innermost loop of two nodes. The two copies
  // this replaced disagreed on exactly this line.
  const parallel = PARALLEL_FRACTION * Math.sqrt(dx * dx + dy * dy + dz * dz);
  let tMin = 0;
  let tMax = 1;
  for (let a = 0; a < 3; a++) {
    const o = axesOffset + a * 3;
    const ex = axes[o];
    const ey = axes[o + 1];
    const ez = axes[o + 2];
    const lo = ox * ex + oy * ey + oz * ez;
    const ld = dx * ex + dy * ey + dz * ez;
    const h = half[halfOffset + a];
    if (Math.abs(ld) <= parallel) {
      // Parallel to this slab: outside it here is outside it everywhere.
      if (lo < -h || lo > h) return false;
      continue;
    }
    let t1 = (-h - lo) / ld;
    let t2 = (h - lo) / ld;
    if (t1 > t2) {
      const swap = t1;
      t1 = t2;
      t2 = swap;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return false;
  }
  return true;
}

/** How often a per-element scan checks for cancellation. */
export const CANCEL_STRIDE = 256;

export function gatherPoints(src: Geometry, indices: ArrayLike<number>): Geometry {
  const out = new Geometry();
  copyElements(src.attrs.point, out.attrs.point, indices, indices.length);
  return out;
}

/**
 * How {@link gatherPrimitives} builds the output's POINT domain — the one
 * thing a caller selecting primitives still has to decide.
 *
 * - `"all"` copies the point domain whole and leaves the topology the
 *   indices it arrived with. A primitive filter's `unreferencedPoints
 *   "keep"`: same points, same order, same identities.
 * - `"referenced"` compacts to the points some surviving primitive still
 *   references, in ascending source order, and renumbers the topology onto
 *   them. A primitive filter's `unreferencedPoints "drop"`.
 * - An EXPLICIT ascending list of distinct source point indices — the same
 *   array {@link gatherPoints} takes — keeps exactly those points and
 *   renumbers onto them. This is what a POINT filter running
 *   `topology "keep"` passes: the survivors are already chosen, including
 *   ones no primitive references, and the primitive list must be the
 *   primitives all of whose points are in it.
 *
 * The explicit form carries a PRECONDITION the other two cannot violate:
 * every point a surviving primitive references must appear in the
 * selection. A caller that breaks it would otherwise get a stale index
 * that `setTopology`'s bounds check accepts — a silently wrong point — so
 * the vertex walk below checks it and throws instead.
 */
export type GatherPointRule = "all" | "referenced" | ArrayLike<number>;

/**
 * Remap slot for a point the output does not carry. A geometry can never
 * hold 2^32 - 1 points, so no real index collides with it.
 */
const GATHER_NO_POINT = 0xffffffff;

/**
 * The precondition {@link GatherPointRule}'s explicit form carries, spelled
 * out with the primitive that broke it — an error path, so the search for
 * the owning primitive is a scan.
 */
function gatherSelectionError(
  newStart: Uint32Array,
  newCount: Uint32Array,
  prims: ArrayLike<number>,
  vertex: number,
  point: number,
): Error {
  let owner = -1;
  for (let k = 0; k < newStart.length; k++) {
    if (vertex >= newStart[k] && vertex < newStart[k] + newCount[k]) {
      owner = k;
      break;
    }
  }
  const source = owner >= 0 ? prims[owner] : -1;
  return new Error(
    `gatherPrimitives: source primitive ${source} references point ${point}, which is not in the explicit ` +
      "point selection; the explicit rule keeps exactly the points it is given, so the primitive list must " +
      "hold only primitives ALL of whose points are selected (that is the survival rule the point filters' " +
      'topology "keep" applies). Pass "referenced" instead to let the point domain follow the primitives.',
  );
}

/**
 * Build a geometry holding the selected PRIMITIVES of `src`, with their
 * topology intact: the chosen primitives in the given order, each keeping
 * its own vertices in their own order, plus every vertex, primitive and
 * detail attribute carried across.
 *
 * The counterpart of {@link gatherPoints}, and deliberately the only one of
 * the pair that preserves topology — which is the whole reason
 * `filterPrimitivesByBounds` and `filterPrimitivesByAttribute` exist, and
 * (through the explicit {@link GatherPointRule}) what the point filters'
 * `topology "keep"` is built on.
 *
 * `points` decides the point domain; see {@link GatherPointRule}.
 */
export function gatherPrimitives(
  src: Geometry,
  prims: ArrayLike<number>,
  points: GatherPointRule,
): Geometry {
  const starts = src.primVertexStart;
  const counts = src.primVertexCount;
  const v2p = src.vertexToPoint;
  const nPrim = prims.length;
  let nv = 0;
  for (let k = 0; k < nPrim; k++) nv += counts[prims[k]];
  // Source vertex index of each surviving vertex, so vertex attributes
  // travel with the primitive that owns them.
  const vertexSrc = new Uint32Array(nv);
  const newStart = new Uint32Array(nPrim);
  const newCount = new Uint32Array(nPrim);
  let w = 0;
  for (let k = 0; k < nPrim; k++) {
    const p = prims[k];
    const c = counts[p];
    const s = starts[p];
    newStart[k] = w;
    newCount[k] = c;
    for (let j = 0; j < c; j++) vertexSrc[w++] = s + j;
  }

  const np = src.pointCount;
  let pointSrc: ArrayLike<number> | undefined;
  let remap: Uint32Array | undefined;
  if (points === "referenced") {
    const used = new Uint8Array(np);
    for (let v = 0; v < nv; v++) used[v2p[vertexSrc[v]]] = 1;
    // Prefilled with the sentinel so the walk below reads the same way
    // under both renumbering rules; an unused slot is never read here,
    // since every surviving vertex names a point this loop marked used.
    remap = new Uint32Array(np).fill(GATHER_NO_POINT);
    let kept = 0;
    for (let i = 0; i < np; i++) {
      if (used[i] === 1) remap[i] = kept++;
    }
    const src2 = new Uint32Array(kept);
    let k = 0;
    for (let i = 0; i < np; i++) {
      if (used[i] === 1) src2[k++] = i;
    }
    pointSrc = src2;
  } else if (points !== "all") {
    // An explicit selection: the caller already chose the points, so the
    // remap is read off it rather than derived from what survives.
    pointSrc = points;
    remap = new Uint32Array(np).fill(GATHER_NO_POINT);
    for (let j = 0; j < points.length; j++) {
      const p = points[j];
      // Distinctness, checked while the remap is being written rather than
      // in a pass of its own: a repeated index would silently win with its
      // LAST slot, and every vertex naming that point would then land on a
      // copy the caller did not mean. The membership half of the
      // precondition is checked in the vertex walk below.
      if (remap[p] !== GATHER_NO_POINT) {
        throw new Error(
          `gatherPrimitives: point ${p} appears more than once in the explicit point selection ` +
            "(at indices " +
            `${remap[p]} and ${j}); the selection must be distinct and ascending — it names each kept ` +
            "point once, in source order, exactly as gatherPoints takes it.",
        );
      }
      remap[p] = j;
    }
  }

  const out = new Geometry();
  // Points first, so the topology check validates the new vertex
  // references against the right point count.
  copyElements(src.attrs.point, out.attrs.point, pointSrc, pointSrc?.length ?? np);
  const newV2P = new Uint32Array(nv);
  for (let v = 0; v < nv; v++) {
    const pt = v2p[vertexSrc[v]];
    if (remap === undefined) {
      newV2P[v] = pt;
      continue;
    }
    const to = remap[pt];
    if (to === GATHER_NO_POINT) throw gatherSelectionError(newStart, newCount, prims, v, pt);
    newV2P[v] = to;
  }
  // All three were allocated in this call and are not used past this line
  // (`newStart`/`newCount` feed only the error above), so `out` adopts them.
  adoptTopology(out, newV2P, newStart, newCount);
  copyElements(src.attrs.vertex, out.attrs.vertex, vertexSrc, nv);
  copyElements(src.attrs.primitive, out.attrs.primitive, prims, nPrim);
  copyElements(src.attrs.detail, out.attrs.detail, undefined, src.attrs.detail.count);
  return out;
}

/**
 * The arc-length table of ONE polyline primitive: the walk along its
 * vertices, per-segment geometry, and the running length. Every path node
 * measures distance through this — sampling, resampling and tangents all
 * need the same numbers, and computing them twice is how two nodes drift
 * apart.
 *
 * All arrays are SoA typed arrays holding f64 values (positions are read
 * from an f32 column, so no precision is lost or invented). A polyline of
 * `nv` vertices has `nv - 1` segments; segment `k` runs from vertex `k`
 * to vertex `k + 1`.
 */
export interface PolylineArcTable {
  /** Index of this primitive in the source geometry. */
  readonly prim: number;
  /**
   * Point index of each vertex along the path, in walk order. A closed
   * path repeats its first point as the last entry — closure is
   * structural, carried by the topology and nothing else.
   */
  readonly points: Uint32Array;
  /** Start position of each segment, 3 per segment. */
  readonly segStart: Float64Array;
  /** Segment delta (unnormalized direction), 3 per segment. */
  readonly segDir: Float64Array;
  /** Segment length, one per segment. */
  readonly segLen: Float64Array;
  /** Length before each segment; `nSeg + 1` entries, `cum[0] === 0`. */
  readonly cum: Float64Array;
  /** Total arc length of this polyline (`cum[nSeg]`). */
  readonly length: number;
  /** Whether the last vertex references the first vertex's point. */
  readonly closed: boolean;
}

/**
 * The refusal a path node gives when it finds no path.
 *
 * Shared by {@link polylineWalks} and everything layered on it, because it
 * is the single most likely thing to go wrong upstream of a path node and
 * the message is what tells an author which node ate the topology. An
 * error this specific is worth exactly one copy.
 */
function noPolylines(geo: Geometry, nodeType: string): Error {
  const what =
      geo.primitiveCount === 0
        ? `the input is a plain point cloud (${geo.pointCount} points, 0 primitives)`
        : `the input has ${geo.primitiveCount} primitives but no usable polyline among them (a polyline needs primtype "polyline" and at least 2 vertices)`;
  return new Error(
      `${nodeType}: input has no polyline primitives — ${what}. Build a path in-graph with pointsToPath (or createPolyline in TypeScript). If one WAS built upstream, a node between it and ${nodeType} dropped the topology: any node that can REMOVE points rebuilds the point domain from the survivors and the primitives go with it — filterByDensity, filterByBounds, filterByAttribute, filterByExpression, selfPrune, partitionByAttribute — and mergePoints does the same when it concatenates clouds, as does repeatPoints when it repeats them. Category is not the rule: projectToPlane is categorised "filter" but preserves topology, and filterByAttribute drops it even when its predicate keeps every point. The primitive filters, filterPrimitivesByBounds and filterPrimitivesByAttribute, are never the culprit for a DROPPED topology — they filter the PRIMITIVE domain and preserve the topology of everything they keep — but either can empty that domain by rejecting every primitive, so if one is upstream, check its bounds/vertex/mode or its attribute/comparison/value before you move anything. Fix by moving pointsToPath after those nodes, so the path is built over the points that survive.`,
  );
}

/**
 * A MESH WITH NOTHING IN IT, as opposed to something that is not a mesh.
 *
 * A streamed cell no surface crosses hands its readers one — `meshFromField`
 * contours to nothing, `filterPrimitivesByBounds` cuts everything away — and
 * a node with an answer for "no triangles" should give it rather than fail
 * the cell. A point cloud or a path has no triangles either, and there the
 * refusal is the useful answer, so the two have to be told apart when there
 * is no primitive left to look at.
 *
 * The TAG COLUMN tells them apart. Every mesh builder adds `primtype` with
 * "poly" as its default and the path builders with "polyline"; a point cloud
 * has no such column, and a filter that drops topology leaves none behind.
 * The default outlives the last primitive, so it still names the kind.
 *
 * Points do not matter: `filterPrimitivesByBounds` leaves them behind unless
 * told to drop them. A merge keeps the default its inputs agree on; one whose
 * inputs differ (a mesh and a path, a mesh and a point cloud) has no one kind
 * to read once it is empty, and is not accepted here.
 */
export function isEmptyMesh(geo: Geometry): boolean {
  if (geo.primitiveCount > 0) return false;
  const kind = geo.attrs.primitive.get(PRIMTYPE_ATTR);
  return kind !== undefined && kind.defaultValue === "poly";
}

/** One polyline's vertex walk, without any of its measurements. */
export interface PolylineWalk {
  /** Index of this primitive in the source geometry. */
  readonly prim: number;
  /** Point index of each vertex along the path, in walk order. */
  readonly points: Uint32Array;
  /** Whether the last vertex references the first vertex's point. */
  readonly closed: boolean;
}

/**
 * Which points each polyline visits, in order — the part of
 * {@link polylineArcTables} that does not measure anything.
 *
 * Split out because arc length is not free: the full table stores eight
 * doubles per segment and takes a square root per segment, and a
 * node that only walks the topology pays all of it for nothing. `pathScan`
 * is exactly that node — it accumulates one add per component and reads no
 * distance at all — so on a long path the measuring it did not ask for
 * dominated the work it did.
 *
 * The primtype filter, the two-vertex minimum and the refusal message all
 * live here, so the two entry points cannot disagree about what counts as
 * a polyline.
 */
export function polylineWalks(
  geo: Geometry,
  nodeType: string,
  onEmpty: "throw" | "none" | "emptyInput" = "throw",
): PolylineWalk[] {
  const v2p = geo.vertexToPoint;
  const starts = geo.primVertexStart;
  const counts = geo.primVertexCount;
  const primType = geo.attrs.primitive.get(PRIMTYPE_ATTR);
  const walks: PolylineWalk[] = [];
  // Own the indices even when source primitives overlap or the caller
  // replaces topology. Each walk gets a disjoint span of the snapshot.
  const include = (p: number) =>
    counts[p] >= 2 && (!primType || primType.getString(p) === "polyline");
  let total = 0;
  for (let p = 0; p < geo.primitiveCount; p++) {
    if (include(p)) total += counts[p];
  }
  const indices = new Uint32Array(total);
  let offset = 0;
  for (let p = 0; p < geo.primitiveCount; p++) {
    if (!include(p)) continue;
    const nv = counts[p];
    const v0 = starts[p];
    const points = indices.subarray(offset, offset + nv);
    offset += nv;
    for (let k = 0; k < nv; k++) points[k] = v2p[v0 + k];
    walks.push({ prim: p, points, closed: v2p[v0] === v2p[v0 + nv - 1] });
  }
  // `onEmpty: "none"` IS FOR THE NODES THAT HAVE AN ANSWER WITHOUT A PATH,
  // and there are few of them. Most path nodes have nothing to say to a
  // cloud with no polyline in it -- `pathScan` has nothing to scan,
  // `pathResample` nothing to resample -- so the throw is the right
  // report and stays the default. `pathShift` is the exception: its
  // per-point rule already says a point in no polyline MISSES, so a
  // geometry with no polyline at all is that same rule applied to every
  // point rather than a new situation. Letting it ask costs one argument
  // and keeps the selection rule above -- two vertices, and `primtype`
  // when the geometry declares one -- in one place. A caller that
  // mirrored those two clauses locally would be a second copy free to
  // drift from this one.
  // `onEmpty: "emptyInput"` IS FOR THE NODES THAT HAVE AN ANSWER FOR
  // NOTHING AT ALL. A geometry with no points is not a cloud with no path
  // in it: it is what a partitioned cook hands a path node whenever its
  // cell holds none of the paths — the filter upstream kept nothing, and
  // was right to — and "walk no paths" has the answer "no walks", so the
  // node puts out nothing. Points that should have been a path and are
  // not still get the refusal. Opt-in rather than the default because a
  // node has to be checked to put out a well-formed EMPTY output before it
  // may say so; `emptyPaths.test.ts` holds each one that does.
  if (walks.length === 0 && (onEmpty === "throw" || (onEmpty === "emptyInput" && geo.pointCount > 0))) {
    throw noPolylines(geo, nodeType);
  }
  return walks;
}

/**
 * Build one {@link PolylineArcTable} per polyline primitive, in primitive
 * index order. Primitives with fewer than 2 vertices are skipped, and so
 * are primitives whose `primtype` is not `"polyline"` (a geometry with no
 * `primtype` attribute at all has every multi-vertex primitive treated as
 * a polyline). Throws — naming `nodeType` — when the input has no usable
 * polyline, because a path node with no path is always an authoring
 * mistake worth reporting loudly — except, under `onEmpty: "emptyInput"`,
 * an input with no points at all, which is nothing to walk rather than a
 * mistake (see {@link polylineWalks}) and yields no tables.
 */
export function polylineArcTables(
  geo: Geometry,
  nodeType: string,
  onEmpty: "throw" | "emptyInput" = "throw",
): PolylineArcTable[] {
  const P = geo.attrs.point.get("P");
  if (!P || P.type !== "f32" || P.tupleSize < 3) {
    throw new Error(`${nodeType}: input needs a point attribute "P" (f32, tupleSize >= 3)`);
  }
  const pd = P.data;
  const ps = P.tupleSize;
  const tables: PolylineArcTable[] = [];
  const walks = polylineWalks(geo, nodeType, onEmpty);
  const segments = walks.reduce((sum, walk) => sum + walk.points.length - 1, 0);
  // A sweep can cache cumulative lengths. Keep them separate so the
  // cache never pins the transient segment coordinates and lengths.
  const scratch = new Float64Array(segments * 7);
  const distances = new Float64Array(segments + walks.length);
  let offset = 0;
  let distanceOffset = 0;
  for (const walk of walks) {
    const { prim: p, points, closed } = walk;
    const nv = points.length;
    const nSeg = nv - 1;
    const segStart = scratch.subarray(offset, offset + 3 * nSeg);
    const segDir = scratch.subarray(offset + 3 * nSeg, offset + 6 * nSeg);
    const segLen = scratch.subarray(offset + 6 * nSeg, offset + 7 * nSeg);
    offset += 7 * nSeg;
    const cum = distances.subarray(distanceOffset, distanceOffset + nv);
    distanceOffset += nv;
    for (let k = 0; k < nSeg; k++) {
      const a = points[k] * ps;
      const b = points[k + 1] * ps;
      const dx = pd[b] - pd[a];
      const dy = pd[b + 1] - pd[a + 1];
      const dz = pd[b + 2] - pd[a + 2];
      segStart[k * 3] = pd[a];
      segStart[k * 3 + 1] = pd[a + 1];
      segStart[k * 3 + 2] = pd[a + 2];
      segDir[k * 3] = dx;
      segDir[k * 3 + 1] = dy;
      segDir[k * 3 + 2] = dz;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      segLen[k] = len;
      cum[k + 1] = cum[k] + len;
    }
    tables.push({
      prim: p,
      points,
      closed,
      segStart,
      segDir,
      segLen,
      cum,
      length: cum[nSeg],
    });
  }
  return tables;
}

/**
 * Locate the arc-length position `s` on a cumulative-length array
 * (`cum[0] === 0`, one entry per segment boundary), writing
 * `[segment index, t]` into `out` — a caller-owned scratch tuple, because
 * this runs once per sample and per-sample allocation is exactly what the
 * SoA hot-path rule forbids. `t` is in [0, 1] along the segment.
 * Positions past the end clamp to the last segment, and a zero-length
 * segment reports `t = 0`, so the answer is always a real segment.
 *
 * The segment length is taken as `cum[seg + 1] - cum[seg]` rather than a
 * stored per-segment length. That is deliberate: the difference and the
 * stored length are not the same f64 in general, and every sampler in the
 * library must agree on which one it means.
 */
export function locateOnArcLength(out: number[], cum: Float64Array, s: number): number[] {
  // First segment j with cum[j + 1] > s; clamp to the last segment.
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid + 1] > s) hi = mid;
    else lo = mid + 1;
  }
  const segLen = cum[lo + 1] - cum[lo];
  out[0] = lo;
  out[1] = segLen > 0 ? Math.min((s - cum[lo]) / segLen, 1) : 0;
  return out;
}

/** Quaternion product out = a ⊗ b (Hamilton, [x, y, z, w] layout). */
export function quatMul(
  out: number[],
  ax: number,
  ay: number,
  az: number,
  aw: number,
  bx: number,
  by: number,
  bz: number,
  bw: number,
): number[] {
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

/**
 * Quaternion for extrinsic XYZ Euler rotation in degrees: rotates about
 * the world X axis first, then world Y, then world Z (`R = Rz · Ry · Rx`).
 * This is equivalent to intrinsic ZYX; in three.js terms, Euler order
 * "ZYX".
 */
export function quatFromEulerDeg(out: number[], rx: number, ry: number, rz: number): number[] {
  const hx = (rx * Math.PI) / 360;
  const hy = (ry * Math.PI) / 360;
  const hz = (rz * Math.PI) / 360;
  const sx = Math.sin(hx);
  const cx = Math.cos(hx);
  const sy = Math.sin(hy);
  const cy = Math.cos(hy);
  const sz = Math.sin(hz);
  const cz = Math.cos(hz);
  // qz ⊗ qy ⊗ qx expanded.
  out[0] = sx * cy * cz - cx * sy * sz;
  out[1] = cx * sy * cz + sx * cy * sz;
  out[2] = cx * cy * sz - sx * sy * cz;
  out[3] = cx * cy * cz + sx * sy * sz;
  return out;
}

/**
 * Quaternion ([x, y, z, w]) from an orthonormal right-handed basis given
 * as the images of the local +X, +Y, +Z axes (the rotation matrix's
 * columns). Uses the trace-based branch structure of three.js
 * `Quaternion.setFromRotationMatrix`, so the result composes with
 * three.js `Matrix4.compose` exactly like quaternions built by three.
 */
export function quatFromBasis(
  out: number[],
  xx: number,
  xy: number,
  xz: number,
  yx: number,
  yy: number,
  yz: number,
  zx: number,
  zy: number,
  zz: number,
): number[] {
  // Row-major element names (m<row><col>) over columns X, Y, Z.
  const m11 = xx;
  const m12 = yx;
  const m13 = zx;
  const m21 = xy;
  const m22 = yy;
  const m23 = zy;
  const m31 = xz;
  const m32 = yz;
  const m33 = zz;
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    out[0] = (m32 - m23) * s;
    out[1] = (m13 - m31) * s;
    out[2] = (m21 - m12) * s;
    out[3] = 0.25 / s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
    out[0] = 0.25 * s;
    out[1] = (m12 + m21) / s;
    out[2] = (m13 + m31) / s;
    out[3] = (m32 - m23) / s;
  } else if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
    out[0] = (m12 + m21) / s;
    out[1] = 0.25 * s;
    out[2] = (m23 + m32) / s;
    out[3] = (m13 - m31) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
    out[0] = (m13 + m31) / s;
    out[1] = (m23 + m32) / s;
    out[2] = 0.25 * s;
    out[3] = (m21 - m12) / s;
  }
  return out;
}

/**
 * Write a unit central-difference tangent at every point of every
 * polyline, into a tuple-3 destination indexed by POINT.
 *
 * The rule, which both callers repeat in their own descriptions: the
 * tangent at a point is the normalized difference between its
 * neighbours along the path, which stays smooth through corners; at the
 * ends of an open path it is the adjacent segment direction, and a
 * closed path wraps. Where the two neighbours coincide — a hairpin — the
 * forward segment stands in, pointing the way the path LEAVES the point.
 * A point whose neighbours all sit on top of it is left as found (both
 * callers zero the column first), and a point visited by several
 * polylines takes the tangent of the last one in primitive order.
 *
 * Shared rather than written twice for the reason {@link PolylineArcTable}
 * gives about arc length: writeTangents and writeCurveFrame have to
 * agree to the bit, or a frame's normal ends up not quite perpendicular
 * to the tangent sitting in the column beside it, and everything placed
 * with that frame inherits the skew.
 */
export function writePolylineTangents(
  tables: readonly PolylineArcTable[],
  pd: ReadonlyAttrData,
  ps: number,
  out: Float32Array,
): void {
  for (const table of tables) {
    const pts = table.points;
    const nv = pts.length;
    // A closed path repeats its first point as the last vertex; that
    // repeat is the closure, not a separate point to write twice.
    const m = table.closed ? nv - 1 : nv;
    for (let k = 0; k < m; k++) {
      const cur = pts[k] * ps;
      const prev = (table.closed ? pts[(k + m - 1) % m] : pts[k > 0 ? k - 1 : 0]) * ps;
      const next = (table.closed ? pts[(k + 1) % m] : pts[k + 1 < nv ? k + 1 : nv - 1]) * ps;
      // Central difference, falling back to the forward segment when the
      // two neighbours land on top of each other (a hairpin).
      let dx = pd[next] - pd[prev];
      let dy = pd[next + 1] - pd[prev + 1];
      let dz = pd[next + 2] - pd[prev + 2];
      let sq = dx * dx + dy * dy + dz * dz;
      if (sq === 0) {
        dx = pd[next] - pd[cur];
        dy = pd[next + 1] - pd[cur + 1];
        dz = pd[next + 2] - pd[cur + 2];
        sq = dx * dx + dy * dy + dz * dz;
      }
      // There is deliberately NO backward fallback after this one, and
      // restoring it would only add dead code: reaching it needs `next`
      // to coincide with `prev` AND with `cur`, which makes `cur` and
      // `prev` coincide too, so `cur - prev` could only ever be zero.
      // P is f32 (polylineArcTables requires it), so `sq === 0` really
      // does mean the deltas are exactly 0 — the smallest nonzero gap
      // between two f32 values squares to ~2e-90, far from underflow.
      if (sq === 0) continue; // every neighbour coincides: leave as found
      const inv = 1 / Math.sqrt(sq);
      const o = pts[k] * 3;
      out[o] = dx * inv;
      out[o + 1] = dy * inv;
      out[o + 2] = dz * inv;
    }
  }
}

/** Which local axis an orientation maps onto its forward direction. */
export const ORIENT_AXES = ["+x", "-x", "+y", "-y", "+z", "-z"] as const;

/**
 * An index into {@link ORIENT_AXES}, and NOTHING else that happens to be
 * a number. The brand is the whole point: an axis code is a bare integer
 * at runtime, so without it the type system would accept any other small
 * integer in {@link orientQuat}'s last slot — and `lengthComp`, a 0|1|2
 * naming a scale component, is computed a few lines from the call in
 * both `paths.ts` and `runs.ts`. The old `axis: string` rejected that by
 * accident; this rejects it on purpose. It costs nothing at runtime: the
 * brand is erased, and the value is the plain index.
 */
export type OrientAxisCode = number & { readonly __orientAxis: unique symbol };

/**
 * {@link orientQuat}'s axis, as {@link ORIENT_AXES}' INDEX rather than
 * its name — resolved once per cook by the caller, because that function
 * runs once per element and a string compared inside a per-element loop
 * is the shape described in the note in `src/noise/worley.ts`.
 *
 * The parameter is `string` and not `unknown` so that a CODE cannot be
 * fed back in: `orientAxisCode(orientAxisCode(a))` would answer -1 and
 * silently mean "-z", and the branded return type is what makes that a
 * compile error rather than a wrong frame on every element.
 *
 * TOTAL at runtime all the same: a name that is not in the list answers
 * -1, which `orientQuat`'s switch takes on its `default` arm — the very
 * arm the old `switch (axis)` took for anything that was not one of the
 * first five names. So this changes the ANSWER for no input at all,
 * including a misspelling and (through a cast, or from untyped JS)
 * `undefined` and `null`, for which `indexOf`'s strict equality also
 * answers -1. Every caller validates the name against
 * {@link ORIENT_AXES} and throws before reaching here, so the fallback is
 * a preserved behaviour rather than a policy anybody relies on.
 */
export function orientAxisCode(axis: string): OrientAxisCode {
  return (ORIENT_AXES as readonly string[]).indexOf(axis) as OrientAxisCode;
}

/** The code for "+z", for the callers that pass that axis as a literal. */
export const ORIENT_AXIS_PZ: OrientAxisCode = orientAxisCode("+z");

/** Squared-length threshold below which up and forward count as parallel. */
export const ORIENT_PARALLEL_EPS = 1e-12;

/**
 * Quaternion ([x, y, z, w]) putting the local axis {@link orientAxisCode}
 * named along a UNIT forward direction, with a UNIT `up` hint fixing the
 * roll. A CODE and not the name, because this runs once per element; the
 * callers resolve theirs once per cook. Both direction inputs must
 * already be normalized — the callers normalize once, outside their
 * per-element loops, and the parallel test below is only scale-invariant
 * because of it.
 *
 * This is the one place the library builds an orientation from a
 * direction. orientAlongVector and pathSegments both go through it for
 * the reason {@link PolylineArcTable} gives about arc length: two nodes
 * computing the same quantity is how they drift apart, and here the
 * drift would be invisible — a roll that disagrees by a degree still
 * looks like a rotation. The up-hint fallbacks ([0, 0, 1], then
 * [1, 0, 0]) are part of that contract, not an implementation detail:
 * they are what makes a vertical direction's roll deterministic rather
 * than whatever the cross product degenerated to.
 */
export function orientQuat(
  out: number[],
  fx: number,
  fy: number,
  fz: number,
  upx: number,
  upy: number,
  upz: number,
  axisCode: OrientAxisCode,
): number[] {
  // right = up x forward, falling back when (anti)parallel.
  let rx = upy * fz - upz * fy;
  let ry = upz * fx - upx * fz;
  let rz = upx * fy - upy * fx;
  let rl = rx * rx + ry * ry + rz * rz;
  if (rl <= ORIENT_PARALLEL_EPS) {
    // [0, 0, 1] x f
    rx = -fy;
    ry = fx;
    rz = 0;
    rl = rx * rx + ry * ry;
    if (rl <= ORIENT_PARALLEL_EPS) {
      // f is (anti)parallel to Z too; [1, 0, 0] x f always works here.
      rx = 0;
      ry = -fz;
      rz = fy;
      rl = ry * ry + rz * rz;
    }
  }
  const rInv = 1 / Math.sqrt(rl);
  rx *= rInv;
  ry *= rInv;
  rz *= rInv;
  // u = forward x right (unit: forward and right are orthonormal).
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  // Assign (right, u, forward) to basis columns so the chosen local
  // axis maps to forward and the frame stays right-handed. Arm by arm
  // the index the switch takes is ORIENT_AXES' own — see
  // {@link orientAxisCode} for why the name no longer reaches here.
  switch (axisCode) {
    case 0: // "+x"
      quatFromBasis(out, fx, fy, fz, ux, uy, uz, -rx, -ry, -rz);
      break;
    case 1: // "-x"
      quatFromBasis(out, -fx, -fy, -fz, ux, uy, uz, rx, ry, rz);
      break;
    case 2: // "+y"
      quatFromBasis(out, -rx, -ry, -rz, fx, fy, fz, ux, uy, uz);
      break;
    case 3: // "-y"
      quatFromBasis(out, rx, ry, rz, -fx, -fy, -fz, ux, uy, uz);
      break;
    case 4: // "+z"
      quatFromBasis(out, rx, ry, rz, ux, uy, uz, fx, fy, fz);
      break;
    default: // "-z", and anything orientAxisCode did not recognise
      quatFromBasis(out, -rx, -ry, -rz, ux, uy, uz, -fx, -fy, -fz);
      break;
  }
  return out;
}

/** Rotate vector v by unit quaternion q, writing into out (xyz). */
export function rotateVec(
  out: number[],
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
): number[] {
  // t = 2 * cross(q.xyz, v); v' = v + qw * t + cross(q.xyz, t)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + qy * tz - qz * ty;
  out[1] = vy + qw * ty + qz * tx - qx * tz;
  out[2] = vz + qw * tz + qx * ty - qy * tx;
  return out;
}


/**
 * The point attributes a TRANSFER's empty-`attributes` rule leaves out,
 * and the reason such a node can state one rule rather than a list of
 * special cases: these eight are the point domain's OWN bookkeeping — the
 * transform, the bounds, the shading, the identity — written by
 * `createPointCloud` on every cloud in the library before anybody has
 * decided anything. They describe the source's POINTS. Everything else a
 * source carries was put there on purpose by whoever built it, and
 * describes the thing the source IS.
 *
 * Kept as a literal set rather than derived from `STANDARD_POINT_ATTRS`
 * because the two lists answer different questions and must be free to
 * differ: that one says what a fresh cloud starts with, this one says what
 * writing onto a foreign cloud would damage. They happen to coincide
 * today, and a ninth standard attribute would not automatically belong
 * here — it would need the argument made again.
 *
 * SHARED BY THE TRANSFER NODES ON PURPOSE, which is why it lives here
 * rather than in either of them. `transferAlongPath` and `transferByIndex`
 * both offer "everything except the bookkeeping" as the meaning of an
 * empty list, and that phrase has to mean the SAME eight columns in both
 * or the two defaults quietly diverge the first time somebody edits one.
 * What the two nodes are still free to differ about is the policy they
 * apply ON TOP of this set — `transferAlongPath` also drops string columns,
 * because it interpolates and there is no value between two strings, while
 * `transferByIndex` keeps them, because it copies. That difference is
 * stated in each node's own param description.
 */
export const TRANSFER_BOOKKEEPING: ReadonlySet<string> = new Set([
  "P",
  "rot",
  "scale",
  "density",
  "boundsMin",
  "boundsMax",
  "color",
  "seed",
]);


/**
 * Refuse a PLAIN non-finite value on a field-capable scalar param, before
 * the node looks at its geometry.
 *
 * WHY THIS IS NOT ALREADY COVERED BY `resolveOn`. That guard is gated on
 * `isField` — it checks the COLUMN a field produced, and a plain number
 * never becomes one. So a field-capable param has two doors and only one
 * of them was watched: `constant(NaN)` is refused and a bare `NaN` walks
 * through to be used as a count, an index or a spacing. What arrives
 * downstream is not an error but a plausible-looking cook — a typed array
 * read at `[NaN]`, which is `undefined` widened to NaN, or a `resize` that
 * throws from inside the data layer naming neither the node nor the param
 * the author actually set.
 *
 * BOTH SPELLINGS OF A PLAIN VALUE ARE CHECKED, which is the part that is
 * easy to miss: `graph/params.ts` admits a `number[]` for a field-capable
 * scalar, so `[NaN]` is a legal way to write the same broken constant and
 * a `typeof === "number"` test sails straight past it. Every element is
 * checked rather than the first, because a tuple spelling of a vec param
 * can be broken in any lane.
 *
 * Fields are left alone on purpose: there is no number to check yet, and
 * `resolveOn` names the param when their column arrives.
 *
 * @param fix - appended to the message; say what a correct value looks
 *   like and how to bound an expression that might produce this one.
 */
export function requireFinitePlainParam(
  value: FieldLike,
  nodeType: string,
  param: string,
  fix: string,
): void {
  if (isField(value)) return;
  const lanes = typeof value === "number" ? [value] : Array.isArray(value) ? value : null;
  if (lanes === null) return;
  for (let i = 0; i < lanes.length; i++) {
    const v = lanes[i];
    if (typeof v === "number" && !Number.isFinite(v)) {
      // The lane is named only when there IS more than one, so the common
      // scalar case reads as a sentence rather than as an array index.
      const where = lanes.length > 1 ? ` (component ${i})` : "";
      throw new Error(
        `${nodeType}: param "${param}"${where} is ${v}, which is not a usable value. ${fix}`,
      );
    }
  }
}
