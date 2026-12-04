/**
 * Traffic on the major roads, and the paint a junction needs.
 * Renderer-free.
 *
 * A GRAPH HAS NO CLOCK, so it cannot move a car. What it can do is settle
 * everything about a car except where it is NOW: which road line and lane
 * it drives, which way, and how far along its superblock it stands at
 * time zero. That goes to the host as a per-instance `drive` channel, and
 * the page's vertex shader adds the distance travelled.
 *
 * THE PATTERN IS PERIODIC ON PURPOSE. A car's slot is keyed on its road
 * LINE, its lane, its slot index modulo {@link PLATOON} and the city's seed
 * — never on the superblock — so every superblock along one road lays down
 * the same cars. A car that drives off one superblock's end is, at that
 * instant, the car entering the next one's start: the wrap is seamless
 * without any cell knowing its neighbour.
 *
 * ONLY THE INNER TWO LANES A SIDE DRIVE. A line is narrower out among the
 * houses than downtown, and a lane that ends has nowhere to send its cars.
 * Two is what every width has. Where there is room past them, the kerb is
 * parked along, except across the mouth of a side street. A parked car and
 * the streets it could block are always one superblock's: it stands at that
 * superblock's own kerb, and well clear of the junctions at its corners.
 *
 * AND IT CANNOT COLLIDE. Cars stand only in the stretches between
 * junctions, every moving car on an axis moves the same distance, and the host
 * moves each axis by exactly one platoon period per green — so whenever
 * one axis is crossing the junctions, the other is standing clear of them.
 */
import {
  Graph,
  filterByExpression,
  mergePoints,
  orientAlongVector,
  pivotBox,
  placeBox,
  repeatPoints,
  sampleNearestPoint,
  setAttribute,
  setBounds,
  shellSplit,
  spawnInstances,
  splitBox,
  type NodeHandle,
} from "pcg-ts";
import { CELL, F, chain, noiseSeed } from "./plan.js";

/** Length of one traffic slot along a lane. */
export const SLOT = 8;
/** The pattern's period along a road: half a superblock. */
export const PLATOON = CELL / 2;

export interface Traffic {
  /** Car bodies, as instances carrying `drive`. */
  readonly cars: NodeHandle;
  /** Their lamps, as instances carrying `drive`. */
  readonly lamps: NodeHandle;
  /** Zebra crossings and stop lines, as flat instances. */
  readonly paint: NodeHandle;
}

/** Car paint, as three parallel lookup tables. */
const R = [0.72, 0.1, 0.7, 0.16, 0.5, 0.86, 0.85, 0.08, 0.3, 0.6];
const G = [0.72, 0.11, 0.1, 0.26, 0.52, 0.84, 0.62, 0.22, 0.32, 0.6];
const B = [0.74, 0.13, 0.08, 0.5, 0.56, 0.8, 0.1, 0.16, 0.36, 0.64];

/** Kept clear at each side of a street's mouth, past the street's own width: half a car and a step. */
const MOUTH_CLEAR = 2.15 + 1.5;

/**
 * Build the traffic of a superblock: `site` is its own point, `streets` the
 * side streets cut through it, as boxes in that point's frame.
 */
export function trafficRules(g: Graph, site: NodeHandle, streets: NodeHandle, seed: number): Traffic {
  const then = chain(g);
  const h = CELL / 2;
  const roads = `attribute("roads", 4)`;
  const out = `attribute("outward", 3)`;
  const slab = then(site, setBounds, { boundsMin: [-h, 0, -h], boundsMax: [h, 0.05, h] }, "trafficSlab");
  // Each major road's near half, at its full length: two cuts, so that the
  // north-south halves are not shortened by the east-west ones.
  const ns = then(
    slab,
    shellSplit,
    { faces: ["west", "east"], labels: ["road", "road"], thickness: F(`vec(component(${roads}, 0), component(${roads}, 1))`), fit: "clip" },
    "northSouthHalves",
  );
  const ew = then(
    slab,
    shellSplit,
    { faces: ["south", "north"], labels: ["road", "road"], thickness: F(`vec(component(${roads}, 2), component(${roads}, 3))`), fit: "clip" },
    "eastWestHalves",
  );
  const both = g.add(mergePoints, {}, "roadHalves");
  g.connect(ns, "out", both, "in");
  g.connect(ew, "out", both, "in");
  // Which way this half drives, as a sign on its own long axis, and which
  // road LINE it belongs to. Both sides of a line agree on the line and
  // disagree on the sign: that is keeping to one side of the road.
  const sense = then(
    both,
    setAttribute,
    { name: "sense", type: "i32", value: F(`select(attribute("outAxis") == 0, -component(${out}, 0), component(${out}, 2))`) },
    "drivingSense",
  );
  const line = then(
    sense,
    setAttribute,
    {
      name: "line",
      type: "i32",
      value: F(
        `select(attribute("outAxis") == 0,` +
          ` floor(component(position(), 0) / ${CELL}) + (component(${out}, 0) > 0),` +
          ` 1000 + floor(component(position(), 2) / ${CELL}) + (component(${out}, 2) > 0))`,
      ),
    },
    "roadLine",
  );

  // --- cars ---------------------------------------------------------------
  const lanes = then(
    line,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("outAxis")`),
      direction: F(`dot(${out}, vec(-1, -1, -1))`),
      labels: ["", "lane", "lane", "", "kerbside"],
      sizes: [0.5, 3.5, 3.5, 1, 2.6],
      units: ["absolute", "absolute", "absolute", "relative", "absolute"],
      indexAttr: "lane",
      fit: "clip",
    },
    "drivingLanes",
  );
  const isParked = `(attribute("lane") == 4)`;
  // The narrowest roads have no room past their lanes, only what is left over.
  const roomy = then(
    lanes,
    filterByExpression,
    { predicate: F(`(1 - ${isParked}) + (select(attribute("outAxis") == 0, box("sx"), box("sz")) > 2.5) > 0`) },
    "lanesWithRoom",
  );
  const slots = then(
    roomy,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("alongAxis")`),
      direction: F(`attribute("sense")`),
      labels: ["slot"],
      sizes: [SLOT],
      units: ["repeat"],
      indexAttr: "slot",
    },
    "trafficSlots",
  );
  const period = PLATOON / SLOT;
  // A draw that two superblocks share cannot come from `randomFrom`, which
  // folds in the cell's own seed. Value noise AT a lattice point is that
  // point's own random number and nothing else, so it answers the line, the
  // lane, the slot and the city's seed. The two sides of a line differ.
  const draw = (salt: number): string =>
    `valueNoise({seed: ${noiseSeed(salt, seed)}, frequency: 1, position:` +
    ` vec(attribute("line"), attribute("lane") + 16 * (attribute("sense") > 0), mod(attribute("slot"), ${period}))})`;
  const taken = then(
    slots,
    filterByExpression,
    {
      // Clear of both junctions, in either half of the superblock.
      predicate: F(
        `let({s: mod(attribute("slot") * ${SLOT} + ${SLOT / 2}, ${PLATOON})},` +
          ` (s > 34) * (s < ${PLATOON - 34}) * (${draw(31)} < 0.42))`,
      ),
    },
    "carsOnTheRoad",
  );
  const feet = then(taken, pivotBox, { pivot: [0.5, 0, 0.5] }, "carPositions");
  // Where a side street meets a major road: each end of it that lies on the
  // edge of the island the roads run round.
  const ends = then(streets, repeatPoints, { count: 2, indexAttr: "end" }, "streetEnds");
  const alongX = `(box("sx") >= box("sz"))`;
  const onEdge = (axis: number, low: string, high: string): string =>
    `select(attribute("end") == 0, abs(${low} - (component(${roads}, ${axis}) - ${h})) < 0.1,` +
    ` abs(${high} - (${h} - component(${roads}, ${axis + 1}))) < 0.1)`;
  const open = then(
    ends,
    filterByExpression,
    { predicate: F(`select(${alongX}, ${onEdge(0, `box("x0")`, `box("x1")`)}, ${onEdge(2, `box("z0")`, `box("z1")`)})`) },
    "openEnds",
  );
  const mouthWidth = then(open, setAttribute, { name: "mouthHalf", value: F(`min(box("sx"), box("sz")) / 2`) }, "mouthWidth");
  const mouths = then(
    mouthWidth,
    setAttribute,
    {
      name: "P",
      tupleSize: 3,
      value: F(
        `position() + select(${alongX}, vec(select(attribute("end") == 0, box("x0"), box("x1")), 0, box("z0") + box("sz") / 2),` +
          ` vec(box("x0") + box("sx") / 2, 0, select(attribute("end") == 0, box("z0"), box("z1"))))`,
      ),
    },
    "streetMouths",
  );
  const measured = then(feet, sampleNearestPoint, { distanceAttr: "mouthDist", attribute: "mouthHalf" }, "mouthDistance");
  g.connect(mouths, "out", measured, "source");
  const clear = then(
    measured,
    filterByExpression,
    { predicate: F(`(1 - ${isParked}) + (attribute("mouthDist") > attribute("mouthHalf") + ${MOUTH_CLEAR}) > 0`) },
    "clearOfMouths",
  );
  const facing = then(
    clear,
    orientAlongVector,
    { direction: F(`vec(component(${out}, 2), 0, -component(${out}, 0))`), axis: "+x" },
    "carFacing",
  );
  const drive = then(
    facing,
    setAttribute,
    {
      name: "drive",
      tupleSize: 2,
      // [which axis it drives along (0 x, 1 z, 2 parked), how far along the superblock it starts]
      value: F(`vec(select(${isParked}, 2, attribute("outAxis") == 0), attribute("slot") * ${SLOT} + ${SLOT / 2})`),
    },
    "driveChannel",
  );
  const paint = then(
    drive,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(
        `let({i: floor(${draw(37)} * 9.99)},` +
          ` vec(lookup(i, [${R.join(", ")}]), lookup(i, [${G.join(", ")}]), lookup(i, [${B.join(", ")}])))`,
      ),
    },
    "carPaint",
  );
  const cars = then(paint, spawnInstances, { assetId: "car", colorAttr: "color", instanceAttrs: ["drive"] }, "movingCars");
  const driven = then(paint, filterByExpression, { predicate: F(`1 - ${isParked}`) }, "drivenCars");
  const lamps = then(driven, spawnInstances, { assetId: "carLamps", instanceAttrs: ["drive"] }, "carLamps");

  // --- junction paint -------------------------------------------------------
  const flat = (from: NodeHandle, id: string): NodeHandle => {
    const pivot = then(from, pivotBox, { pivot: [0.5, 1, 0.5] }, `${id}Centres`);
    return then(pivot, setAttribute, { name: "scale", tupleSize: 3, value: F(`box("size")`) }, `${id}Sizes`);
  };
  const zebraAt = (anchor: number, offset: number, id: string): NodeHandle =>
    then(
      line,
      placeBox,
      { frame: "face", units: ["absolute", "absolute", "relative"], size: [3.4, 0.03, 1], anchor: [anchor, 0, 0.5], offset: [offset, 0, 0], fit: "clamp" },
      id,
    );
  const zebras = g.add(mergePoints, {}, "crossingZones");
  g.connect(zebraAt(0, 18, "crossingNear"), "out", zebras, "in");
  g.connect(zebraAt(1, -18, "crossingFar"), "out", zebras, "in");
  const stripes = then(
    zebras,
    splitBox,
    {
      axis: "perCell",
      axisIndex: F(`attribute("outAxis")`),
      labels: ["stripe"],
      sizes: [0.6],
      units: ["repeat"],
      indexAttr: "stripe",
    },
    "zebraStripes",
  );
  const white = then(stripes, filterByExpression, { predicate: F(`mod(attribute("stripe"), 2) == 0`) }, "whiteStripes");
  // The stop line: across the half, just short of the crossing it drives toward.
  const leaving = `(attribute("alongSign") == attribute("sense"))`;
  const stop = then(
    line,
    placeBox,
    {
      frame: "face",
      units: ["absolute", "absolute", "relative"],
      size: [0.45, 0.03, 0.94],
      anchor: F(`vec(${leaving}, 0, 0.3)`),
      offset: F(`vec(select(${leaving}, -23, 23), 0, 0)`),
      fit: "clamp",
    },
    "stopLines",
  );
  const paintBoxes = g.add(mergePoints, {}, "junctionPaintBoxes");
  g.connect(flat(white, "zebra"), "out", paintBoxes, "in");
  g.connect(flat(stop, "stop"), "out", paintBoxes, "in");
  const tint = then(paintBoxes, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.8, 0.8, 0.78)`) }, "junctionWhite");
  const junctionPaint = then(tint, spawnInstances, { assetId: "mark", colorAttr: "color" }, "junctionPaint");
  return { cars, lamps, paint: junctionPaint };
}
