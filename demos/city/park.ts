/**
 * A park: the one superblock a district leaves unbuilt. Renderer-free.
 *
 * The lawns are a Voronoi diagram with its edges walked on. Sites are
 * dropped over the park and a ring beyond it; `voronoiCells` turns them
 * into cells; `splitPolygons` cuts the park's own outline along every
 * cell edge with a path's width for a kerf; what is left are the lawns,
 * and `extrudePolygon` raises them a step above the gravel. The trees are
 * then sampled ON the lawns, so none stands in a path.
 */
import {
  Graph,
  extrudePolygon,
  filterByExpression,
  forEachNode,
  pointsToPath,
  repeatPoints,
  selfPrune,
  setAttribute,
  spawnInstances,
  splitPolygons,
  surfaceSample,
  voronoiCells,
  type NodeHandle,
} from "pcg-ts";
import { F, KERB, KIND, chain, kindIs } from "./plan.js";

/** Sites across the park, counting one ring outside it on every side. */
const SITES = 9;
/** Width of a path between two lawns. */
const PATH = 2.8;
/** The gravel margin between the pavement and the first lawn. */
const MARGIN = 5;

export interface Park {
  /** The per-park node: `lawns` is a mesh, `trees` are instances. */
  readonly each: NodeHandle;
}

/**
 * Build the park rules over the superblock's blocks.
 *
 * The rules run inside a `forEach`, once per park. Most superblocks have
 * none, and a body that cooks zero times is how a graph says "only where
 * there is one": `extrudePolygon` refuses an input with no polygon in it,
 * so the lawn rules cannot simply be handed an empty cloud.
 */
export function parkRules(outer: Graph, blocks: NodeHandle): Park {
  const parksOnly = outer.add(filterByExpression, { predicate: F(kindIs(KIND.park)) }, "parkBlocks");
  outer.connect(blocks, "out", parksOnly, "in");

  const g = new Graph(0);
  const then = chain(g);
  const parks = g.add(filterByExpression, { predicate: 1 }, "park");

  // The outline the lawns are cut from.
  const corners = then(parks, repeatPoints, { count: 4, indexAttr: "corner" }, "parkCorners");
  const cornerAt = then(
    corners,
    setAttribute,
    {
      name: "P",
      tupleSize: 3,
      value: F(
        `position() + vec(select((attribute("corner") == 0) + (attribute("corner") == 3), box("x0") + ${MARGIN}, box("x1") - ${MARGIN}),` +
          ` ${KERB}, select(attribute("corner") < 2, box("z0") + ${MARGIN}, box("z1") - ${MARGIN}))`,
      ),
    },
    "parkCornerPositions",
  );
  const outline = then(
    cornerAt,
    pointsToPath,
    { closed: true, groupAttr: "blockId", orderAttr: "corner", shortGroups: "skip" },
    "parkOutline",
  );

  // The sites: a jittered lattice, one ring wider than the park so that
  // every cell inside it is bounded.
  const inner = SITES - 2;
  const sites = then(parks, repeatPoints, { count: SITES * SITES, indexAttr: "site" }, "lawnSites");
  const siteAt = then(
    sites,
    setAttribute,
    {
      name: "P",
      tupleSize: 3,
      value: F(
        `let({i: mod(attribute("site"), ${SITES}), k: floor(attribute("site") / ${SITES}),` +
          ` jx: randomFrom(attribute("site") + randomField("park") * 1000, "x") - 0.5,` +
          ` jz: randomFrom(attribute("site") + randomField("park") * 1000, "z") - 0.5},` +
          ` position() + vec(box("x0") + (i - 0.5 + jx * 0.8) * box("sx") / ${inner}, ${KERB},` +
          ` box("z0") + (k - 0.5 + jz * 0.8) * box("sz") / ${inner}))`,
      ),
    },
    "sitePositions",
  );
  const cells = then(siteAt, voronoiCells, { radius: 190, onUncertified: "drop" }, "lawnCells");
  const lawns = then(outline, splitPolygons, { kerf: PATH, plane: "xz" }, "cutPaths");
  g.connect(cells, "out", lawns, "cutters");
  const raised = then(lawns, extrudePolygon, { distance: 0.14, direction: "+y", caps: "top", sides: true }, "raiseLawns");
  const grass = then(
    raised,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(
        `vec(0.2, 0.36, 0.14) * (0.8 + 0.45 * valueNoise({seed: {from: "node", variant: 3}, frequency: 0.031}))` +
          ` + vec(0.05, 0.03, 0) * valueNoise({seed: {from: "node", variant: 4}, frequency: 0.11})`,
      ),
    },
    "grass",
  );

  // Trees stand on grass, and not in one another.
  const scattered = then(grass, surfaceSample, { count: 420 }, "treeCandidates");
  const spaced = then(scattered, selfPrune, { minDistance: 6.5 }, "treeSpacing");
  const size = then(
    spaced,
    setAttribute,
    {
      name: "scale",
      tupleSize: 3,
      value: F(`let({s: remap(randomField("girth"), 0, 1, 0.9, 1.7)}, vec(s, s * remap(randomField("height"), 0, 1, 0.9, 1.3), s))`),
    },
    "parkTreeSize",
  );
  const tint = then(
    size,
    setAttribute,
    {
      name: "color",
      tupleSize: 3,
      value: F(`let({t: randomField("leaf")}, vec(0.7 + t * 0.5, 0.85 + t * 0.2, 0.6 + t * 0.3))`),
    },
    "parkTreeTint",
  );
  const trees = then(tint, spawnInstances, { assetId: "tree", colorAttr: "color" }, "parkTrees");

  const each = outer.add(
    forEachNode(
      g,
      [{ name: "eachPoint", node: parks, pin: "in" }],
      [
        { name: "lawns", node: grass, pin: "out" },
        { name: "trees", node: trees, pin: "instances" },
      ],
      [],
    ),
    {},
    "eachPark",
  );
  outer.connect(parksOnly, "out", each, "eachPoint");
  return { each };
}
