/**
 * The river, where a superblock has one. Renderer-free.
 *
 * The districts level hands down the river's centreline: a row of points
 * that is one curve however many cells it crosses. A superblock in the
 * river's row cuts its ground with it instead of laying a slab:
 *
 * - the carriageway is the superblock's rectangle LESS the water
 *   (`polygonBoolean`), raised from the river bed so its cut edge is the
 *   quay wall (`extrudePolygon`);
 * - every block's outline is cut back the same way, a quay's width
 *   further, so a pavement follows the bank and its kerb is swept round
 *   whatever shape was left (`sweepProfile`);
 * - the two major roads that cross it are not cut at all: they are the
 *   bridges.
 *
 * Everything that stands on the ground then asks one question of the
 * same centreline, how far away is the water, and stays out of it.
 */
import {
  Graph,
  boxesToMesh,
  extrudePolygon,
  filterByExpression,
  forEachNode,
  mergePrimitives,
  pointsToPath,
  polygonBoolean,
  repeatPoints,
  sampleNearestPoint,
  setAttribute,
  setBounds,
  shellSplit,
  sweepProfile,
  type NodeHandle,
} from "pcg-ts";
import { CELL, F, KERB, QUAY, RIVER_HALF, chain } from "./plan.js";

/** How far below the streets the river bed lies. */
const BED = 3.5;

/**
 * Field text: this point is clear of the water by `margin`, given the
 * `riverDist` attribute {@link clearOfRiver} wrote.
 */
function isDry(margin: string): string {
  return `attribute("riverDist") > ${RIVER_HALF + QUAY} + ${margin}`;
}

/**
 * Keep the points of `from` that stand clear of the river by `margin`
 * (field text, metres beyond the quay). Each point is measured at its P.
 */
export function clearOfRiver(g: Graph, from: NodeHandle, line: NodeHandle, margin: string, id: string): NodeHandle {
  const measured = g.add(sampleNearestPoint, { distanceAttr: "riverDist" }, `${id}RiverDistance`);
  g.connect(from, "out", measured, "in");
  g.connect(line, "out", measured, "source");
  const dry = g.add(filterByExpression, { predicate: F(isDry(margin)) }, `${id}Dry`);
  g.connect(measured, "out", dry, "in");
  return dry;
}

/**
 * The ground of a river superblock, as one mesh. `site` is the
 * superblock's own point (it cooks zero times where `river` is 0), `line`
 * the centreline near it, `blocks` its blocks as boxes.
 */
export function riverGround(outer: Graph, site: NodeHandle, line: NodeHandle, blocks: NodeHandle): NodeHandle {
  const wet = outer.add(filterByExpression, { predicate: F(`attribute("river") == 1`) }, "riverSite");
  outer.connect(site, "out", wet, "in");

  const g = new Graph(0);
  const then = chain(g);
  const here = g.add(filterByExpression, { predicate: 1 }, "site");
  const centre = g.add(filterByExpression, { predicate: 1 }, "centreline");
  const blockBoxes = g.add(filterByExpression, { predicate: 1 }, "blockBoxes");
  const h = CELL / 2;

  /** The river as a closed outline, `half` metres either side of the centreline. */
  const banks = (half: number, id: string): NodeHandle => {
    const both = then(centre, repeatPoints, { count: 2, indexAttr: "bank" }, `${id}Banks`);
    const order = then(
      both,
      setAttribute,
      { name: "order", value: F(`select(attribute("bank") == 0, component(position(), 0), 10000000 - component(position(), 0))`) },
      `${id}Order`,
    );
    const moved = then(
      order,
      setAttribute,
      { name: "P", tupleSize: 3, value: F(`position() + vec(0, 0, select(attribute("bank") == 0, ${-half}, ${half}))`) },
      `${id}Offset`,
    );
    return then(moved, pointsToPath, { closed: true, orderAttr: "order" }, `${id}Outline`);
  };
  const water = banks(RIVER_HALF, "water");
  const quay = banks(RIVER_HALF + QUAY, "quay");

  /** A box's footprint as a closed outline at height `y`, one per `groupAttr`. */
  const footprint = (from: NodeHandle, y: number, groupAttr: string, id: string): NodeHandle => {
    const corners = then(from, repeatPoints, { count: 4, indexAttr: "corner" }, `${id}Corners`);
    const at = then(
      corners,
      setAttribute,
      {
        name: "P",
        tupleSize: 3,
        value: F(
          `vec(component(position(), 0), ${y}, component(position(), 2))` +
            ` + vec(select((attribute("corner") == 0) + (attribute("corner") == 3), box("x0"), box("x1")), 0,` +
            ` select(attribute("corner") < 2, box("z0"), box("z1")))`,
        ),
      },
      `${id}CornerPositions`,
    );
    return then(at, pointsToPath, { closed: true, groupAttr, orderAttr: "corner", shortGroups: "skip" }, `${id}Outline`);
  };

  // The carriageway between the two bridges, less the water.
  const roads = `attribute("roads", 4)`;
  const inner = then(
    here,
    setBounds,
    {
      boundsMin: F(`vec(${-h} + component(${roads}, 0), ${-BED}, ${-h})`),
      boundsMax: F(`vec(${h} - component(${roads}, 1), 0, ${h})`),
    },
    "betweenBridges",
  );
  const land = then(footprint(inner, -BED, "river", "land"), polygonBoolean, { operation: "difference" }, "landLessWater");
  g.connect(water, "out", land, "clip");
  const raised = then(land, extrudePolygon, { distance: BED, caps: "top", sides: true }, "quayWalls");
  const landTint = then(
    raised,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(`select(component(attribute("normal", 3), 1) > 0.5, vec(0.115, 0.12, 0.13), vec(0.4, 0.39, 0.37))`),
    },
    "quayStone",
  );

  // The two bridges: the major roads, uncut.
  const slab = then(here, setBounds, { boundsMin: [-h, -1.1, -h], boundsMax: [h, 0, h] }, "deckSlab");
  const decks = then(
    slab,
    shellSplit,
    {
      faces: ["west", "east"],
      labels: ["deck", "deck"],
      thickness: F(`vec(component(${roads}, 0), component(${roads}, 1))`),
      fit: "clip",
    },
    "bridgeDecks",
  );
  const deckMesh = then(decks, boxesToMesh, { normals: true, faceAttr: "boxSide" }, "deckMesh");
  const deckTint = then(
    deckMesh,
    setAttribute,
    { name: "color", tupleSize: 3, value: F(`select(attribute("boxSide") == 5, vec(0.115, 0.12, 0.13), vec(0.46, 0.45, 0.43))`) },
    "deckConcrete",
  );

  // The pavements, cut back to the quay, and a kerb round what is left.
  const cut = then(footprint(blockBoxes, 0, "blockId", "block"), polygonBoolean, { operation: "difference" }, "blocksLessQuay");
  g.connect(quay, "out", cut, "clip");
  const pavement = then(cut, extrudePolygon, { distance: KERB, caps: "top", sides: true }, "bankPavements");
  const pavementTint = then(pavement, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.44, 0.43, 0.41)`) }, "bankPaving");
  const stone = then(cut, setAttribute, { name: "color", tupleSize: 3, value: F(`vec(0.6, 0.6, 0.58)`) }, "bankKerbStone");
  const kerbs = then(
    stone,
    sweepProfile,
    { profile: "rect", width: 0.36, height: KERB + 0.03, anchor: "bottom", caps: false },
    "bankKerbs",
  );

  const all = g.add(mergePrimitives, {}, "riverGround");
  for (const part of [landTint, deckTint, pavementTint, kerbs]) g.connect(part, "out", all, "in");

  const each = outer.add(
    forEachNode(
      g,
      [
        { name: "eachPoint", node: here, pin: "in" },
        { name: "line", node: centre, pin: "in" },
        { name: "blocks", node: blockBoxes, pin: "in" },
      ],
      [{ name: "ground", node: all, pin: "out" }],
      [],
    ),
    {},
    "riverSuperblock",
  );
  outer.connect(wet, "out", each, "eachPoint");
  outer.connect(line, "out", each, "line");
  outer.connect(blocks, "out", each, "blocks");
  return each;
}
