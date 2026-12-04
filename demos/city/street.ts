/**
 * The pavement level: what a block, a street and a facade carry at eye
 * height. Renderer-free.
 *
 * NOTHING HERE DECIDES ANYTHING THE LEVEL ABOVE ALREADY SETTLED. It reads
 * four clouds from its superblock: the blocks, the streets between them,
 * the masses standing on them, and every window pane the facade rules
 * placed. A sill is placed against THE pane, a cornice against THE wall,
 * a lamp on THE kerb. That is why this level needs no halo and can never
 * disagree with the skyline: it has no opinion of its own to disagree
 * with.
 */
import {
  Graph,
  dataInput,
  filterByBounds,
  filterByExpression,
  mergePoints,
  orientAlongVector,
  pivotBox,
  placeBox,
  setAttribute,
  shellSplit,
  spawnInstances,
  splitBox,
  xzCell,
  type LevelDef,
  type NodeHandle,
} from "pcg-ts";
import { F, KERB, KIND, STREET_CELL, chain, kindIs } from "./plan.js";
import { OPEN_WALL, parentItems, type BuiltLevel } from "./levels.js";
import { clearOfRiver } from "./river.js";

/** Car paint, as three parallel lookup tables. */
const CAR_R = [0.7, 0.12, 0.75, 0.2, 0.55, 0.85, 0.3, 0.1];
const CAR_G = [0.7, 0.13, 0.12, 0.3, 0.57, 0.83, 0.32, 0.25];
const CAR_B = [0.72, 0.15, 0.1, 0.5, 0.6, 0.78, 0.34, 0.2];

/** The street level. */
export function makeStreetLevel(): BuiltLevel {
  const g = new Graph();
  const then = chain(g);

  /** A parent cloud, and the part of it this cell owns. */
  const owned = (id: string): [NodeHandle<{ items: unknown }>, NodeHandle<{ boundsMin: unknown; boundsMax: unknown }>] => {
    const input = g.add(dataInput, {}, `parent${id}`);
    const mine = then(input, filterByBounds, {}, `${id.toLowerCase()}Here`);
    return [input as NodeHandle<{ items: unknown }>, mine as NodeHandle<{ boundsMin: unknown; boundsMax: unknown }>];
  };
  const [blocksIn, blocks] = owned("Blocks");
  const [streetsIn, streets] = owned("Streets");
  const [massesIn, masses] = owned("Masses");
  const [panesIn, panes] = owned("Panes");
  // The river's centreline, whole: it is measured against, never owned.
  const riverLine = g.add(dataInput, {}, "parentRiverLine");

  /** Boxes become instances of the unit box: centre, size, done. */
  const asBoxes = (from: NodeHandle, id: string, assetId = "box"): NodeHandle => {
    const pivot = then(from, pivotBox, { pivot: [0.5, 0.5, 0.5] }, `${id}Centres`);
    const fit = then(pivot, setAttribute, { name: "scale", tupleSize: 3, value: F(`box("size")`) }, `${id}Sizes`);
    return then(fit, spawnInstances, { assetId, colorAttr: "color" }, id);
  };

  // --- the kerb strip: trees and lamps ------------------------------------
  const paved = then(blocks, filterByExpression, { predicate: F(`1 - ${kindIs(KIND.park)}`) }, "pavedBlocks");
  const strips = then(
    paved,
    shellSplit,
    { faces: ["south", "north", "west", "east"], labels: ["strip", "strip", "strip", "strip"], thickness: [1.5], fit: "clip" },
    "kerbStrips",
  );
  const stations = then(
    strips,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("alongAxis")`),
      direction: F(`attribute("alongSign")`),
      labels: ["", "station", ""],
      sizes: [5, 8, 5],
      units: ["absolute", "repeat", "absolute"],
      fit: "clip",
      indexAttr: "station",
    },
    "stations",
  );
  const stationFeet = then(stations, pivotBox, { pivot: [0.5, 0, 0.5] }, "stationFeet");
  const standing = clearOfRiver(g, stationFeet, riverLine, `1.5`, "station");

  const treeSpots = then(
    standing,
    filterByExpression,
    {
      predicate: F(
        `(mod(attribute("station"), 3) != 1) * (randomField("planted") < lookup(attribute("kind"), [0.45, 0.8, 0.85, 0.12, 0]))`,
      ),
    },
    "treeSpots",
  );
  const treeSize = then(
    treeSpots,
    setAttribute,
    {
      name: "scale",
      tupleSize: 3,
      value: F(`let({s: remap(randomField("girth"), 0, 1, 0.75, 1.1)}, vec(s, s * remap(randomField("height"), 0, 1, 0.9, 1.25), s))`),
    },
    "treeSize",
  );
  const treeTint = then(
    treeSize,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(`let({t: randomField("leaf")}, vec(0.75 + t * 0.4, 0.9 + t * 0.15, 0.7 + t * 0.2))`),
    },
    "treeTint",
  );
  const treeTurn = then(
    treeTint,
    orientAlongVector,
    { direction: F(`let({a: randomField("turn") * 6.2832}, vec(cos(a), 0, sin(a)))`), axis: "+x" },
    "treeTurn",
  );
  const treeUp = then(treeTurn, setAttribute, { name: "P", tupleSize: 3, value: F(`position() + vec(0, ${KERB}, 0)`) }, "treeFeet");
  const trees = then(treeUp, spawnInstances, { assetId: "tree", colorAttr: "color" }, "streetTrees");
  g.output(trees, "instances", "trees");

  const lampSpots = then(standing, filterByExpression, { predicate: F(`mod(attribute("station"), 3) == 1`) }, "lampSpots");
  const lampTurn = then(lampSpots, orientAlongVector, { direction: F(`attribute("outward", 3)`), axis: "+x" }, "lampFacing");
  const lampUp = then(lampTurn, setAttribute, { name: "P", tupleSize: 3, value: F(`position() + vec(0, ${KERB}, 0)`) }, "lampFeet");
  g.output(then(lampUp, spawnInstances, { assetId: "lamp" }, "lampPosts"), "instances", "lamps");
  g.output(then(lampUp, spawnInstances, { assetId: "lampGlow" }, "lampHeads"), "instances", "lampGlow");
  g.output(then(lampUp, spawnInstances, { assetId: "lampPool" }, "lampPools"), "instances", "lampPools");

  // --- parked cars ----------------------------------------------------------
  // A street keeps a parking lane against each kerb. A car is three boxes
  // placed in its slot's own frame, so it faces along whichever way the
  // street runs.
  const kerbsides = then(
    streets,
    shellSplit,
    {
      faces: ["south", "north", "west", "east"],
      labels: ["kerbside", "kerbside", "kerbside", "kerbside"],
      thickness: F(`let({a: select(box("sx") >= box("sz"), 2.2, 0), b: select(box("sx") >= box("sz"), 0, 2.2)}, vec(a, a, b, b))`),
      fit: "clip",
    },
    "kerbsides",
  );
  const slots = then(
    kerbsides,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("alongAxis")`),
      direction: F(`attribute("alongSign")`),
      labels: ["", "slot", ""],
      sizes: [7, 5.6, 7],
      units: ["absolute", "repeat", "absolute"],
      fit: "clip",
      indexAttr: "slot",
    },
    "parkingSlots",
  );
  const taken = then(slots, filterByExpression, { predicate: F(`randomField("parked") < 0.5`) }, "takenSlots");
  const slotCentres = then(taken, pivotBox, { pivot: [0.5, 0, 0.5] }, "slotCentres");
  const parked = clearOfRiver(g, slotCentres, riverLine, `-2`, "slot");
  const paint = then(
    parked,
    setAttribute,
    { name: "paint", tupleSize: 3, value: F(`let({i: floor(randomField("paint") * 7.99)}, vec(lookup(i, [${CAR_R.join(", ")}]), lookup(i, [${CAR_G.join(", ")}]), lookup(i, [${CAR_B.join(", ")}])))`) },
    "carPaint",
  );
  const carPart = (id: string, size: readonly number[], offset: readonly number[], color: string): NodeHandle => {
    const part = then(
      paint,
      placeBox,
      { frame: "face", units: ["absolute"], size: [...size], anchor: [0.5, 0, 0.5], offset: [...offset], fit: "allow" },
      id,
    );
    return then(part, setAttribute, { name: "color", tupleSize: 3, value: F(color) }, `${id}Tint`);
  };
  const carBoxes = g.add(mergePoints, {}, "carBoxes");
  g.connect(carPart("carWheels", [3.5, 0.34, 1.7], [0, 0, 0], `vec(0.03, 0.03, 0.035)`), "out", carBoxes, "in");
  g.connect(carPart("carBody", [4.3, 0.6, 1.78], [0, 0.26, 0], `attribute("paint", 3)`), "out", carBoxes, "in");
  g.connect(carPart("carCabin", [2.2, 0.5, 1.6], [-0.25, 0.86, 0], `attribute("paint", 3) * 0.25 + 0.04`), "out", carBoxes, "in");
  g.output(asBoxes(carBoxes, "cars"), "instances", "cars");

  // --- facade relief --------------------------------------------------------
  // Against each punched window: a sill under it and a lintel over it.
  const punched = then(panes, filterByExpression, { predicate: F(`component(attribute("glow", 3), 2) == 0`) }, "punchedPanes");
  const stoneTint = `attribute("wall", 3) * 1.22 + 0.06`;
  const sill = then(
    punched,
    placeBox,
    {
      frame: "face",
      units: ["relative", "absolute", "absolute"],
      size: [1.16, 0.1, 0.24],
      anchor: [0.5, 0, 1],
      offset: [0, -1, 0.1],
      offsetUnits: ["absolute", "self", "absolute"],
      fit: "allow",
    },
    "sills",
  );
  const sillTint = then(sill, setAttribute, { name: "color", tupleSize: 3, value: F(stoneTint) }, "sillTint");
  const lintel = then(
    punched,
    placeBox,
    {
      frame: "face",
      units: ["relative", "absolute", "absolute"],
      size: [1.1, 0.14, 0.18],
      anchor: [0.5, 1, 1],
      offset: [0, 1, 0.04],
      offsetUnits: ["absolute", "self", "absolute"],
      fit: "allow",
    },
    "lintels",
  );
  const lintelTint = then(lintel, setAttribute, { name: "color", tupleSize: 3, value: F(stoneTint) }, "lintelTint");
  // A shopfront is joinery standing proud of its glass. The pane is cut into
  // lights; one light is the door, which keeps its glass to the ground, and
  // every other one stands on a stallriser with goods in the window. A
  // building's own entrance is the same joinery with a door in every light.
  const along = `choose(attribute("alongAxis"), box("sx"), box("sy"), box("sz"))`;
  const isEntrance = `(component(attribute("glow", 3), 2) == 4)`;
  const shops = then(panes, filterByExpression, { predicate: F(`(component(attribute("glow", 3), 2) == 2) + ${isEntrance}`) }, "shopfronts");
  const painted = then(
    shops,
    setAttribute,
    {
      name: "joinery",
      tupleSize: 3,
      value: F(
        `let({i: floor(randomField("joinery") * 5.99)},` +
          ` vec(lookup(i, [0.05, 0.07, 0.2, 0.3, 0.1, 0.46]), lookup(i, [0.06, 0.15, 0.05, 0.2, 0.12, 0.43]), lookup(i, [0.08, 0.12, 0.06, 0.12, 0.22, 0.38])))`,
      ),
    },
    "shopPaint",
  );
  const doorway = then(painted, setAttribute, { name: "doorAt", value: F(`randomField("door")`) }, "doorPlace");
  const lights = then(
    doorway,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("alongAxis")`),
      direction: F(`attribute("alongSign")`),
      labels: ["light"],
      sizes: F(`vec(select(${isEntrance}, 1.1, 1.7))`),
      units: ["repeat"],
      indexAttr: "light",
      countAttr: "lights",
    },
    "shopLights",
  );
  const isDoor = `(attribute("light") == floor(attribute("doorAt") * attribute("lights")))`;
  const windowLights = then(lights, filterByExpression, { predicate: F(`(1 - ${isDoor}) * (1 - ${isEntrance})`) }, "windowLights");
  const front = (
    from: NodeHandle,
    id: string,
    units: readonly string[],
    size: readonly number[] | string,
    anchor: readonly number[],
    offset: readonly number[] | string,
    color: string,
  ): NodeHandle => {
    const part = then(
      from,
      placeBox,
      {
        frame: "face",
        units: [...units],
        size: typeof size === "string" ? F(size) : [...size],
        anchor: [...anchor],
        offset: typeof offset === "string" ? F(offset) : [...offset],
        fit: "allow",
      },
      id,
    );
    return then(part, setAttribute, { name: "color", tupleSize: 3, value: F(color) }, `${id}Tint`);
  };
  const joinery = `attribute("joinery", 3)`;
  const mullions = front(lights, "mullions", ["absolute", "relative", "absolute"], [0.1, 1, 0.22], [0, 0, 1], [-0.05, 0, 0.18], joinery);
  const risers = front(windowLights, "stallrisers", ["relative", "absolute", "absolute"], [1, 0.62, 0.3], [0.5, 0, 1], [0, 0, 0.24], `${joinery} * 0.8`);
  const transoms = front(painted, "transoms", ["relative", "absolute", "absolute"], [1, 0.12, 0.24], [0.5, 0, 1], [0, 2.45, 0.2], joinery);
  // The pier between two shops, as a pilaster up to the sign band.
  const pilasters = front(
    painted,
    "pilasters",
    ["absolute", "relative", "absolute"],
    [0.46, 1, 0.4],
    [0, 0, 1],
    `vec(-0.23 - ${along} * 0.095, 0, 0.3)`,
    stoneTint,
  );
  // Goods: whatever stands in the window is seen against the light behind it.
  const displays = then(
    windowLights,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("alongAxis")`),
      direction: F(`attribute("alongSign")`),
      labels: ["good"],
      sizes: [0.42],
      units: ["repeat"],
      indexAttr: "good",
    },
    "displaySlots",
  );
  const shown = then(displays, filterByExpression, { predicate: F(`randomField("shown") < 0.75`) }, "displayed");
  const goods = front(
    shown,
    "goods",
    ["relative", "absolute", "absolute"],
    `vec(remap(randomField("wide"), 0, 1, 0.45, 0.95), 0.72 + 0.95 * randomField("tall"), 0.05)`,
    [0.5, 0, 1],
    [0, 0, 0.03],
    `vec(0.16, 0.12, 0.1) + vec(randomField("r"), randomField("g"), randomField("b")) * 0.25`,
  );

  // Along the top of every open wall of a masonry building: a cornice.
  const walls = then(
    masses,
    shellSplit,
    { faces: ["south", "north", "west", "east"], labels: ["wall", "wall", "wall", "wall"], thickness: [0.3], fit: "clip" },
    "walls",
  );
  const open = then(
    walls,
    filterByExpression,
    { predicate: F(`${OPEN_WALL} * ${kindIs(KIND.core, KIND.midrise)}`) },
    "openWalls",
  );
  const cornice = then(
    open,
    placeBox,
    {
      frame: "face",
      units: ["relative", "absolute", "absolute"],
      size: [1, 0.45, 0.36],
      anchor: [0.5, 1, 1],
      offset: [0, 0, 0.24],
      fit: "allow",
    },
    "cornices",
  );
  const corniceTint = then(cornice, setAttribute, { name: "color", tupleSize: 3, value: F(stoneTint) }, "corniceTint");
  // And over the shops, a band where the storeys above begin. Only a mass
  // that stands on the ground has shops; the mass's foot is its P.
  const based = then(
    open,
    filterByExpression,
    { predicate: F(`(component(position(), 1) < 1) * (attribute("groundH") > 0) * (box("sy") > attribute("groundH") + 2)`) },
    "shopStoreys",
  );
  const band = then(
    based,
    placeBox,
    {
      frame: "face",
      units: ["relative", "absolute", "absolute"],
      size: [1, 0.28, 0.3],
      anchor: [0.5, 0, 1],
      offset: F(`vec(0, attribute("groundH") + 0.12, 0.14)`),
      fit: "allow",
    },
    "stringCourses",
  );
  const bandTint = then(band, setAttribute, { name: "color", tupleSize: 3, value: F(stoneTint) }, "bandTint");

  const relief = g.add(mergePoints, {}, "reliefBoxes");
  for (const part of [sillTint, lintelTint, corniceTint, bandTint, mullions, risers, transoms, pilasters, goods]) g.connect(part, "out", relief, "in");
  g.output(asBoxes(relief, "relief", "trim"), "instances", "relief");

  const level: LevelDef = {
    name: "street",
    cellSize: STREET_CELL,
    generationRadius: 400,
    graph: g,
    bind(graph, ctx) {
      const { min, max } = xzCell(ctx);
      graph.setSeed(ctx.seed);
      const lo = [min[0], -100, min[1]];
      const hi = [max[0], 1000, max[1]];
      const feed = (
        input: NodeHandle<{ items: unknown }>,
        mine: NodeHandle<{ boundsMin: unknown; boundsMax: unknown }>,
        name: string,
      ): void => {
        graph.setParam(input, "items", parentItems(ctx.parent?.outputs[name]));
        graph.setParam(mine, "boundsMin", lo);
        graph.setParam(mine, "boundsMax", hi);
      };
      feed(blocksIn, blocks, "blocks");
      feed(streetsIn, streets, "streets");
      feed(massesIn, masses, "masses");
      feed(panesIn, panes, "panes");
      graph.setParam(riverLine, "items", parentItems(ctx.parent?.outputs["riverLine"]));
    },
  };
  return { level, graph: g };
}
