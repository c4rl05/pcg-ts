/**
 * The terrain demo's graphs and levels, renderer-free.
 *
 * FOUR LEVELS, THREE GRAPHS, ONE FIELD.
 *
 *   far   256 m cubes, 8 m lattice   contour + paint      worker pool (CPU)
 *   mid   128 m cubes, 4 m lattice   contour + paint      worker pool (CPU)
 *   near   64 m cubes, 2 m lattice   contour only         worker pool (CPU)
 *   dress  64 m cubes, reads near    paint + nine rules   main thread, GPU fields
 *
 * `far` and `mid` are the same surface graph — contour, smooth, cut, paint —
 * at two resolutions, with a forest added to `mid`: they are what the visitor
 * sees beyond the near ring, and nothing reads them back.
 * `near` is never drawn. It exists to be read by `dress`, which takes its
 * mesh through a `dataInput`, cuts its own 64 m cube out of it, and does
 * everything that READS a surface: the colour, the site analysis and the
 * nine placement rules.
 *
 * EACH LEVEL IS ITS OWN `World`, and `dress` finds its parent by asking the
 * `near` world rather than through `ctx.parent`. That is a workaround and
 * it is stated as one. A `World` visits its levels in order inside one
 * `update`, and a pooled level awaits its whole dispatched batch — with
 * the budget clock running — before the next level gets a turn, so a
 * locally cooked level under a pooled one is starved for exactly as long
 * as the pooled one has work. Four worlds on one pool stream side by side
 * instead. The price is in `makeDressLevel`'s cell filter, which also asks
 * "has my parent landed": that makes it a function of time as well as of
 * the cell, which `cellFilter` asks levels not to be. What a cell CONTAINS
 * is still a pure function of its coordinate; what moves is WHEN it is
 * wanted, and the two worlds re-rank from slightly different camera
 * positions, so a cube on the leading edge can wait a few metres of travel
 * for its parent. The page's ring logic draws only as far as what landed.
 *
 * WHY THE CONTOUR AND THE READING ARE ON DIFFERENT MACHINES.
 * `meshFromField` resolves its field on the CPU, and has to: a corner's
 * inside/outside is a COMPARE, no tolerance bounds a compare, and two cells
 * that classified one shared corner differently would crack the seam. So
 * the contour goes to the worker pool, which is bit-exact and off the main
 * thread. Everything downstream is a field evaluated on points that already
 * exist — a colour, an occlusion, a clearance — where a last-bit difference
 * moves a shade by nothing visible, and that is precisely the work the GPU
 * path is for. The dress level therefore cooks locally (a worker has no
 * device), and its `setAttribute` nodes lower to WGSL.
 *
 * THE DRESSING ASKS THE DENSITY FIELD, NOT THE MESH. "Is this ledge under an
 * overhang" has no answer in a 64 m cube of triangles — the overhang may be
 * the next cell's — but the field answers anywhere. So every site question
 * is the terrain expression re-instantiated at an offset from the point:
 * straight up for open sky, sideways for a cliff foot, straight down under
 * a ceiling for how far a vine can hang. No halo, no neighbour, no seam.
 */
import {
  Graph,
  createPointCloud,
  dataInput,
  evaluateField,
  fieldFromJson,
  filterByAttribute,
  filterByBounds,
  filterByExpression,
  filterPrimitivesByBounds,
  hashCombine,
  meshFromField,
  mergePoints,
  orientAlongVector,
  parseFieldText,
  pointScatterInWorld,
  selfPrune,
  setAttribute,
  smoothNormals,
  spawnInstances,
  surfaceSample,
  type CellFilter,
  type DataItem,
  type Field,
  type Geometry,
  type LevelDef,
  type NodeHandle,
  type ParamPatch,
} from "pcg-ts";
import { SEA, heightText, terrainField, terrainText, type Detail, type TerrainShape } from "./field.js";

/** Parse a text-grammar expression into a live, AUTHORED field. */
const F = (text: string): Field => fieldFromJson(parseFieldText(text));

// --- configuration ----------------------------------------------------

export interface RingConfig {
  readonly cell: number;
  readonly lattice: number;
  readonly radius: number;
}

export interface TerrainConfig {
  readonly shape: TerrainShape;
  readonly far: RingConfig;
  readonly mid: RingConfig;
  readonly near: RingConfig;
  /** Dress cube edge and the radius its cells generate within. */
  readonly dress: { readonly cell: number; readonly radius: number };
  /** Dressing candidates per square metre of surface. */
  readonly candidates: number;
}

/** Half the diagonal of a cube of edge `c`: how far a centre can be from a corner. */
const halfDiag = (c: number): number => (c * Math.sqrt(3)) / 2;

export function makeConfig(shape: TerrainShape, dressRadius = 256): TerrainConfig {
  // THE DRESS CUBE IS THE NEAR CUBE. It was a 32 m child of a 64 m parent,
  // and the page could not keep up with its own camera: a cube's cook is
  // mostly fixed cost — a device round trip, a clip, a spawn — so eight
  // small cubes cost several times one large one. One for one, the dressed
  // ring follows a flight the old one fell 150 m behind.
  const cell = 64;
  return {
    shape,
    far: { cell: 256, lattice: 8, radius: 1250 },
    mid: { cell: 128, lattice: 4, radius: 520 },
    near: { cell, lattice: 2, radius: dressRadius + 6 },
    dress: { cell, radius: dressRadius },
    candidates: 0.42,
  };
}

/**
 * How far out each drawn ring is guaranteed to be complete: every point
 * within this of the viewpoint lies in a cell the ring wants.
 */
export function coveredRadius(ring: { readonly cell: number; readonly radius: number }): number {
  return ring.radius - halfDiag(ring.cell);
}

// --- the cell filter --------------------------------------------------

/**
 * "Can this cube hold any surface", answered from the field itself.
 *
 * A volume world is mostly not surface: of the cubes inside a radius, the
 * ones far above the ground are air and the ones far below are rock, and
 * each would cost a full contour to emit nothing. The field is a density
 * in metres, so a coarse lattice of samples settles most of them: if every
 * sample has the same sign and is further from zero than `margin`, nothing
 * crosses inside. `margin` is NOT derived from a Lipschitz bound — the
 * terraces make the field steep sideways — it is sized from the worst jump
 * the height function can make between two samples (one terrace plus the
 * slope over a sample spacing), and the acceptance test for it is the
 * running demo: a hole in the land is what a too-eager filter looks like.
 *
 * Pure in the cell, as `cellFilter` requires, and memoized because the
 * runtime asks again on every update.
 */
export function makeSurfaceFilter(
  field: Field<1>,
  cell: number,
  opts: { readonly samples: number; readonly margin: number; readonly yLayers: number },
  parent?: { readonly accept: (coord: readonly number[]) => boolean; readonly ratio: number },
): { readonly filter: CellFilter; readonly accept: (coord: readonly number[]) => boolean } {
  const memo = new Map<string, boolean>();
  const s = opts.samples;
  const cloud = createPointCloud(s * s * s);
  const P = cloud.attrs.point.require("P");
  const accept = (coord: readonly number[]): boolean => {
    const cx = coord[0] as number;
    const cy = coord[1] as number;
    const cz = coord[2] as number;
    if (cy < 0 || cy >= opts.yLayers) return false;
    const key = `${cx},${cy},${cz}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let ok = true;
    if (parent !== undefined) {
      const r = parent.ratio;
      ok = parent.accept([Math.floor(cx / r), Math.floor(cy / r), Math.floor(cz / r)]);
    }
    if (ok) {
      let at = 0;
      const step = cell / (s - 1);
      for (let i = 0; i < s; i++) {
        for (let j = 0; j < s; j++) {
          for (let k = 0; k < s; k++) {
            P.setTuple(at++, [cx * cell + i * step, cy * cell + j * step, cz * cell + k * step]);
          }
        }
      }
      // A fresh context each call: `evaluateField` caches per context.
      const v = evaluateField(field, { geo: cloud, domain: "point", seed: 0 }).data;
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < at; i++) {
        const d = v[i] as number;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
      }
      ok = lo < opts.margin && hi > -opts.margin;
    }
    if (memo.size > 60000) memo.clear();
    memo.set(key, ok);
    return ok;
  };
  return { filter: (c) => accept(c.coord), accept };
}

// --- the paint --------------------------------------------------------

/**
 * Colour as a field of position and normal: strata, grass, sand, moss, wet
 * rock and the occlusion that makes a cave mouth read as a hole. Where the
 * sky is closed off the occlusion is held back: the light is already gone
 * there, and darkening the rock as well leaves nothing to see inside.
 *
 * `full` spends three terrain evaluations per vertex (two occlusion probes
 * along the normal and one sky probe) and is what the dress level cooks on
 * the GPU. `flat` spends none, for the two pooled rings: at their distance
 * occlusion is a guess from the normal.
 */
export function paintText(shape: TerrainShape, quality: "full" | "flat"): string {
  const sd = (k: number): number => ((shape.seed * 6151 + k * 86969) >>> 0) % 16777216;
  const full = quality === "full";
  return `let({
    pp: position(),
    nn: attribute("normal", 3),
    px: component(pp, 0),
    py: component(pp, 1),
    pz: component(pp, 2),
    up: component(nn, 1),
    alt: py - ${SEA},
    ${
      full
        ? `a1: ${terrainText(shape, "pp + nn * 3", "a1")},
    a2: ${terrainText(shape, "pp + nn * 9", "a2")},
    sk: ${terrainText(shape, "pp + [0, 13, 0]", "sk")},
    ao: clamp(-0.21 * a1 - 0.07 * a2, 0, 1),
    open: 1 - smoothstep(-5, -1, sk),`
        : `ao: 0.5 + 0.5 * up,
    open: 1,`
    }
    bed: py + 5 * simplexNoise({ frequency: 0.03, seed: ${sd(1)}, position: pp }),
    s1: 0.5 + 0.5 * sin(bed * 0.85),
    s2: 0.5 + 0.5 * sin(bed * 0.2618 + 1.3),
    rock: lerp(lerp([0.78, 0.66, 0.50], [0.50, 0.33, 0.21], s1 * 0.8), [0.52, 0.52, 0.55], s2 * 0.55),
    wetn: 0.5 + 0.5 * simplexNoise({ frequency: 0.011, seed: ${sd(2)}, position: vec(px, 0, pz) }),
    grove: ${groveText(shape, "px", "pz")},
    moss: (1 - ao) * smoothstep(0.1, 0.6, up) * 0.75,
    c0: lerp(rock, [0.16, 0.26, 0.08], moss),
    sand: smoothstep(0.55, 0.85, up) * (1 - smoothstep(1.2, 4.2, alt)),
    c1: lerp(c0, [0.86, 0.76, 0.52], sand),
    turf: smoothstep(0.7, 0.88, up) * smoothstep(1.6, 4.6, alt) * open,
    gc: lerp(lerp([0.46, 0.50, 0.13], [0.22, 0.42, 0.10], wetn), [0.07, 0.19, 0.06], smoothstep(0.0, 0.35, grove) * 0.92),
    c2: lerp(c1, gc, turf),
    wet: lerp(0.42, 1, smoothstep(-3, 1, alt)),
    deep: lerp([0.25, 0.5, 0.5], [1, 1, 1], smoothstep(-9, -0.5, alt))
  }, c2 * deep * wet * lerp(0.62 + 0.5 * ao, 0.3 + 0.7 * ao, open))`;
}

/** Where forest grows, as a 2D noise both the paint and the tree rule read. */
function groveText(shape: TerrainShape, x: string, z: string): string {
  const seed = ((shape.seed * 4447 + 99991) >>> 0) % 16777216;
  return `fbm(simplexNoise, { octaves: 2, frequency: 0.0055, seed: ${seed}, position: vec(${x}, 0, ${z}) })`;
}

// --- far / mid: contour and paint, on the pool -------------------------

/** One patched level and the graph behind it. */
export interface BuiltLevel {
  readonly level: LevelDef;
  readonly graph: Graph;
}

/**
 * Contour one lattice cube BEYOND the cell on every face, smooth, then cut
 * back. The normal a vertex gets from `smoothNormals` is the average of the
 * faces round it, and at a cell's edge half of those faces are the
 * neighbour's: without the margin every cell border is a shading seam.
 * With it the border vertices see the same faces from both sides — the
 * lattice is world-anchored, so the neighbour contours the same triangles
 * — and the cut is an ownership rule (first vertex, half-open), so the
 * union tiles exactly.
 */
function haloPatches(
  node: string,
  min: readonly number[],
  max: readonly number[],
  halo: number,
): ParamPatch[] {
  return [
    { node, param: "boundsMin", value: [(min[0] as number) - halo, (min[1] as number) - halo, (min[2] as number) - halo] },
    { node, param: "boundsMax", value: [(max[0] as number) + halo, (max[1] as number) + halo, (max[2] as number) + halo] },
  ];
}
function boxPatches(node: string, min: readonly number[], max: readonly number[]): ParamPatch[] {
  return [
    { node, param: "boundsMin", value: [min[0], min[1], min[2]] },
    { node, param: "boundsMax", value: [max[0], max[1], max[2]] },
  ];
}

/** Crease angle for the rock: ledges keep their lip, facets do not show. */
const CREASE = 80;

/** The outer rings' instance output. */
export const FOREST_OUTPUT = "forest";

/**
 * `far` and `mid`: contour, smooth, cut to the cell, paint — and, for
 * `mid`, the forest.
 *
 * THE FOREST IS THE TREE RULE WITHOUT A MESH. The dress level asks the
 * surface where a tree may stand; a pooled ring cannot afford to, and at
 * 300 m does not need to. So candidates come from a world-anchored lattice,
 * stand on the height function itself, and pass the same three tests the
 * near rule applies — above the spray, inside a grove, on ground that is
 * flat four metres each way — with the grove noise the paint and the near
 * rule both read. The height function knows nothing of the overhangs and
 * caves the drawn surface has, so a fourth test asks the density itself: rock
 * under the root and air over it. The trees are cones: the same forest, said in fewer
 * triangles, and it is why the land does not go bare at the ring.
 */
export function makeSurfaceLevel(
  name: string,
  shape: TerrainShape,
  ring: RingConfig,
  filter: CellFilter,
  detail: Detail,
): BuiltLevel {
  const forest = detail === "mid";
  const graph = new Graph();
  const mesh = graph.add(
    meshFromField,
    {
      field: F(terrainText(shape, "position()", "", detail)),
      isoValue: 0,
      cellSize: ring.lattice,
      inside: "above",
    },
    "contour",
  );
  const smooth = graph.add(smoothNormals, { angle: CREASE }, "smooth");
  const clip = graph.add(
    filterPrimitivesByBounds,
    { vertex: "first", boundary: "halfOpen", unreferencedPoints: "drop" },
    "this-cube",
  );
  const paint = graph.add(
    setAttribute,
    { name: "color", tupleSize: 3, value: F(paintText(shape, "flat")) },
    "paint",
  );
  graph.connect(mesh, "out", smooth, "in");
  graph.connect(smooth, "out", clip, "in");
  graph.connect(clip, "out", paint, "in");
  graph.output(paint, "out", "land");

  if (forest) {
    const X = "component(position(), 0)";
    const Z = "component(position(), 2)";
    const scatter = graph.add(
      pointScatterInWorld,
      { density: 0.021, cellSize: 14, latticeMode: "xz", height: 0, seed: (shape.seed * 2654435761) >>> 0 },
      "lattice",
    );
    const ground = graph.add(
      setAttribute,
      { name: "ground", value: F(heightText(shape, X, Z, "g0")) },
      "ground-height",
    );
    const stand = graph.add(
      setAttribute,
      { name: "P", tupleSize: 3, value: F(`vec(${X}, attribute("ground"), ${Z})`) },
      "stand-on-it",
    );
    const mine = graph.add(filterByBounds, { boundary: "halfOpen" }, "this-cube-of-forest");
    const rule = graph.add(
      filterByExpression,
      {
        predicate: F(`let({
          g: attribute("ground"),
          e: ${heightText(shape, `${X} + 4`, Z, "g1")},
          w: ${heightText(shape, `${X} - 4`, Z, "g2")},
          n: ${heightText(shape, X, `${Z} + 4`, "g3")},
          s: ${heightText(shape, X, `${Z} - 4`, "g4")},
          rough: max(max(abs(e - g), abs(w - g)), max(abs(n - g), abs(s - g))),
          under: ${terrainText(shape, "position() - [0, 1.5, 0]", "u1", "mid")},
          over: ${terrainText(shape, "position() + [0, 3, 0]", "u2", "mid")}
        }, (under > 0) * (over < 0) * (g > ${SEA + 5}) * (g < ${SEA + 150}) * (rough < 2.2) * (${groveText(shape, X, Z)} + 0.5 * randomField("treeGate") > 0.42))`),
      },
      "tree-rule",
    );
    const size = graph.add(
      setAttribute,
      {
        name: "scale",
        tupleSize: 3,
        value: F(`let({ sz: 0.75 + 0.85 * randomField("size") }, vec(sz, sz * (0.85 + 0.45 * randomField("tall")), sz))`),
      },
      "size",
    );
    const tint = graph.add(
      setAttribute,
      { name: "tint", tupleSize: 3, value: F(`lerp([0.75, 1.0, 0.7], [1.2, 1.12, 0.7], randomField("hue"))`) },
      "tint",
    );
    const spawn = graph.add(spawnInstances, { assetId: "treeFar", colorAttr: "tint" }, "spawn");
    graph.connect(scatter, "out", ground, "in");
    graph.connect(ground, "out", stand, "in");
    graph.connect(stand, "out", mine, "in");
    graph.connect(mine, "out", rule, "in");
    graph.connect(rule, "out", size, "in");
    graph.connect(size, "out", tint, "in");
    graph.connect(tint, "out", spawn, "in");
    graph.output(spawn, "instances", FOREST_OUTPUT);
  }
  return {
    graph,
    level: {
      name,
      cellMode: "xyz",
      cellSize: ring.cell,
      generationRadius: ring.radius,
      cellFilter: filter,
      // The host turns each cell into its own buffers the moment it lands.
      keepOutputs: false,
      graph,
      bindPatches(ctx) {
        if (ctx.cellMode !== "xyz") throw new Error(`${name}: expected an xyz cell`);
        return [
          ...haloPatches("contour", ctx.min, ctx.max, ring.lattice),
          ...boxPatches("this-cube", ctx.min, ctx.max),
          ...(forest
            ? [...boxPatches("lattice", ctx.min, ctx.max), ...boxPatches("this-cube-of-forest", ctx.min, ctx.max)]
            : []),
        ];
      },
    },
  };
}

/** `near`: the smoothed contour the dress level reads, one cube wider than its cell. */
export function makeNearLevel(shape: TerrainShape, ring: RingConfig, filter: CellFilter): BuiltLevel {
  const graph = new Graph();
  const mesh = graph.add(
    meshFromField,
    { field: F(terrainText(shape)), isoValue: 0, cellSize: ring.lattice, inside: "above" },
    "contour",
  );
  const smooth = graph.add(smoothNormals, { angle: CREASE }, "smooth");
  graph.connect(mesh, "out", smooth, "in");
  graph.output(smooth, "out", "rock");
  return {
    graph,
    level: {
      name: "near",
      cellMode: "xyz",
      cellSize: ring.cell,
      generationRadius: ring.radius,
      cellFilter: filter,
      graph,
      bindPatches(ctx) {
        if (ctx.cellMode !== "xyz") throw new Error("near: expected an xyz cell");
        return haloPatches("contour", ctx.min, ctx.max, ring.lattice);
      },
    },
  };
}

/** The dress graph's instance output: one batch per asset id. */
export const DRESS_OUTPUT = "dressing";

/**
 * What a candidate can become. The number is the value the rules write
 * into `kind`, and so the index every later `choose` and `lookup` reads;
 * 0 is "nothing grows here".
 */
export const KINDS = ["crystal", "vine", "fern", "boulder", "broadleaf", "pine", "bush", "reed", "grass"] as const;
type Kind = (typeof KINDS)[number];
const K = (name: Kind): number => KINDS.indexOf(name) + 1;
/** Kinds up to here are OBJECTS and keep their distance; the rest are ground cover. */
const LAST_OBJECT = K("bush");

/**
 * Surface area of `geo`'s triangles, bucketed by the child cube that owns
 * each one under the SAME rule the graph's clip uses (first vertex,
 * half-open), so a cube's candidate count is proportional to exactly the
 * surface it is about to sample. Memoized per parent geometry, so a recook
 * of the cube does not measure it again.
 */
const areaMemo = new WeakMap<Geometry, Map<string, number>>();
function childAreas(geo: Geometry, cell: number): Map<string, number> {
  const hit = areaMemo.get(geo);
  if (hit !== undefined) return hit;
  const out = new Map<string, number>();
  const P = geo.attrs.point.require("P").data as ArrayLike<number>;
  const start = geo.primVertexStart;
  const v2p = geo.vertexToPoint;
  for (let t = 0; t < geo.primitiveCount; t++) {
    const s = start[t] as number;
    const a = (v2p[s] as number) * 3;
    const b = (v2p[s + 1] as number) * 3;
    const c = (v2p[s + 2] as number) * 3;
    const ax = P[a] as number;
    const ay = P[a + 1] as number;
    const az = P[a + 2] as number;
    const ux = (P[b] as number) - ax;
    const uy = (P[b + 1] as number) - ay;
    const uz = (P[b + 2] as number) - az;
    const vx = (P[c] as number) - ax;
    const vy = (P[c + 1] as number) - ay;
    const vz = (P[c + 2] as number) - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const key = `${Math.floor(ax / cell)},${Math.floor(ay / cell)},${Math.floor(az / cell)}`;
    out.set(key, (out.get(key) ?? 0) + 0.5 * Math.hypot(nx, ny, nz));
  }
  areaMemo.set(geo, out);
  return out;
}

/** The `near` world's mesh for one of its cubes, or undefined until it has cooked. */
export type RockLookup = (nearCoord: readonly [number, number, number]) => readonly DataItem[] | undefined;

export function makeDressLevel(cfg: TerrainConfig, filter: CellFilter, rockOf: RockLookup): BuiltLevel {
  const { shape } = cfg;
  const graph = new Graph();
  const T = (pos: string, tag: string): string => terrainText(shape, pos, tag);
  const A = (name: string): string => `attribute("${name}")`;
  const alt = `(component(position(), 1) - ${SEA})`;
  const up = `component(attribute("normal", 3), 1)`;
  const rnd = (key: string): string => `randomField("${key}")`;
  const sdp = (k: number): number => ((shape.seed * 6151 + k * 86969) >>> 0) % 16777216;
  type Link = NodeHandle<unknown, string, string>;

  // -- the surface: the near contour, cut to this cube, then painted ----
  const parent = graph.add(dataInput, {}, "near-rock");
  const clip = graph.add(
    filterPrimitivesByBounds,
    { vertex: "first", boundary: "halfOpen", unreferencedPoints: "drop" },
    "this-cube",
  );
  const paint = graph.add(
    setAttribute,
    { name: "color", tupleSize: 3, value: F(paintText(shape, "full")) },
    "paint",
  );
  graph.connect(parent, "out", clip, "in");
  graph.connect(clip, "out", paint, "in");
  graph.output(paint, "out", "land");

  // -- candidates ---------------------------------------------------------
  const sample = graph.add(surfaceSample, { count: 0 }, "candidates");
  graph.connect(clip, "out", sample, "in");

  /**
   * ONE CHAIN OF `setAttribute` NODES, and the order is the design. Every
   * node here is a field over the same candidate cloud, so the executor
   * fuses the whole chain into a single device-resident run: the columns
   * stay on the GPU from the first probe to the last decision and are read
   * back once. A rule that left the chain — a filter, a prune — would cut
   * the run in two, so everything that DECIDES is expressed as a value
   * first and everything that REMOVES points comes after.
   */
  let tail: Link = sample;
  const write = (id: string, name: string, text: string, tupleSize = 1): void => {
    const node = graph.add(setAttribute, { name, tupleSize, value: F(text) }, id);
    graph.connect(tail, "out", node, "in");
    tail = node;
  };

  // -- what the field says about each candidate -----------------------------
  // Open sky: air at 5, 14 and 34 m straight up.
  write(
    "open-sky",
    "sky",
    `let({
      k1: ${T("position() + [0, 5, 0]", "k1")},
      k2: ${T("position() + [0, 14, 0]", "k2")},
      k3: ${T("position() + [0, 34, 0]", "k3")}
    }, (1 - smoothstep(-3, -0.5, k1)) * (1 - smoothstep(-4, -0.5, k2)) * (1 - smoothstep(-5, -0.5, k3)))`,
  );
  // Cliff foot: rock within 7 m sideways, 5 m up.
  write(
    "cliff-foot",
    "foot",
    `let({
      w1: ${T("position() + [7, 5, 0]", "w1")},
      w2: ${T("position() + [-7, 5, 0]", "w2")},
      w3: ${T("position() + [0, 5, 7]", "w3")},
      w4: ${T("position() + [0, 5, -7]", "w4")}
    }, smoothstep(-1.5, 1.5, max(max(w1, w2), max(w3, w4))))`,
  );
  // Clearance under a ceiling: how many metres a vine may hang.
  write(
    "ceiling-clearance",
    "hang",
    `let({
      h1: ${T("position() - [0, 2.5, 0]", "h1")},
      h2: ${T("position() - [0, 6, 0]", "h2")},
      h3: ${T("position() - [0, 11, 0]", "h3")},
      o1: step(h1, -0.8),
      o2: o1 * step(h2, -0.8),
      o3: o2 * step(h3, -0.8)
    }, 2.2 * o1 + 3.5 * o2 + 5 * o3)`,
  );
  // Occlusion: the same two probes the paint uses.
  write(
    "occlusion",
    "ao",
    `let({
      nn: attribute("normal", 3),
      a1: ${T("position() + nn * 3", "a1")},
      a2: ${T("position() + nn * 9", "a2")}
    }, clamp(-0.21 * a1 - 0.07 * a2, 0, 1))`,
  );
  write(
    "moisture",
    "wet",
    `0.5 + 0.5 * simplexNoise({ frequency: 0.011, seed: ${sdp(2)}, position: vec(component(position(), 0), 0, component(position(), 2)) })`,
  );
  write("grove", "grove", groveText(shape, "component(position(), 0)", "component(position(), 2)"));
  // PACKED, and for a reason the device sets: one kernel may bind seven
  // attribute columns, and a rule that read six scalars plus the normal,
  // the position and the point's identity would be over it and drop out
  // of the run. Two tuples carry the same six numbers in two columns.
  write("site", "site", `vec(${A("sky")}, ${A("foot")}, ${A("ao")}, ${A("hang")})`, 4);
  write("soil", "soil", `vec(${A("wet")}, ${A("grove")})`, 2);

  const S = {
    sky: `component(attribute("site", 4), 0)`,
    foot: `component(attribute("site", 4), 1)`,
    ao: `component(attribute("site", 4), 2)`,
    hang: `component(attribute("site", 4), 3)`,
    wet: `component(attribute("soil", 2), 0)`,
    grove: `component(attribute("soil", 2), 1)`,
  };
  // -- nine rules, in priority order: the first to claim a site keeps it ----
  let first = true;
  const rule = (kind: Kind, id: string, predicate: string): void => {
    const text = first
      ? `(${predicate}) * ${K(kind)}`
      : `select((${A("kind")} < 0.5) * (${predicate}), ${K(kind)}, ${A("kind")})`;
    first = false;
    write(id, "kind", text);
  };
  const treeSite =
    `(${up} > 0.86) * (${S.sky} > 0.6) * (${S.foot} < 0.35) * (${alt} > 4.5) * (${alt} < 150) * ` +
    `(${S.grove} + 0.5 * ${rnd("treeGate")} > 0.42)`;
  // Floors the sky never reaches.
  rule(
    "crystal",
    "crystals-in-the-dark",
    `(${S.sky} < 0.03) * (${up} > 0.25) * (${S.ao} < 0.2) * (${alt} > 3) * (${rnd("gemGate")} < 0.45)`,
  );
  // Ceilings with air below.
  rule("vine", "vines-under-ceilings", `(${up} < -0.5) * (${S.hang} > 1) * (${alt} > 1) * (${rnd("vineGate")} < 0.3)`);
  // Damp cliff faces that are not buried in a crevice.
  rule(
    "fern",
    "ferns-on-walls",
    `(abs(${up}) < 0.45) * (${S.ao} > 0.4) * (${alt} > 3) * (${S.wet} > 0.38) * (${rnd("fernGate")} < 0.16)`,
  );
  // Walkable ground with a wall standing over it.
  rule(
    "boulder",
    "scree-at-cliff-feet",
    `(${up} > 0.76) * (${S.foot} > 0.6) * (${S.sky} > 0.3) * (${alt} > -4) * (${rnd("rockGate")} < 0.12)`,
  );
  // Flat, open, above the spray, inside a grove — broadleaf low and damp, pine elsewhere.
  rule("broadleaf", "broadleaf-in-damp-lowland", `${treeSite} * (${alt} < 40) * (${S.wet} > 0.52)`);
  rule("pine", "pine-on-open-flats", treeSite);
  rule(
    "bush",
    "bushes-on-gentle-ground",
    `(${up} > 0.68) * (${S.sky} > 0.3) * (${alt} > 3) * (${S.wet} > 0.4) * (${rnd("bushGate")} < 0.1)`,
  );
  // The first two metres above the water.
  rule(
    "reed",
    "reeds-at-the-waterline",
    `(${alt} > -0.5) * (${alt} < 2.2) * (${up} > 0.85) * (${S.sky} > 0.5) * (${rnd("reedGate")} < 0.5 * ${S.wet})`,
  );
  // Every open flat that is left, thinner in the groves and where it is dry.
  rule(
    "grass",
    "grass-on-open-flats",
    `(${up} > 0.8) * (${S.sky} > 0.5) * (${alt} > 2.8) * (${S.foot} < 0.7) * ` +
      `(${rnd("grassGate")} < 0.35 + 0.5 * ${S.wet} - 0.4 * smoothstep(0.1, 0.5, ${S.grove}))`,
  );

  // -- per kind: size, colour, spacing, and which way is up for it ----------
  /** `choose(kind, …)` over the nine kinds, with `none` at index 0. */
  const byKind = (none: string, cases: Record<Kind, string>): string =>
    `choose(${A("kind")}, ${none}, ${KINDS.map((k) => cases[k]).join(", ")})`;
  const uniform = (lo: number, span: number, key: string): string =>
    `let({ sz: ${lo} + ${span} * ${rnd(key)} }, vec(sz, sz, sz))`;
  write(
    "size",
    "scale",
    byKind("[1, 1, 1]", {
      crystal: `let({ szc: 0.5 + 1.3 * ${rnd("size")} }, vec(szc, szc * (0.8 + 0.7 * ${rnd("tall")}), szc))`,
      // A vine is as long as the air under its ceiling allows.
      vine: `vec(0.7 + 0.6 * ${rnd("size")}, ${S.hang} * (0.35 + 0.6 * ${rnd("tall")}), 0.7 + 0.6 * ${rnd("size")})`,
      fern: uniform(0.7, 1.0, "size"),
      boulder: `let({ szb: 0.45 + 1.25 * ${rnd("size")} * ${rnd("size")} }, vec(szb * (0.8 + 0.5 * ${rnd("rx")}), szb * (0.6 + 0.4 * ${rnd("tall")}), szb * (0.8 + 0.5 * ${rnd("rz")})))`,
      broadleaf: `let({ szl: 0.8 + 0.7 * ${rnd("size")} }, vec(szl, szl * (0.85 + 0.3 * ${rnd("tall")}), szl))`,
      pine: `let({ szp: 0.7 + 0.85 * ${rnd("size")} }, vec(szp, szp * (0.85 + 0.45 * ${rnd("tall")}), szp))`,
      bush: `let({ szu: 0.6 + 0.9 * ${rnd("size")} }, vec(szu, szu * 0.8, szu))`,
      reed: `let({ szr: 0.7 + 0.7 * ${rnd("size")} }, vec(szr, szr * (0.8 + 0.6 * ${rnd("tall")}), szr))`,
      grass: `let({ szg: 0.7 + 0.9 * ${rnd("size")} }, vec(szg, szg * (0.7 + 0.6 * ${S.wet}), szg))`,
    }),
    3,
  );
  // A boulder takes the colour of the bed it fell from: the paint's own strata.
  const rockTint = `let({
    bed: component(position(), 1) + 5 * simplexNoise({ frequency: 0.03, seed: ${sdp(1)}, position: position() }),
    s1: 0.5 + 0.5 * sin(bed * 0.85)
  }, lerp([0.74, 0.63, 0.48], [0.48, 0.32, 0.21], s1 * 0.8) * (0.7 + 0.3 * ${rnd("hue")}))`;
  write(
    "tint",
    "tint",
    byKind("[1, 1, 1]", {
      crystal: "[1, 1, 1]",
      vine: `lerp([0.45, 0.7, 0.3], [0.9, 0.95, 0.4], ${rnd("hue")})`,
      fern: `lerp([0.5, 0.75, 0.3], [0.95, 0.95, 0.45], ${rnd("hue")})`,
      boulder: rockTint,
      broadleaf: `lerp([0.75, 0.95, 0.5], [1.1, 1.0, 0.45], ${rnd("hue")})`,
      pine: `lerp([0.75, 1.0, 0.7], [1.25, 1.15, 0.7], ${rnd("hue")}) * (0.85 + 0.3 * ${S.wet})`,
      bush: `lerp([0.6, 0.8, 0.4], [1.0, 1.0, 0.55], ${rnd("hue")})`,
      reed: "[1, 1, 1]",
      grass: `lerp([0.95, 0.9, 0.45], [0.5, 0.8, 0.35], ${S.wet}) * (0.8 + 0.4 * ${rnd("hue")})`,
    }),
    3,
  );
  // Room each object needs; the bigger it drew, the more it takes.
  write(
    "spacing",
    "room",
    `lookup(${A("kind")}, [0, 3, 2.4, 2.8, 2.2, 5.2, 4.2, 2.6, 0, 0]) + ` +
      `lookup(${A("kind")}, [0, 3, 0, 0, 2.4, 2.4, 2.2, 0, 0, 0]) * ${rnd("size")}`,
  );
  // What each kind's +Y follows: the sky, or the surface it grows from.
  const sky3 = "[0, 1, 0]";
  const normal3 = `attribute("normal", 3)`;
  write(
    "stand",
    "stand",
    byKind(sky3, {
      crystal: normal3,
      vine: sky3,
      fern: normal3,
      boulder: normal3,
      broadleaf: sky3,
      pine: sky3,
      bush: `${normal3} + [0, 1.5, 0]`,
      reed: sky3,
      grass: normal3,
    }),
    3,
  );
  // The turn about that axis: random, except a fern, whose fronds face up.
  write(
    "turn",
    "turn",
    `let({ ang: ${rnd("yaw")} * 6.28318 }, select(${A("kind")} == ${K("fern")}, [0, 1, 0], vec(cos(ang), 0.02, sin(ang))))`,
    3,
  );
  const decided = tail;

  // -- after the run: remove, space out, name, orient, spawn -----------------
  const objects = graph.add(filterByAttribute, { attribute: "kind", comparison: "ge", value: 1 }, "anything-here");
  const solid = graph.add(filterByAttribute, { attribute: "kind", comparison: "le", value: LAST_OBJECT }, "objects");
  const cover = graph.add(filterByAttribute, { attribute: "kind", comparison: "gt", value: LAST_OBJECT }, "ground-cover");
  // ONE prune across every object kind, each with its own radius, so a
  // boulder keeps clear of a trunk as surely as two trunks keep clear of
  // each other. Ground cover is left out: grass may grow under a tree.
  const apart = graph.add(
    selfPrune,
    { minDistance: F(A("room")), priority: F(`${A("room")} + ${rnd("rank")}`) },
    "keep-apart",
  );
  const all = graph.add(mergePoints, {}, "objects-and-cover");
  const species = graph.add(
    setAttribute,
    { name: "asset", type: "string", values: [KINDS[0], ...KINDS], value: F(A("kind")) },
    "asset-by-kind",
  );
  const orient = graph.add(
    orientAlongVector,
    { direction: F(`attribute("stand", 3)`), up: F(`attribute("turn", 3)`), axis: "+y" },
    "stand-and-turn",
  );
  const spawn = graph.add(spawnInstances, { assetId: KINDS[0], assetAttr: "asset", colorAttr: "tint" }, "spawn");
  graph.connect(decided, "out", objects, "in");
  graph.connect(objects, "out", solid, "in");
  graph.connect(objects, "out", cover, "in");
  graph.connect(solid, "out", apart, "in");
  graph.connect(apart, "out", all, "in");
  graph.connect(cover, "out", all, "in");
  graph.connect(all, "out", species, "in");
  graph.connect(species, "out", orient, "in");
  graph.connect(orient, "out", spawn, "in");
  graph.output(spawn, "instances", DRESS_OUTPUT);

  const cell = cfg.dress.cell;
  const ratio = cfg.near.cell / cell;
  const parentOf = (c: readonly number[]): [number, number, number] => [
    Math.floor((c[0] as number) / ratio),
    Math.floor((c[1] as number) / ratio),
    Math.floor((c[2] as number) / ratio),
  ];
  return {
    graph,
    level: {
      name: "dress",
      cellMode: "xyz",
      cellSize: cell,
      generationRadius: cfg.dress.radius,
      // See the file header: the second clause is the workaround.
      cellFilter: (c) => filter(c) && rockOf(parentOf(c.coord)) !== undefined,
      keepOutputs: false,
      graph,
      bind(g, ctx) {
        if (ctx.cellMode !== "xyz") throw new Error("dress: expected an xyz cell");
        const items = rockOf(parentOf(ctx.coord));
        // The filter saw it land, but another world may have evicted it since.
        if (items === undefined) throw new Error(`dress: the near cube for ${ctx.coord.join(",")} was evicted before this one cooked`);
        let area = 0;
        const key = `${ctx.coord[0]},${ctx.coord[1]},${ctx.coord[2]}`;
        for (const item of items) {
          if (item.kind === "geometry") area += childAreas(item.geo, cell).get(key) ?? 0;
        }
        g.setParam(parent, "items", items);
        g.setParam(clip, "boundsMin", [ctx.min[0], ctx.min[1], ctx.min[2]]);
        g.setParam(clip, "boundsMax", [ctx.max[0], ctx.max[1], ctx.max[2]]);
        g.setParam(sample, "count", Math.round(area * cfg.candidates));
        // Per-cell, so two cubes never draw the same candidates; every
        // other draw is keyed by the candidate's own identity.
        g.setParam(sample, "seed", hashCombine(ctx.seed, 1));
      },
    },
  };
}

// --- everything, wired -------------------------------------------------

export interface TerrainLevels {
  readonly config: TerrainConfig;
  readonly field: Field<1>;
  /**
   * Built one at a time, on request: parsing the dress graph's fields is
   * most of a second, and a page that builds all four before its first
   * frame spends that second showing nothing.
   */
  readonly make: {
    far(): BuiltLevel;
    mid(): BuiltLevel;
    near(): BuiltLevel;
    dress(): BuiltLevel;
  };
  /** Whether a cube of each level can hold surface; the host's ring logic reads these. */
  readonly accepts: {
    readonly far: (coord: readonly number[]) => boolean;
    readonly mid: (coord: readonly number[]) => boolean;
    readonly dress: (coord: readonly number[]) => boolean;
  };
}

export function makeTerrainLevels(config: TerrainConfig, rockOf: RockLookup): TerrainLevels {
  const { shape } = config;
  const field = terrainField(shape);
  const farF = makeSurfaceFilter(field, config.far.cell, { samples: 5, margin: 85, yLayers: 1 });
  const midF = makeSurfaceFilter(field, config.mid.cell, { samples: 7, margin: 60, yLayers: 2 });
  const nearF = makeSurfaceFilter(field, config.near.cell, { samples: 5, margin: 46, yLayers: 4 });
  return {
    config,
    field,
    make: {
      far: () => makeSurfaceLevel("far", shape, config.far, farF.filter, "far"),
      mid: () => makeSurfaceLevel("mid", shape, config.mid, midF.filter, "mid"),
      near: () => makeNearLevel(shape, config.near, nearF.filter),
      // One dress cube per near cube, so one filter serves both.
      dress: () => makeDressLevel(config, nearF.filter, rockOf),
    },
    accepts: { far: farF.accept, mid: midF.accept, dress: nearF.accept },
  };
}
