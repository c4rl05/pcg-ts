/**
 * The city's levels: renderer-free, so they also cook headless.
 *
 * THREE LEVELS, EACH READING THE ONE ABOVE.
 *
 * - `districts` (1280 m cells) settles what cannot be decided locally:
 *   how central each superblock is, what kind of district it belongs to,
 *   how wide each major road is and where the river runs. A road's width
 *   is drawn from its LINE index, never from the cell asking, so the two
 *   superblocks that share a road read the same number.
 * - `blocks` (320 m cells, one superblock each) reads its superblock's
 *   row of that plan and builds everything visible from the air: the
 *   streets cut by a recursive split, the blocks between them, the lots,
 *   the massing of every building, its windows and its roof.
 * - `street` (160 m cells) reads the masses and the blocks its parent
 *   settled and adds what only matters from the pavement: sills, lintels,
 *   cornices, shopfront joinery, lamps, street trees, parked cars.
 *
 * A CELL IS A POINT WITH A BOX all the way down. The superblock is one
 * point at the cell's centre; every block, lot, storey and window is a
 * box in that one point's frame, cut from the box above it, so two
 * neighbours always share one stored plane and nothing can overlap that
 * a split did not make.
 */
import {
  Graph,
  applyRulesNode,
  boxesToMesh,
  dataInput,
  filterByAttribute,
  filterByBounds,
  filterByExpression,
  mergePoints,
  mergePrimitives,
  offsetBox,
  pivotBox,
  placeBox,
  pointGrid,
  pointLine,
  pointsToPath,
  repeatPoints,
  sweepProfile,
  setAttribute,
  setBounds,
  shellSplit,
  spawnInstances,
  splitBox,
  xzCell,
  type DataItem,
  type LevelDef,
  type NodeHandle,
} from "pcg-ts";
import { parkRules } from "./park.js";
import { clearOfRiver, riverGround } from "./river.js";
import { trafficRules } from "./traffic.js";
import { CELL, DISTRICT, F, KERB, KIND, PAVE, RIVER_EVERY, RIVER_STEP, byKind, chain, downtown, kindIs, noiseSeed, riverRow } from "./plan.js";

/** How far the superblock level builds, in metres, unless the page says otherwise. */
export const DEFAULT_REACH = 1200;

/** A level and the graph the panel shows for it. */
export interface BuiltLevel {
  readonly level: LevelDef;
  readonly graph: Graph;
}

// ---------------------------------------------------------------------------
// districts
// ---------------------------------------------------------------------------

/**
 * Half-width of the carriageway on major-road line `i`, as field text.
 * Line 0 is always a boulevard, so the origin sits on a crossing of two.
 */
function roadHalf(line: string, salt: string): string {
  return `select(${line} == 0, 15, lookup(floor(randomFrom(${line}, "${salt}") * 4), [8, 8, 11, 15]))`;
}

/**
 * Field text: how central the ground at `p` (field text for a position) is,
 * 0..1. A slow noise, lifted round downtown so the page opens there.
 */
function centrality(p: string, seed: number): string {
  const [x, z] = downtown(seed);
  return (
    `clamp(max(1.15 - length(${p} - vec(${x}, 0, ${z})) / 1100, 0.25 + (fbm(valueNoise, {seed: ${noiseSeed(11, seed)}, frequency: ${1 / 2600},` +
    ` octaves: 2, normalized: true, position: ${p}}) - 0.5) * 2.2), 0, 1)`
  );
}

/**
 * A major road is only as wide as its line was drawn where the city is
 * dense. Out among houses and sheds it is two lanes a side. The test is
 * made at the MIDDLE OF THE EDGE the two superblocks share, so both read
 * the same centrality and agree on the width.
 */
function calm(half: string, dx: number, dz: number, seed: number): string {
  return `select(${centrality(`(position() + vec(${dx}, 0, ${dz}))`, seed)} < 0.36, 8, ${half})`;
}

/**
 * The coarse level: one point per superblock, carrying its plan. `seed` is
 * the one its World is given; the noises here are written with it, so a
 * new seed is a new level.
 */
export function makeDistrictLevel(seed: number, reach = DEFAULT_REACH): BuiltLevel {
  const g = new Graph();
  const grid = g.add(
    pointGrid,
    { countX: 4, countY: 1, countZ: 4, spacing: [CELL, 1, CELL] },
    "superblocks",
  );
  const core = g.add(setAttribute, { name: "core", value: F(centrality(`position()`, seed)) }, "centrality");
  // The district kind. Core and mid-rise follow centrality; the outskirts
  // are worley cells of industry among housing; parks are single
  // superblocks drawn out of any of them.
  const kind = g.add(
    setAttribute,
    {
      name: "kind",
      type: "i32",
      value: F(
        `let({c: attribute("core"), w: worleyNoise({seed: ${noiseSeed(5, seed)}, frequency: ${1 / 1000}, output: "cell"}),` +
          ` park: (randomField("park") < 0.09) * (length(position()) > 420)` +
          ` * (mod(floor(component(position(), 2) / ${CELL}), ${RIVER_EVERY}) != ${riverRow(seed)})},` +
          ` select(park, ${KIND.park}, select(c > 0.6, ${KIND.core}, select(c > 0.36, ${KIND.midrise},` +
          ` select(w < 0.3, ${KIND.industrial}, ${KIND.residential})))))`,
      ),
    },
    "districtKind",
  );
  // The four major roads round the superblock, as carriageway half-widths
  // [west, east, south, north]. ONE node writes all four, because a draw
  // folds in the seed of the node that makes it: the east road of one
  // superblock and the west road of the next are the same line, and have
  // to be the same draw.
  const ix = `floor(component(position(), 0) / ${CELL})`;
  const iz = `floor(component(position(), 2) / ${CELL})`;
  const roads = g.add(
    setAttribute,
    {
      name: "roads",
      tupleSize: 4,
      value: F(
        `vec(${calm(roadHalf(ix, "x"), -CELL / 2, 0, seed)}, ${calm(roadHalf(`(${ix} + 1)`, "x"), CELL / 2, 0, seed)},` +
          ` ${calm(roadHalf(iz, "z"), 0, -CELL / 2, seed)}, ${calm(roadHalf(`(${iz} + 1)`, "z"), 0, CELL / 2, seed)})`,
      ),
    },
    "majorRoads",
  );
  const river = g.add(
    setAttribute,
    { name: "river", type: "i32", value: F(`mod(${iz}, ${RIVER_EVERY}) == ${riverRow(seed)}`) },
    "riverRow",
  );
  g.connect(grid, "out", core, "in");
  g.connect(core, "out", kind, "in");
  g.connect(kind, "out", roads, "in");
  g.connect(roads, "out", river, "in");
  g.output(river, "out", "plan");

  // The river's centreline across this district, one point every
  // RIVER_STEP metres, meandering by a noise of x alone so that it is one
  // curve however many districts it crosses.
  const line = g.add(pointLine, { mode: "endpoints", count: 2, includeEnd: true }, "riverLine");
  const meander = g.add(
    setAttribute,
    {
      name: "P",
      tupleSize: 3,
      value: F(
        `position() + vec(0, 0, 62 * perlinNoise({seed: ${noiseSeed(23, seed)}, frequency: ${1 / 520},` +
          ` position: vec(component(position(), 0), component(position(), 2) * 0.37 + 0.5, 0.5)}))`,
      ),
    },
    "meander",
  );
  const hasRiver = g.add(filterByExpression, { predicate: 1 }, "riverHere");
  g.connect(line, "out", meander, "in");
  g.connect(meander, "out", hasRiver, "in");
  g.output(hasRiver, "out", "river");

  const level: LevelDef = {
    name: "districts",
    cellSize: DISTRICT,
    // Far enough out that every superblock in reach has its plan.
    generationRadius: reach + DISTRICT,
    graph: g,
    bind(graph, ctx) {
      const { min, max } = xzCell(ctx);
      // Cell-invariant: the plan is a function of world position only.
      graph.setSeed(ctx.worldSeed);
      graph.setParam(grid, "origin", [min[0] + CELL / 2, 0, min[1] + CELL / 2]);
      // The river row inside this district, if it has one.
      const row0 = Math.round(min[1] / CELL);
      let wet: number | undefined;
      for (let r = row0; r < row0 + 4; r++) {
        if ((((r % RIVER_EVERY) + RIVER_EVERY) % RIVER_EVERY) === riverRow(seed)) wet = r;
      }
      const z = ((wet ?? row0) + 0.5) * CELL;
      const x0 = min[0] - 5 * RIVER_STEP;
      const x1 = max[0] + 5 * RIVER_STEP;
      graph.setParam(line, "count", Math.round((x1 - x0) / RIVER_STEP) + 1);
      graph.setParam(line, "start", [x0, 0, z]);
      graph.setParam(line, "end", [x1, 0, z]);
      graph.setParam(hasRiver, "predicate", wet === undefined ? 0 : 1);
    },
  };
  return { level, graph: g };
}

// ---------------------------------------------------------------------------
// blocks
// ---------------------------------------------------------------------------

/**
 * The street rule: a block longer than its district allows is cut across
 * its longer side into block | street | block, and the halves are blocks
 * again. The first cuts are streets, the deeper ones lanes.
 */
function streetRules(): ReturnType<typeof applyRulesNode> {
  const inner = new Graph(0);
  const keepGoing = `max(box("sx"), box("sz")) > attribute("blockMax")`;
  const classify = inner.add(
    setAttribute,
    { name: "piece", type: "string", values: ["block", "parcel"], value: F(`select(${keepGoing}, 0, 1)`) },
    "bigEnough",
  );
  const cut = inner.add(
    splitBox,
    {
      axis: "longest",
      longestOf: "xz",
      labels: ["block", "street", "block"],
      sizes: F(
        `let({p: remap(randomField("cut"), 0, 1, 0.4, 0.6)},` +
          ` vec(p, lookup(attribute("ruleDepth"), [14, 11, 8]), 1 - p))`,
      ),
      units: ["relative", "absolute", "relative"],
      where: F(`attributeIs("piece", "block")`),
    },
    "cutStreet",
  );
  inner.connect(classify, "out", cut, "in");
  return applyRulesNode(
    inner,
    [{ name: "block", node: classify, pin: "in" }],
    [{ name: "block", node: cut, pin: "out" }],
    [],
  );
}

/**
 * The setback rule: a tower tier tall enough gives up its lower part as
 * a finished mass and steps the rest in, and the rest is a tier again.
 * How many times is the building's own `steps`.
 */
function tierRules(): ReturnType<typeof applyRulesNode> {
  const inner = new Graph(0);
  const crowned = `(attribute("steps") == 5)`;
  const keepGoing =
    `(attribute("ruleDepth") < attribute("steps")) * select(${crowned},` +
    ` (box("sy") > 9) * (min(box("sx"), box("sz")) > 7), (box("sy") > 24) * (min(box("sx"), box("sz")) > 16))`;
  const classify = inner.add(
    setAttribute,
    { name: "piece", type: "string", values: ["tier", "top"], value: F(`select(${keepGoing}, 0, 1)`) },
    "tallEnough",
  );
  const cut = inner.add(
    splitBox,
    {
      axis: "y",
      labels: ["mass", "tier"],
      // A crown keeps most of the shaft at its first cut, then halves what is left.
      sizes: F(
        `let({p: select(${crowned}, select(attribute("ruleDepth") == 0, 0.8, 0.55), remap(randomField("step"), 0, 1, 0.45, 0.7))}, vec(p, 1 - p))`,
      ),
      units: ["relative", "relative"],
      snap: [0, 3.6, 0],
      where: F(`attributeIs("piece", "tier")`),
    },
    "cutTier",
  );
  const stepIn = inner.add(
    offsetBox,
    {
      margin: F(
        `let({s: select(${crowned}, -0.16 * min(box("sx"), box("sz")), -remap(randomField("in"), 0, 1, 1.5, 4))}, vec(s, 0, s))`,
      ),
      fit: "scale",
      where: F(`attributeIs("piece", "tier")`),
    },
    "stepIn",
  );
  inner.connect(classify, "out", cut, "in");
  inner.connect(cut, "out", stepIn, "in");
  return applyRulesNode(
    inner,
    [{ name: "tier", node: classify, pin: "in" }],
    [{ name: "tier", node: stepIn, pin: "out" }],
    [],
  );
}

/** Wall colours, six per kind, as three parallel lookup tables. */
const WALL_R = [
  0.62, 0.3, 0.5, 0.72, 0.22, 0.44, /* core: glass-and-stone greys */
  0.6, 0.72, 0.52, 0.76, 0.44, 0.66, /* midrise: brick, sandstone, cream */
  0.8, 0.74, 0.68, 0.84, 0.62, 0.78, /* residential: render and brick */
  0.5, 0.42, 0.58, 0.46, 0.54, 0.38, /* industrial: sheet metal */
];
const WALL_G = [
  0.6, 0.34, 0.42, 0.72, 0.24, 0.5,
  0.34, 0.62, 0.3, 0.7, 0.28, 0.52,
  0.74, 0.66, 0.48, 0.8, 0.4, 0.74,
  0.52, 0.46, 0.56, 0.42, 0.5, 0.42,
];
const WALL_B = [
  0.56, 0.4, 0.36, 0.74, 0.28, 0.52,
  0.26, 0.48, 0.24, 0.58, 0.24, 0.38,
  0.64, 0.54, 0.38, 0.72, 0.32, 0.66,
  0.54, 0.5, 0.52, 0.38, 0.44, 0.46,
];

/**
 * The superblock level.
 *
 * `far` builds the same superblock and declares only its ground and its
 * bare massing. Every node is still there under the same id, so the same
 * cell cooks the same lots to the same heights; a cook only runs what a
 * declared output needs, which is what makes the long view cheap.
 */
export function makeBlockLevel(seed: number, reach = DEFAULT_REACH, far = false): BuiltLevel {
  const g = new Graph();
  const then = chain(g);

  // --- the superblock's plan, from the district above ---------------------
  const plan = g.add(dataInput, {}, "districtPlan");
  const mine = then(plan, filterByBounds, {}, "thisSuperblock");
  // The river's centreline where it passes this superblock: empty for
  // every row but the river's.
  const riverIn = g.add(dataInput, {}, "districtRiver");
  const riverLine = then(riverIn, filterByBounds, {}, "riverHere");
  if (!far) g.output(riverLine, "out", "riverLine");
  // The island between the four carriageways, as a box in the frame of
  // the one point this whole cell is cut from.
  const h = CELL / 2;
  const island = then(
    mine,
    setBounds,
    {
      boundsMin: F(`vec(${-h} + component(attribute("roads", 4), 0), 0, ${-h} + component(attribute("roads", 4), 2))`),
      boundsMax: F(`vec(${h} - component(attribute("roads", 4), 1), 1, ${h} - component(attribute("roads", 4), 3))`),
    },
    "island",
  );
  const blockMax = then(
    island,
    setAttribute,
    { name: "blockMax", value: F(`${byKind([112, 96, 84, 150, 9999])} * remap(randomField("grain"), 0, 1, 0.9, 1.12)`) },
    "blockGrain",
  );
  const axiom = then(blockMax, setAttribute, { name: "piece", type: "string", stringValue: "block" }, "axiom");

  // --- streets -----------------------------------------------------------
  const streets = then(axiom, streetRules(), { maxDepth: 12 }, "streets");
  const street = then(streets, filterByAttribute, { attribute: "piece", comparison: "eq", stringValue: "street" }, "streetCells");
  const parcel = then(streets, filterByAttribute, { attribute: "piece", comparison: "eq", stringValue: "parcel" }, "blockCells");
  const blockId = then(parcel, setAttribute, { name: "blockId", type: "i32", value: F(`index()`) }, "blockId");
  // What the street level reads: each block and street about its own centre.
  const blockCentres = then(blockId, pivotBox, { pivot: [0.5, 0, 0.5] }, "blockCentres");
  const streetCentres = then(street, pivotBox, { pivot: [0.5, 0, 0.5] }, "streetCentres");
  if (!far) g.output(blockCentres, "out", "blocks");
  if (!far) g.output(streetCentres, "out", "streets");

  // --- ground ------------------------------------------------------------
  // Carriageway: the whole superblock, one slab. Pavement: each block,
  // raised a kerb's height. They never share a plane.
  const drySite = then(mine, filterByExpression, { predicate: F(`attribute("river") == 0`) }, "drySuperblock");
  const dryBlocks = then(blockId, filterByExpression, { predicate: F(`attribute("river") == 0`) }, "dryBlocks");
  const cellBox = then(
    drySite,
    setBounds,
    { boundsMin: [-h, -1, -h], boundsMax: [h, 0, h] },
    "superblockSlab",
  );
  const asphalt = then(cellBox, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.115, 0.12, 0.13)`) }, "asphalt");
  const asphaltMesh = then(asphalt, boxesToMesh, { faces: ["ceiling"], normals: true }, "carriageway");
  const slab = then(
    dryBlocks,
    setBounds,
    {
      boundsMin: F(`vec(box("x0"), 0, box("z0"))`),
      boundsMax: F(`vec(box("x1"), ${KERB}, box("z1"))`),
    },
    "pavementSlab",
  );
  const paving = then(
    slab,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(`select(${kindIs(KIND.park)}, vec(0.36, 0.4, 0.27), vec(0.44, 0.43, 0.41) * remap(randomField("pave"), 0, 1, 0.92, 1.05))`),
    },
    "paving",
  );
  const pavingMesh = then(paving, boxesToMesh, { faces: ["ceiling", "south", "north", "west", "east"], normals: true }, "pavements");
  // The kerb: a stone section swept round each block's outline.
  const corners = then(dryBlocks, repeatPoints, { count: 4, indexAttr: "corner" }, "blockCorners");
  const cornerAt = then(
    corners,
    setAttribute,
    {
      name: "P",
      tupleSize: 3,
      value: F(
        `position() + vec(select((attribute("corner") == 0) + (attribute("corner") == 3), box("x0"), box("x1")), 0,` +
          ` select(attribute("corner") < 2, box("z0"), box("z1")))`,
      ),
    },
    "cornerPositions",
  );
  const stone = then(cornerAt, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.6, 0.6, 0.58)`) }, "kerbStone");
  const outline = then(stone, pointsToPath, { closed: true, groupAttr: "blockId", orderAttr: "corner", shortGroups: "skip" }, "blockOutlines");
  const kerbs = then(
    outline,
    sweepProfile,
    { profile: "rect", width: 0.36, height: KERB + 0.03, anchor: "bottom", caps: false },
    "kerbs",
  );
  const ground = g.add(mergePrimitives, {}, "ground");
  g.connect(asphaltMesh, "out", ground, "in");
  g.connect(pavingMesh, "out", ground, "in");
  // Behind the pavement, a block of flats or houses is garden.
  const gardens = then(
    dryBlocks,
    filterByExpression,
    { predicate: F(`${kindIs(KIND.midrise, KIND.residential)} * (min(box("sx"), box("sz")) > ${2 * PAVE + 4})`) },
    "gardenBlocks",
  );
  const gardenZone = then(gardens, offsetBox, { margin: [-PAVE, 0, -PAVE], fit: "scale" }, "gardenZone");
  const gardenSlab = then(
    gardenZone,
    setBounds,
    { boundsMin: F(`vec(box("x0"), 0, box("z0"))`), boundsMax: F(`vec(box("x1"), ${KERB + 0.05}, box("z1"))`) },
    "gardenSlab",
  );
  const turf = then(
    gardenSlab,
    setAttribute,
    { name: "color", tupleSize: 3, value: F(`vec(0.24, 0.36, 0.17) * remap(randomField("turf"), 0, 1, 0.85, 1.1)`) },
    "turf",
  );
  const gardenMesh = then(turf, boxesToMesh, { faces: ["ceiling", "south", "north", "west", "east"], normals: true }, "gardens");
  g.connect(gardenMesh, "out", ground, "in");
  g.connect(kerbs, "out", ground, "in");
  // Where the river runs, the ground is cut by it instead.
  g.connect(riverGround(g, mine, riverLine, blockId), "ground", ground, "in");
  g.output(ground, "out", "ground");

  // --- lots --------------------------------------------------------------
  const zone = then(blockId, offsetBox, { margin: [-PAVE, 0, -PAVE], fit: "scale", where: F(`1 - ${kindIs(KIND.park)}`) }, "insidePavement");
  // Two rows back to back where the block is deep enough for them.
  const rows = then(
    zone,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`select(box("sx") >= box("sz"), 2, 0)`),
      labels: ["row", "row"],
      sizes: [1, 1],
      units: ["relative", "relative"],
      indexAttr: "rowSide",
      where: F(`${kindIs(KIND.core, KIND.midrise, KIND.residential)} * (min(box("sx"), box("sz")) >= 38)`),
    },
    "rows",
  );
  // The axis a lot's DEPTH runs along: the row's shorter one.
  const depthAxis = then(
    rows,
    setAttribute,
    { name: "dAx", type: "i32", value: F(`select(box("sx") >= box("sz"), 2, 0)`) },
    "depthAxis",
  );
  const lots = then(
    depthAxis,
    splitBox,
    {
      axis: "longest",
      longestOf: "xz",
      labels: ["lot"],
      sizes: F(
        `vec(remap(randomField("lotWidth"), 0, 1, ${byKind([30, 13, 12, 46, 1])}, ${byKind([46, 24, 16, 80, 2])}))`,
      ),
      units: ["repeat"],
      indexAttr: "lotIndex",
      countAttr: "lotCount",
      where: F(`1 - ${kindIs(KIND.park)}`),
    },
    "lots",
  );
  const buildable = then(lots, filterByExpression, { predicate: F(`1 - ${kindIs(KIND.park)}`) }, "buildableLots");
  // A lot the river or its quay would touch is left open.
  const lotCentres = then(buildable, pivotBox, { pivot: [0.5, 0, 0.5] }, "lotCentres");
  const built = clearOfRiver(g, lotCentres, riverLine, `0.5 * length(vec(box("sx"), 0, box("sz"))) + 5`, "lot");

  // --- footprints ----------------------------------------------------------
  // Mid-rise keeps to the street and leaves a courtyard; a house stands
  // back from it with a garden behind; a shed leaves a yard all round;
  // a tower's podium takes the whole lot.
  const depthExtent = `select(attribute("dAx") == 0, box("sx"), box("sz"))`;
  const alongExtent = `select(attribute("dAx") == 0, box("sz"), box("sx"))`;
  const footprint = then(
    built,
    placeBox,
    {
      units: ["relative"],
      size: F(
        `let({fd: min(1, select(attribute("rowSide") < 0, 1000, ${byKind([1000, 16, 10.5, 1000, 1000])}` +
          ` + randomField("depth") * ${byKind([0, 4, 2, 0, 0])}) / ${depthExtent}),` +
          ` fa: select(${kindIs(KIND.residential)}, max(0.4, 1 - 4 / ${alongExtent}), 1)},` +
          ` vec(select(attribute("dAx") == 0, fd, fa), 1, select(attribute("dAx") == 2, fd, fa)))`,
      ),
      anchor: F(`let({a: select(attribute("rowSide") == 1, 1, 0)}, vec(select(attribute("dAx") == 0, a, 0.5), 0.5, select(attribute("dAx") == 2, a, 0.5)))`),
      offset: F(
        `let({s: select(${kindIs(KIND.residential)} * (attribute("rowSide") >= 0), 4, 0) * select(attribute("rowSide") == 1, -1, 1)},` +
          ` vec(select(attribute("dAx") == 0, s, 0), 0, select(attribute("dAx") == 2, s, 0)))`,
      ),
      fit: "clamp",
      where: F(kindIs(KIND.midrise, KIND.residential)),
    },
    "footprint",
  );
  const yard = then(
    footprint,
    offsetBox,
    { margin: F(`let({m: -remap(randomField("yard"), 0, 1, 4, 8)}, vec(m, 0, m))`), fit: "scale", where: F(kindIs(KIND.industrial)) },
    "yard",
  );

  // --- heights -----------------------------------------------------------
  // Storeys, then metres. A tower's count follows how central it stands.
  // A district keeps a few landmarks, and every tower one of four habits:
  // stepped, slab, crowned, or twin.
  const habit = then(
    yard,
    setAttribute,
    { name: "habit", type: "i32", value: F(`floor(randomField("habit") * 3.99)`) },
    "towerHabit",
  );
  const landmark = then(
    habit,
    setAttribute,
    { name: "landmark", type: "i32", value: F(`${kindIs(KIND.core)} * (randomField("landmark") < 0.08)`) },
    "landmarks",
  );
  const storeys = then(
    landmark,
    setAttribute,
    {
      name: "storeys",
      type: "i32",
      value: F(
        `let({r: randomField("storeys"), c: attribute("core")},` +
          ` choose(attribute("kind"),` +
          ` (9 + (c - 0.55) * 2.2 * (r * r * 38 + 18)) * select(attribute("landmark"), 2.1, 1),` +
          ` 4 + floor(r * 3.99) + floor(max(0, c - 0.36) * 24),` +
          ` 2 + (r > 0.7),` +
          ` 1, 1))`,
      ),
    },
    "storeys",
  );
  const storeyHeight = then(
    storeys,
    setAttribute,
    { name: "storeyH", value: F(`${byKind([3.6, 3.2, 3, 9, 3])} + select(${kindIs(KIND.industrial)}, randomField("shed") * 5, 0)`) },
    "storeyHeight",
  );
  // Ground storeys are taller where there are shops under the flats.
  const groundHeight = then(
    storeyHeight,
    setAttribute,
    { name: "groundH", value: F(byKind([7.2, 4.4, 0, 0, 0])) },
    "groundHeight",
  );
  const raise = then(
    groundHeight,
    setBounds,
    {
      boundsMin: F(`vec(box("x0"), 0, box("z0"))`),
      boundsMax: F(`vec(box("x1"), attribute("groundH") + attribute("storeys") * attribute("storeyH"), box("z1"))`),
    },
    "raise",
  );
  const wallColor = then(
    raise,
    setAttribute,
    {
      name: "wall",
      tupleSize: 3,
      value: F(
        `let({i: attribute("kind") * 6 + floor(randomField("palette") * 5.99), t: remap(randomField("tone"), 0, 1, 0.9, 1.08)},` +
          ` vec(lookup(i, [${WALL_R.join(", ")}]), lookup(i, [${WALL_G.join(", ")}]), lookup(i, [${WALL_B.join(", ")}])) * t)`,
      ),
    },
    "wallColour",
  );

  // A tower is glazed one of two ways: a curtain wall, or windows punched
  // in masonry. Decided once, on the lot, so every tier agrees.
  const skin = then(
    wallColor,
    setAttribute,
    { name: "skin", type: "i32", value: F(`${kindIs(KIND.core)} * (randomField("skin") < 0.42)`) },
    "towerSkin",
  );

  // --- massing -----------------------------------------------------------
  // A tower is a podium and a shaft that steps back as it rises; every
  // other kind is the one mass it was raised as.
  const podium = then(
    skin,
    splitBox,
    {
      axis: "y",
      labels: ["mass", "tier"],
      sizes: F(`vec(attribute("groundH") + attribute("storeyH") * (1 + floor(randomField("podium") * 3)), 1)`),
      units: ["absolute", "relative"],
      fit: "clip",
      where: F(kindIs(KIND.core)),
    },
    "podium",
  );
  const shaft = then(
    podium,
    offsetBox,
    {
      // A slab keeps its length and gives up a fifth of its depth again.
      margin: F(
        `let({s: -remap(randomField("shaft"), 0, 1, 2.5, 7), slab: attribute("habit") == 1},` +
          ` vec(s - slab * (box("sx") < box("sz")) * box("sx") * 0.2, 0, s - slab * (box("sx") >= box("sz")) * box("sz") * 0.2))`,
      ),
      fit: "scale",
      where: F(`attributeIs("piece", "tier")`),
    },
    "shaftSetback",
  );
  // A twin is cut in two along its length, and one wing stops short.
  const twin = then(
    shaft,
    splitBox,
    {
      axis: "longest",
      longestOf: "xz",
      labels: ["tier", "tier"],
      sizes: F(`let({p: remap(randomField("twin"), 0, 1, 0.4, 0.6)}, vec(p, 1 - p))`),
      units: ["relative", "relative"],
      indexAttr: "wing",
      where: F(`attributeIs("piece", "tier") * (attribute("habit") == 3) * (max(box("sx"), box("sz")) > 26)`),
    },
    "twinWings",
  );
  const wingCut = then(
    twin,
    offsetBox,
    {
      marginMax: F(`vec(0, -floor(box("sy") * remap(randomField("wing"), 0, 1, 0.2, 0.45) / 3.6) * 3.6, 0)`),
      fit: "scale",
      where: F(`attributeIs("piece", "tier") * (attribute("habit") == 3) * (attribute("wing") == 1)`),
    },
    "shortWing",
  );
  const steps = then(
    wingCut,
    setAttribute,
    {
      name: "steps",
      type: "i32",
      // Stepped towers step two or three times; a crown telescopes five; a landmark always crowns.
      value: F(
        `select((attribute("habit") == 2) + attribute("landmark") > 0, 5,` +
          ` select(attribute("habit") == 0, 2 + floor(randomField("steps") * 1.99), floor(randomField("steps") * 1.3)))`,
      ),
    },
    "stepCount",
  );
  const tiers = then(steps, tierRules(), { maxDepth: 8 }, "setbacks");
  // A setback can leave a tier too thin to be a building; that tier is not built.
  const sound = then(
    tiers,
    filterByExpression,
    { predicate: F(`(min(box("sx"), box("sz")) > 3.5) * (box("sy") > 2.5)`) },
    "soundMasses",
  );
  // A mass with nothing standing on it carries the roof's furniture.
  const masses = then(
    sound,
    setAttribute,
    { name: "top", type: "i32", value: F(`1 - attributeIs("piece", "mass")`) },
    "masses",
  );
  const massCentres = then(masses, pivotBox, { pivot: [0.5, 0, 0.5] }, "massCentres");
  if (!far) g.output(massCentres, "out", "masses");

  const tinted = then(masses, setAttribute, { name: "color", tupleSize: 3, value: F(`attribute("wall", 3)`) }, "wallTint");
  const massMesh = then(
    tinted,
    boxesToMesh,
    { faces: ["south", "north", "west", "east", "ceiling"], normals: true, faceAttr: "boxSide" },
    "massing",
  );
  // A roof is not the colour of its walls.
  const roofTint = then(
    massMesh,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(`select(attribute("boxSide") == 5, vec(0.2, 0.2, 0.21) + attribute("color", 3) * 0.18, attribute("color", 3))`),
    },
    "roofTint",
  );
  const gables = gableRoofs(g, masses);
  const facade = facadeWindows(g, masses);
  const park = parkRules(g, blockId);
  const buildings = g.add(mergePrimitives, {}, "buildings");
  g.connect(roofTint, "out", buildings, "in");
  g.connect(roofFurniture(g, masses), "out", buildings, "in");
  g.connect(gables, "out", buildings, "in");
  g.connect(frontage(g, facade.cells), "out", buildings, "in");
  // The long view: walls and roofs, nothing a kilometre hides. A far wall
  // has no panes, so its `uv` says how much of it they would have covered,
  // [of a bay, of a storey], from the rules the near panes are cut by.
  const glazing = then(
    roofTint,
    setAttribute,
    {
      name: "uv",
      tupleSize: 2,
      value: F(
        `let({on: (attribute("boxSide") != 5) * ${wallShows(`select(attribute("boxSide") > 2, 0, 2)`, `(attribute("boxSide") == 1) + (attribute("boxSide") == 3) > 0`)}},` +
          ` vec(${PANE_WIDE}, ${PANE_TALL}) * on)`,
      ),
    },
    "farGlazing",
  );
  const blindGables = then(gables, setAttribute, { name: "uv", tupleSize: 2, value: F(`vec(0, 0)`) }, "blindGables");
  const silhouette = g.add(mergePrimitives, {}, "silhouette");
  g.connect(glazing, "out", silhouette, "in");
  g.connect(blindGables, "out", silhouette, "in");
  g.output(far ? silhouette : buildings, "out", "buildings");
  g.output(park.each, "lawns", "lawns");
  g.output(park.each, "trees", "parkTrees");
  if (far) {
    const farLevel: LevelDef = {
      name: "blocks",
      cellSize: CELL,
      generationRadius: reach,
      graph: g,
      bind(graph, ctx) {
        const { min, max } = xzCell(ctx);
        graph.setSeed(ctx.seed);
        graph.setParam(plan, "items", parentItems(ctx.parent?.outputs["plan"]));
        graph.setParam(mine, "boundsMin", [min[0], -1, min[1]]);
        graph.setParam(mine, "boundsMax", [max[0], 1, max[1]]);
        graph.setParam(riverIn, "items", parentItems(ctx.parent?.outputs["river"]));
        graph.setParam(riverLine, "boundsMin", [min[0] - 48, -1, min[1]]);
        graph.setParam(riverLine, "boundsMax", [max[0] + 48, 1, max[1]]);
      },
    };
    return { level: farLevel, graph: g };
  }

  // --- traffic -------------------------------------------------------------
  const traffic = trafficRules(g, mine, street, seed);
  g.output(traffic.cars, "instances", "traffic");
  g.output(traffic.lamps, "instances", "trafficLamps");
  g.output(traffic.paint, "instances", "junctionPaint");

  // --- road markings -------------------------------------------------------
  const marks = roadMarkings(g, mine, street, riverLine);
  g.output(marks, "instances", "markings");

  // --- windows -----------------------------------------------------------
  g.output(facade.windows, "instances", "windows");
  g.output(facade.panes, "out", "panes");

  const level: LevelDef = {
    name: "blocks",
    cellSize: CELL,
    generationRadius: reach,
    graph: g,
    bind(graph, ctx) {
      const { min, max } = xzCell(ctx);
      graph.setSeed(ctx.seed);
      graph.setParam(plan, "items", parentItems(ctx.parent?.outputs["plan"]));
      graph.setParam(mine, "boundsMin", [min[0], -1, min[1]]);
      graph.setParam(mine, "boundsMax", [max[0], 1, max[1]]);
      graph.setParam(riverIn, "items", parentItems(ctx.parent?.outputs["river"]));
      graph.setParam(riverLine, "boundsMin", [min[0] - 48, -1, min[1]]);
      graph.setParam(riverLine, "boundsMax", [max[0] + 48, 1, max[1]]);
    },
  };
  return { level, graph: g };
}

/** Shop and canopy colours. */
const SHOP_R = [0.72, 0.12, 0.86, 0.16, 0.5, 0.9, 0.08, 0.92];
const SHOP_G = [0.14, 0.34, 0.6, 0.42, 0.1, 0.86, 0.1, 0.42];
const SHOP_B = [0.12, 0.28, 0.12, 0.62, 0.3, 0.78, 0.12, 0.1];

/**
 * The street wall's ground storey, in the round: a canopy over the way
 * in, a sign band over every shopfront and an awning over about half of
 * them. Each is placed against the pane it belongs to, in that wall's own
 * frame, so it stands out from whichever way the wall faces.
 */
function frontage(g: Graph, panes: NodeHandle): NodeHandle {
  const then = chain(g);
  const kind = `component(attribute("glow", 3), 2)`;
  const part = (
    id: string,
    where: string,
    size: readonly number[],
    offset: readonly number[],
    offsetUnits: readonly string[],
    color: string,
  ): NodeHandle => {
    const these = then(panes, filterByExpression, { predicate: F(where) }, `${id}Panes`);
    const box = then(
      these,
      placeBox,
      {
        frame: "face",
        units: ["relative", "absolute", "absolute"],
        size: [...size],
        anchor: [0.5, 1, 1],
        offset: [...offset],
        offsetUnits: [...offsetUnits],
        fit: "allow",
      },
      id,
    );
    return then(box, setAttribute, { name: "color", tupleSize: 3, value: F(color) }, `${id}Tint`);
  };
  const trade =
    `let({i: floor(randomField("trade") * 7.99)},` +
    ` vec(lookup(i, [${SHOP_R.join(", ")}]), lookup(i, [${SHOP_G.join(", ")}]), lookup(i, [${SHOP_B.join(", ")}])))`;
  const all = g.add(mergePoints, {}, "frontageBoxes");
  // The sign stands on the pane's head; the awning hangs just under it.
  g.connect(part("shopSigns", `${kind} == 2`, [1.14, 0.62, 0.2], [0, 1, 0.06], ["absolute", "self", "absolute"], `${trade} * 0.8 + 0.04`), "out", all, "in");
  g.connect(
    part("awnings", `(${kind} == 2) * (randomField("shade") < 0.55)`, [1.04, 0.12, 1.25], [0, -0.04, 1.2], ["absolute"], trade),
    "out",
    all,
    "in",
  );
  g.connect(part("canopies", `${kind} == 4`, [1.5, 0.22, 1.36], [0, 0.4, 1.3], ["absolute"], `vec(0.13, 0.13, 0.15)`), "out", all, "in");
  return then(all, boxesToMesh, { normals: true }, "frontageMesh");
}

/**
 * What stands on a roof. A flat roof gets a parapet; the top one is cut
 * into pads and each pad carries one thing, so nothing on a roof can
 * stand in anything else: a stair head, plant, a mast on a tall tower,
 * and on a shed a row of roof monitors and a stack.
 */
function roofFurniture(g: Graph, masses: NodeHandle): NodeHandle {
  const then = chain(g);
  const flat = then(masses, filterByExpression, { predicate: F(`1 - ${kindIs(KIND.residential)}`) }, "flatRoofs");
  const plate = then(
    flat,
    placeBox,
    {
      units: ["relative", "absolute", "relative"],
      size: F(`vec(1, ${byKind([1.1, 0.9, 0.5, 0.6, 0.5])}, 1)`),
      anchor: [0.5, 1, 0.5],
      offset: [0, 1, 0],
      offsetUnits: ["absolute", "self", "absolute"],
      fit: "allow",
    },
    "roofPlate",
  );
  const parapet = then(
    plate,
    shellSplit,
    { faces: ["south", "north", "west", "east"], labels: ["parapet", "parapet", "parapet", "parapet"], thickness: [0.32], fit: "clip" },
    "parapets",
  );
  const parapetTint = then(parapet, setAttribute, { name: "color", tupleSize: 3, value: F(`attribute("wall", 3) * 0.9`) }, "parapetTint");

  const tops = then(plate, filterByAttribute, { attribute: "top", comparison: "eq", value: 1 }, "topRoofs");
  const inside = then(tops, offsetBox, { margin: [-1.5, 0, -1.5], fit: "scale" }, "insideParapet");
  const runAxis = then(inside, setAttribute, { name: "rAx", type: "i32", value: F(`select(box("sx") >= box("sz"), 0, 2)`) }, "roofRun");
  const pads = then(
    runAxis,
    splitBox,
    {
      axis: "longest",
      longestOf: "xz",
      labels: ["pad"],
      sizes: F(`vec(select(${kindIs(KIND.industrial)}, 9, max(5, max(box("sx"), box("sz")) / 3.01)))`),
      units: ["repeat"],
      indexAttr: "pad",
    },
    "roofPads",
  );
  const used = then(
    pads,
    filterByExpression,
    { predicate: F(`(attribute("pad") == 0) + ${kindIs(KIND.industrial)} + (randomField("use") > 0.4) > 0`) },
    "usedPads",
  );
  // One thing per pad. `a` runs along the roof, `b` across it.
  const item = then(
    used,
    placeBox,
    {
      units: ["absolute"],
      size: F(
        `let({first: attribute("pad") == 0, shed: ${kindIs(KIND.industrial)}, tower: ${kindIs(KIND.core)},` +
          ` across: select(attribute("rAx") == 0, box("sz"), box("sx")), along: select(attribute("rAx") == 0, box("sx"), box("sz")),` +
          ` a: select(shed, select(first, 1.8, 3.4), select(first, along * remap(randomField("a"), 0, 1, 0.4, 0.7), remap(randomField("a"), 0, 1, 1.4, 2.8))),` +
          ` b: select(shed, select(first, 1.8, across * 0.88), select(first, across * remap(randomField("b"), 0, 1, 0.35, 0.6), remap(randomField("b"), 0, 1, 1.4, 2.8))),` +
          ` h: select(shed, select(first, remap(randomField("h"), 0, 1, 9, 16), 1.6),` +
          ` select(first, select(tower, 5.5, 3) * remap(randomField("h"), 0, 1, 0.8, 1.3), remap(randomField("h"), 0, 1, 1, 1.9)))},` +
          ` vec(select(attribute("rAx") == 0, a, b), h, select(attribute("rAx") == 0, b, a)))`,
      ),
      anchor: F(`vec(remap(randomField("px"), 0, 1, 0.15, 0.85), 0, remap(randomField("pz"), 0, 1, 0.15, 0.85))`),
      fit: "clamp",
    },
    "roofItems",
  );
  const itemTint = then(
    item,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(
        `select(attribute("pad") == 0, attribute("wall", 3) * 0.78 + 0.04,` +
          ` select(${kindIs(KIND.industrial)}, vec(0.5, 0.6, 0.66), vec(0.56, 0.58, 0.6) * remap(randomField("metal"), 0, 1, 0.8, 1.1)))`,
      ),
    },
    "itemTint",
  );
  // A mast on a tower tall enough to want one.
  const tall = then(
    pads,
    filterByExpression,
    { predicate: F(`(attribute("pad") == 0) * ${kindIs(KIND.core)} * ((attribute("storeys") > 26) + attribute("landmark") > 0)`) },
    "tallTops",
  );
  const mast = then(
    tall,
    placeBox,
    {
      units: ["absolute"],
      size: F(`select(attribute("landmark"), vec(1.3, remap(randomField("mast"), 0, 1, 30, 48), 1.3), vec(0.5, remap(randomField("mast"), 0, 1, 9, 26), 0.5))`),
      anchor: [0.5, 0, 0.5],
      fit: "clamp",
    },
    "masts",
  );
  const mastTint = then(mast, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.2, 0.2, 0.22)`) }, "mastTint");

  const all = g.add(mergePoints, {}, "roofBoxes");
  g.connect(parapetTint, "out", all, "in");
  g.connect(itemTint, "out", all, "in");
  g.connect(mastTint, "out", all, "in");
  return then(all, boxesToMesh, { faces: ["south", "north", "west", "east", "ceiling"], normals: true }, "roofMesh");
}

/**
 * A house's roof is not a box: a triangular section swept along the
 * ridge, from one gable to the other.
 */
function gableRoofs(g: Graph, masses: NodeHandle): NodeHandle {
  const then = chain(g);
  const houses = then(masses, filterByExpression, { predicate: F(kindIs(KIND.residential)) }, "houses");
  const eaves = then(houses, pivotBox, { pivot: [0.5, 1, 0.5] }, "eaveCentres");
  const id = then(eaves, setAttribute, { name: "house", type: "i32", value: F(`index()`) }, "houseId");
  const tiles = then(
    id,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(
        `let({i: floor(randomField("tiles") * 3.99)},` +
          ` vec(lookup(i, [0.46, 0.27, 0.5, 0.22]), lookup(i, [0.21, 0.27, 0.3, 0.2]), lookup(i, [0.16, 0.3, 0.22, 0.19])))`,
      ),
    },
    "roofTiles",
  );
  const ends = then(tiles, repeatPoints, { count: 2, indexAttr: "end" }, "gableEnds");
  const ridge = then(
    ends,
    setAttribute,
    {
      name: "P",
      tupleSize: 3,
      value: F(
        `let({d: (attribute("end") - 0.5) * (max(box("sx"), box("sz")) + 0.5)},` +
          ` position() + select(box("sx") >= box("sz"), vec(d, 0, 0), vec(0, 0, d)))`,
      ),
    },
    "ridgeEnds",
  );
  const path = then(ridge, pointsToPath, { groupAttr: "house", orderAttr: "end", shortGroups: "skip" }, "ridges");
  return then(
    path,
    sweepProfile,
    {
      profile: "polygon",
      section: [-0.5, 0, 0.5, 0, 0, 1],
      width: F(`min(box("sx"), box("sz")) + 0.7`),
      height: F(`min(box("sx"), box("sz")) * remap(randomField("pitch"), 0, 1, 0.32, 0.5)`),
      frame: "upHint",
      caps: true,
    },
    "gables",
  );
}

/**
 * Paint on the carriageway. Each superblock owns the half of every major
 * road on its own side of the centreline, so it cuts that half into
 * lanes and marks them; the streets inside get one dashed centreline.
 */
function roadMarkings(g: Graph, site: NodeHandle, streets: NodeHandle, riverLine: NodeHandle): NodeHandle {
  const then = chain(g);
  const h = CELL / 2;
  const slab = then(site, setBounds, { boundsMin: [-h, 0, -h], boundsMax: [h, 0.05, h] }, "roadSurface");
  const roads = `attribute("roads", 4)`;
  const halves = then(
    slab,
    shellSplit,
    {
      faces: ["south", "north", "west", "east"],
      labels: ["half", "half", "half", "half"],
      thickness: F(`vec(component(${roads}, 2), component(${roads}, 3), component(${roads}, 0), component(${roads}, 1))`),
      fit: "clip",
    },
    "halfRoads",
  );
  // Nothing is painted through a junction.
  const clear = then(
    halves,
    offsetBox,
    { frame: "face", margin: F(`vec(select(attribute("alongAxis") == 0, -25, -17), 0, 0)`), fit: "scale" },
    "clearOfJunctions",
  );
  const lanes = then(
    clear,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("outAxis")`),
      direction: F(`dot(attribute("outward", 3), vec(-1, -1, -1))`),
      labels: ["centre", "lane"],
      sizes: [0.5, 3.4],
      units: ["absolute", "repeat"],
      indexAttr: "lane",
      fit: "clip",
    },
    "lanes",
  );
  // The centreline: one unbroken yellow line a side.
  const centre = then(lanes, filterByAttribute, { attribute: "piece", comparison: "eq", stringValue: "centre" }, "centreStrips");
  const yellow = then(
    centre,
    placeBox,
    { frame: "face", units: ["relative", "absolute", "absolute"], size: [1, 0.03, 0.16], anchor: [0.5, 0, 0.35] },
    "centreLine",
  );
  const yellowTint = then(yellow, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.85, 0.66, 0.16)`) }, "yellow");
  // Lane lines: dashes on the inner edge of every lane but the first.
  const inner = then(lanes, filterByExpression, { predicate: F(`attribute("lane") >= 2`) }, "innerLanes");
  const dashCells = then(
    inner,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("alongAxis")`),
      direction: F(`attribute("alongSign")`),
      labels: ["dash"],
      sizes: [9],
      units: ["repeat"],
      indexAttr: "dash",
    },
    "laneDashCells",
  );
  const dash = then(
    dashCells,
    placeBox,
    { frame: "face", units: ["absolute"], size: [3, 0.03, 0.14], anchor: [0.5, 0, 1], fit: "clamp" },
    "laneDashes",
  );
  const white = then(dash, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.82, 0.82, 0.8)`) }, "white");
  // Streets: a dashed centreline, clear of both ends.
  const run = then(streets, setAttribute, { name: "sAx", type: "i32", value: F(`select(box("sx") >= box("sz"), 0, 2)`) }, "streetRun");
  const streetCells = then(
    run,
    splitBox,
    {
      axis: "longest",
      longestOf: "xz",
      labels: ["", "dash", ""],
      sizes: [7, 7, 7],
      units: ["absolute", "repeat", "absolute"],
      fit: "clip",
      indexAttr: "dash",
    },
    "streetDashCells",
  );
  const streetDash = then(
    streetCells,
    placeBox,
    {
      units: ["absolute"],
      size: F(`vec(select(attribute("sAx") == 0, 2.6, 0.13), 0.03, select(attribute("sAx") == 0, 0.13, 2.6))`),
      anchor: [0.5, 0, 0.5],
      fit: "clamp",
    },
    "streetDashes",
  );
  const dashCentres = then(streetDash, pivotBox, { pivot: [0.5, 0, 0.5] }, "streetDashCentres");
  const dryDashes = clearOfRiver(g, dashCentres, riverLine, `-4`, "dash");
  const streetWhite = then(dryDashes, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.74, 0.74, 0.72)`) }, "streetWhite");

  const all = g.add(mergePoints, {}, "paint");
  g.connect(yellowTint, "out", all, "in");
  g.connect(white, "out", all, "in");
  g.connect(streetWhite, "out", all, "in");
  const pivot = then(all, pivotBox, { pivot: [0.5, 1, 0.5] }, "paintCentres");
  const fit = then(pivot, setAttribute, { name: "scale", tupleSize: 3, value: F(`box("size")`) }, "paintSize");
  return then(fit, spawnInstances, { assetId: "mark", colorAttr: "color" }, "markings");
}

/** A parent output as `dataInput` items (nothing, when the parent has none). */
export function parentItems(items: readonly DataItem[] | undefined): readonly DataItem[] {
  return items ?? [];
}

/**
 * Field text: this wall shows. A terraced building shows its front and
 * back, and the end of a terrace its gable to the side street; everything
 * else stands free and shows all four. The street
 * level asks the same question of the same walls.
 */
export const OPEN_WALL = `((box("sx") + box("sz") > 5) * ${wallShows(`attribute("outAxis")`, `dot(attribute("outward", 3), vec(1, 1, 1)) < 0`)})`;

/** The same question of any wall: the axis it faces along, and whether it faces down that axis. */
function wallShows(axis: string, down: string): string {
  return (
    `select(attribute("kind") == ${KIND.midrise}, select(${axis} == attribute("dAx"), 1,` +
    ` select(${down}, attribute("lotIndex") == 0, attribute("lotIndex") == attribute("lotCount") - 1)), 1)`
  );
}

/** Field text: this building is glazed in one ribbon a storey, a curtain wall or a clerestory. */
const IS_RIBBON = `(${kindIs(KIND.core)} * (attribute("skin") == 0) + ${kindIs(KIND.industrial)})`;
/** Field text: the share of its bay, and of its storey, that an upper window fills. */
const PANE_WIDE = `select(${IS_RIBBON}, 1, ${byKind([0.56, 0.52, 0.42, 1, 0.5])})`;
const PANE_TALL = `select(${IS_RIBBON}, ${byKind([0.66, 0.5, 0.5, 0.16, 0.5])}, ${byKind([0.6, 0.56, 0.48, 0.5, 0.5])})`;

/** What the facade rules hand back: the panes as boxes, and as instances. */
interface Facade {
  readonly panes: NodeHandle;
  readonly windows: NodeHandle;
  /** The panes before they are centred: still boxes in their wall's frame. */
  readonly cells: NodeHandle;
}

/**
 * The facade grid: every mass's street-facing walls cut into storeys and
 * bays, one window to a bay. A tower's curtain wall is one ribbon to a
 * storey; a shed gets a clerestory strip; party walls stay blind.
 */
function facadeWindows(g: Graph, masses: NodeHandle): Facade {
  const then = chain(g);
  const walls = then(
    masses,
    shellSplit,
    { faces: ["south", "north", "west", "east"], labels: ["wall", "wall", "wall", "wall"], thickness: [0.3], fit: "clip" },
    "walls",
  );
  // A terraced building shows only its front and back; everything else
  // stands free and shows all four.
  const open = then(
    walls,
    filterByExpression,
    {
      predicate: F(OPEN_WALL),
    },
    "openWalls",
  );
  // Corner piers and a parapet: the glazed field of the wall.
  const field = then(
    open,
    offsetBox,
    {
      frame: "face",
      margin: F(`vec(-${byKind([0.6, 0.9, 1.1, 2, 1])}, 0, 0)`),
      marginMax: F(`vec(0, -${byKind([0.5, 0.9, 0.4, 1.2, 0.4])}, 0)`),
      fit: "scale",
    },
    "glazedField",
  );
  // The ground storey of the lowest mass, then storeys above it.
  const ground = then(
    field,
    splitBox,
    {
      axis: "y",
      labels: ["ground", "upper"],
      sizes: F(`vec(attribute("groundH"), 1)`),
      units: ["absolute", "relative"],
      fit: "clip",
      where: F(`(box("y0") < 1) * (attribute("groundH") > 0)`),
    },
    "groundStorey",
  );
  const floors = then(
    ground,
    splitBox,
    {
      axis: "y",
      labels: ["storey"],
      sizes: F(`vec(attribute("storeyH"))`),
      units: ["repeat"],
      repeatRound: "round",
      indexAttr: "storey",
      where: F(`1 - attributeIs("piece", "ground")`),
    },
    "storeyBands",
  );
  // A bay forgets which storey it was cut from unless the storey says so first.
  const marked = then(
    floors,
    setAttribute,
    { name: "atGround", type: "i32", value: F(`attributeIs("piece", "ground")`) },
    "groundMark",
  );
  // Bays along the wall. A curtain wall and a clerestory are one ribbon.
  const bays = then(
    marked,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("alongAxis")`),
      direction: F(`attribute("alongSign")`),
      labels: ["bay"],
      sizes: F(`vec(select(attributeIs("piece", "ground"), ${byKind([5, 4.2, 3, 6, 3])}, ${byKind([3, 2.7, 3.1, 6, 3])}))`),
      units: ["repeat"],
      indexAttr: "bay",
      countAttr: "bays",
      where: F(`attributeIs("piece", "ground") + (1 - ${IS_RIBBON}) > 0`),
    },
    "bays",
  );
  // The window in its bay: a share of the bay wide, a share of the storey
  // tall, standing a hand's width proud of the wall.
  const isGround = `(attribute("atGround") == 1)`;
  // The way in: the middle bay of a street wall's ground storey.
  const isEntrance =
    `(${isGround} * ${kindIs(KIND.core, KIND.midrise)} * (attribute("bay") == floor(attribute("bays") / 2))` +
    ` * (attribute("outAxis") == attribute("dAx")))`;
  // A house's door: the first bay of its street wall, at the ground.
  const isDoor =
    `(${kindIs(KIND.residential)} * (attribute("storey") == 0) * (attribute("bay") == 0)` +
    ` * (attribute("outAxis") == attribute("dAx"))` +
    ` * (select(attribute("dAx") == 0, component(attribute("outward", 3), 0), component(attribute("outward", 3), 2))` +
    ` == select(attribute("rowSide") == 1, 1, -1)))`;
  const pane = then(
    bays,
    placeBox,
    {
      frame: "face",
      units: ["relative", "relative", "absolute"],
      size: F(
        `vec(select(${isDoor}, 0.36, select(${isEntrance}, 0.5, select(${isGround}, 0.84, ${PANE_WIDE}))),` +
          ` select(${isDoor}, 0.74, select(${isEntrance}, 0.62, select(${isGround}, 0.66, ${PANE_TALL}))), 0.06)`,
      ),
      anchor: F(`vec(0.5, select(${isDoor} + ${isEntrance} > 0, 0, select(${isGround}, 0.07, ${byKind([0.6, 0.55, 0.55, 0.86, 0.5])})), 1)`),
      offset: [0, 0, 0.08],
      fit: "allow",
    },
    "pane",
  );
  // A terraced house keeps some bays blind; a shopfront never does.
  const glazed = then(
    pane,
    filterByExpression,
    { predicate: F(`select(${kindIs(KIND.residential)} * (1 - ${isDoor}), randomField("blind") > 0.12, 1)`) },
    "glazed",
  );
  const lit = then(
    glazed,
    setAttribute,
    {
      name: "glow",
      tupleSize: 3,
      // [how readily it lights, which lamp colour, what kind of glazing]
      value: F(
        `vec(randomField("lit"), randomField("lamp"),` +
          ` select(${isDoor}, 3, select(${isEntrance}, 4, select(${isGround}, 2, ${IS_RIBBON}))))`,
      ),
    },
    "glow",
  );
  const pivot = then(lit, pivotBox, { pivot: [0.5, 0.5, 0.5] }, "paneCentre");
  const fit = then(pivot, setAttribute, { name: "scale", tupleSize: 3, value: F(`box("size")`) }, "paneSize");
  const asset = then(
    fit,
    setAttribute,
    { name: "asset", type: "string", values: ["paneZ", "paneX"], value: F(`select(attribute("outAxis") == 0, 1, 0)`) },
    "paneFacing",
  );
  const windows = then(asset, spawnInstances, { assetId: "paneZ", assetAttr: "asset", instanceAttrs: ["glow"] }, "windows");
  return { panes: pivot, windows, cells: lit };
}
