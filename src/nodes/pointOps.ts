/**
 * Point operation nodes: transform, jitter, instance-copy, merge, and
 * bounds stamping. All clone their inputs before mutating (the executor
 * caches inputs by reference).
 */
import {
  type AttrDefault,
  type Attribute,
  type AttributeSet,
  type Domain,
  type ReadonlyAttrData,
  type ReadonlyTopology,
  Geometry,
  PRIMTYPE_ATTR,
  createPointCloud,
} from "../data/index.js";
import { adoptTopology } from "../data/adoptTopology.js";
import { isUniformDefault, resizeForOverwrite } from "../data/overwrite.js";
import { appendBlock, concatPointClouds, sizeMergedPoints, unionColumns } from "./pointUnion.js";
import { pointIdentities } from "../data/identity.js";
import { GeometryMemo } from "./geometryMemo.js";
import { deriveGeometry } from "../data/derive.js";
import { type GeometryItem, makeGeometryItem } from "../graph/index.js";
import { hashCombine, hashFinalize, hashFloat, hashMix, hashSeed } from "../random/hash.js";
import { standardNode } from "./registry.js";
import { isField, type Column } from "../fields/index.js";
import { canonicalOneOf } from "../diagnostics/canonical.js";
import { boundsFrameFault, refuseBoundsFrameFault } from "./boundsFrame.js";
import {
  ORIENT_AXES,
  type FieldParam,
  geometryItems,
  orientAxisCode,
  orientQuat,
  quatFromEulerDeg,
  quatMul,
  readComp,
  requireFinitePlainParam,
  requireGeometry,
  requireGeometryItem,
  requireTuple,
  requireVec3Column,
  resolveOn,
  resolveOnMaybeGpu,
  rotateVec,
} from "./util.js";
import type {
  CopyToPointsInputs,
  CopyToPointsOutputs,
  CopyToPointsParams,
  JitterPointsInputs,
  JitterPointsOutputs,
  JitterPointsParams,
  MergePointsInputs,
  MergePointsOutputs,
  MergePointsParams,
  MergePrimitivesInputs,
  MergePrimitivesOutputs,
  MergePrimitivesParams,
  OrientAlongVectorInputs,
  OrientAlongVectorOutputs,
  OrientAlongVectorParams,
  SetBoundsInputs,
  SetBoundsOutputs,
  SetBoundsParams,
  TransformPointsInputs,
  TransformPointsOutputs,
  TransformPointsParams,
} from "./params.generated.js";

// Generated from the param schemas below; see params.generated.ts.
export type {
  CopyToPointsParams,
  JitterPointsParams,
  MergePointsParams,
  MergePrimitivesParams,
  OrientAlongVectorParams,
  SetBoundsParams,
  TransformPointsParams,
} from "./params.generated.js";

/** Per-point SRT transform that composes with existing rot/scale attrs. */
export const transformPoints = standardNode<
  TransformPointsParams,
  TransformPointsInputs,
  TransformPointsOutputs
>({
  type: "transformPoints",
  category: "point op",
  description:
    "Transforms every point: P' = R * (scale * P) + translate, with R from rotateEuler (degrees, extrinsic XYZ order — world X applied first, then world Y, then world Z; equivalent to intrinsic ZYX, three.js Euler order 'ZYX'). Composes with existing point transform attributes when present: rot becomes R * rot (quaternion product) and scale multiplies componentwise. All three params are field-capable and resolve per point on the input positions.",
  inputs: [{ name: "in", kind: "geometry" }],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    translate: {
      type: "vec3",
      default: [0, 0, 0],
      acceptsField: true,
      description: "Translation added after rotation and scale, in world units. Field-capable (tuple 1 broadcasts).",
    },
    rotateEuler: {
      type: "vec3",
      default: [0, 0, 0],
      acceptsField: true,
      description:
        "Rotation about the world origin in degrees per axis, applied extrinsically in XYZ order: world X first, then world Y, then world Z (equivalent to intrinsic ZYX; three.js Euler order 'ZYX'). Field-capable (tuple 1 broadcasts).",
    },
    scale: {
      type: "vec3",
      default: [1, 1, 1],
      acceptsField: true,
      description: "Componentwise scale about the world origin, applied before rotation. Field-capable (tuple 1 broadcasts).",
    },
  },
  // Field params may resolve on the GPU ("fields": the memo key gains
  // device provenance only when some param is a spec'd Field — plain
  // values keep their cache across the gpu toggle). All three params
  // resolve on the cloned input's point domain BEFORE any mutation, so
  // GPU (fresh) and CPU (possibly zero-copy view) columns read the same
  // pre-transform bytes.
  gpu: "fields",
  // Fusable into device-resident runs (count-preserving, single
  // geometry in/out); the resolver's planner ports the SRT loop —
  // including the conditional rot/scale composition — as an apply
  // kernel and falls back per-node for layouts it does not model.
  resident: {
    kind: "transformPoints",
    // A translate that moves P onto a box position is refused by execute;
    // a fused run would otherwise cook it (see boundsFrame.ts).
    eligible: (p) => boundsFrameFault("transformPoints", p as unknown as Readonly<Record<string, unknown>>) === undefined,
  },
  async execute({ inputs, params, seed, gpu }) {
    refuseBoundsFrameFault("transformPoints", params as unknown as Readonly<Record<string, unknown>>);
    const geo = deriveGeometry(requireGeometry(inputs, "in", "transformPoints"));
    const n = geo.pointCount;
    const tCol = requireTuple(await resolveOnMaybeGpu(gpu, geo, "point", params.translate, seed, "transformPoints", "translate"), [1, 3], "transformPoints", "translate");
    const rCol = requireTuple(await resolveOnMaybeGpu(gpu, geo, "point", params.rotateEuler, seed, "transformPoints", "rotateEuler"), [1, 3], "transformPoints", "rotateEuler");
    const sCol = requireTuple(await resolveOnMaybeGpu(gpu, geo, "point", params.scale, seed, "transformPoints", "scale"), [1, 3], "transformPoints", "scale");
    const P = geo.attrs.point.require("P");
    // Every one of the three is read and written in the same pass — the
    // position is scaled and rotated back into its own slot, the rotation
    // is composed with itself, the scale is multiplied in place — so each
    // is taken as the WRITE view up front and read through that. A read
    // view taken first would be the pre-transform copy the moment the
    // first write forked the column.
    const pd = P.writable();
    const ps = P.tupleSize;
    const rotAttr = geo.attrs.point.get("rot");
    const rot =
      rotAttr && rotAttr.type === "f32" && rotAttr.tupleSize === 4 ? rotAttr.writable() : undefined;
    const scaleAttr = geo.attrs.point.get("scale");
    const scl =
      scaleAttr && scaleAttr.type === "f32" && scaleAttr.tupleSize === 3
        ? scaleAttr.writable()
        : undefined;
    const q: number[] = [0, 0, 0, 1];
    const v: number[] = [0, 0, 0];
    const q2: number[] = [0, 0, 0, 1];
    for (let i = 0; i < n; i++) {
      const sx = readComp(sCol, i, 0);
      const sy = readComp(sCol, i, 1);
      const sz = readComp(sCol, i, 2);
      quatFromEulerDeg(q, readComp(rCol, i, 0), readComp(rCol, i, 1), readComp(rCol, i, 2));
      rotateVec(v, q[0], q[1], q[2], q[3], pd[i * ps] * sx, pd[i * ps + 1] * sy, pd[i * ps + 2] * sz);
      pd[i * ps] = v[0] + readComp(tCol, i, 0);
      pd[i * ps + 1] = v[1] + readComp(tCol, i, 1);
      pd[i * ps + 2] = v[2] + readComp(tCol, i, 2);
      if (rot) {
        quatMul(q2, q[0], q[1], q[2], q[3], rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3]);
        rot[i * 4] = q2[0];
        rot[i * 4 + 1] = q2[1];
        rot[i * 4 + 2] = q2[2];
        rot[i * 4 + 3] = q2[3];
      }
      if (scl) {
        scl[i * 3] *= sx;
        scl[i * 3 + 1] *= sy;
        scl[i * 3 + 2] *= sz;
      }
    }
    return { out: [makeGeometryItem(geo)] };
  },
});

const jitterIdentities = new GeometryMemo<Uint32Array>(4 * 1024 * 1024);

/** Deterministic random offset per point. */
export const jitterPoints = standardNode<
  JitterPointsParams,
  JitterPointsInputs,
  JitterPointsOutputs
>({
  type: "jitterPoints",
  category: "point op",
  description:
    "Offsets each point by a deterministic random vector: each axis moves by a uniform random in [-amount, +amount], hashed from (seed, point IDENTITY, axis). Identity is the point's incoming position bits together with its `seed` point attribute, not its array index, so the offset belongs to the point: reorder the cloud, drop points upstream, or derive the same region inside another cell's halo, and every point still moves exactly as far. Two points that share a position AND a seed move identically and stay coincident (the `seed` attribute defaults to 0, so a cloud with no per-point seeds jitters on position alone). amount is field-capable (evaluated on the input positions; tuple 1 broadcasts to all axes).",
  inputs: [{ name: "in", kind: "geometry" }],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    amount: {
      type: "vec3",
      default: [0.1, 0.1, 0.1],
      acceptsField: true,
      description: "Maximum offset per axis, in world units. Field-capable (tuple 1 broadcasts).",
    },
    seed: {
      type: "u32",
      default: 0,
      description: "Extra seed folded into the node seed; change it to re-roll the jitter.",
    },
  },
  // `amount` may resolve on the GPU; it is evaluated on the cloned
  // input's positions with the jitter-derived seed BEFORE any point
  // moves — exactly the CPU path's context.
  gpu: "fields",
  // Fusable into device-resident runs; the apply kernel reproduces the
  // hashFloat(hashCombine(seed, identity, k)) offset chain bit-for-bit
  // (the hash is exact in f32, and the identity is a u32 hash of the
  // incoming position bits and the seed attribute), with the final
  // multiply-add in f32.
  resident: { kind: "jitterPoints" },
  async execute({ inputs, params, seed: nodeSeed, gpu }) {
    const input = requireGeometryItem(inputs, "in", "jitterPoints");
    const geo = deriveGeometry(input.geo);
    const seed = hashCombine(nodeSeed, params.seed);
    const amount = requireTuple(await resolveOnMaybeGpu(gpu, geo, "point", params.amount, seed, "jitterPoints", "amount"), [1, 3], "jitterPoints", "amount");
    const P = geo.attrs.point.require("P");
    // The offset is added to the position in place, so the read and the
    // write are the same reference — see transformPoints for why that has
    // to be the write view.
    const pd = P.writable();
    const ps = P.tupleSize;
    const n = geo.pointCount;
    // Identities come from the INCOMING positions, before anything moves —
    // the same context `amount` was resolved in. Keying on `i` instead
    // would tie the offset to the slot rather than to the point, so a
    // reordered cloud would land somewhere else entirely.
    // Only the incoming positions and point seeds determine identity.
    // The node seed and amount still affect every offset below.
    const cached = jitterIdentities.get(input);
    const ident = cached ?? pointIdentities(geo, "jitterPoints");
    if (!cached) jitterIdentities.remember(input, ident.byteLength, () => ident);
    // hashCombine(seed, identity, axis) has the same first two rounds
    // for all three axes. Only the incoming identity survives a reroll.
    const prefix = hashMix(hashSeed(3), seed);
    const values = amount.data;
    const stride = amount.tupleSize;
    for (let i = 0; i < n; i++) {
      const h = hashMix(prefix, ident[i]);
      for (let k = 0; k < 3; k++) {
        const scale = values[stride === 1 ? i : i * stride + k];
        pd[i * ps + k] += (hashFloat(hashFinalize(hashMix(h, k))) * 2 - 1) * scale;
      }
    }
    return { out: [makeGeometryItem(geo)] };
  },
});

/** Standard transform attrs ensured on copyToPoints output. */
const COPY_STANDARD: ReadonlyArray<{
  name: string;
  type: "f32" | "u32";
  tupleSize: number;
  defaultValue: number | readonly number[];
}> = [
  { name: "P", type: "f32", tupleSize: 3, defaultValue: [0, 0, 0] },
  { name: "rot", type: "f32", tupleSize: 4, defaultValue: [0, 0, 0, 1] },
  { name: "scale", type: "f32", tupleSize: 3, defaultValue: [1, 1, 1] },
  { name: "seed", type: "u32", tupleSize: 1, defaultValue: 0 },
];

/**
 * Returns whether the source's topology is KEPT.
 *
 * The twin of `requireTopologyRule` in `filtering.ts`, and deliberately a
 * second function rather than a shared one, though the reason narrowed
 * when per-target selection arrived. That guard's message states a
 * SURVIVAL rule ("keep preserves the primitives all of whose points
 * survive"), and this node used to have no use for it at all — nothing
 * was filtered and every source primitive was re-emitted once per target.
 * Under selection it applies the SAME rule to a different question: a
 * point survives into a target's block when that target's key asked for
 * it. So the survival rule is now shared vocabulary alongside the param
 * name, the two values and the default — and the two messages still have
 * to differ, because "the predicate kept it" and "this target asked for
 * it" are not the same sentence and error messages are part of the agent
 * API.
 *
 * Checked at runtime for the reason {@link requireCopyTopologyRule}'s twin
 * gives: a param's `enum` is metadata for an editor, not a runtime guard,
 * and a value that reached execute unrecognized must not silently mean
 * "drop".
 */
function requireCopyTopologyRule(value: string): boolean {
  if (value !== "drop" && value !== "keep") {
    throw new Error(
      `copyToPoints: topology must be "drop" or "keep", got ${JSON.stringify(value)}; ` +
        '"drop" copies the source\'s POINTS only and its vertices and primitives are gone, ' +
        '"keep" re-emits the source\'s primitives onto each target\'s block of copies — every ' +
        'primitive once per target by default, and under "sourceGroupAttr"/"targetGroupAttr" only ' +
        "the primitives all of whose points that target asked for",
    );
  }
  return value === "keep";
}

/**
 * The vertex/primitive domains a geometry carries must be sized BY its
 * topology, which `setTopology` (and `setPolylineTopology`) is the only
 * thing that does. A geometry that resized one of those attribute sets
 * directly would land its vertex values on another block's vertices in
 * the assemblers below — silently, and with a plausible-looking cook.
 *
 * `where` names the input in the author's words: a pin for
 * {@link copyToPoints}, a numbered multi-pin slot for
 * {@link mergePrimitives}.
 */
function requireTopologySized(geo: Geometry, who: string, where: string): void {
  if (geo.attrs.vertex.count !== geo.vertexToPoint.length) {
    throw new Error(
      `${who}: ${where} has ${geo.attrs.vertex.count} vertex attribute ` +
        `elements but ${geo.vertexToPoint.length} vertex references; build topology with setTopology ` +
        "(or setPolylineTopology), which sizes the vertex attributes to match, rather than resizing " +
        "the vertex attribute set on its own.",
    );
  }
  if (geo.attrs.primitive.count !== geo.primVertexStart.length) {
    throw new Error(
      `${who}: ${where} has ${geo.attrs.primitive.count} primitive attribute ` +
        `elements but ${geo.primVertexStart.length} vertex ranges; build topology with setTopology ` +
        "(or setPolylineTopology), which sizes the primitive attributes to match, rather than resizing " +
        "the primitive attribute set on its own.",
    );
  }
}

/**
 * Append ONE BLOCK's topology into output arrays at the given bases:
 * every vertex reference shifted onto that block's points, every
 * primitive's vertex range shifted onto that block's vertices, counts
 * verbatim. The block's vertex layout arrives as it was — nothing is
 * compacted HERE, which is what separates this from `gatherPrimitives`
 * (util.ts) and is spelled out at {@link mergePrimitives}'s call.
 *
 * Shared by the file's two block-wise assemblers, which build the same
 * arrays from different block SOURCES: {@link mergePrimitives} walks a
 * list of inputs, {@link copyToPoints} under `topology "keep"` walks one
 * {@link KeepPlan} per target — the same input's whole topology when
 * nothing is selected, and the subset that target asked for when
 * something is. A copy array is a union with all the terms equal, so the
 * index arithmetic must be one function or the two will drift on what
 * "renumber" means.
 *
 * Takes the three ARRAYS rather than a `Geometry` because
 * {@link copyToPoints} under per-target selection has no geometry to hand
 * it: the block is a subset of the source's primitives, renumbered onto a
 * subset of its points, and only {@link buildKeepPlan} has ever held it.
 * Handed a geometry's own three arrays this is the function it always was.
 */
function appendTopologyBlock(
  // The three SOURCES are read only, and a keep plan built from a whole
  // geometry hands over that geometry's own arrays, which are read views.
  // The three DESTINATIONS stay `Uint32Array`: this function writes them,
  // and they are the caller's fresh output arrays.
  srcV2P: ReadonlyTopology,
  srcStart: ReadonlyTopology,
  srcCount: ReadonlyTopology,
  vertexToPoint: Uint32Array,
  primVertexStart: Uint32Array,
  primVertexCount: Uint32Array,
  pointBase: number,
  vertexBase: number,
  primBase: number,
): void {
  for (let v = 0; v < srcV2P.length; v++) vertexToPoint[vertexBase + v] = srcV2P[v] + pointBase;
  for (let p = 0; p < srcStart.length; p++) {
    primVertexStart[primBase + p] = srcStart[p] + vertexBase;
    primVertexCount[primBase + p] = srcCount[p];
  }
}

/**
 * Copy `indices.length` elements of `src` into `dst`, element k landing at
 * slot k, coalescing CONSECUTIVE source indices into one ranged
 * `copyFrom`.
 *
 * The gather every domain of {@link copyToPoints} goes through, and the
 * reason its default path is byte-identical to the ranged copies it
 * replaced rather than merely equivalent to them: with no selection the
 * gather is the source's own order repeated once per target, so the run
 * detection emits exactly one `copyFrom(src, 0, t * per, per)` per block —
 * the same calls, in the same order, with the same arguments. Selection
 * only ever SPLITS those runs.
 *
 * WHAT ONE CODE PATH COSTS THE BROADCAST, MEASURED, because the scan is
 * pure overhead when nothing is selected and a cost nobody prints is a
 * cost nobody notices. On 778,800 copies (2,200 sources x 354 targets),
 * one f32x3 column, median of twelve rounds: 0.41ms for the ranged copies
 * alone against 0.87ms through the gather, plus 0.64ms once for the index
 * array the gather reads. That is roughly half a nanosecond per copy per
 * COLUMN — the scan is over the copy count and does not care about tuple
 * size — so a cloud carrying the four standard columns pays about 3ms
 * inside a 73ms cook, four percent, to keep selection and broadcast one
 * function. A `selecting` fast path would erase it and would be a second
 * spelling of the assembly this node's byte-identity argument rests on.
 *
 * `copyFrom` and not a raw `data.set` because a string column's values are
 * indices into ITS OWN table: `copyFrom` re-interns, so the output says the
 * words the source did rather than whatever those indices happen to name
 * here.
 */
function gatherInto(dst: Attribute, src: Attribute, indices: Uint32Array): void {
  const n = indices.length;
  let i = 0;
  while (i < n) {
    const start = indices[i];
    // The expected next index is CARRIED rather than re-read as
    // `indices[j - 1] + 1`: the scan runs once per copy per column on the
    // broadcast path, where it is pure overhead against the ranged copies
    // it replaced, and one bounds-checked load per step instead of two is
    // most of what that overhead was.
    let next = start + 1;
    let j = i + 1;
    while (j < n && indices[j] === next) {
      j++;
      next++;
    }
    dst.copyFrom(src, start, i, j - i);
    i = j;
  }
}

/**
 * One distinct group key's share of the source: which source points every
 * target naming that key receives, ascending.
 *
 * Ascending SOURCE INDEX, never key order or first-seen order, because the
 * node's published layout is "the copies of a target, in source order" and
 * selection removes copies from that order rather than reordering what is
 * left.
 */
interface SourceGroup {
  readonly indices: Uint32Array;
}

/**
 * Which source points land on each target.
 *
 * ONE SHAPE FOR BOTH MODES, so the assemblers below have no second
 * spelling to drift from. With selection off there is exactly one group
 * holding every source point and every target names it, which is the
 * broadcast written as a selection — same blocks, same order, same
 * arithmetic (`starts[t]` is `t * nSource` term for term). With selection
 * on there is one group per distinct source key, and `groupOf[t]` is -1
 * for a target whose key no source point carries.
 */
interface CopySelection {
  readonly groups: readonly SourceGroup[];
  /** Group index per target, or -1 for a target that matched none. */
  readonly groupOf: Int32Array;
  /**
   * Whether the pair of params was set — NOT whether the blocks happen to
   * be whole. `topology "keep"` reads this rather than comparing a block's
   * length to the source's, because a selection in which every key matches
   * every point would otherwise take the unselected vertex layout: what
   * the output IS has to depend on the graph and never on the data.
   */
  readonly selecting: boolean;
}

/** The empty block a target that matched no source group receives. */
const NO_SOURCE_GROUP: SourceGroup = { indices: new Uint32Array(0) };

/**
 * Resolve a param naming the point attribute holding a SELECTION KEY.
 *
 * The same scalar-or-string rule `pointsToPath`'s `groupAttr` applies, and
 * deliberately a second function rather than that file's private one: its
 * message ends "leave the param empty to skip it", and here leaving ONE of
 * the pair empty is refused — the fix has to name both params or it sends
 * the author into the error below.
 */
function requireSelectionKeyAttr(
  geo: Geometry,
  name: string,
  param: string,
  side: string,
): Attribute {
  const set = geo.attrs.point;
  const attr = set.get(name);
  if (!attr) {
    throw new Error(
      `copyToPoints: param "${param}" names point attribute "${name}", which the ${side} has no point ` +
        `attribute for; available on the ${side}: ${set.names().join(", ") || "(none)"}. Write the key ` +
        `upstream with setAttribute, or clear BOTH "sourceGroupAttr" and "targetGroupAttr" to stamp the ` +
        "whole source on every target.",
    );
  }
  if (attr.tupleSize !== 1) {
    throw new Error(
      `copyToPoints: param "${param}" names ${side} attribute "${name}" with tupleSize ${attr.tupleSize}; ` +
        "a selection key must be scalar (tupleSize 1) — take one component into a scalar column with " +
        "setAttribute and name that instead.",
    );
  }
  return attr;
}

/**
 * Read one element of a key column as a comparable key.
 *
 * WHOLE NUMBERS OR STRINGS, the rule `pointsToPath`'s `groupAttr` sets and
 * for its reason, quoted rather than paraphrased: a key is an IDENTITY, two
 * values a ULP apart would be two groups, and CPU/GPU parity is a tolerance
 * rather than an equality. A fractional key is refused on either side.
 *
 * `isText` is `attr.type === "string"` and is passed IN because this runs
 * once per point: it is an attribute type rather than a param string, so
 * its provenance is not the one the note in `src/noise/worley.ts`
 * describes, but the shape is — one loop-invariant string, compared
 * against a literal once per element — and the caller has the answer
 * already.
 */
function readSelectionKey(
  attr: Attribute,
  isText: boolean,
  index: number,
  param: string,
  side: string,
): number | string {
  if (isText) return attr.getString(index);
  const value = attr.data[index];
  if (!Number.isInteger(value)) {
    throw new Error(
      `copyToPoints: ${side} point ${index} has ${attr.name} = ${value}, which is not a whole number; a ` +
        "selection key is an IDENTITY, and a fractional one cannot be trusted to be equal to itself — two " +
        "values a single ULP apart are two groups, and the GPU is only promised to agree with the CPU " +
        `within a tolerance. Write a whole-number id with setAttribute (type 'i32', which truncates), or ` +
        `name the group with a string attribute, which "${param}" also accepts`,
    );
  }
  return value;
}

/**
 * Settle which source points each target takes — the whole of the
 * `sourceGroupAttr` / `targetGroupAttr` pair.
 *
 * Both empty is the broadcast, expressed as the one group every target
 * names. Exactly one set is refused: half a selection has no meaning, and
 * the two readings a lenient node could pick (ignore it, or match against
 * nothing) differ by the entire output.
 */
function buildCopySelection(
  src: Geometry,
  tgt: Geometry,
  params: CopyToPointsParams,
): CopySelection {
  const sName = params.sourceGroupAttr;
  const tName = params.targetGroupAttr;
  const nS = src.attrs.point.count;
  const nT = tgt.attrs.point.count;
  if (sName === "" && tName === "") {
    const all = new Uint32Array(nS);
    for (let s = 0; s < nS; s++) all[s] = s;
    return { groups: [{ indices: all }], groupOf: new Int32Array(nT), selecting: false };
  }
  if (sName === "" || tName === "") {
    const [set, unset] =
      sName === ""
        ? ["targetGroupAttr", "sourceGroupAttr"]
        : ["sourceGroupAttr", "targetGroupAttr"];
    throw new Error(
      `copyToPoints: params "sourceGroupAttr" and "targetGroupAttr" work only as a PAIR — "${set}" is ` +
        `set and "${unset}" is empty. Per-target source selection needs both: "sourceGroupAttr" is the ` +
        "key each SOURCE point carries and \"targetGroupAttr\" is the key each TARGET point asks for, and " +
        `a target takes the source points whose keys match. Name a scalar point attribute for "${unset}" ` +
        "too, or clear both to stamp the whole source on every target.",
    );
  }

  const sAttr = requireSelectionKeyAttr(src, sName, "sourceGroupAttr", 'source on pin "source"');
  const tAttr = requireSelectionKeyAttr(tgt, tName, "targetGroupAttr", 'target on pin "target"');
  // A string column and a numeric one can never produce a match, so every
  // target would come out empty and the cook would finish, cleanly, with
  // no points. That is an authoring mistake and not data: refuse it here
  // rather than let an empty output stand in for it.
  // Each side's kind, read once here and handed to every call of
  // `readSelectionKey` below — the check this guards decided both anyway.
  const sIsText = sAttr.type === "string";
  const tIsText = tAttr.type === "string";
  if (sIsText !== tIsText) {
    const stringSide = sIsText ? "sourceGroupAttr" : "targetGroupAttr";
    const numberSide = sIsText ? "targetGroupAttr" : "sourceGroupAttr";
    throw new Error(
      `copyToPoints: param "${stringSide}" names a string attribute and "${numberSide}" names a numeric ` +
        `one (${(sIsText ? tAttr : sAttr).type}); a string key can never equal a number, ` +
        "so every target would take nothing. Name columns of the same kind on both sides — two string " +
        "names, or two whole-number ids.",
    );
  }

  // Source keys first, in ASCENDING SOURCE INDEX, so each group's block is
  // the source's own order with the non-members removed.
  const byKey = new Map<number | string, number[]>();
  for (let s = 0; s < nS; s++) {
    const key = readSelectionKey(sAttr, sIsText, s, "sourceGroupAttr", "source");
    let bucket = byKey.get(key);
    if (!bucket) byKey.set(key, (bucket = []));
    bucket.push(s);
  }
  const keyToGroup = new Map<number | string, number>();
  const groups: SourceGroup[] = [];
  for (const [key, bucket] of byKey) {
    keyToGroup.set(key, groups.length);
    groups.push({ indices: Uint32Array.from(bucket) });
  }

  const groupOf = new Int32Array(nT);
  for (let t = 0; t < nT; t++) {
    const key = readSelectionKey(tAttr, tIsText, t, "targetGroupAttr", "target");
    const group = keyToGroup.get(key);
    // A TARGET THAT MATCHES NOTHING IS A LEGAL EMPTY BLOCK, not an error,
    // and for the reason `pointsToPath`'s `shortGroups "skip"` gives for
    // the same shape of question: a selection key is normally DATA — an
    // asset id resolved from a catalogue, a species drawn from a noise, a
    // pose chosen per placement — so which keys a given cell's targets ask
    // for is not knowable at graph-build time, and a cell that happens to
    // ask for a pose this source cloud does not carry must not fail the
    // whole cook. Nothing else moves: the targets that DO match take the
    // same copies, in the same order, that they would have taken had the
    // unmatched target never been in the input.
    groupOf[t] = group === undefined ? -1 : group;
  }
  return { groups, groupOf, selecting: true };
}

/**
 * One block's re-emitted topology under `topology "keep"`, block-local:
 * which source primitives survive, which source vertices they own, and
 * where those vertices land among the block's own points.
 *
 * `primSrc` and `vertexSrc` exist so the vertex and primitive ATTRIBUTES
 * can be gathered by the same {@link gatherInto} the point domain uses —
 * a re-emitted primitive carries the original's values whether or not its
 * neighbours were re-emitted.
 */
interface KeepPlan {
  readonly primSrc: Uint32Array;
  readonly vertexSrc: Uint32Array;
  // Read views, because `wholeSourceKeepPlan` puts the SOURCE GEOMETRY'S
  // OWN arrays here rather than copies of them. A selected plan builds
  // its three fresh, and a `Uint32Array` is assignable to the view.
  readonly vertexToPoint: ReadonlyTopology;
  readonly primVertexStart: ReadonlyTopology;
  readonly primVertexCount: ReadonlyTopology;
}

/**
 * The plan for a block holding EVERY source point: the source's topology
 * verbatim, which is what `topology "keep"` has always emitted.
 *
 * Verbatim down to the vertex LAYOUT — same vertex count, same order,
 * gaps and out-of-order primitive ranges included — because that is the
 * observable the shipped node has: {@link appendTopologyBlock} shifts and
 * copies, it never compacts. {@link buildKeepPlan} cannot promise the same
 * and says why.
 */
function wholeSourceKeepPlan(src: Geometry): KeepPlan {
  const nV = src.vertexToPoint.length;
  const nPrim = src.primVertexStart.length;
  const primSrc = new Uint32Array(nPrim);
  for (let p = 0; p < nPrim; p++) primSrc[p] = p;
  const vertexSrc = new Uint32Array(nV);
  for (let v = 0; v < nV; v++) vertexSrc[v] = v;
  return {
    primSrc,
    vertexSrc,
    vertexToPoint: src.vertexToPoint,
    primVertexStart: src.primVertexStart,
    primVertexCount: src.primVertexCount,
  };
}

/**
 * The plan for a SELECTED block: the source primitives ALL of whose points
 * the block holds, in ascending source order, renumbered onto the block.
 *
 * THE SURVIVAL RULE IS THE POINT FILTERS', quoted rather than invented:
 * "keep preserves the primitives all of whose points survive"
 * (`filtering.ts`), which `gatherPrimitives`' explicit point rule states
 * again as a precondition. A selection is a point filter applied per
 * target, so a primitive straddling two keys belongs to neither block and
 * is re-emitted for neither — the alternative is a primitive with a vertex
 * pointing at a point that is not in this block, which `setTopology`'s
 * bounds check would happily accept as some OTHER target's point.
 *
 * THE VERTEX LAYOUT IS COMPACTED HERE, and it has to be: the block holds a
 * subset of the source's points, so a vertex referencing a point the block
 * dropped has nothing to renumber onto and cannot be carried. What comes
 * out is the surviving primitives' own vertices, in primitive order — the
 * same thing `gatherPrimitives` produces. On a source whose primitive
 * ranges already tile its vertex array in order (everything `setTopology`
 * and `setPolylineTopology` build) that is the identity, so this differs
 * from the unselected block only for a source carrying vertices no
 * primitive references, or ranges out of order.
 */
function buildKeepPlan(src: Geometry, indices: Uint32Array, nS: number): KeepPlan {
  const srcV2P = src.vertexToPoint;
  const srcStart = src.primVertexStart;
  const srcCount = src.primVertexCount;
  const nPrim = srcStart.length;
  // Where each source point sits in this block, or -1 for one it dropped.
  const local = new Int32Array(nS).fill(-1);
  for (let k = 0; k < indices.length; k++) local[indices[k]] = k;

  const primSrc: number[] = [];
  let nv = 0;
  for (let p = 0; p < nPrim; p++) {
    const start = srcStart[p];
    const end = start + srcCount[p];
    let survives = true;
    for (let v = start; v < end; v++) {
      const point = srcV2P[v];
      // A vertex referencing a point the SOURCE does not have. Only a
      // geometry whose point domain shrank after `setTopology` can carry
      // one, and `requireTopologySized` cannot see it: that guard compares
      // the vertex and primitive attribute counts to the topology, not the
      // topology to the points. Refused rather than read, because
      // `local[out of range]` is `undefined`, `undefined < 0` is false,
      // and the primitive would go on to be re-emitted with a vertex
      // pointing at whatever slot 0 of the block happens to be.
      if (point >= nS) {
        throw new Error(
          `copyToPoints: the source on pin "source" has vertex ${v} referencing point ${point}, but ` +
            `the source has only ${nS} point${nS === 1 ? "" : "s"}; rebuild its topology with ` +
            "setTopology (or setPolylineTopology) after whatever changed the point count, rather than " +
            "leaving vertex references pointing past the cloud.",
        );
      }
      if (local[point] < 0) {
        survives = false;
        break;
      }
    }
    if (survives) {
      primSrc.push(p);
      nv += srcCount[p];
    }
  }

  const prims = Uint32Array.from(primSrc);
  const vertexSrc = new Uint32Array(nv);
  const vertexToPoint = new Uint32Array(nv);
  const primVertexStart = new Uint32Array(prims.length);
  const primVertexCount = new Uint32Array(prims.length);
  let w = 0;
  for (let k = 0; k < prims.length; k++) {
    const p = prims[k];
    primVertexStart[k] = w;
    primVertexCount[k] = srcCount[p];
    const start = srcStart[p];
    for (let v = start; v < start + srcCount[p]; v++) {
      vertexSrc[w] = v;
      vertexToPoint[w] = local[srcV2P[v]];
      w++;
    }
  }
  return { primSrc: prims, vertexSrc, vertexToPoint, primVertexStart, primVertexCount };
}

/**
 * The plan a MIRRORED target re-emits: `plan` with every 'poly' face's
 * vertex order reversed about its first vertex — (v0, v1, ..., vn-1)
 * becomes (v0, vn-1, ..., v1) — so the fan every renderer triangulates
 * from v0 keeps its root and only the winding turns. A mirror reverses
 * handedness, so without this a mirrored face's winding normal points
 * INTO the solid and a back-face-culled renderer shows the copy inside
 * out. `vertexSrc` is permuted with `vertexToPoint`, so a vertex
 * attribute (a uv, a vertex normal) stays with the corner it described.
 *
 * Only primitives TAGGED 'poly' turn. A polyline's vertex order is its
 * parameterization (arc length, `curveU`, a direction of travel), not a
 * winding, and a mirror does not reverse a road; an untagged primitive is
 * left alone because the library reads untagged topology as polylines
 * (`polylineWalks`). `plan` must be COMPACTED — each primitive owning its
 * own vertex range — which {@link buildKeepPlan} guarantees and the
 * verbatim {@link wholeSourceKeepPlan} does not (two primitives sharing a
 * vertex slot would be reversed twice).
 */
function reverseKeepPlan(src: Geometry, plan: KeepPlan): KeepPlan {
  const primType = src.attrs.primitive.get(PRIMTYPE_ATTR);
  if (primType === undefined || primType.type !== "string") return plan;
  // The tag's index in this column's own string table, looked up once:
  // a face is recognised by an integer compare, not a string per element.
  const polyCode = primType.lookupString("poly");
  if (polyCode === undefined) return plan;
  const tags = primType.data;
  const vertexToPoint = Uint32Array.from(plan.vertexToPoint);
  const vertexSrc = plan.vertexSrc.slice();
  for (let k = 0; k < plan.primSrc.length; k++) {
    if (tags[plan.primSrc[k]] !== polyCode) continue;
    const s = plan.primVertexStart[k];
    const n = plan.primVertexCount[k];
    for (let i = 1; i < n; i++) {
      vertexToPoint[s + i] = plan.vertexToPoint[s + n - i];
      vertexSrc[s + i] = plan.vertexSrc[s + n - i];
    }
  }
  return { ...plan, vertexToPoint, vertexSrc };
}

/**
 * The source domains `rotateAttrs` can reach, in the order a name is looked
 * up and an error lists them. The DETAIL domain is not here because this
 * node never carries it (see `topology`), so a detail direction has no
 * copy to turn.
 */
const ROTATE_DOMAINS = ["point", "vertex", "primitive"] as const;
type RotateDomain = (typeof ROTATE_DOMAINS)[number];

/** Which output columns `rotateAttrs` turns, per domain. */
type RotatePlan = Record<RotateDomain, string[]>;

const isDirectionColumn = (attr: Attribute): boolean => attr.type === "f32" && attr.tupleSize === 3;

/**
 * Why a name `rotateAttrs` refuses outright is refused, or `undefined`
 * when it is not one of them. Two groups. The composed standards: P and
 * rot already hold the target's rotation, so turning one would apply it a
 * SECOND time, and scale and seed are not directions at all. And the
 * bounds, which are f32 tuple-3 and would otherwise pass the shape check,
 * but are extents in the point's OWN frame, which the composed `rot`
 * already turns — rotating them would double the turn and could leave a
 * min above its max.
 */
function rotateRefusal(name: string): string | undefined {
  const composed = "P, rot, scale and seed are composed per copy";
  if (name === "P" || name === "rot") {
    return `${composed}, and P and rot already carry the target's rotation, so turning one here would apply it twice`;
  }
  if (name === "scale") {
    return `${composed}, and scale is a per-axis size (targetScale * sourceScale), not a direction, so there is nothing to turn`;
  }
  if (name === "seed") {
    return `${composed}, and seed is an identity (hashCombine(sourceSeed, targetSeed)), not a direction, so there is nothing to turn`;
  }
  if (name === "boundsMin" || name === "boundsMax") {
    return (
      "boundsMin and boundsMax are extents in the point's OWN frame, which the composed rot " +
      "already turns, so turning one here would apply the target's rotation twice and could leave " +
      "a min above its max"
    );
  }
  return undefined;
}

/**
 * The names a `rotateAttrs` error offers as valid, per domain: every f32
 * tuple-3 source column that is not refused outright. Listed
 * per domain rather than flat because the domain is the other half of the
 * fix — a name that is right but lives on the primitive domain needs
 * `topology "keep"`, not a different name.
 */
function rotateCandidates(src: Geometry): string {
  return ROTATE_DOMAINS.map((domain) => {
    const names: string[] = [];
    for (const attr of src.attrs[domain]) {
      if (isDirectionColumn(attr) && rotateRefusal(attr.name) === undefined) names.push(attr.name);
    }
    return `${domain}: ${names.join(", ") || "(none)"}`;
  }).join("; ");
}

/** The refusal for a column of the right name and the wrong shape. */
function rotateShapeError(src: Geometry, domain: RotateDomain, attr: Attribute): Error {
  return new Error(
    `copyToPoints: param "rotateAttrs" names ${domain} attribute "${attr.name}", which is ` +
      `${attr.type} with tupleSize ${attr.tupleSize}; only an f32 tuple-3 DIRECTION (a normal, ` +
      "a tangent, an axis) can be rotated. The source's f32 tuple-3 attributes are " +
      `${rotateCandidates(src)}.`,
  );
}

/**
 * Resolve `rotateAttrs` against the SOURCE before anything is sized, so a
 * bad name fails by name rather than halfway through a cook. Under
 * `topology "drop"` only the point domain reaches the output, so only the
 * point domain is searched — a vertex or primitive column of the name is
 * not rotated when it is about to be dropped anyway. A name that exists
 * ONLY on a dropped domain is refused rather than skipped: the author
 * asked for a turn that would silently do nothing, and the likely intent
 * is `topology "keep"` — unless that column has the wrong shape too, in
 * which case the shape is reported, because "keep" would only move the
 * refusal one step on.
 */
function planRotateAttrs(src: Geometry, names: readonly string[], keepTopology: boolean): RotatePlan {
  const plan: RotatePlan = { point: [], vertex: [], primitive: [] };
  const searched: readonly RotateDomain[] = keepTopology ? ROTATE_DOMAINS : ["point"];
  const listed = new Set<string>();
  for (const name of names) {
    const refusal = rotateRefusal(name);
    if (refusal !== undefined) {
      throw new Error(
        `copyToPoints: param "rotateAttrs" cannot rotate "${name}" — ${refusal}. Name a direction ` +
          `attribute instead; the source's f32 tuple-3 attributes are ${rotateCandidates(src)}.`,
      );
    }
    if (listed.has(name)) {
      throw new Error(
        `copyToPoints: param "rotateAttrs" lists "${name}" twice; name each attribute once.`,
      );
    }
    listed.add(name);
    let found = false;
    for (const domain of searched) {
      const attr = src.attrs[domain].get(name);
      if (!attr) continue;
      if (!isDirectionColumn(attr)) throw rotateShapeError(src, domain, attr);
      plan[domain].push(name);
      found = true;
    }
    if (found) continue;
    const dropped = keepTopology ? [] : ROTATE_DOMAINS.filter((d) => d !== "point" && src.attrs[d].has(name));
    for (const domain of dropped) {
      const attr = src.attrs[domain].require(name);
      if (!isDirectionColumn(attr)) throw rotateShapeError(src, domain, attr);
    }
    if (dropped.length > 0) {
      throw new Error(
        `copyToPoints: param "rotateAttrs" names "${name}", which the source carries only on its ` +
          `${dropped.join(" and ")} domain, and topology "drop" (the default) discards those domains, ` +
          'so there would be nothing to rotate. Set topology "keep" to carry the source\'s primitives ' +
          `and their attributes onto the copies, or remove "${name}" from rotateAttrs. The source's ` +
          `f32 tuple-3 attributes are ${rotateCandidates(src)}.`,
      );
    }
    const where = keepTopology
      ? "which the source carries on none of its point, vertex and primitive domains"
      : 'which the source\'s point domain does not carry (under topology "drop" only the point domain is searched)';
    throw new Error(
      `copyToPoints: param "rotateAttrs" names "${name}", ${where}; the source's f32 tuple-3 ` +
        `attributes are ${rotateCandidates(src)}. Only SOURCE columns are rotated — a target ` +
        'attribute carried by "targetNames" is the target\'s own value and already in its frame.',
    );
  }
  return plan;
}

/**
 * Turn one f32 tuple-3 OUTPUT column in place by each target's rotation,
 * block by block: elements `[starts[t], starts[t + 1])` are target t's
 * copies, on whichever domain `starts` indexes. The same `rotateVec` the
 * transform loop turns P with, so a direction and the positions it
 * describes go through one rotation. Under `mirrorAware`, `reflect` holds
 * each target's scale SIGNS (three per target, +1 or -1), applied before
 * the turn; it is `undefined` when no target scale has a negative
 * component, so an unmirrored cook takes exactly the path it always did.
 * A target whose `rot` is exactly the identity and whose signs are all +1
 * is skipped rather than multiplied through, which keeps its copies
 * byte-for-byte what the source held (`-0 + 0` is `+0`, so even an
 * identity product is not a no-op on the bits).
 */
function rotateBlocks(
  data: Float32Array,
  starts: Uint32Array,
  tRot: ReadonlyAttrData<Float32Array> | undefined,
  reflect: Float64Array | undefined,
  v: number[],
): void {
  if (!tRot && !reflect) return;
  const nT = starts.length - 1;
  for (let t = 0; t < nT; t++) {
    const qx = tRot ? tRot[t * 4] : 0;
    const qy = tRot ? tRot[t * 4 + 1] : 0;
    const qz = tRot ? tRot[t * 4 + 2] : 0;
    const qw = tRot ? tRot[t * 4 + 3] : 1;
    // The target scale's SIGNS, applied before the turn: the reflection
    // part of the target transform, which is its own inverse-transpose,
    // so a normal and a tangent both come out right.
    const fx = reflect ? reflect[t * 3] : 1;
    const fy = reflect ? reflect[t * 3 + 1] : 1;
    const fz = reflect ? reflect[t * 3 + 2] : 1;
    if (qx === 0 && qy === 0 && qz === 0 && qw === 1 && fx === 1 && fy === 1 && fz === 1) continue;
    for (let i = starts[t], end = starts[t + 1]; i < end; i++) {
      const o = i * 3;
      rotateVec(v, qx, qy, qz, qw, data[o] * fx, data[o + 1] * fy, data[o + 2] * fz);
      data[o] = v[0];
      data[o + 1] = v[1];
      data[o + 2] = v[2];
    }
  }
}

/** Copy a source cloud onto every target point, composing transforms. */
export const copyToPoints = standardNode<
  CopyToPointsParams,
  CopyToPointsInputs,
  CopyToPointsOutputs
>({
  type: "copyToPoints",
  category: "point op",
  description:
    "Copies the source point cloud onto every target point (output count = source points * target points, grouped by target). Set `sourceGroupAttr` and `targetGroupAttr` and each target instead takes only the source points whose group key it asks for, which is the same node stamping a DIFFERENT subset per target rather than the whole cloud. Transforms compose per copy: P = targetP + targetRot * (targetScale * sourceP), rot = targetRot * sourceRot (quaternion product), scale = targetScale * sourceScale (componentwise), and each copied seed is hashCombine(sourceSeed, targetSeed). All other source point attributes are carried through unchanged — including a DIRECTION such as a mesh's `normal` or a path's `tangent`, which therefore keeps pointing the source's way on every copy unless `rotateAttrs` names it, and then it turns by the copy's target rotation on the point, vertex or primitive domain; missing transform attributes are treated as identity. `targetNames` additionally carries named TARGET point attributes onto the copies: every copy in a target's block receives that target's value, in a column keeping the target's type, tuple size and default. That is what lets copies vary by what the author computed on the target cloud — a species tag, an age, a noise sampled per target — since the copies are otherwise identical in everything but placement. The composed transform attributes cannot be carried, a name the source already carries is refused rather than silently overwritten, a name repeated in the list is refused, and a name absent from the target is an error. `targetIndexAttr` writes the target's INDEX rather than one of its attributes, which is what makes \"one thing per target\" — one path per anchor, one group per instance — expressible without an upstream setAttribute whose only job was to give this node something to carry. `sourceGroupAttr` and `targetGroupAttr` are PER-TARGET SOURCE SELECTION, the pair that turns \"every target takes every source point\" into \"every target takes the source points it names\": without them a vocabulary in which each target wants a different subset has to stamp the whole cloud and filter the wrong copies away, which is quadratic in a library nobody uses all of. A target whose scale MIRRORS (an odd number of negative components) reverses the winding of every copied face under topology \"keep\" and reflects the `rotateAttrs` directions, so a mirrored copy of a solid still faces outward (`mirrorAware`, on by default). The source's TOPOLOGY is dropped by default — an array of a path comes out a bare cloud — and `topology \"keep\"` re-emits every source primitive once per target instead, which is what makes the array of paths a set of paths without rebuilding them downstream.",
  inputs: [
    { name: "source", kind: "geometry" },
    { name: "target", kind: "geometry" },
  ],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    targetNames: {
      type: "stringList",
      default: [],
      description:
        'Target point attributes to carry onto the copies, in any order. Each copy in a target\'s block gets that target\'s value, and the column arrives with the target\'s type, tuple size and default. An empty list carries nothing, which is the default and not an error. Three kinds of name are refused rather than resolved silently: "P", "rot", "scale" and "seed", because they are composed per copy and already hold the target\'s contribution (copy one to another name on the target with setAttribute and carry that to get the raw value); a name repeated in the list; and a name the source also carries, because the two would write the same column. A name absent from the target is an error listing what the target does carry.',
    },
    targetIndexAttr: {
      type: "string",
      default: "",
      description:
        'Name of an i32 point attribute to write the TARGET INDEX into — 0 for every copy that landed on the first target point, 1 for the second, and so on. Empty (the default) writes nothing. This is the key downstream nodes group by: pointsToPath\'s `groupAttr` turns "the copies of one target" into one path per target, and partitionByAttribute turns them into one item each. The node already computes this index to place the copies, so naming it here replaces the setAttribute writing `{"fn":"index"}` on the target purely so `targetNames` had something to carry. The column is i32, tuple size 1, default -1 (which no copy ever gets, so an element appended later reads as belonging to no target). That stays true under `sourceGroupAttr`/`targetGroupAttr` selection, and it is worth saying why, because selection is exactly what could have broken it: a target that matches no source group contributes ZERO copies rather than a copy carrying some placeholder, so its index is simply a value this column never holds — -1 still means "no target" and not "the target that took nothing". What selection does change is that a target index can be MISSING from the output entirely, so a downstream grouping on this column sees fewer groups than the target cloud has points (pointsToPath\'s `shortGroups "skip"` is the setting that expects exactly that). Refused for the same three reasons `targetNames` refuses a name: "P", "rot", "scale" and "seed" are composed per copy, a name the source already carries would have two writers, and so would a name `targetNames` is carrying.',
    },
    rotateAttrs: {
      type: "stringList",
      default: [],
      description:
        'SOURCE direction attributes (f32, tuple size 3) to turn with each copy — a mesh\'s `normal`, a path\'s `tangent` or `curveNormal`, any axis the graph wrote. Without this every attribute but the composed transform rides onto the copies unchanged, so a direction comes out pointing the SOURCE\'s way on every copy even though the copy\'s positions and `rot` turned: a box copied onto a target turned 90 degrees is lit as if it had not turned. Each named column is rotated by its copy\'s TARGET rotation — the target\'s `rot`, identity when the target has none — which is exactly the rotation P goes through (P = targetP + targetRot * (targetScale * sourceP)), so the direction stays in the frame the copy\'s positions are in. The SOURCE point\'s own `rot` is not applied, because source P is not turned by it either. ROTATION ONLY, plus the SIGNS of the target\'s `scale` under `mirrorAware` (the default), which is what keeps a normal outward on a mirrored copy: the length is kept (up to f32 rounding; nothing is renormalized, a zero vector stays zero) and the MAGNITUDES of the target\'s `scale` are NOT applied. Under a uniform target scale that is exact for any direction. Under a NON-UNIFORM target scale it is not: a surface normal would need the inverse-transpose of that scale (and a tangent the scale itself), then a renormalize, and this param applies neither — scale uniformly, or recompute the directions downstream. DOMAINS: a name is looked up on the source\'s point, vertex and primitive domains and turned on every one of them that carries it, each copy of an element by the target its block landed on. The vertex and primitive domains reach the output only under `topology "keep"`, so under "drop" (the default) only the point domain is searched, and a name the source carries ONLY on its vertex or primitive domain is an error rather than a silent no-op — the likely intent was `topology "keep"`. The detail domain is never carried, so never searched, and neither is a `targetNames` column: that is the target\'s own value, already in the target\'s frame. Refused rather than resolved silently: "P", "rot", "scale" and "seed" (composed per copy — P and rot already carry the target\'s rotation, so naming one would apply it twice, and scale and seed are not directions); "boundsMin" and "boundsMax" (extents in the point\'s own frame, which the composed `rot` already turns); a name repeated in the list; a name no searched domain carries; and a column of that name that is not f32 with tuple size 3 — including one on a dropped domain, so the fix offered is never "keep" when "keep" would fail next. Every refusal but the repeat lists the source\'s f32 tuple-3 attributes per domain. Nothing is added, renamed or reordered — the named columns keep their place, type and default, and only their values turn — so an empty list, the default, leaves every output byte-identical to what this node produced before the param existed.',
    },
    sourceGroupAttr: {
      type: "string",
      default: "",
      description:
        'Name of a scalar SOURCE point attribute holding each source point\'s group key — the half of per-target source selection that says what each source point IS. Set it together with `targetGroupAttr` (the key each target ASKS FOR) and a target receives only the source points whose key equals its own; leave BOTH empty, the default, and every target receives every source point exactly as before. Setting one without the other is refused rather than half-applied, because the two lenient readings — ignore it, or match everything against nothing — differ by the entire output. A NUMERIC key must be a whole number, the rule `pointsToPath`\'s `groupAttr` sets and for its reason: a key is an IDENTITY, two values a ULP apart would be two groups, and CPU/GPU parity is a tolerance rather than an equality — so write ids with setAttribute type \'i32\' (which truncates), and a fractional value is an error naming the point. A STRING key names the group instead, which is the usual thing a group is (an asset id, a pose name, a species), and it compares BY VALUE and never by string-table index, so the same word selects the same points in every geometry and every cell. Both sides must be the same kind: a string column against a numeric one can never match and is refused rather than cooking to nothing. This column is an ordinary source attribute and rides onto the copies like any other; the key does not disappear because it was used.',
    },
    targetGroupAttr: {
      type: "string",
      default: "",
      description:
        'Name of a scalar TARGET point attribute naming which source group that target takes — the half of per-target source selection that does the asking. Used only together with `sourceGroupAttr`, under the key rules stated there. What it buys is the case this node could not express: when each target wants a DIFFERENT subset of the source, the alternative is to stamp the whole source on every target and filter the wrong copies away, which costs sourcePoints * targetPoints intermediate points to keep a few thousand — the measured racetrack case stamped 776,000 copies to keep 1,900. With this set the node emits only the copies that survive, so the stage becomes linear in the answer. Everything else is unchanged: the copies still come out in contiguous per-target blocks, in ascending SOURCE INDEX within a block, and `targetNames`, `targetIndexAttr` and the composed transforms all behave as they do without selection — selection REMOVES copies from that layout, it never reorders what is left, and it never perturbs the seed of a copy that would have existed anyway (a copy\'s seed is hashCombine(sourceSeed, targetSeed), which names the pair and not the slot). A target whose key matches NO source group takes zero copies and that is legal, not an error, for the reason `pointsToPath`\'s `shortGroups "skip"` gives: a selection key is normally DATA — resolved from a catalogue, drawn from a noise, chosen per placement — so which keys a cell\'s targets ask for is unknowable at graph-build time, and a cell asking for a pose this source does not carry must not fail the whole cook. If a missing key IS an authoring error in your graph, catch it upstream where the population is known rather than here where it is data.',
    },
    mirrorAware: {
      type: "bool",
      default: true,
      description:
        "Honour a MIRRORING target transform. A target whose `scale` has an odd number of negative components (a negative determinant — `[-1, 1, 1]` is the mirror image across the target's local YZ plane) produces a mirror-image copy, and a mirror reverses handedness: kept as it was, every copied face's winding would describe the inside of the solid and a back-face-culled render shows the copy inside out. With this on (the default), under `topology \"keep\"` each 'poly' primitive of a mirrored target's copy has its vertex order reversed about its first vertex — (v0, v1, ..., vn-1) becomes (v0, vn-1, ..., v1), so a fan from v0 keeps its root — with its vertex attributes following their corners; polylines are NOT reversed, because a path's vertex order is its direction of travel and its `curveU`, not a winding (untagged primitives are read as polylines and left alone too). And every `rotateAttrs` direction goes through the SIGNS of its target's scale before the target's rotation — the reflection part of the transform, which is its own inverse-transpose, so a mirrored surface normal comes out a proper OUTWARD normal that agrees with the reversed winding, and a tangent comes out along the mirrored path; the MAGNITUDES of the scale are still not applied (see `rotateAttrs`). That sign flip applies to any negative component, mirror or not: `[-1, -1, 1]` is a half turn, and its directions turn with it. Off, a mirrored copy keeps the source's winding and directions — the behaviour before this param existed. A cook whose target scales have no negative component is byte-identical either way. The copied `scale` attribute carries the negative components as before, so an instance renderer composing its own matrix still mirrors the instance.",
    },
    topology: {
      type: "enum",
      default: "drop",
      enum: ["drop", "keep"],
      description:
        "What happens to the SOURCE's topology — the vertices and primitives built over the source's points. 'drop' (the default) copies POINTS only: an array of a path comes out a bare cloud with the paths gone, which is why the copies have to be rebuilt downstream (targetIndexAttr, then a pointsToPath grouping on it). 'keep' re-emits source primitives onto the target blocks instead, which is the whole difference between an array of points and an array of paths. WITHOUT SELECTION (`sourceGroupAttr` and `targetGroupAttr` both empty) that is every source primitive once per TARGET, and the arithmetic is closed: the copies are laid out in contiguous blocks of nSource (copy s of target t is point t * nSource + s), so primitive p of block t walks exactly the points its original walked, t * nSource further on, and a source with N primitives always yields nTarget * N, in target-block order, nothing filtered and no primitive reshaped. That is what mergePrimitives produces from nTarget copies of the source. WITH SELECTION both of those identities are gone, and they have to be: a target holds only the source points its key asked for, so there is no fixed block stride, and a vertex referencing a point the block did not take has no point to renumber onto — it cannot be carried, and carrying it anyway would produce an index setTopology's bounds check accepts as some OTHER target's point. What replaces them is the POINT FILTERS' survival rule, quoted rather than invented: a primitive is re-emitted for a target only when ALL of its points are in that target's block. So a source primitive whose points carry two different keys belongs to no block and is re-emitted for none of them (put the key on whole primitives, not across them), and the primitive count is the sum over targets of what each target's key kept — not a product of anything. What does NOT change is the order: within a block the surviving primitives keep ascending source order and each keeps its own vertices in their own order, and the blocks still follow target order. One further difference is visible only on a source whose vertex array does not tile: an unselected block copies that array verbatim, gaps and out-of-order primitive ranges included, while a selected block is compacted to the surviving primitives' own vertices in primitive order — what gatherPrimitives produces. Everything setTopology and setPolylineTopology build already tiles in order, so for those the two are the same array. A MIRRORED target's block (see `mirrorAware`) is compacted the same way, with or without selection, because reversing a face's winding needs each primitive to own its vertex range. The source's VERTEX and PRIMITIVE attributes come along, each copy carrying the original's values (a per-primitive width, a per-vertex uv, and `primtype`, so the copies stay samplable as what they are). The TARGET's own topology is never read under either setting — the target contributes point transforms and, through targetNames/targetIndexAttr, point attributes, while its primitives describe points that are not in this output at all. The POINT domain is IDENTICAL under both settings — same points, same order, same attributes, same identities — so this param only ever ADDS information, and neither targetNames nor targetIndexAttr (which write point columns) can be disturbed by it, with or without selection. The DETAIL domain is carried under NEITHER setting, for the reason mergePrimitives gives for dropping it: there are two inputs, each has a detail domain, and choosing between them would be a guess. On IDENTITY, because it decides what per-copy randomness does: a primitive is named by the fold of its own points' identities, and a point's identity is its position bits plus its `seed` — both of which this node composes per copy (P from the target's transform, seed from hashCombine(sourceSeed, targetSeed)). So the copies of one source primitive are DISTINCT primitives, one per target that re-emitted it, and a randomField on the primitive domain draws a different value for each, which is what 'one variation per copy' needs. The exception is the one mergePrimitives documents: two targets sharing a position AND a seed produce copies that are the same points, hence ONE primitive to every identity-keyed decision — give coincident targets distinct seeds.",
    },
  },
  execute({ inputs, params }) {
    const src = requireGeometry(inputs, "source", "copyToPoints");
    const tgt = requireGeometry(inputs, "target", "copyToPoints");
    const keepTopology = requireCopyTopologyRule(params.topology);
    // Settled against the source's columns before anything is sized. An
    // empty list (the default) plans nothing, and every rotate pass below
    // then loops over zero names — so the default output is the bytes this
    // node produced before the param existed, by construction.
    const rotate = planRotateAttrs(src, params.rotateAttrs, keepTopology);
    const srcSet = src.attrs.point;
    const tgtSet = tgt.attrs.point;
    const nS = srcSet.count;
    const nT = tgtSet.count;

    // WHICH SOURCE POINTS EACH TARGET TAKES, settled before anything is
    // sized, because with selection on the output count is no longer
    // nS * nT — it is the sum of the blocks. With selection off there is
    // one group holding every source point, `starts[t]` is `t * nS` term
    // for term and `pointSrc` is the source's order repeated per target,
    // so every loop below is the arithmetic that shipped.
    const selection = buildCopySelection(src, tgt, params);
    const blockAt = (t: number): SourceGroup => {
      const g = selection.groupOf[t];
      return g < 0 ? NO_SOURCE_GROUP : selection.groups[g];
    };
    const starts = new Uint32Array(nT + 1);
    let total = 0;
    for (let t = 0; t < nT; t++) {
      total += blockAt(t).indices.length;
      starts[t + 1] = total;
    }
    // `starts` is u32, like every index array in this file. The RUNNING
    // total is not, deliberately: a copy count past 2^32 would wrap in the
    // block offsets and come out as a small, entirely plausible output,
    // where the count this node used to compute as a plain product failed
    // loudly at the allocation instead. Checked against `total` and not
    // against nSource * nTarget because selection makes the product an
    // upper bound that a legal cook may be far under.
    if (total > 0xffffffff) {
      throw new Error(
        `copyToPoints: ${nS} source points onto ${nT} target points comes to ${total} copies, past ` +
          "the 2^32 this node can index (with selection on, that is the sum of the blocks rather than " +
          "the product). Cut one of the two clouds down, or give each target only the source points " +
          'it needs with "sourceGroupAttr" and "targetGroupAttr".',
      );
    }
    // The source point behind each copy, flat. One array rather than a
    // per-block indirection so every domain gathers the same way.
    const pointSrc = new Uint32Array(total);
    for (let t = 0; t < nT; t++) {
      const indices = blockAt(t).indices;
      pointSrc.set(indices, starts[t]);
    }

    const out = new Geometry();
    const outSet = out.attrs.point;
    for (const attr of srcSet) {
      outSet.add(attr.name, attr.type, attr.tupleSize, attr.defaultValue as AttrDefault);
    }
    for (const std of COPY_STANDARD) {
      if (!outSet.has(std.name)) {
        outSet.add(std.name, std.type, std.tupleSize, std.defaultValue as AttrDefault);
      }
    }

    // Carried target columns are added LAST, after the source columns and
    // the standards, so every way a name could already be taken is
    // refused first and by name. The alternative is the attribute layer's
    // own "already exists", which names neither this node nor the param
    // the author typed the name into. Type, tuple size and default come
    // from the target column and nothing else — the same derivation
    // `promote` and `transferNearest` use when they move a column.
    const carried: Attribute[] = [];
    const listed = new Set<string>();
    for (const name of params.targetNames) {
      if (COPY_STANDARD.some((std) => std.name === name)) {
        throw new Error(
          `copyToPoints: param "targetNames" cannot carry "${name}" — P, rot, scale and seed are ` +
            "composed per copy and already hold the target's contribution, so carrying one would " +
            "overwrite every copy in a target's block with the target's own value. Copy it to another " +
            "name on the target upstream with setAttribute and carry that name instead.",
        );
      }
      if (listed.has(name)) {
        throw new Error(
          `copyToPoints: param "targetNames" lists "${name}" twice; name each attribute once.`,
        );
      }
      listed.add(name);
      const attr = tgtSet.get(name);
      if (!attr) {
        throw new Error(
          `copyToPoints: param "targetNames" names "${name}", which the target has no point attribute ` +
            `for; available: ${tgtSet.names().join(", ") || "(none)"}.`,
        );
      }
      if (srcSet.has(name)) {
        throw new Error(
          `copyToPoints: param "targetNames" cannot carry "${name}" — the source carries a point ` +
            "attribute of that name too, and the two would write the same column. Rename one side with " +
            `setAttribute, or drop it from the source upstream with removeAttribute (domain "point", ` +
            `names ["${name}"]).`,
        );
      }
      outSet.add(name, attr.type, attr.tupleSize, attr.defaultValue as AttrDefault);
      carried.push(attr);
    }

    // The target index is SYNTHESIZED rather than carried, so it takes the
    // same three refusals a carried name takes — a composed standard, a
    // name `targetNames` is already carrying, a name the source already
    // writes — each naming the param the author typed the name into. It is
    // added after the carried columns so their refusals happen first: a
    // name that is wrong for both reasons reports the one the author is
    // more likely to have meant.
    const indexName = params.targetIndexAttr;
    if (indexName !== "") {
      if (COPY_STANDARD.some((std) => std.name === indexName)) {
        throw new Error(
          `copyToPoints: param "targetIndexAttr" cannot write "${indexName}" — P, rot, scale and seed ` +
            "are composed per copy, so writing the target index over one would destroy the placement " +
            "this node exists to compute. Name an attribute of your own instead.",
        );
      }
      if (listed.has(indexName)) {
        throw new Error(
          `copyToPoints: param "targetIndexAttr" writes "${indexName}", which param "targetNames" is ` +
            "already carrying from the target; the two would write the same column. Drop it from " +
            "targetNames (the index this writes is the same for every copy in a target's block), or " +
            "give one of them another name.",
        );
      }
      if (srcSet.has(indexName)) {
        throw new Error(
          `copyToPoints: param "targetIndexAttr" cannot write "${indexName}" — the source carries a ` +
            "point attribute of that name too, and the two would write the same column. Rename one " +
            `side with setAttribute, or drop it from the source upstream with removeAttribute (domain ` +
            `"point", names ["${indexName}"]).`,
        );
      }
      // i32 like every other index column the library writes
      // (`sampleNearestPoint.indexAttr`), and defaulted to -1 for the same
      // reason: -1 is the value no target has, so an element appended after
      // this node reads as belonging to no target rather than to the first.
      outSet.add(indexName, "i32", 1, -1);
    }

    // Exact and uninitialized, because every column is written whole below
    // before anything reads it. The blocks `[starts[t], starts[t + 1])`
    // tile `[0, total)`, and each kind of column covers every block: the
    // target index is filled per target, a source column is gathered
    // through `pointSrc` (one source per slot), a carried target column is
    // broadcast per target, and P, rot, scale and seed are composed below.
    // An untouched default needs no gather even with a group selection.
    resizeForOverwrite(outSet, total, dst => {
      const src = srcSet.get(dst.name);
      return !!src && isUniformDefault(src) && !rotate.point.includes(dst.name)
        && !COPY_STANDARD.some(std => std.name === dst.name);
    });

    // Written per TARGET, not per copy: one fill over the block of copies
    // that landed on it, at the same offsets the transform loop below
    // writes them at. A target that took nothing gets an empty fill, so
    // its index never appears in the column — which is what keeps -1
    // meaning "belongs to no target" rather than "took no copies".
    if (indexName !== "") {
      const dst = outSet.require(indexName).writable();
      for (let t = 0; t < nT; t++) dst.fill(t, starts[t], starts[t + 1]);
    }

    // The transform loop writes every lane of each composed column.
    for (const attr of srcSet) {
      const dst = outSet.require(attr.name);
      if (isUniformDefault(dst) || COPY_STANDARD.some(std => std.name === attr.name)) continue;
      gatherInto(dst, attr, pointSrc);
    }

    // The target carry is a BROADCAST, not a range copy: one target
    // element spread over the copies that landed on it. So it reads the
    // element once per TARGET and writes it once per copy in that
    // target's block, rather than calling copyFrom per copy — that one
    // allocates a subarray view on every call, which is one per copy in
    // an inner loop. Strings go through internString because a string
    // column's data holds indices into ITS OWN table, and an index means
    // nothing in another geometry's; interning per target rather than per
    // copy is what makes the output column say the same words the target
    // did.
    const vals: number[] = [];
    for (const attr of carried) {
      const dst = outSet.require(attr.name);
      const ts = dst.tupleSize;
      const dd = dst.writable();
      const sd = attr.data;
      const isString = attr.type === "string";
      vals.length = ts;
      for (let t = 0; t < nT; t++) {
        for (let k = 0; k < ts; k++) {
          vals[k] = isString ? dst.internString(attr.getString(t, k)) : sd[t * ts + k];
        }
        // EVERY TARGET IS READ, including one whose block is empty, and
        // that is deliberate rather than an oversight: skipping the read
        // would leave a string column's TABLE holding different words
        // depending on how many targets matched, and the table is
        // serialized and hashed even when the column has no elements. A
        // word the output interned and no copy says is harmless; a
        // default path whose bytes depend on a param being present is not.
        // The write loop below simply runs zero times.
        for (let i = starts[t], end = starts[t + 1]; i < end; i++) {
          const o = i * ts;
          for (let k = 0; k < ts; k++) dd[o + k] = vals[k];
        }
      }
    }

    const readVec = (
      geoAttr: ReturnType<typeof srcSet.get>,
      tuple: number,
    ): ReadonlyAttrData<Float32Array> | undefined =>
      geoAttr && geoAttr.type === "f32" && geoAttr.tupleSize === tuple
        ? (geoAttr.data as ReadonlyAttrData<Float32Array>)
        : undefined;
    const sP = readVec(srcSet.get("P"), 3);
    if (!sP) throw new Error('copyToPoints: source needs a point attribute "P" (f32, tupleSize 3)');
    const tP = readVec(tgtSet.get("P"), 3);
    if (!tP) throw new Error('copyToPoints: target needs a point attribute "P" (f32, tupleSize 3)');
    const sRot = readVec(srcSet.get("rot"), 4);
    const tRot = readVec(tgtSet.get("rot"), 4);
    const sScale = readVec(srcSet.get("scale"), 3);
    const tScale = readVec(tgtSet.get("scale"), 3);
    const sSeedAttr = srcSet.get("seed");
    const sSeed = sSeedAttr && sSeedAttr.type === "u32" && sSeedAttr.tupleSize === 1 ? sSeedAttr.data : undefined;
    const tSeedAttr = tgtSet.get("seed");
    const tSeed = tSeedAttr && tSeedAttr.type === "u32" && tSeedAttr.tupleSize === 1 ? tSeedAttr.data : undefined;

    // MIRRORS, decided per target before anything is written. A target
    // scale with an odd number of negative components has a negative
    // determinant: the copy is a mirror image, and its faces' winding has
    // to turn (below, under topology "keep") for it to face outward. The
    // SIGNS of every target scale also reach the `rotateAttrs` directions,
    // since P went through them. `reflect` stays undefined when no target
    // scale has a negative component (or `mirrorAware` is off), so such a
    // cook runs exactly the arithmetic it always did.
    let reflect: Float64Array | undefined;
    const mirrored = new Uint8Array(nT);
    if (params.mirrorAware && tScale) {
      for (let t = 0; t < nT; t++) {
        const fx = tScale[t * 3] < 0 ? -1 : 1;
        const fy = tScale[t * 3 + 1] < 0 ? -1 : 1;
        const fz = tScale[t * 3 + 2] < 0 ? -1 : 1;
        if (fx === 1 && fy === 1 && fz === 1) continue;
        if (!reflect) reflect = new Float64Array(nT * 3).fill(1);
        reflect[t * 3] = fx;
        reflect[t * 3 + 1] = fy;
        reflect[t * 3 + 2] = fz;
        if (fx * fy * fz < 0) mirrored[t] = 1;
      }
    }

    const oP = outSet.require("P").writable();
    const oRot = outSet.require("rot").writable();
    const oScale = outSet.require("scale").writable();
    const oSeed = outSet.require("seed").writable();
    const v: number[] = [0, 0, 0];
    const q: number[] = [0, 0, 0, 1];
    for (let t = 0; t < nT; t++) {
      const qx = tRot ? tRot[t * 4] : 0;
      const qy = tRot ? tRot[t * 4 + 1] : 0;
      const qz = tRot ? tRot[t * 4 + 2] : 0;
      const qw = tRot ? tRot[t * 4 + 3] : 1;
      const tsx = tScale ? tScale[t * 3] : 1;
      const tsy = tScale ? tScale[t * 3 + 1] : 1;
      const tsz = tScale ? tScale[t * 3 + 2] : 1;
      const tSeedVal = tSeed ? tSeed[t] : t;
      const end = starts[t + 1];
      // `s` comes off the block rather than from the loop counter, which
      // is the ONE line selection changes here: the seed a copy gets is
      // hashCombine(sourceSeed, targetSeed) — the source point's own seed
      // and the target's, never the slot — so a copy that would have
      // existed without selection gets the same seed with it.
      for (let i = starts[t]; i < end; i++) {
        const s = pointSrc[i];
        rotateVec(v, qx, qy, qz, qw, sP[s * 3] * tsx, sP[s * 3 + 1] * tsy, sP[s * 3 + 2] * tsz);
        oP[i * 3] = tP[t * 3] + v[0];
        oP[i * 3 + 1] = tP[t * 3 + 1] + v[1];
        oP[i * 3 + 2] = tP[t * 3 + 2] + v[2];
        quatMul(
          q,
          qx,
          qy,
          qz,
          qw,
          sRot ? sRot[s * 4] : 0,
          sRot ? sRot[s * 4 + 1] : 0,
          sRot ? sRot[s * 4 + 2] : 0,
          sRot ? sRot[s * 4 + 3] : 1,
        );
        oRot[i * 4] = q[0];
        oRot[i * 4 + 1] = q[1];
        oRot[i * 4 + 2] = q[2];
        oRot[i * 4 + 3] = q[3];
        oScale[i * 3] = tsx * (sScale ? sScale[s * 3] : 1);
        oScale[i * 3 + 1] = tsy * (sScale ? sScale[s * 3 + 1] : 1);
        oScale[i * 3 + 2] = tsz * (sScale ? sScale[s * 3 + 2] : 1);
        oSeed[i] = hashCombine(sSeed ? sSeed[s] : s, tSeedVal);
      }
    }

    // DIRECTIONS turn with their copy, by the target rotation P just went
    // through. The columns were gathered verbatim above, so this rotates
    // them in place, one target block at a time.
    for (const name of rotate.point) {
      rotateBlocks(outSet.require(name).writable() as Float32Array, starts, tRot, reflect, v);
    }

    // TOPOLOGY, opt-in and strictly additive. It runs LAST because the
    // topology check validates the renumbered vertex references against the
    // point count, and the point domain is only final here. Nothing above
    // is re-derived: `topology "drop"` skips this block entirely rather
    // than routing through a rebuild, so the default is byte-identical to
    // what shipped by construction, not by argument.
    //
    // `targetNames` and `targetIndexAttr` cannot collide with any of this:
    // they write POINT columns, while installing topology only sizes the vertex
    // and primitive sets and leaves the point domain untouched.
    if (keepTopology) {
      requireTopologySized(src, "copyToPoints", 'the source on pin "source"');
      // ONE PLAN PER GROUP, NOT PER TARGET. Which primitives survive
      // depends only on which source points the block holds, and every
      // target asking the same key holds the same ones — so the survival
      // sweep runs once per distinct key however many targets name it.
      // With no selection there is one group, its plan is the source's
      // topology verbatim, and this is the loop that shipped.
      const plans: (KeepPlan | undefined)[] = new Array(selection.groups.length).fill(undefined);
      // The reversed-winding twin of each group's plan, built only when a
      // MIRRORED target asks for it — once per group, like `plans`. It
      // starts from the COMPACTED plan (`buildKeepPlan`, which with no
      // selection keeps every primitive), because reversing needs each
      // primitive to own its vertex range; for anything setTopology or
      // setPolylineTopology built that is the verbatim layout anyway.
      const mirroredPlans: (KeepPlan | undefined)[] = new Array(selection.groups.length).fill(undefined);
      const planAt = (t: number): KeepPlan | undefined => {
        const g = selection.groupOf[t];
        if (g < 0) return undefined;
        const indices = selection.groups[g].indices;
        if (mirrored[t] !== 0) {
          let mplan = mirroredPlans[g];
          if (!mplan) {
            mplan = reverseKeepPlan(src, buildKeepPlan(src, indices, nS));
            mirroredPlans[g] = mplan;
          }
          return mplan;
        }
        let plan = plans[g];
        if (!plan) {
          plan = selection.selecting
            ? buildKeepPlan(src, indices, nS)
            : wholeSourceKeepPlan(src);
          plans[g] = plan;
        }
        return plan;
      };

      let totalVerts = 0;
      let totalPrims = 0;
      for (let t = 0; t < nT; t++) {
        const plan = planAt(t);
        if (!plan) continue;
        totalVerts += plan.vertexSrc.length;
        totalPrims += plan.primSrc.length;
      }
      const vertexToPoint = new Uint32Array(totalVerts);
      const primVertexStart = new Uint32Array(totalPrims);
      const primVertexCount = new Uint32Array(totalPrims);
      // Source vertex/primitive behind each re-emitted element, so the
      // vertex and primitive columns gather exactly as the point columns
      // did — one flat array per domain, one `gatherInto` per attribute.
      const vertexSrc = new Uint32Array(totalVerts);
      const primSrc = new Uint32Array(totalPrims);
      // Where each target's re-emitted vertices and primitives begin — the
      // vertex/primitive twins of `starts`, which is what `rotateAttrs`
      // needs to turn every copy of an element by ITS target.
      const vertexStarts = new Uint32Array(nT + 1);
      const primStarts = new Uint32Array(nT + 1);
      // One block per target. `starts[t]` is the point base — the same
      // number the transform loop above wrote its copies at, which is
      // exactly why this is a re-emission and not a rebuild: the copies
      // are already contiguous per target, so the shift is the only thing
      // a primitive needs.
      let vertexBase = 0;
      let primBase = 0;
      for (let t = 0; t < nT; t++) {
        const plan = planAt(t);
        vertexStarts[t] = vertexBase;
        primStarts[t] = primBase;
        if (!plan) continue;
        appendTopologyBlock(
          plan.vertexToPoint,
          plan.primVertexStart,
          plan.primVertexCount,
          vertexToPoint,
          primVertexStart,
          primVertexCount,
          starts[t],
          vertexBase,
          primBase,
        );
        vertexSrc.set(plan.vertexSrc, vertexBase);
        primSrc.set(plan.primSrc, primBase);
        vertexBase += plan.vertexSrc.length;
        primBase += plan.primSrc.length;
      }
      vertexStarts[nT] = vertexBase;
      primStarts[nT] = primBase;
      // Runs even when the source has NO primitives (the common case, and
      // an empty topology either way): what the output IS must depend on
      // the graph and never on the data — the rule the point filters'
      // `topology "keep"` states at selfPrune's off switch.
      //
      // ADOPTED, not copied: the three arrays were allocated above for this
      // output and filled only by `appendTopologyBlock`, which READS each
      // plan (a plan may be the source's own arrays — `wholeSourceKeepPlan`
      // — and that is why nothing here may hand a plan's arrays over).
      adoptTopology(out, vertexToPoint, primVertexStart, primVertexCount);
      // Vertex and primitive columns are gathered per block, exactly as
      // the source POINT columns are above: every copy of a primitive
      // carries the original's values. `add` cannot collide here — both
      // sets are fresh, and only the point domain has other writers — and
      // `adoptTopology` has already sized them. With no selection the
      // gather coalesces to one ranged write per block, which is the copy
      // this loop used to make by hand. String columns (`primtype`)
      // re-intern through `copyFrom`, since a table index means nothing in
      // another geometry.
      for (const domain of ["vertex", "primitive"] as const) {
        const from = src.attrs[domain];
        const to = out.attrs[domain];
        const gathered = domain === "vertex" ? vertexSrc : primSrc;
        for (const attr of from) {
          const dst = to.add(attr.name, attr.type, attr.tupleSize, attr.defaultValue as AttrDefault);
          gatherInto(dst, attr, gathered);
        }
        // The same in-place turn the point directions took, over this
        // domain's per-target blocks.
        const blockStarts = domain === "vertex" ? vertexStarts : primStarts;
        for (const name of rotate[domain]) {
          rotateBlocks(to.require(name).writable() as Float32Array, blockStarts, tRot, reflect, v);
        }
      }
    }
    return { out: [makeGeometryItem(out)] };
  },
});

/** Concatenate the point clouds of every connected input. */
export const mergePoints = standardNode<MergePointsParams, MergePointsInputs, MergePointsOutputs>({
  type: "mergePoints",
  category: "point op",
  description:
    "Concatenates the points of every connected geometry, in connection order, into one point cloud. The output carries the union of all point attributes: an attribute missing on an input fills with its default over that input's range. Attributes sharing a name must agree on type and tuple size. Topology (vertices/primitives) is not carried — the result is points only, so a network or a mesh arrives here and leaves as a bare cloud; `mergePrimitives` is the twin that keeps it. Output tags are the union of input tags.",
  inputs: [{ name: "in", kind: "geometry", multi: true, optional: true }],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {},
  execute({ inputs }) {
    const items = geometryItems(inputs.in);
    // Nothing connected: emit an EMPTY STANDARD cloud, not a bare
    // Geometry. The union of no inputs is no attributes, which is
    // internally consistent and useless — the result would not even
    // carry P, so the next node rejects it for a reason that has
    // nothing to do with what the author did wrong. An unconnected
    // multi-pin is a legitimate "slot to fill later" (the staged
    // pipeline's edit layer is exactly that), so it must produce a
    // valid empty cloud rather than a malformed one.
    if (items.length === 0) {
      return { out: [makeGeometryItem(createPointCloud(0))] };
    }
    const out = concatPointClouds(
      "mergePoints",
      items.map((item) => item.geo),
    );
    const tags = new Set<string>();
    for (const item of items) for (const tag of item.tags) tags.add(tag);
    return { out: [makeGeometryItem(out, tags)] };
  },
});

/** Concatenate whole geometries — points, vertices and primitives. */
export const mergePrimitives = standardNode<
  MergePrimitivesParams,
  MergePrimitivesInputs,
  MergePrimitivesOutputs
>({
  type: "mergePrimitives",
  category: "point op",
  description:
    "Concatenates every connected geometry, in connection order, KEEPING TOPOLOGY: points, vertices and primitives are appended and each input's vertex and primitive references are renumbered onto its place in the result, so an authored network merged with a generated one comes out a single network. The topology-preserving twin of mergePoints, which carries points only and so turns any input into a bare cloud. The point, vertex and primitive domains each carry the union of that domain's attributes: an attribute missing on an input fills with its default over that input's range, and attributes sharing a name must agree on type and tuple size. The one exception is `primtype`, which is a type tag rather than a value: each input's primitives keep their own tag, and primitives from an input carrying no primtype column come out with an EMPTY tag rather than inheriting another input's — this node cannot know what an untagged primitive is and must not guess. One consequence to know before relying on absence: surfaceSample ignores the tag entirely when a geometry has NO primtype column, so an untagged triangle mesh samples fine alone but is skipped once a tagged input is merged in and the column exists — tag such a mesh upstream (createTriangleMesh does) rather than leaving it untagged. Mixed primitive types are allowed, because every consumer selects what it understands (surfaceSample takes 3-vertex `poly`, the path nodes take `polyline`). An input with no topology contributes its points and no primitives, which is not an error. The detail domain is not carried: every input has one and choosing between them would be a guess. Output tags are the union of input tags. Point identity is position bits plus the `seed` attribute and both are copied verbatim, so two inputs holding a point at the same position with the same seed are ONE point to every identity-keyed decision (jitter, probabilistic filters, randomField) — the same inherited hazard mergePoints carries. Give clouds that must stay distinct distinct seeds.",
  inputs: [{ name: "in", kind: "geometry", multi: true, optional: true }],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {},
  execute({ inputs }) {
    const items = geometryItems(inputs.in);
    // Same reasoning as mergePoints: an unconnected multi-pin is a slot
    // to fill later, and it must produce a valid empty cloud rather than
    // an attribute-less Geometry the next node rejects for the wrong
    // reason.
    if (items.length === 0) {
      return { out: [makeGeometryItem(createPointCloud(0))] };
    }
    const out = new Geometry();
    for (const domain of ["point", "vertex", "primitive"] as const) {
      unionColumns("mergePrimitives", items, domain, out.attrs[domain]);
    }
    // The union gives `primtype` an empty default, so a primitive from an
    // input with no tag column never inherits another input's tag. When
    // every input carries the column under ONE default there is no such
    // primitive, and the default is put back: it is all that says what an
    // output with no primitives left in it was (`isEmptyMesh`). Reset after
    // the column exists, so the stored string codes are what they were.
    const kinds = new Set(items.map(({ geo }) => geo.attrs.primitive.get(PRIMTYPE_ATTR)?.defaultValue));
    const kind = [...kinds][0];
    if (kinds.size === 1 && typeof kind === "string") out.attrs.primitive.require(PRIMTYPE_ATTR)._setDefault(kind);

    let totalPoints = 0;
    let totalVerts = 0;
    let totalPrims = 0;
    for (let i = 0; i < items.length; i++) {
      const geo = items[i].geo;
      // Topology is what sizes the vertex and primitive domains, and
      // `setTopology` is the only thing that does it — so the two agree for
      // every geometry built through the API. One that resized an
      // attribute set directly would land its vertex values on
      // other inputs' vertices here, silently, which is exactly the class
      // of failure this node exists to avoid.
      requireTopologySized(geo, "mergePrimitives", `input ${i} on pin "in"`);
      totalPoints += geo.pointCount;
      totalVerts += geo.vertexToPoint.length;
      totalPrims += geo.primVertexStart.length;
    }

    // ALL THREE DOMAINS SIZED HERE, once, at exactly their totals and
    // without the default fill, because the copy loop at the end writes
    // every element of every column input by input (`appendBlock`: a
    // column an input lacks gets its default over that input's block).
    // Sizing the vertex and primitive sets BEFORE the topology goes on is
    // what lets the resize inside `adoptTopology` find them already the
    // right size and do nothing, where it used to grow them by doubling
    // and fill them with defaults this node then copied over. The point
    // domain is sized here too, which is why nothing sizes it below.
    sizeMergedPoints(out.attrs.point, totalPoints, items.map(item => item.geo));
    resizeForOverwrite(out.attrs.vertex, totalVerts);
    resizeForOverwrite(out.attrs.primitive, totalPrims);

    // THE ASSEMBLER IS LOCAL ON PURPOSE, and is not `gatherPrimitives`
    // (util.ts) with more sources. That one GATHERS a chosen subset of one
    // geometry's primitives and rebuilds their vertex runs contiguously
    // from `w`; this one APPENDS whole geometries and must keep each
    // input's vertex layout as it arrived. A geometry whose primitive
    // ranges do not tile its vertex array — nothing forbids it, only
    // `start + count <= nv` is checked — comes out of a compacting rebuild
    // with the unreferenced vertices GONE, and their attribute values
    // with them (that gather stays internally consistent, since it carries
    // the vertex columns through the same selection; what it loses is
    // data this node was asked to concatenate, not to filter). Two
    // different operations that happen to share the word "renumber", so
    // the shared pieces here are the column union above and the per-block
    // shift ({@link appendTopologyBlock}, which `copyToPoints`'
    // `topology "keep"` walks once per target), not `gatherPrimitives`.
    const vertexToPoint = new Uint32Array(totalVerts);
    const primVertexStart = new Uint32Array(totalPrims);
    const primVertexCount = new Uint32Array(totalPrims);
    let pointBase = 0;
    let vertexBase = 0;
    let primBase = 0;
    for (const item of items) {
      const geo = item.geo;
      appendTopologyBlock(
        geo.vertexToPoint,
        geo.primVertexStart,
        geo.primVertexCount,
        vertexToPoint,
        primVertexStart,
        primVertexCount,
        pointBase,
        vertexBase,
        primBase,
      );
      pointBase += geo.pointCount;
      vertexBase += geo.vertexToPoint.length;
      primBase += geo.primVertexStart.length;
    }

    // The topology check validates the renumbered vertex references
    // against the point count they are meant to index, which the sizing
    // above settled. The three arrays were allocated above and only
    // `appendTopologyBlock` wrote them (reading the inputs' arrays, never
    // handing them on), so the output adopts them rather than a copy.
    adoptTopology(out, vertexToPoint, primVertexStart, primVertexCount);

    let pointOffset = 0;
    let vertexOffset = 0;
    let primOffset = 0;
    for (const item of items) {
      const geo = item.geo;
      appendBlock(out.attrs.point, geo.attrs.point, pointOffset, geo.pointCount);
      appendBlock(out.attrs.vertex, geo.attrs.vertex, vertexOffset, geo.attrs.vertex.count);
      appendBlock(out.attrs.primitive, geo.attrs.primitive, primOffset, geo.attrs.primitive.count);
      pointOffset += geo.pointCount;
      vertexOffset += geo.attrs.vertex.count;
      primOffset += geo.attrs.primitive.count;
    }

    const tags = new Set<string>();
    for (const item of items) for (const tag of item.tags) tags.add(tag);
    return { out: [makeGeometryItem(out, tags)] };
  },
});

/** Build rot quaternions pointing a chosen local axis along a direction. */
export const orientAlongVector = standardNode<
  OrientAlongVectorParams,
  OrientAlongVectorInputs,
  OrientAlongVectorOutputs
>({
  type: "orientAlongVector",
  category: "point op",
  description:
    "Sets the standard rot point attribute (f32 tuple 4 quaternion, [x, y, z, w]) so the chosen local axis points along `direction`, with `up` fixing the roll. The quaternion is right-handed and matches the spawner path's three.js Matrix4.compose conventions (and quatFromEulerDeg's frame), so with the default '+z' axis, spawned assets face the direction the way the spline-fence example's tangent yaw does. For axes ±x and ±z the local +Y axis turns as close to `up` as the direction allows; for axes ±y (which consume the up-like axis) local +Z takes that role. Points with a zero-length direction keep their existing rot (identity when the attribute is newly created). When direction and up are parallel or antiparallel (cross product squared length <= 1e-12, after normalizing both), the up hint deterministically falls back to [0, 0, 1], then [1, 0, 0].",
  inputs: [{ name: "in", kind: "geometry" }],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    direction: {
      type: "vec3",
      default: [0, 0, 1],
      acceptsField: true,
      description:
        "World-space direction the chosen local axis should point along; need not be unit length. Field-capable (resolved per point on the input, e.g. a tangent attribute; tuple 1 broadcasts). Zero-length directions leave that point's rot unchanged (identity when the rot attribute did not exist before).",
    },
    // Widened from a plain vec3 when `up` became field-capable (its params
    // type followed, from `readonly number[]` to `FieldParam`). The runtime
    // keeps the two apart deliberately — see the execute body for why a
    // plain array must not be routed through a field column.
    up: {
      type: "vec3",
      default: [0, 1, 0],
      acceptsField: true,
      description:
        "Up hint fixing the roll around the direction; need not be unit length. When parallel/antiparallel to the direction (or zero), deterministically falls back to [0, 0, 1], then [1, 0, 0]. Field-capable (resolved per point on the input; tuple 1 broadcasts). A per-point up is what a curve that turns over needs: a CONSTANT up flips the roll a half turn as the direction passes through it, and everything placed along the curve snaps round with it — feed writeCurveFrame's `curveNormal` here instead and the roll varies smoothly. A field `up` keeps this node OFF the device-resident path, because the apply kernel bakes the normalized up in as a constant; the cook reports that by name in its fallbacks rather than silently producing different bytes.",
    },
    axis: {
      type: "enum",
      default: "+z",
      enum: [...ORIENT_AXES],
      description:
        "Which local axis maps onto the direction. Default '+z' — the forward axis assets face in the examples (a spline-fence style tangent yaw). For ±x/±z the local +Y follows the up hint; for ±y the local +Z follows it.",
    },
  },
  // `direction` may resolve on the GPU; it is evaluated on the cloned
  // input's point domain BEFORE the rot attribute is (re)created or
  // written, so the resolver sees the same attribute layout and bytes
  // the CPU evaluation would.
  gpu: "fields",
  // Fusable into device-resident runs; the apply kernel ports the
  // basis construction (up fallbacks, zero-direction keep-prior rot,
  // quatFromBasis trace branches) with the axis and normalized up
  // baked as constants.
  resident: {
    kind: "orientAlongVector",
    // A per-point up has nowhere to live in a kernel that bakes it in as
    // a constant. Named rather than a plain `false` because it is a
    // choice the author made and can unmake — the executor counts it
    // under exactly this string in CookStats.gpu.fallbacks.
    eligible: (params) =>
      !isField(params.up) || "up is a field; per-point roll is not ported to the device",
  },
  async execute({ inputs, params, seed, gpu }) {
    const geo = deriveGeometry(requireGeometry(inputs, "in", "orientAlongVector"));
    const axis = params.axis;
    if (!(ORIENT_AXES as readonly string[]).includes(axis)) {
      throw new Error(
        `orientAlongVector: param "axis" must be one of ${ORIENT_AXES.join(", ")}; got "${axis}"`,
      );
    }
    // The axis as a code, settled here rather than asked inside the
    // per-point loop below — see the note in `src/noise/worley.ts`. It is
    // the validated name's own index, so the loop's answer is unchanged.
    const axisCode = orientAxisCode(axis);
    const dir = requireTuple(
      await resolveOnMaybeGpu(gpu, geo, "point", params.direction, seed, "orientAlongVector", "direction"),
      [1, 3],
      "orientAlongVector",
      "direction",
    );
    // A field up resolves per point; a plain one keeps the original code
    // path untouched, deliberately. resolveField wraps a plain array
    // through constant(), which stores f32, where the arithmetic below is
    // f64 over the raw param — so routing every up through a column
    // would shift `rot` for any up that is not f32-exact, and redden the
    // corpus golden for graphs that never asked for a field at all.
    const upIsField = isField(params.up);
    let upCol: Column | undefined;
    let upx = 0;
    let upy = 0;
    let upz = 0;
    if (upIsField) {
      upCol = requireTuple(
        await resolveOnMaybeGpu(gpu, geo, "point", params.up, seed, "orientAlongVector", "up"),
        [1, 3],
        "orientAlongVector",
        "up",
      );
    } else {
      const up = params.up;
      if (!Array.isArray(up) || up.length !== 3 || !up.every((v) => Number.isFinite(v))) {
        throw new Error(
          'orientAlongVector: param "up" must be an array of 3 finite numbers (e.g. [0, 1, 0])',
        );
      }
      // Normalize the up hint once so the parallel test is scale-invariant.
      const upLenSq = up[0] * up[0] + up[1] * up[1] + up[2] * up[2];
      const upInv = upLenSq > 0 ? 1 / Math.sqrt(upLenSq) : 0;
      upx = up[0] * upInv;
      upy = up[1] * upInv;
      upz = up[2] * upInv;
    }

    const set = geo.attrs.point;
    let rotAttr = set.get("rot");
    if (!rotAttr || rotAttr.type !== "f32" || rotAttr.tupleSize !== 4) {
      if (rotAttr) set.remove("rot");
      rotAttr = set.add("rot", "f32", 4, [0, 0, 0, 1]);
    }
    const rot = rotAttr.writable();
    const q: number[] = [0, 0, 0, 1];
    const n = geo.pointCount;
    for (let i = 0; i < n; i++) {
      const dx = readComp(dir, i, 0);
      const dy = readComp(dir, i, 1);
      const dz = readComp(dir, i, 2);
      const dl = dx * dx + dy * dy + dz * dz;
      if (dl === 0) continue; // zero direction: keep the prior rot
      const dInv = 1 / Math.sqrt(dl);
      if (upCol !== undefined) {
        // Per-point up, normalized here for the scale invariance the
        // constant path gets once outside the loop. A zero-length up
        // normalizes to zero and lands on orientQuat's own parallel
        // fallbacks, which is the documented behaviour for a bad hint.
        const ux = readComp(upCol, i, 0);
        const uy = readComp(upCol, i, 1);
        const uz = readComp(upCol, i, 2);
        const ulSq = ux * ux + uy * uy + uz * uz;
        const uInv = ulSq > 0 ? 1 / Math.sqrt(ulSq) : 0;
        upx = ux * uInv;
        upy = uy * uInv;
        upz = uz * uInv;
      }
      orientQuat(q, dx * dInv, dy * dInv, dz * dInv, upx, upy, upz, axisCode);
      rot[i * 4] = q[0];
      rot[i * 4 + 1] = q[1];
      rot[i * 4 + 2] = q[2];
      rot[i * 4 + 3] = q[3];
    }
    return { out: [makeGeometryItem(geo)] };
  },
});

/**
 * One corner of {@link setBounds}, as three numbers per point.
 *
 * The tupleSize guard is the whole check: this writes into an f32 tuple-3
 * attribute, and a scalar field would broadcast into it silently, giving
 * every point a cube when the author asked for a box.
 */
function boundsCorner(
  geo: Geometry,
  param: "boundsMin" | "boundsMax",
  value: FieldParam,
  seed: number,
): Column {
  const col = resolveOn(geo, "point", value, seed, "setBounds", param);
  if (col.tupleSize !== 3) {
    throw new Error(
      `setBounds: param "${param}" must evaluate to THREE numbers per point (tupleSize 3), got tupleSize ${col.tupleSize} — a bounds corner is a vec3. A scalar would broadcast to a cube rather than fail, which is why this is refused: build the corner with vec(x, y, z), or multiply a vec3 by your scalar.`,
    );
  }
  return col;
}

/**
 * setBounds' `anchor` values. "corners" writes `boundsMin`/`boundsMax` as
 * given; the other three size a box ABOUT each point's P, in its own frame.
 */
const SET_BOUNDS_ANCHORS = ["corners", "center", "baseCenter", "min"] as const;

/**
 * Per anchor CODE (its index in {@link SET_BOUNDS_ANCHORS}), the fraction of
 * the box's size that lies BELOW P on each axis: min = -f * size,
 * max = (1 - f) * size, in the point's own frame; null for "corners". The code
 * is decided ONCE from the canonical anchor name, so no param string
 * reaches the per-point loop or a helper's signature (CLAUDE.md,
 * Conventions; tests/paramStringComparisons.test.ts).
 */
const ANCHOR_BELOW: readonly (readonly [number, number, number] | null)[] = [
  null, // corners
  [0.5, 0.5, 0.5], // center
  [0.5, 0, 0.5], // baseCenter
  [0, 0, 0], // min
];

/**
 * The defaults the way NOT chosen must keep, so a set-but-unread param is
 * refused. The schema below takes its defaults FROM these, so the two
 * cannot drift.
 */
const CORNER_DEFAULTS = { boundsMin: [0, 0, 0], boundsMax: [1, 1, 1] } as const;
const SIZE_DEFAULT = [1, 1, 1] as const;

/** Whether a param is exactly the plain vec3 `d` (a field never is). */
function isPlainVec3(value: unknown, d: readonly number[]): boolean {
  return (
    !isField(value) &&
    Array.isArray(value) &&
    value.length === 3 &&
    value[0] === d[0] &&
    value[1] === d[1] &&
    value[2] === d[2]
  );
}

/** The standard f32 tuple-3 bounds column `name`, (re)created when missing or mistyped. */
function boundsAttr(set: AttributeSet, name: "boundsMin" | "boundsMax"): Attribute {
  let attr = set.get(name);
  if (!attr || attr.type !== "f32" || attr.tupleSize !== 3) {
    if (attr) set.remove(name);
    attr = set.add(name, "f32", 3, [0, 0, 0]);
  }
  return attr;
}

/**
 * setBounds with a P anchor: a `size` box about every point's P, written as
 * the extent in the point's own frame that every box node reads (world =
 * P + rot * (scale * x)). Nothing of the point is read — not P, rot or
 * scale: the box is placed relative to P by the anchor alone, and the
 * point's transform places it in the world, so a rotated point's box turns
 * with it. The corners are exact (f is 0 or 0.5 and the size an f32) except
 * half an odd subnormal size, and `+ 0` after the f32 rounding keeps a -0
 * out of the bytes.
 *
 * `anchorCode` is the anchor, already decoded (an index into
 * SET_BOUNDS_ANCHORS, never 0); its name is looked up for messages only.
 * `size` is a field, or a plain size the caller has already checked and
 * rounded to f32 — the rounding a field column applies, so a plain size and
 * the same size as a constant field write the same bytes.
 */
function boxesAtPoints(
  geo: Geometry,
  anchorCode: number,
  size: FieldParam | readonly [number, number, number],
  seed: number,
): void {
  const below = ANCHOR_BELOW[anchorCode]!;
  const n = geo.pointCount;
  // The size resolves against the INPUT, before either corner is written,
  // on the corners' own terms: a size reading a box name sees the box this
  // cook was handed.
  let sizeCol: Column | undefined;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  if (isField(size)) {
    // A size reading a corner (`attribute("boundsMax", 3)`, box("size"))
    // can be a zero-copy view of a column written below. No snapshot is
    // needed, unlike the corners' path: point i reads ITS OWN size before
    // it writes its own corners, and writes nothing else, so no element is
    // read after it was overwritten.
    sizeCol = requireVec3Column(
      resolveOn(geo, "point", size, seed, "setBounds", "size"),
      "setBounds",
      "size",
      "point",
      "a box size per box axis [x, y, z], each a length >= 0",
    );
  } else {
    const v = size as readonly number[];
    sx = v[0];
    sy = v[1];
    sz = v[2];
  }
  const set = geo.attrs.point;
  const lo = boundsAttr(set, "boundsMin").writable();
  const hi = boundsAttr(set, "boundsMax").writable();
  const [fx, fy, fz] = below;
  for (let i = 0; i < n; i++) {
    if (sizeCol !== undefined) {
      sx = readComp(sizeCol, i, 0);
      sy = readComp(sizeCol, i, 1);
      sz = readComp(sizeCol, i, 2);
      if (sx < 0 || sy < 0 || sz < 0) {
        throw new Error(
          `setBounds: param "size" is [${sx}, ${sy}, ${sz}] at point ${i}, with anchor "${SET_BOUNDS_ANCHORS[anchorCode]}" — a box size is a length >= 0 on every axis (0 is a box of no volume there, which is kept). Bound the field, e.g. max(<size>, 0), or fix what it reads.`,
        );
      }
    }
    const o = i * 3;
    // `+ 0` AFTER the f32 rounding: half a subnormal size rounds to -0.
    lo[o] = Math.fround(0 - fx * sx) + 0;
    lo[o + 1] = Math.fround(0 - fy * sy) + 0;
    lo[o + 2] = Math.fround(0 - fz * sz) + 0;
    hi[o] = Math.fround((1 - fx) * sx) + 0;
    hi[o + 1] = Math.fround((1 - fy) * sy) + 0;
    hi[o + 2] = Math.fround((1 - fz) * sz) + 0;
  }
}

/** Stamp the standard boundsMin/boundsMax point attributes. */
export const setBounds = standardNode<SetBoundsParams, SetBoundsInputs, SetBoundsOutputs>({
  type: "setBounds",
  category: "point op",
  description:
    "Sets the standard per-point bounds attributes: writes boundsMin and boundsMax (f32 tuple 3) on every point, creating the attributes when missing. THE ONE MEANING OF BOUNDS: an axis-aligned extent in the point's OWN frame, placed in the world by the point's transform, world = P + rot * (scale * x) — what spawnInstances and copyToPoints place a mesh by, and how every box node (splitBox, shellSplit, placeBox, offsetBox, transformBox, applyRules, boxContact, boxesToMesh, packBricks) reads a box; [0, 0, 0] is the point itself. TWO WAYS TO SAY THE BOX, chosen by `anchor` once per cook: \"corners\" (the default) writes `boundsMin` and `boundsMax` as given; \"center\", \"baseCenter\" and \"min\" size a `size` box ABOUT the point — centred on P (min = -size / 2, max = size / 2), STANDING on it (centred in x and z, its min y at P: min = [-x / 2, 0, -z / 2], max = [x / 2, y, z / 2], a block on its lot point), or with its min corner at P (min = [0, 0, 0], max = size). Neither way reads P, rot or scale: the anchor says where the box is relative to the point, and the point's transform says where the point is, so a rotated point's box turns with it and a scaled point's box scales with it (a box sized by the point's scale is a field: size attribute(\"scale\", 3) * 4, which then counts the scale twice — set the size in units instead and leave scale 1, the convention for a grammar's root). That is how A GRAMMAR'S FIRST CELL is made from points fresh from a sampler or a scatter, whose zero box sits AT each point: pointScatterInBounds -> setBounds anchor \"baseCenter\", size [8, 12, 6] -> splitBox cuts an 8 x 12 x 6 block standing on every scattered point, and boxesToMesh builds it there. `size` is a vec3, one number (a cube), or a FIELD resolved per point (three components, or one broadcast to all three), each a length >= 0 — a negative one is refused naming the point. The corners an anchor writes are exact (f32 sizes, halved or not, short of half an odd subnormal size; a -0 written +0). The params the chosen way does not read must stay at their defaults: a corner set under an anchor, or a size set under \"corners\", is refused rather than silently ignored.",
  inputs: [{ name: "in", kind: "geometry" }],
  outputs: [{ name: "out", kind: "geometry" }],
  params: {
    boundsMin: {
      type: "vec3",
      default: [...CORNER_DEFAULTS.boundsMin],
      acceptsField: true,
      description:
        "Minimum corner written to every point's boundsMin, in the point's own frame (world = P + rot * (scale * x); [0, 0, 0] is the point). As a FIELD it is PER POINT, which is the reading that makes this node worth more than a constant: an extent derived from a species attribute gives every instance the box it actually occupies rather than one box the whole cloud shares. Must evaluate to THREE numbers per point — a scalar is REFUSED rather than broadcast, because broadcasting would quietly hand every point a cube when a box was asked for. Both corners are resolved against the INPUT geometry before either is written, so a field here reading `boundsMax` — or any box name, box(\"hi\") or box(\"size\") — sees the box this cook was HANDED, never one this node produced: `vec(box(\"x0\"), box(\"y0\") + 1, box(\"z0\"))` raises the floor of the incoming box by 1. Box names are in the same frame, so that rewrite keeps the box where it was. A corner built from position() counts P twice: the corners are already relative to P.",
    },
    boundsMax: {
      type: "vec3",
      default: [...CORNER_DEFAULTS.boundsMax],
      acceptsField: true,
      description:
        "Maximum corner written to every point's boundsMax, in the point's own frame, as boundsMin. As a FIELD it is PER POINT, on the same terms as boundsMin, and refuses a scalar for the same reason. Nothing here checks that max exceeds min: the two are written independently, and a point whose corners cross is a point with an inside-out box, which is what the author asked for and what a downstream reader will see. Independently RESOLVED, too: a field here reading `boundsMin` sees the input's corner rather than the one this cook just wrote, so the two params cannot observe each other in either order. Both corners are standard point attributes, so a field naming one always finds it; a geometry with the column deliberately removed refuses here rather than resolving to a silent zero.",
    },
    anchor: {
      type: "enum",
      enum: [...SET_BOUNDS_ANCHORS],
      default: "corners",
      description:
        'How the box is said. "corners" (the default): `boundsMin` and `boundsMax` are the box, as given; `size` is not read. The other three size a `size` box ABOUT the point, in its own frame (P, rot and scale are not read; the point\'s transform places the box): "center" centres it on P (min = -size / 2, max = size / 2); "baseCenter" centres it in x and z and puts its min y AT P, so the box stands on its point (a building on its lot, a block on a scattered point); "min" puts its min corner at P (min = [0, 0, 0], max = size). Under those three the corners are not read and must stay at their defaults ([0, 0, 0] and [1, 1, 1]); a corner set there is refused rather than ignored. Decided once per cook.',
    },
    size: {
      type: "vec3",
      default: [...SIZE_DEFAULT],
      min: 0,
      acceptsField: true,
      description:
        'The box\'s extent per box axis [x, y, z], in the point\'s own units (a point\'s scale multiplies it in the world), read only when `anchor` is "center", "baseCenter" or "min" — under "corners" it must stay at its default [1, 1, 1], and a size set there is refused rather than ignored. As a FIELD it is resolved PER POINT, three components or one broadcast to all three: vec(4, 3 + randomField("h") * 9, 4) gives every point its own height. Resolved against the INPUT, so a box name here reads the box the point was handed. A plain value is three lengths or ONE, a cube, as a scalar field is. Each component is a length >= 0: 0 gives a box of no volume on that axis, which is kept; a negative one is refused naming the point, and a non-finite one is refused.',
    },
  },
  execute({ inputs, params, seed: nodeSeed }) {
    // ---- the anchor, decided ONCE: canonicalized, then turned into the
    // fractions below P, so no param string reaches a loop.
    const anchorName = canonicalOneOf(SET_BOUNDS_ANCHORS, params.anchor);
    if (anchorName === undefined) {
      throw new Error(
        `setBounds: param "anchor" is ${JSON.stringify(params.anchor)}; valid: ${SET_BOUNDS_ANCHORS.join(", ")} — "corners" writes boundsMin/boundsMax as given; "center", "baseCenter" (centred in x and z, min y at P) and "min" (min corner at P) size a \`size\` box about each point's P, in its own frame.`,
      );
    }
    const anchorCode = SET_BOUNDS_ANCHORS.indexOf(anchorName as (typeof SET_BOUNDS_ANCHORS)[number]);
    if (ANCHOR_BELOW[anchorCode] !== null) {
      // A P anchor: the corners are not read, so a corner set here is
      // refused rather than ignored.
      for (const name of ["boundsMin", "boundsMax"] as const) {
        if (!isPlainVec3(params[name], CORNER_DEFAULTS[name])) {
          throw new Error(
            `setBounds: param "${name}" is set (${isField(params[name]) ? "a field" : JSON.stringify(params[name])}), but "anchor" is "${anchorName}", which sizes each box from "size" about the point's P and never reads the corners. Remove "${name}" (its default is ${JSON.stringify(CORNER_DEFAULTS[name])}) and give the box's extent as "size", or set "anchor" to "corners" to write the two corners as given.`,
          );
        }
      }
      let size: FieldParam | readonly [number, number, number] = params.size;
      if (!isField(size)) {
        const plain = typeof size === "number" ? [size, size, size] : size;
        if (!Array.isArray(plain) || plain.length !== 3) {
          throw new Error(
            `setBounds: param "size" is ${JSON.stringify(size)}; it is three lengths [x, y, z] (e.g. [8, 12, 6]), one length for a cube, or a field resolved per point.`,
          );
        }
        requireFinitePlainParam(size, "setBounds", "size", "A size is a finite length >= 0 per box axis, e.g. [8, 12, 6].");
        for (let a = 0; a < 3; a++) {
          if (plain[a] < 0) {
            throw new Error(
              `setBounds: param "size" ${typeof size === "number" ? "" : `component ${a} (${"xyz"[a]}) `}is ${plain[a]} — a box size is a length >= 0 on every axis (0 is a box of no volume there, which is kept). The anchor, not the sign of the size, says which side of P the box is on: with anchor "${anchorName}" give the length, and use "center" or move P for a box that reaches below it.`,
            );
          }
        }
        // Rounded to f32 here, as a field column is, so a plain size and
        // the same size as constant(...) write the same bytes.
        size = [Math.fround(plain[0]), Math.fround(plain[1]), Math.fround(plain[2])];
      }
      const geo = deriveGeometry(requireGeometry(inputs, "in", "setBounds"));
      boxesAtPoints(geo, anchorCode, size, nodeSeed);
      return { out: [makeGeometryItem(geo)] };
    }
    if (!isPlainVec3(params.size, SIZE_DEFAULT)) {
      throw new Error(
        `setBounds: param "size" is set (${isField(params.size) ? "a field" : JSON.stringify(params.size)}), but "anchor" is "corners", which writes boundsMin/boundsMax as given and never reads it. To size a box about each point's P, set "anchor" to "center", "baseCenter" (min y at P) or "min" (min corner at P); otherwise remove "size" (its default is [1, 1, 1]).`,
      );
    }
    // A corner that is position() plus an offset is the old world-box
    // idiom, and now counts P twice: refused by the shape of the
    // expression, before anything resolves (see boundsFrame.ts).
    refuseBoundsFrameFault("setBounds", params as unknown as Readonly<Record<string, unknown>>);

    const geo = deriveGeometry(requireGeometry(inputs, "in", "setBounds"));
    const set = geo.attrs.point;
    const corners = [
      ["boundsMin", params.boundsMin],
      ["boundsMax", params.boundsMax],
    ] as const;
    // BOTH corners resolve against the INPUT, before either is written.
    // Resolving inside the write loop made the answer depend on which
    // corner the loop reached first: `boundsMax` reading
    // `attribute("boundsMin")` saw the corner this cook had just
    // stamped, while the same expression the other way round -- resolved
    // before anything was written -- correctly saw the input. Nothing in
    // these params' descriptions orders the two writes, so neither may
    // observe the other. Both corners are STANDARD point attributes
    // (`src/data/points.ts`), so a corner reading one always reads a
    // live column: the hazard is unconditional, not a corner case.
    const resolved = corners.map(([name, value]) => {
      if (!isField(value)) return null;
      const col = boundsCorner(geo, name, value, nodeSeed);
      // A resolved column can be a zero-copy VIEW of either corner --
      // `attribute("boundsMin")` hands back that column itself -- and
      // the write phase overwrites both. Snapshot when it aliases one,
      // the same guard setAttribute takes against its own target.
      const aliases = corners.some(([other]) => {
        const a = set.get(other);
        return a !== undefined && a.data.buffer === col.data.buffer;
      });
      return aliases ? col.data.slice() : col.data;
    });
    corners.forEach(([name, value], k) => {
      const attr = boundsAttr(set, name);
      const src = resolved[k];
      // A plain corner still goes through `fill`: same bytes, and it does
      // not pay for a resolved column to write one repeated value.
      if (src === null) {
        attr.fill(value as AttrDefault, 0, set.count);
        return;
      }
      const out = attr.writable();
      for (let i = 0; i < set.count; i++) {
        const o = i * 3;
        out[o] = src[o];
        out[o + 1] = src[o + 1];
        out[o + 2] = src[o + 2];
      }
    });
    return { out: [makeGeometryItem(geo)] };
  },
});
