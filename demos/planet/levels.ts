/**
 * The planet's five levels: renderer-free, so they also cook headless.
 *
 *   planet     unbounded      the whole map at 1000 u, and the TOWN LIST
 *   continent  8000 u cells   terrain at 250 u
 *   region     2000 u cells   terrain at 62.5 u, forest canopy, each town as
 *                             its own lots and streets in boxes
 *   district    500 u cells   terrain at 15.6 u, tree stands, streets, houses,
 *                             the square and its hall, the main street, town
 *                             trees, hedges, farm tracks, farmsteads
 *   street      125 u cells   terrain at 3.9 u, the trees themselves and what
 *                             grows under them, crop rows, doors, windows,
 *                             fences, lamps, parked cars
 *
 * HOW A COARSE LEVEL CONSTRAINS A FINE ONE. Two channels, and each carries
 * what the other cannot:
 *
 * - Shared fields (`fields.ts`). Height, climate, forest and farmland are
 *   expressions over flat position and the nearest town, sampled by every
 *   level at its own spacing. The vertex lattices nest (1000, 250, 62.5,
 *   15.625, 3.90625: each a divisor of the one above, on cells that tile
 *   from the origin), so a fine vertex that coincides with a coarse one
 *   stands at the same height.
 * - The parent chain. Where towns stand is a competition — candidates are
 *   scored, then `selfPrune` lets the best one clear a radius — and a
 *   greedy prune has no finite halo, so it cannot be re-derived per cell.
 *   The planet level settles it once; each level below receives the list
 *   as `ctx.parent.outputs.towns`, binds it through a `dataInput`, and
 *   re-publishes it for its own children. A street exists because the
 *   planet level put a town there, and for no other reason.
 *
 * THE ROADS BETWEEN TOWNS take the same route down, as `roads`: the planet
 * level joins the settled towns into a network, walks every edge at 40 u,
 * and throws out the edges that would cross water or a mountain. What is
 * left is a bare cloud of samples, each knowing its own direction. Every
 * level reads it the same way — the nearest sample, and the line through
 * it — and differs only in how wide a band its vertex spacing can hold:
 * 450 u of paint from orbit, a 7 u carriageway laid on the ground in the
 * street. Each level passes down only the samples near its own cell. A
 * road does not end at a town: its samples run on to the square, and
 * inside the outline it is the main street the lots stand back from.
 *
 * WHY THE BOUNDED LEVELS ARE "xyz". An "xz" level generates round the
 * viewpoint whatever its altitude, so the doors and fences of the town
 * under an orbiting camera would cook and draw for nobody. A cube cell is
 * tested by 3D distance instead, so every level here has a ceiling: the
 * viewpoint's height above ground is what switches it on. Only the cy = 0
 * layer of each level exists (`cellFilter`); the cube's own y range is an
 * address, not a clip, and a cell holds its whole column of content.
 *
 * NO STRING IS COMPARED PER ELEMENT ANYWHERE HERE, and no graph is reseeded
 * in bind: anchored content takes its randomness from `draw` over
 * `latticeKey`, a function of position and of nothing else, so the same
 * lot draws the same house from either side of a cell border, at every
 * level that builds it, and in every node that asks.
 */
import {
  Graph,
  abs,
  add,
  attribute,
  component,
  connectPoints,
  cos,
  dataInput,
  div,
  filterByBounds,
  filterByExpression,
  filterPrimitivesByAttribute,
  floor,
  ge,
  gt,
  hashCombine,
  lerp,
  lookup,
  lt,
  max,
  mergePoints,
  min,
  mod,
  meshPrimitive,
  mul,
  orientAlongVector,
  pathResample,
  pointGrid,
  pointScatterInBounds,
  position,
  promoteAttribute,
  randomField,
  remap,
  repeatPoints,
  sampleNearestPoint,
  select,
  selfPrune,
  setAttribute,
  sin,
  smoothstep,
  spawnInstances,
  sqrt,
  sub,
  transformPoints,
  vec,
  writeTangents,
  type CellContext,
  type DataInputParams,
  type Field,
  type FilterByBoundsParams,
  type LevelDef,
  type MeshPrimitiveParams,
  type NodeHandle,
  type PointGridParams,
  type SetAttributeParams,
} from "pcg-ts";
import {
  BLOCK_X,
  BLOCK_Z,
  BUILT_FRACTION,
  CANOPY_COVER,
  CANOPY_PITCH,
  CROPS,
  HIGHWAY_W,
  LOT,
  PARCEL_X,
  PARCEL_Z,
  PLANET_RADIUS,
  ROAD_COLOR,
  ROAD_STEP,
  ROAD_W,
  SQUARE_COLOR,
  SQUARE_HALF_X,
  SQUARE_HALF_Z,
  STREET_MARGIN,
  FARM_REACH_MAX,
  cropIndex,
  draw,
  cropLookup,
  latticeKey,
  makeFields,
  farmBox,
  farmRun,
  fromFarm,
  parcelIn,
  type PlanetFields,
} from "./fields.js";

const R = PLANET_RADIUS;

/** Half the edge of the planet level's map: 2.13 radii, well past the visible limb. */
export const PLANET_HALF = 64000;
/** Quads per side of every terrain patch but the planet's. */
const PATCH = 32;

/** One bounded level's streaming numbers. */
export interface Rung {
  readonly name: string;
  readonly cellSize: number;
  /** 3D generation radius from the viewpoint to a cell's centre. */
  readonly radius: number;
}

/** Coarse to fine. Each rung's cells are a quarter the size of the ones above. */
export const RUNGS: readonly Rung[] = [
  { name: "continent", cellSize: 8000, radius: 21000 },
  { name: "region", cellSize: 2000, radius: 6600 },
  { name: "district", cellSize: 500, radius: 1310 },
  { name: "street", cellSize: 125, radius: 330 },
];

export const LEVEL_NAMES: readonly string[] = ["planet", ...RUNGS.map((r) => r.name)];

/**
 * Outputs a FINER level redraws better, by level: the page cuts a hole in
 * these where the level below has arrived. Everything else a level draws
 * is its own and stays.
 */
export const REPLACED: Readonly<Record<string, readonly string[]>> = {
  planet: ["terrain"],
  continent: ["terrain"],
  region: ["terrain", "canopy", "blocks", "roadsTown"],
  district: ["terrain", "trees", "loneTrees", "highway"],
  street: [],
};

/** A lattice anchored to world coordinates: points at `origin + i * spacing`. */
interface Lattice {
  readonly node: NodeHandle<PointGridParams>;
  readonly sx: number;
  readonly sz: number;
  readonly ox: number;
  readonly oz: number;
  /** Extra reach past the cell on every side (the lattice's own halo). */
  readonly halo: number;
  /** Laid out in farmland coordinates (`toFarm` in `fields.ts`) rather than the map's. */
  readonly farm: boolean;
}

/**
 * Everything one level graph is built with. `g` is the graph, `F` the
 * shared fields, `towns` the node the town list arrives through.
 */
class Builder {
  readonly g = new Graph();
  readonly lattices: Lattice[] = [];
  readonly clips: NodeHandle<FilterByBoundsParams>[] = [];
  towns: NodeHandle | undefined;
  /** The road samples: the planet's own, or what the parent cell handed down. */
  roads: NodeHandle | undefined;
  /** The `dataInput` the road samples arrive through, on a bounded level. */
  roadsIn: NodeHandle<DataInputParams> | undefined;
  /** Clips bound to the cell grown by `ROAD_HALO`: what a level hands its children. */
  readonly roadClips: NodeHandle<FilterByBoundsParams>[] = [];
  /** Clouds of trees a town planted, each with `scale`, `rot`, `tint`: drawn as one output. */
  readonly townTrees: NodeHandle[] = [];
  /** The towns whose own point is in this cell: what a square is built from. */
  squareTowns: NodeHandle | undefined;
  private blocks: NodeHandle | undefined;

  constructor(readonly F: PlanetFields) {}

  private chain<P>(up: NodeHandle, node: NodeHandle<P, "in">): NodeHandle<P> {
    this.g.connect(up, "out", node, "in");
    return node;
  }

  attr(up: NodeHandle, id: string, name: string, value: Field | number, tupleSize = 1): NodeHandle<SetAttributeParams> {
    const node = this.g.add(setAttribute, { name, tupleSize, value: value }, id);
    return this.chain(up, node);
  }

  keep(up: NodeHandle, id: string, predicate: Field): NodeHandle {
    const node = this.g.add(filterByExpression, { predicate: predicate }, id);
    return this.chain(up, node);
  }

  move(up: NodeHandle, id: string, translate: Field): NodeHandle {
    const node = this.g.add(transformPoints, { translate: translate }, id);
    return this.chain(up, node);
  }

  /** A world-anchored lattice of points; bind sizes it to the cell. */
  lattice(id: string, sx: number, sz: number, ox: number, oz: number, halo = 0): NodeHandle {
    const node = this.g.add(pointGrid, { countY: 1, spacing: [sx, 0, sz] }, id);
    this.lattices.push({ node, sx, sz, ox, oz, halo, farm: false });
    return node;
  }

  /**
   * The same in farmland coordinates, where the parcels are a plain grid.
   * Everything asked of a parcel is asked there; `sow` then takes what is
   * left of the cloud onto the map.
   */
  farmLattice(id: string, sx: number, sz: number, ox: number, oz: number, halo = 0): NodeHandle {
    const node = this.g.add(pointGrid, { countY: 1, spacing: [sx, 0, sz] }, id);
    this.lattices.push({ node, sx, sz, ox, oz, halo, farm: true });
    return node;
  }

  /**
   * Move a cloud from farmland coordinates to the map, and keep the points
   * this cell owns. Leaves `run` = (unit x, unit z, stretch): the way a row
   * of the parcel lattice runs there, or a column where `east` is 0.
   */
  sow(up: NodeHandle, id: string, east: Field | number): NodeHandle {
    const u = component(position(), 0);
    const v = component(position(), 2);
    const to = fromFarm(u, v);
    const aimed = this.attr(up, `${id}Run`, "run", farmRun(u, v, east), 3);
    return this.clip(this.move(aimed, `${id}Sown`, vec(sub(to.x, u), 0, sub(to.z, v))), `${id}Owned`);
  }

  /** Clip a haloed cloud back to the cell it belongs to. */
  clip(up: NodeHandle, id: string): NodeHandle {
    const node = this.g.add(filterByBounds, { mode: "inside" }, id);
    this.clips.push(node);
    return this.chain(up, node);
  }

  /** `cont`, `mtn`, `bh`: the height a point would have with no town near it. */
  base(up: NodeHandle, id: string): NodeHandle {
    const c = this.attr(up, `${id}Continent`, "cont", this.F.cont);
    const m = this.attr(c, `${id}Mountains`, "mtn", this.F.mtn);
    return this.attr(m, `${id}BaseHeight`, "bh", this.F.baseHeight);
  }

  /** `townDist`, `site`: the nearest town, which is all the ground height needs. */
  siteOf(up: NodeHandle, id: string): NodeHandle {
    if (this.towns === undefined) throw new Error("planet levels: siteOf before the town list");
    const node = this.g.add(
      sampleNearestPoint,
      { distanceAttr: "townDist", attribute: "site" },
      `${id}NearestTown`,
    );
    this.g.connect(up, "out", node, "in");
    this.g.connect(this.towns, "out", node, "source");
    return node;
  }

  /** `townDist`, `site`, `edge`: the nearest town and its outline, for land use. */
  outlineOf(up: NodeHandle, id: string): NodeHandle {
    return this.attr(this.siteOf(up, id), `${id}TownEdge`, "edge", this.F.townEdge);
  }

  /** `townDist`, `site`, `plan`, `edge`: what the settled town list says about a point. */
  nearTown(up: NodeHandle, id: string): NodeHandle {
    if (this.towns === undefined) throw new Error("planet levels: nearTown before the town list");
    const plan = this.g.add(
      sampleNearestPoint,
      { distanceAttr: "", attribute: "plan" },
      `${id}TownPlan`,
    );
    this.g.connect(this.siteOf(up, id), "out", plan, "in");
    this.g.connect(this.towns, "out", plan, "source");
    return this.attr(plan, `${id}TownEdge`, "edge", this.F.townEdge);
  }

  /**
   * The street blocks that could hold any of a town: one point per block,
   * at the middle of its east-west street, kept when it is within the
   * widest a town's outline can be plus the block's own reach. Everything
   * a town lays out is then a fixed set of offsets from these few points
   * (`perBlock`), so a cell far from any town pays for one small lattice
   * and nothing else.
   */
  private townBlocks(): NodeHandle {
    if (this.blocks !== undefined) return this.blocks;
    const lat = this.lattice("blockLattice", BLOCK_X, BLOCK_Z, BLOCK_X / 2, 0, BLOCK_X / 2);
    const reach = add(mul(component(attribute("site", 3), 1), BUILT_FRACTION), STREET_MARGIN + BLOCK_X * 0.6);
    this.blocks = this.keep(this.nearTown(lat, "block"), "blocksNearATown", lt(attribute("townDist"), reach));
    return this.blocks;
  }

  /**
   * Points at fixed offsets from every town block, cut down to the ones
   * this cell owns that are on a town's ground: inside its outline grown
   * by `margin`, on land the town could level. A point takes its block's
   * town, so its own distance to it is arithmetic and nothing is looked up
   * again. Leaves `townDist`, `site`, `plan`, `edge`, the `base`
   * attributes, and `facing` when the offsets carry one.
   */
  perBlock(id: string, margin: number, offsets: readonly (readonly [number, number, number?])[]): NodeHandle {
    const copies = this.g.add(repeatPoints, { count: offsets.length, indexAttr: "slot" }, `${id}Slots`);
    this.g.connect(this.townBlocks(), "out", copies, "in");
    const k = attribute("slot");
    const placed = this.move(
      copies,
      `${id}Place`,
      vec(lookup(k, offsets.map((o) => o[0])), 0, lookup(k, offsets.map((o) => o[1]))),
    );
    const mine = this.clip(placed, `${id}Owned`);
    const plan = attribute("plan", 4);
    const dx = sub(component(position(), 0), component(plan, 2));
    const dz = sub(component(position(), 2), component(plan, 3));
    const measured = this.attr(mine, `${id}TownDistance`, "townDist", sqrt(add(mul(dx, dx), mul(dz, dz))));
    const edged = this.attr(measured, `${id}TownEdge`, "edge", this.F.townEdge);
    const inside = this.keep(edged, `${id}InsideOutline`, lt(attribute("edge"), margin));
    const land = this.keep(this.base(inside, id), `${id}Buildable`, this.F.buildable);
    if (offsets[0][2] === undefined) return land;
    return this.attr(land, `${id}Facing`, "facing", lookup(k, offsets.map((o) => o[2] ?? 0)));
  }

  /**
   * `roadDist`, `seg`, `road`: how much of a point a road between towns
   * covers, for a road `half` wide each side fading over `feather`.
   */
  nearRoad(up: NodeHandle, id: string, half: number, feather: number): NodeHandle {
    if (this.roads === undefined) throw new Error("planet levels: nearRoad before the road samples");
    const node = this.g.add(
      sampleNearestPoint,
      { distanceAttr: "roadDist", attribute: "seg", maxDistance: half + feather + ROAD_STEP },
      `${id}NearestRoad`,
    );
    this.g.connect(up, "out", node, "in");
    this.g.connect(this.roads, "out", node, "source");
    return this.attr(node, `${id}OnRoad`, "road", sub(1, smoothstep(half, half + feather, this.F.roadLine)));
  }

  /** `tmask`, `h`: the ground height once the nearest town has flattened it. */
  ground(up: NodeHandle, id: string): NodeHandle {
    const t = this.attr(up, `${id}TownMask`, "tmask", this.F.townMask);
    return this.attr(t, `${id}Height`, "h", this.F.height);
  }

  /** `moist`, `wood`: what the climate allows, from position alone. */
  climate(up: NodeHandle, id: string): NodeHandle {
    const moist = this.attr(up, `${id}Rainfall`, "moist", this.F.moisture);
    return this.attr(moist, `${id}Groves`, "wood", this.F.woodPotential);
  }

  /** `snow`, `farm`, `forest`: land use, from the ground a point stands on. */
  landUse(up: NodeHandle, id: string): NodeHandle {
    const snow = this.attr(up, `${id}Snow`, "snow", this.F.snowCover);
    const farm = this.attr(snow, `${id}Farmland`, "farm", this.F.farm);
    return this.attr(farm, `${id}Forest`, "forest", this.F.forest);
  }

  /** Put a point on the ground it was measured against. */
  drop(up: NodeHandle, id: string, lift = 0): NodeHandle {
    return this.move(up, `${id}Drop`, vec(0, add(attribute("h"), lift), 0));
  }

  /** A terrain patch: a plane taken through the whole chain and lifted. */
  terrain(size: number, quads: number): NodeHandle<MeshPrimitiveParams> {
    const plane = this.g.add(
      meshPrimitive,
      { shape: "plane", size: [size, 0, size], subdivisions: [quads, 1, quads] },
      "ground",
    );
    const b = this.base(plane, "ground");
    const t = this.attr(this.nearTown(b, "ground"), "groundBuiltOn", "built", this.F.built);
    // A band no narrower than the patch can draw: under 0.45 of a vertex
    // spacing a line misses every vertex it passes between.
    const spacing = size / quads;
    const r = this.nearRoad(t, "ground", Math.max(HIGHWAY_W / 2 + 0.5, spacing * 0.45), Math.max(1.5, spacing * 0.5));
    const h = this.ground(r, "ground");
    const u = this.landUse(this.climate(h, "ground"), "ground");
    const c = this.attr(u, "groundColour", "color", this.F.color, 3);
    const out = this.drop(c, "ground");
    this.g.output(out, "out", "terrain");
    return plane;
  }

  spawn(up: NodeHandle, id: string, assetId: string, assetAttr = ""): void {
    const node = this.g.add(
      spawnInstances,
      { assetId, assetAttr, colorAttr: "tint" },
      id,
    );
    this.g.connect(up, "out", node, "in");
    this.g.output(node, "instances", id);
  }
}

/** A yaw as the quaternion `spawnInstances` reads from `rot`. */
function yaw(angle: Field | number): Field {
  const half = mul(angle, 0.5);
  return vec(0, sin(half), 0, cos(half));
}

/** The same for a thing lying along `run`, as `Builder.sow` leaves it: its +x turned to that way. */
function yawAlongRun(): Field {
  const w = sqrt(mul(add(1, component(attribute("run", 3), 0)), 0.5));
  return vec(0, div(component(attribute("run", 3), 1), mul(w, -2)), 0, w);
}

/** A draw in [0, 1) for this lattice point, the same in every node, cell and level. */
function roll(tag: string): Field {
  return draw(tag, attribute("key", 3));
}

function between(tag: string, lo: number, hi: number): Field {
  return remap(roll(tag), 0, 1, lo, hi);
}

/** Three table lookups sharing one index: a palette. */
function palette(index: Field, table: readonly (readonly [number, number, number])[]): Field {
  const i = sub(mul(index, table.length - 0.001), 0.5);
  return vec(
    lookup(i, table.map((c) => c[0])),
    lookup(i, table.map((c) => c[1])),
    lookup(i, table.map((c) => c[2])),
  );
}

function xzBox(ctx: CellContext): { min: readonly [number, number]; max: readonly [number, number] } {
  if (ctx.cellMode !== "xyz") {
    throw new Error(
      `planet levels: level "${ctx.levelName}" expected an "xyz" cell context, got "${ctx.cellMode}". ` +
        `Every bounded planet level is declared cellMode: "xyz".`,
    );
  }
  return { min: [ctx.min[0], ctx.min[2]], max: [ctx.max[0], ctx.max[2]] };
}

/** Size each anchored lattice to the lattice points inside the cell, grown by its halo. */
function bindLattices(g: Graph, lattices: readonly Lattice[], ctx: CellContext): void {
  const cell = xzBox(ctx);
  const farm = farmBox(cell.min, cell.max);
  for (const lat of lattices) {
    const { min, max } = lat.farm ? farm : cell;
    const i0 = Math.ceil((min[0] - lat.halo - lat.ox) / lat.sx);
    const i1 = Math.ceil((max[0] + lat.halo - lat.ox) / lat.sx) - 1;
    const k0 = Math.ceil((min[1] - lat.halo - lat.oz) / lat.sz);
    const k1 = Math.ceil((max[1] + lat.halo - lat.oz) / lat.sz) - 1;
    g.setParam(lat.node, "countX", Math.max(1, i1 - i0 + 1));
    g.setParam(lat.node, "countZ", Math.max(1, k1 - k0 + 1));
    g.setParam(lat.node, "origin", [lat.ox + i0 * lat.sx, 0, lat.oz + k0 * lat.sz]);
  }
}

/** What every bounded level's bind does: the town list, the patch, the lattices, the clips. */
function bindCell(b: Builder, townsIn: NodeHandle<DataInputParams>, plane: NodeHandle<MeshPrimitiveParams>, ctx: CellContext): void {
  const towns = ctx.parent?.outputs["towns"];
  if (towns === undefined) {
    throw new Error(
      `planet levels: level "${ctx.levelName}" found no "towns" output on its parent cell. ` +
        `Every level re-publishes the town list for the level below; check the level above still does.`,
    );
  }
  const g = b.g;
  g.setParam(townsIn, "items", towns);
  if (b.roadsIn !== undefined) {
    const roads = ctx.parent?.outputs["roads"];
    if (roads === undefined) {
      throw new Error(
        `planet levels: level "${ctx.levelName}" found no "roads" output on its parent cell. ` +
          `Every level but the last re-publishes the road samples; check the level above still does.`,
      );
    }
    g.setParam(b.roadsIn, "items", roads);
  }
  const { min, max } = xzBox(ctx);
  g.setParam(plane, "center", [(min[0] + max[0]) / 2, 0, (min[1] + max[1]) / 2]);
  bindLattices(g, b.lattices, ctx);
  for (const clip of b.clips) {
    g.setParam(clip, "boundsMin", [min[0], -1e6, min[1]]);
    g.setParam(clip, "boundsMax", [max[0], 1e6, max[1]]);
  }
  for (const clip of b.roadClips) {
    g.setParam(clip, "boundsMin", [min[0] - ROAD_HALO, -1e6, min[1] - ROAD_HALO]);
    g.setParam(clip, "boundsMax", [max[0] + ROAD_HALO, 1e6, max[1] + ROAD_HALO]);
  }
}

function boundedLevel(b: Builder, rung: Rung, townsIn: NodeHandle<DataInputParams>, plane: NodeHandle<MeshPrimitiveParams>): LevelDef {
  return {
    name: rung.name,
    cellSize: rung.cellSize,
    cellMode: "xyz",
    generationRadius: rung.radius,
    retainRadius: rung.radius * 1.3,
    // Only the ground layer exists; see the header.
    cellFilter: (cell) => cell.coord[1] === 0,
    graph: b.g,
    bind(_g, ctx) {
      bindCell(b, townsIn, plane, ctx);
    },
  };
}

function townInput(b: Builder): NodeHandle<DataInputParams> {
  const node = b.g.add(dataInput, {}, "towns");
  b.towns = node;
  b.g.output(node, "out", "towns");
  return node;
}

/** How far past its own cell a level keeps road samples for the cells below it. */
const ROAD_HALO = 320;

/**
 * The road samples, from the parent cell. `publish` hands the ones near
 * this cell on to the level below, as a bare cloud the page has nothing to
 * draw from.
 */
function roadInput(b: Builder, publish: boolean): void {
  const node = b.g.add(dataInput, {}, "roads");
  b.roadsIn = node;
  b.roads = node;
  if (!publish) return;
  const near = b.g.add(filterByBounds, { mode: "inside" }, "roadsNearCell");
  b.roadClips.push(near);
  b.g.connect(node, "out", near, "in");
  b.g.output(near, "out", "roads");
}

/** The ground height `(ox, oz)` away from each point, written to `name`; the points do not move. */
function probe(b: Builder, up: NodeHandle, id: string, name: string, ox: Field | number, oz: Field | number): NodeHandle {
  const out = b.move(up, `${id}Out`, vec(ox, 0, oz));
  const read = b.attr(b.ground(b.siteOf(b.base(out, id), id), id), `${id}Read`, name, attribute("h"));
  return b.move(read, `${id}Back`, vec(mul(ox, -1), 0, mul(oz, -1)));
}

/**
 * Turn each point into a flat piece lying on the ground: `len` long in the
 * unit direction (tx, tz), `width` across. The ground is read at the four
 * mid-edges of the piece, so it takes the slope along its length and the
 * bank across it rather than hovering level over a hill. `laid` carries
 * `rot`; `run` is the piece's length up the slope and `level` the height
 * of its middle, for the caller's `scale` and its move onto the ground.
 */
function layOnGround(
  b: Builder,
  up: NodeHandle,
  id: string,
  tx: Field | number,
  tz: Field | number,
  len: Field | number,
  width: number,
): { laid: NodeHandle; run: Field; level: Field } {
  const halfL = mul(len, 0.5);
  const halfW = width / 2;
  const ahead = probe(b, up, `${id}Ahead`, "hA", mul(tx, halfL), mul(tz, halfL));
  const behind = probe(b, ahead, `${id}Behind`, "hB", mul(tx, mul(halfL, -1)), mul(tz, mul(halfL, -1)));
  const left = probe(b, behind, `${id}Left`, "hL", mul(tz, halfW), mul(tx, -halfW));
  const right = probe(b, left, `${id}Right`, "hR", mul(tz, -halfW), mul(tx, halfW));
  const rise = sub(attribute("hA"), attribute("hB"));
  const slope = div(rise, len);
  const bank = div(sub(attribute("hL"), attribute("hR")), width);
  const laid = b.g.add(
    orientAlongVector,
    {
      direction: vec(mul(tx, len), rise, mul(tz, len)),
      // The ground's own normal: up, less the gradient along and across.
      up: vec(
        mul(add(mul(slope, tx), mul(bank, tz)), -1),
        1,
        mul(sub(mul(slope, tz), mul(bank, tx)), -1),
      ),
      axis: "+z",
    },
    `${id}Lie`,
  );
  b.g.connect(right, "out", laid, "in");
  return {
    laid,
    run: add(sqrt(add(mul(len, len), mul(rise, rise))), 0.03),
    level: mul(add(add(attribute("hA"), attribute("hB")), add(attribute("hL"), attribute("hR"))), 0.25),
  };
}

/**
 * A road between towns as something to stand on: each sample cut into
 * `pieces` slabs, and each slab laid on the ground under it.
 */
function highway(b: Builder, pieces: number, lift: number, thick: number, avenue = false): void {
  if (b.roads === undefined) throw new Error("planet levels: highway before the road samples");
  const g = b.g;
  const cut = g.add(repeatPoints, { count: pieces, indexAttr: "piece" }, "roadPieces");
  g.connect(b.roads, "out", cut, "in");
  const seg = attribute("seg", 4);
  const tx = component(seg, 2);
  const tz = component(seg, 3);
  const len = div(attribute("step"), pieces);
  const slide = mul(sub(div(add(attribute("piece"), 0.5), pieces), 0.5), attribute("step"));
  const mine = b.clip(b.move(cut, "roadPiecePlace", vec(mul(tx, slide), 0, mul(tz, slide))), "roadPiecesOwned");

  const lie = layOnGround(b, mine, "road", tx, tz, len, HIGHWAY_W);
  // Back on the centreline: `tmask` for the piece itself, and the town's outline and plan.
  const turned = b.attr(b.nearTown(lie.laid, "roadPiece"), "roadPieceTownMask", "tmask", b.F.townMask);
  const { run, level } = lie;
  // On a town's levelled ground there is no mesh error to stand proud of,
  // and the road is a street among streets: thin, its top at AVENUE_TOP.
  const inTown = attribute("tmask");
  const thickness = lerp(thick, AVENUE_THICK, inTown);
  const sized = b.attr(turned, "roadSize", "scale", vec(HIGHWAY_W, div(thickness, 0.2), run), 3);
  // A carriageway among streets is darker than a road across open country.
  const tinted = b.attr(sized, "roadTint", "tint", lerp([...ROAD_COLOR], [0.33, 0.33, 0.34], inTown), 3);
  b.spawn(
    b.move(tinted, "roadGround", vec(0, add(level, lerp(lift, AVENUE_TOP - AVENUE_THICK / 2, inTown)), 0)),
    "highway",
    "slab",
  );
  if (!avenue) return;

  // Inside a town's outline the road is its main street: paved to either
  // side, and planted.
  const inside = b.keep(turned, "avenuePieces", lt(attribute("edge"), 4));
  const paving = b.attr(
    b.attr(inside, "avenuePavingSize", "scale", vec(AVENUE_PAVED, 1, run), 3),
    "avenuePavingTint",
    "tint",
    vec(0.6, 0.58, 0.54),
    3,
  );
  // Its top is under the carriageway's and over a crossing street's pavement.
  b.spawn(b.move(paving, "avenuePavingGround", vec(0, add(level, AVENUE_TOP - 0.15), 0)), "pavementAvenue", "slab");

  // One tree either side every second piece, kept off the square and off
  // every street the avenue crosses.
  const planted = b.keep(inside, "avenuePlanted", lt(abs(sub(attribute("piece"), mul(floor(div(attribute("piece"), 2)), 2))), 0.5));
  const side = (id: string, sign: number): NodeHandle =>
    b.move(planted, id, vec(mul(tz, sign * AVENUE_TREES), level, mul(tx, -sign * AVENUE_TREES)));
  const both = g.add(mergePoints, {}, "avenueTreeRows");
  g.connect(side("avenueTreesLeft", 1), "out", both, "in");
  g.connect(side("avenueTreesRight", -1), "out", both, "in");
  const px = component(position(), 0);
  const pz = component(position(), 2);
  const offNS = abs(sub(px, mul(floor(add(div(px, BLOCK_X), 0.5)), BLOCK_X)));
  const offEW = abs(sub(pz, mul(floor(add(div(pz, BLOCK_Z), 0.5)), BLOCK_Z)));
  const clear = b.keep(
    b.attr(both, "avenueTreeKey", "key", latticeKey(), 3),
    "avenueTreesClear",
    mul(mul(gt(offNS, ROAD_W / 2 + 3), gt(offEW, ROAD_W / 2 + 3)), sub(1, b.F.inSquare)),
  );
  const girth = between("as", 4.4, 5.4);
  const treeSized = b.attr(clear, "avenueTreeSize", "scale", vec(girth, between("at", 6, 7.5), girth), 3);
  const treeTurned = b.attr(treeSized, "avenueTreeTurn", "rot", yaw(between("yaw", 0, 6.283)), 4);
  const shade = between("sh", 0.82, 1.02);
  b.townTrees.push(b.attr(treeTurned, "avenueTreeTint", "tint", vec(shade, shade, 0.8), 3));
}

/** Top of a main street's carriageway above a town's ground, and its thickness there. */
const AVENUE_TOP = 0.24;
const AVENUE_THICK = 0.3;
/** Paved width of a main street, carriageway and both pavements. */
const AVENUE_PAVED = 13;
/** Distance of a main street's tree rows from its centreline. */
const AVENUE_TREES = 8.2;
/**
 * A lot is dropped within this of a main street's centreline: the tree row
 * and a crown (8.2 + 2), and the farthest a lot's own furniture reaches
 * from its point (the back corner of its side fence, 18).
 */
const AVENUE_CLEAR = 29;

// --- planet ------------------------------------------------------------

/** Candidate town sites scattered before any are chosen. */
const TOWN_CANDIDATES = 9000;
/** No two towns closer than this. */
const TOWN_SPACING = 2600;
/** No road longer than this between two towns. */
const ROAD_REACH = 9000;
/** The length of the straight pieces a bent road is made of, at most. */
const ROAD_COURSE = 280;
/** A road keeps to ground above this height and under this much mountain. */
const ROAD_MIN_HEIGHT = 3;
const ROAD_MAX_MOUNTAIN = 150;

/**
 * The roads: the towns joined to their natural neighbours, each edge walked
 * and judged whole. An edge with one sample in the sea or on a mountain is
 * not a road at all, so a strait separates two networks instead of leaving
 * two stubs pointing at each other across it.
 */
function planRoads(b: Builder, towns: NodeHandle): NodeHandle {
  const g = b.g;
  const link = (node: NodeHandle, up: NodeHandle): NodeHandle => {
    g.connect(up, "out", node, "in");
    return node;
  };
  const net = link(g.add(connectPoints, { mode: "relativeNeighborhood", radius: ROAD_REACH }, "roadNetwork"), towns);
  // A road is not a ruled line. Each edge is first cut into a few long
  // pieces, and the points between them are pushed aside by `roadBend`, a
  // smooth noise of position that is nothing near a town; only then is the
  // bent course walked into samples. So the bend is decided here, once, and
  // everything that reads a road (a slab, a verge, the page's ribbon) reads
  // the bent one.
  const course = link(
    g.add(pathResample, { mode: "spacing", spacing: ROAD_COURSE, fit: "ceil" }, "roadCourse"),
    net,
  );
  const bent = b.move(b.siteOf(course, "roadCourse"), "roadBend", b.F.roadBend);
  const walked = link(
    g.add(pathResample, { mode: "spacing", spacing: ROAD_STEP, fit: "ceil", stepAttr: "step" }, "roadSamples"),
    bent,
  );
  const measured = b.base(walked, "road");
  const flagged = b.attr(
    measured,
    "roadBlocked",
    "blocked",
    max(lt(attribute("bh"), ROAD_MIN_HEIGHT), gt(attribute("mtn"), ROAD_MAX_MOUNTAIN)),
  );
  const perEdge = link(
    g.add(promoteAttribute, { name: "blocked", from: "point", to: "primitive", mode: "max" }, "roadEdgeBlocked"),
    flagged,
  );
  const open = link(
    g.add(
      filterPrimitivesByAttribute,
      { attribute: "blocked", comparison: "lt", value: 0.5, unreferencedPoints: "drop" },
      "roadsOpen",
    ),
    perEdge,
  );
  const directed = link(g.add(writeTangents, { name: "tangent" }, "roadDirection"), open);
  const stepped = link(
    g.add(promoteAttribute, { name: "step", from: "primitive", to: "point", mode: "first" }, "roadStep"),
    directed,
  );
  const tangent = attribute("tangent", 3);
  const seg = b.attr(
    stepped,
    "roadSegment",
    "seg",
    vec(component(position(), 0), component(position(), 2), component(tangent, 0), component(tangent, 2)),
    4,
  );
  // A road does not stop at a town's edge: it runs on through the streets
  // as the main street and ends at the square, whose paving covers the last
  // half step of it. Filtering by value also drops the topology, which is
  // what makes this a bare cloud.
  const plan = attribute("plan", 4);
  return b.keep(
    b.nearTown(seg, "road"),
    "roadsOutsideSquares",
    max(
      gt(abs(sub(component(position(), 0), component(plan, 0))), SQUARE_HALF_X - 18),
      gt(abs(sub(component(position(), 2), component(plan, 1))), SQUARE_HALF_Z - 18),
    ),
  );
}

function makePlanet(F: PlanetFields): LevelDef {
  const b = new Builder(F);
  const g = b.g;

  // Where towns stand: on low coastal ground, off the mountains and out of
  // the ice, the best site in each neighbourhood winning.
  const candidates = g.add(
    pointScatterInBounds,
    { count: TOWN_CANDIDATES, boundsMin: [-1.3 * R, 0, -1.3 * R], boundsMax: [1.3 * R, 0, 1.3 * R] },
    "townCandidates",
  );
  const measured = b.base(candidates, "site");
  const c = attribute("cont");
  const habitable = b.keep(
    measured,
    "habitable",
    mul(
      mul(gt(attribute("bh"), 14), lt(attribute("bh"), 150)),
      mul(mul(lt(attribute("mtn"), 20), lt(c, 0.575)), gt(F.polar, 0.5)),
    ),
  );
  // Nearer the coast wins; the roll only breaks ties between equals.
  const settled = g.add(
    selfPrune,
    {
      minDistance: TOWN_SPACING,
      priority: add(sub(1, mul(c, 1.2)), mul(randomField("site"), 0.05)),
    },
    "settle",
  );
  g.connect(habitable, "out", settled, "in");
  const sited = b.attr(
    settled,
    "townSites",
    "site",
    vec(attribute("bh"), remap(randomField("size"), 0, 1, 250, 470), randomField("rank")),
    3,
  );
  // The square: the town's own point, moved onto the street lattice. Its
  // centre is on an east-west street and on a lot boundary.
  const snap = (v: Field, pitch: number): Field => mul(floor(add(div(v, pitch), 0.5)), pitch);
  const towns = b.attr(
    sited,
    "townSquares",
    "plan",
    vec(
      snap(component(position(), 0), LOT),
      snap(component(position(), 2), BLOCK_Z),
      component(position(), 0),
      component(position(), 2),
    ),
    4,
  );
  b.towns = towns;
  g.output(towns, "out", "towns");

  const roads = planRoads(b, towns);
  b.roads = roads;
  g.output(roads, "out", "roads");

  // Coarse on purpose. This mesh is drawn through the page's
  // atlas, which puts the coast and the colour in per pixel, so its
  // vertices carry the relief of the far side of a continent and nothing
  // else; and the town list, which everything on the page waits for,
  // leaves this level with the mesh, not before it.
  b.terrain(PLANET_HALF * 2, 128);

  return {
    name: "planet",
    cellSize: "unbounded",
    graph: g,
    bind(bg, ctx) {
      bg.setParam(candidates, "seed", ctx.seed);
      bg.setParam(sited, "seed", hashCombine(ctx.seed, 2));
    },
  };
}

// --- continent ---------------------------------------------------------

function makeContinent(F: PlanetFields): LevelDef {
  const b = new Builder(F);
  const townsIn = townInput(b);
  roadInput(b, true);
  const plane = b.terrain(RUNGS[0].cellSize, PATCH);
  return boundedLevel(b, RUNGS[0], townsIn, plane);
}

// --- shared content ----------------------------------------------------

/** Trees stand on an 8 u lattice jittered by 2: no two trunks closer than 4. */
const TREE_PITCH = 8;
const TREE_JITTER = 2;

/**
 * The trees of a cell, as a cloud carrying `key`, `h`, `forest`, `alpine`.
 * The street level plants the lattice itself; the district level plants
 * every other point of it each way (`stride` 2) and draws each as a stand
 * of four, which is a quarter of the points for the same closed cover
 * seen from the distance that level is seen from.
 */
function trees(b: Builder, halo: number, stride = 1): NodeHandle {
  const pitch = TREE_PITCH * stride;
  const jitter = TREE_JITTER * stride;
  const lat = b.lattice("treeLattice", pitch, pitch, 0, 0, halo);
  const keyed = b.attr(lat, "treeKey", "key", latticeKey(), 3);
  const jittered = b.move(
    keyed,
    "treeJitter",
    vec(between("jx", -jitter, jitter), 0, between("jz", -jitter, jitter)),
  );
  // Two noises settle most candidates before the height of any is paid
  // for: `wood` bounds `forest` from above, so nothing kept later is lost here.
  const likely = b.keep(
    b.climate(jittered, "tree"),
    "treeCandidates",
    lt(roll("stand"), max(stocking(attribute("wood")), LONE_TREES)),
  );
  const based = b.base(likely, "tree");
  const near = b.nearRoad(b.outlineOf(based, "tree"), "tree", HIGHWAY_W / 2 + 5, 3);
  const grounded = b.ground(near, "tree");
  const used = b.landUse(grounded, "tree");
  // Dense inside a forest, a lone tree here and there on open grass.
  const open = mul(mul(gt(attribute("h"), 8), lt(attribute("mtn"), 150)), mul(sub(1, attribute("tmask")), LONE_TREES));
  // Farmland proper has its own trees, on its hedge lines: nothing stands there from this lattice.
  const stands = b.keep(
    used,
    "treeStands",
    mul(lt(roll("stand"), max(stocking(attribute("forest")), open)), lt(attribute("farm"), 0.4)),
  );
  return b.attr(stands, "treeAlpine", "alpine", b.F.alpine);
}

/** Share of open ground's lattice points that carry a lone tree. */
const LONE_TREES = 0.012;

/**
 * Share of the tree lattice that is planted where the forest field reads
 * `cover`. The region level draws a closed canopy wherever that field
 * passes `CANOPY_COVER`, so by 0.6 nearly every lattice point has its tree, and the
 * stand thins only across the forest's own edge. The same roll is tested
 * against `wood` first and `forest` after; `wood` bounds `forest` and this
 * is monotone, so the first test never drops what the second would keep.
 */
function stocking(cover: Field): Field {
  return mul(smoothstep(0.2, 0.6, cover), 0.96);
}

/** How much smaller a tree is at the treeline than in the lowland. */
function stunted(): Field {
  return sub(1, mul(attribute("alpine"), 0.4));
}

/** The green of a forest's trees, before each one's own shade: the near trees' and the far stands' alike. */
const FOREST_GREEN: readonly [number, number, number] = [0.19, 0.4, 0.18];
/** What the page's birch, a paler green, is multiplied by to stand among them. */
const FOREST_BIRCH: readonly [number, number, number] = [0.78, 0.82, 1.35];

/** Species, size, turn and tint for a tree cloud; `species` is the asset id. */
function dressTrees(b: Builder, up: NodeHandle): NodeHandle {
  // Pines take the high and the cold ground and the inside of a forest,
  // which is what the far stands are; birches the mild edges of it.
  const piney = add(
    add(
      add(smoothstep(120, 380, attribute("h")), mul(attribute("alpine"), 2)),
      sub(1, smoothstep(0.6, 0.95, b.F.polar)),
    ),
    mul(smoothstep(0.3, 0.7, attribute("forest")), 0.5),
  );
  // `leafy` is set on a tree that is a birch wherever it stands.
  const pine = gt(sub(add(piney, mul(roll("sp"), 0.7)), mul(attribute("leafy"), 4)), 0.55);
  const species = b.g.add(
    setAttribute,
    {
      name: "species",
      type: "string",
      values: ["birch", "pine"],
      value: pine,
    },
    "treeSpecies",
  );
  b.g.connect(up, "out", species, "in");
  // `small` marks the understory: a sapling is the same tree at two fifths the size.
  const size = mul(between("size", 5, 6.4), mul(stunted(), sub(1, mul(attribute("small"), 0.58))));
  // Crowns wide enough to nearly meet across the tree lattice.
  const girth = mul(size, lerp(1.2, 1, attribute("leafy")));
  const scaled = b.attr(species, "treeScale", "scale", vec(girth, mul(size, between("tall", 1.5, 2.1)), girth), 3);
  const turned = b.attr(scaled, "treeTurn", "rot", yaw(between("yaw", 0, 6.283)), 4);
  const tint = select(pine, vec(...FOREST_GREEN), vec(...FOREST_BIRCH));
  return b.attr(turned, "treeTint", "tint", mul(tint, between("shade", 0.72, 1.08)), 3);
}

/** One box of something built from a table: where, how big, what colour. */
interface BoxPart {
  /** Offset of the box's base centre from the origin the table is placed at. */
  readonly at: readonly [number, number, number];
  readonly size: readonly [number, number, number];
  readonly tint: readonly [number, number, number];
  /** How far toward the caller's own colour the part is taken, 0 to 1. */
  readonly own?: number;
}

/**
 * A table of boxes, built once at every point of `up`: one copy of the
 * point per part, moved by `shift` (to the table's origin) plus the part's
 * own offset, and stood at height `stand`. A `lookup` holds 32 entries, so
 * a table does too. `alongRun` turns the whole table to lie along `run`.
 */
function boxes(
  b: Builder,
  id: string,
  up: NodeHandle,
  parts: readonly BoxPart[],
  stand: Field,
  shift: { readonly x: Field | number; readonly z: Field | number },
  ownTint?: Field,
  alongRun = false,
): NodeHandle {
  const copies = b.g.add(repeatPoints, { count: parts.length, indexAttr: "part" }, `${id}Parts`);
  b.g.connect(up, "out", copies, "in");
  const k = attribute("part");
  const col = (pick: (p: BoxPart) => number): Field => lookup(k, parts.map(pick));
  const ax = col((p) => p.at[0]);
  const az = col((p) => p.at[2]);
  const tx = component(attribute("run", 3), 0);
  const tz = component(attribute("run", 3), 1);
  const placed = b.move(
    copies,
    `${id}Place`,
    vec(
      add(shift.x, alongRun ? sub(mul(ax, tx), mul(az, tz)) : ax),
      add(stand, col((p) => p.at[1])),
      add(shift.z, alongRun ? add(mul(ax, tz), mul(az, tx)) : az),
    ),
  );
  const turned = alongRun ? b.attr(placed, `${id}Turned`, "rot", yawAlongRun(), 4) : placed;
  const sized = b.attr(turned, `${id}Size`, "scale", vec(col((p) => p.size[0]), col((p) => p.size[1]), col((p) => p.size[2])), 3);
  const flat = vec(col((p) => p.tint[0]), col((p) => p.tint[1]), col((p) => p.tint[2]));
  const tint = ownTint === undefined ? flat : lerp(flat, ownTint, col((p) => p.own ?? 0));
  return b.attr(sized, `${id}Tint`, "tint", tint, 3);
}

// --- farmland ----------------------------------------------------------
//
// The farmland round a town is the parcel lattice of `fields.ts`, and
// everything here is that lattice drawn: a hedge or a line of trees along a
// parcel's north and west edges, a track inside its north edge, a farmstead
// in its north-west corner, rows of crop down its length. Each element asks
// its parcel's key whether it exists, so both levels that draw a parcel
// agree about it, and each stands on the ground at its own position.
//
// It is laid out in farmland coordinates, where a field is a rectangle, and
// taken onto the map by `Builder.sow` once its field has been asked
// everything. Nothing here can touch anything else here, by where it is
// put. In a field's own frame (u east from its west edge, v south from its
// north edge): hedges are on u = 0 and v = 0, a gateway left in the west
// hedge for v < 9; the track runs v 2.8 to 6.2; the farmstead keeps to
// u 12..53, v 9..27; crop rows keep 9 off the east and west edges, 10.5 off
// the north and 4 off the south, and out of the farmstead's corner.

/** Hedge slots per parcel edge: 28 along the north edge, 18 down the west. A plant fills two. */
const HEDGE_X = PARCEL_X / 28;
const HEDGE_Z = PARCEL_Z / 18;
/** A line of trees stands at every third hedge slot: 13.9 u apart. */
const HEDGE_TREE_EVERY = 3;
/** The track's centreline and width, inside a parcel's north edge. */
const TRACK_V = 4.5;
const TRACK_W = 3.4;
/** Share of fields with a farmstead in the corner. */
const STEAD_SHARE = 0.26;
/** A farmstead's middle, from its field's north-west corner. */
const STEAD_U = 32;
const STEAD_V = 18;

function hasStead(key: Field): Field {
  return lt(draw("stead", key), STEAD_SHARE);
}

/**
 * Cut a cloud down to the points on farmland, off the roads: leaves the
 * ground attributes (`h` among them) and `farm`. `least` is how far into the
 * farmland a point must be; `roadClear` keeps it that far from a road's
 * centreline.
 */
function onFarmland(b: Builder, up: NodeHandle, id: string, least = 0.6, roadClear = 0): NodeHandle {
  const ring = b.keep(
    b.outlineOf(up, id),
    `${id}InFarmRing`,
    mul(gt(attribute("edge"), 24), lt(attribute("townDist"), FARM_REACH_MAX + 40)),
  );
  const routed = b.nearRoad(b.base(ring, id), id, HIGHWAY_W / 2 + 5, 3);
  const snow = b.attr(b.ground(routed, id), `${id}Snow`, "snow", b.F.snowCover);
  const farm = b.attr(snow, `${id}Farmland`, "farm", b.F.farm);
  const clear = roadClear > 0 ? mul(gt(attribute("farm"), least), gt(b.F.roadLine, roadClear)) : gt(attribute("farm"), least);
  return b.keep(farm, `${id}Farmed`, clear);
}

/**
 * The hedges of a cell's parcels, and the trees of its tree lines. The
 * hedge plants are drawn here; the trees are returned as a cloud carrying
 * `key` and `h`, for the caller to draw with its own trees.
 */
function hedgerows(b: Builder, drawHedges: boolean): NodeHandle {
  const g = b.g;
  const px = component(position(), 0);
  const pz = component(position(), 2);

  // Tree lines: a point ON a north edge belongs to the field just south of it.
  const slots = b.farmLattice("hedgeTreeLattice", HEDGE_X, PARCEL_Z, HEDGE_X / 2, 0);
  const south = parcelIn(px, add(pz, 1));
  const northEdge = lt(south.v, 2);
  const treeLine = mul(northEdge, lt(draw("treeLine", south.key), 0.3));
  const slot = floor(div(south.u, HEDGE_X));
  const lineTrees = b.keep(slots, "hedgeTreeSlots", mul(treeLine, lt(abs(sub(mod(slot, HEDGE_TREE_EVERY), 1)), 0.5)));
  const keyedTrees = b.sow(b.attr(lineTrees, "hedgeTreeKey", "key", latticeKey(), 3), "hedgeTree", 1);
  // Broadleaves, whatever the forest on the hill behind is.
  const treed = b.attr(onFarmland(b, keyedTrees, "hedgeTree", 0.6, 15), "hedgeTreeLeafy", "leafy", 1);
  if (!drawHedges) return treed;

  // The hedge itself: one plant per two slots, drawn out along its edge
  // until it meets the next, under every tree line and along most other
  // north edges.
  const north = b.attr(
    b.keep(
      b.farmLattice("hedgeNorth", HEDGE_X * 2, PARCEL_Z, HEDGE_X, 0),
      "hedgeNorthPlanted",
      max(treeLine, mul(northEdge, lt(draw("hedgeN", south.key), 0.55))),
    ),
    "hedgeNorthRuns",
    "runX",
    1,
  );
  // West edges: the lattice holds every parcel's, and only a field's is planted.
  const east = parcelIn(add(px, 1), pz);
  const west = b.attr(
    b.keep(
      b.farmLattice("hedgeWest", PARCEL_X, HEDGE_Z * 2, 0, HEDGE_Z),
      "hedgeWestPlanted",
      mul(mul(lt(east.u, 2), gt(east.v, 9)), lt(draw("hedgeW", east.key), 0.55)),
    ),
    "hedgeWestRuns",
    "runX",
    0,
  );
  const both = g.add(mergePoints, {}, "hedgePlants");
  g.connect(north, "out", both, "in");
  g.connect(west, "out", both, "in");
  const runX = attribute("runX");
  const grown = onFarmland(b, b.sow(b.attr(both, "hedgeKey", "key", latticeKey(), 3), "hedge", runX), "hedge");
  // The bush is a low mound, two and a half times as wide as it is tall:
  // a hedge is that drawn out along its edge and stood up.
  const thick = between("s", 2.7, 3.4);
  const sized = b.attr(
    grown,
    "hedgeSize",
    "scale",
    vec(select(runX, HEDGE_X * 4.2, HEDGE_Z * 4.2), between("t", 7, 8.8), thick),
    3,
  );
  const shade = between("sh", 0.62, 0.86);
  const tinted = b.attr(b.attr(sized, "hedgeTurn", "rot", yawAlongRun(), 4), "hedgeTint", "tint", vec(mul(shade, 0.8), shade, mul(shade, 0.7)), 3);
  // Sunk by what a 10 u run can differ from the ground under its ends on a
  // farmed slope, so the downhill end is still in the earth.
  b.spawn(b.drop(tinted, "hedge", -0.8), "hedgerows", "bush");
  return treed;
}

/** Farm tracks: a dirt strip inside the north edge of some fields, and of every field with a farmstead. */
function farmTracks(b: Builder): void {
  const pieces = 20;
  const len = PARCEL_X / pieces;
  const lat = b.farmLattice("trackLattice", len, PARCEL_Z, len / 2, TRACK_V);
  const parcel = parcelIn(component(position(), 0), component(position(), 2));
  const wanted = b.keep(
    lat,
    "tracksWanted",
    mul(lt(parcel.v, PARCEL_Z), max(lt(draw("track", parcel.key), 0.25), hasStead(parcel.key))),
  );
  const run = attribute("run", 3);
  const lie = layOnGround(
    b,
    onFarmland(b, b.sow(wanted, "track", 1), "track"),
    "track",
    component(run, 0),
    component(run, 1),
    mul(component(run, 2), len),
    TRACK_W,
  );
  const sized = b.attr(lie.laid, "trackSize", "scale", vec(TRACK_W, 2, lie.run), 3);
  const tinted = b.attr(sized, "trackTint", "tint", vec(0.56, 0.48, 0.36), 3);
  b.spawn(b.move(tinted, "trackGround", vec(0, add(lie.level, 0.04), 0)), "roadsTrack", "slab");
}

/**
 * Farmsteads: a barn, a house and a silo in the corner of one field in
 * four. The yard is levelled to the lowest ground under it, so the walls
 * go into a slope rather than hang over it, and a corner too steep for
 * that is left empty.
 */
function farmsteads(b: Builder): void {
  const lat = b.farmLattice("steadLattice", PARCEL_X, PARCEL_Z, 0, 0, STEAD_U);
  const parcel = parcelIn(add(component(position(), 0), 1), add(component(position(), 2), 1));
  const corners = b.keep(lat, "steadCorners", mul(mul(lt(parcel.u, 2), lt(parcel.v, 2)), hasStead(parcel.key)));
  const placed = b.move(corners, "steadPlace", vec(STEAD_U, 0, STEAD_V));
  const keyed = b.attr(placed, "steadKey", "key", latticeKey(), 3);
  const farmed = onFarmland(b, b.sow(keyed, "stead", 1), "stead");
  // The yard lies along its field: 15 each way down its length, 6 across.
  const tx = component(attribute("run", 3), 0);
  const tz = component(attribute("run", 3), 1);
  const e = probe(b, farmed, "steadEast", "hE", mul(tx, 15), mul(tz, 15));
  const w = probe(b, e, "steadWest", "hW", mul(tx, -15), mul(tz, -15));
  const n = probe(b, w, "steadNorth", "hN", mul(tz, 6), mul(tx, -6));
  const s = probe(b, n, "steadSouth", "hS", mul(tz, -6), mul(tx, 6));
  // `h` is the last probe's; the four of them bound the yard.
  const level = b.keep(
    s,
    "steadsLevel",
    mul(lt(abs(sub(attribute("hE"), attribute("hW"))), 3), lt(abs(sub(attribute("hN"), attribute("hS"))), 1.5)),
  );
  const floored = b.attr(
    level,
    "steadFloor",
    "floor",
    sub(min(min(attribute("hE"), attribute("hW")), min(attribute("hN"), attribute("hS"))), 0.2),
  );
  const barn = palette(roll("barn"), [
    [0.56, 0.24, 0.19],
    [0.46, 0.33, 0.24],
    [0.66, 0.63, 0.57],
    [0.4, 0.43, 0.38],
  ]);
  const here = { x: 0, z: 0 };
  const cream: readonly [number, number, number] = [0.86, 0.82, 0.72];
  const steel: readonly [number, number, number] = [0.66, 0.68, 0.7];
  b.spawn(
    boxes(
      b,
      "steadBuilt",
      floored,
      [
        { at: [-8, 0, 0], size: [13, 5.4, 8.6], tint: cream, own: 1 },
        { at: [9.5, 0, 1.5], size: [8, 3.9, 7], tint: cream },
        { at: [-17.6, 0, -1.5], size: [2.6, 8.2, 2.6], tint: steel },
        { at: [12.4, 3.9, 3.2], size: [0.7, 3.4, 0.7], tint: [0.45, 0.3, 0.26] },
      ],
      attribute("floor"),
      here,
      barn,
      true,
    ),
    "farmsteads",
    "body",
  );
  b.spawn(
    boxes(
      b,
      "steadRoofed",
      floored,
      [
        { at: [-8, 5.4, 0], size: [13.7, 3.1, 9.4], tint: [0.36, 0.33, 0.31] },
        { at: [9.5, 3.9, 1.5], size: [8.7, 2.5, 7.8], tint: [0.5, 0.25, 0.19] },
        { at: [-17.6, 8.2, -1.5], size: [3, 1.1, 3], tint: steel },
      ],
      attribute("floor"),
      here,
      undefined,
      true,
    ),
    "farmsteadRoofs",
    "roof",
  );
  // Two trees by the house, on the yard's own level.
  const yardTrees = boxes(
    b,
    "steadTree",
    floored,
    [
      { at: [17.5, 0, -4], size: [6.4, 8.6, 6.4], tint: [0.84, 0.95, 0.78] },
      { at: [1, 0, 7.5], size: [5.4, 7.2, 5.4], tint: [0.9, 0.98, 0.8] },
    ],
    attribute("floor"),
    here,
    undefined,
    true,
  );
  b.townTrees.push(yardTrees);
}

/**
 * Crop rows: a field's crop drilled down its length or across it, each row
 * a run of low ridges that take the slope of the ground between their own
 * two ends. A field of pasture has none, and a
 * strip the ground is too steep for is left out.
 */
function cropRows(b: Builder): void {
  const g = b.g;
  // Rows along a field: strips 10 long, 4 apart. Rows down it: 10.5 long, 4 apart.
  const along = b.attr(b.farmLattice("cropAlong", 10, 4, 5, 2), "cropAlongFlag", "rowX", 1);
  const across = b.attr(b.farmLattice("cropAcross", 4, 10.5, 2, 5.25), "cropAcrossFlag", "rowX", 0);
  const all = g.add(mergePoints, {}, "cropStrips");
  g.connect(along, "out", all, "in");
  g.connect(across, "out", all, "in");

  const parcel = parcelIn(component(position(), 0), component(position(), 2));
  const rowX = attribute("rowX");
  const drilledAlong = lt(draw("drill", parcel.key), 0.6);
  const inField = select(
    rowX,
    mul(mul(gt(parcel.u, 14), lt(parcel.u, sub(parcel.wide, 14))), mul(gt(parcel.v, 12), lt(parcel.v, sub(parcel.deep, 4)))),
    mul(mul(gt(parcel.u, 9), lt(parcel.u, sub(parcel.wide, 9))), mul(gt(parcel.v, 12), lt(parcel.v, sub(parcel.deep, 12)))),
  );
  const yard = mul(hasStead(parcel.key), mul(lt(parcel.u, STEAD_U + 23), lt(parcel.v, STEAD_V + 13)));
  const stands = lookup(cropIndex(parcel.key), CROPS.map((c) => c.rows));
  const wanted = b.keep(
    all,
    "cropStripsWanted",
    mul(mul(lt(abs(sub(rowX, drilledAlong)), 0.5), inField), mul(gt(stands, 0), sub(1, yard))),
  );
  // Everything a strip reads of its field is settled before it is sown.
  const keyed = b.attr(wanted, "cropKey", "key", latticeKey(), 3);
  const tall = b.attr(keyed, "cropTall", "tall", mul(stands, between("t", 0.85, 1.15)));
  const shade = between("sh", 0.7, 0.86);
  const tinted = b.attr(tall, "cropTint", "tint", mul(cropLookup(parcel.key, CROPS.map((c) => c.color)), shade), 3);
  const farmed = onFarmland(b, b.sow(tinted, "crop", rowX), "crop");

  const run = attribute("run", 3);
  const tx = component(run, 0);
  const tz = component(run, 1);
  const len = mul(select(rowX, 10, 10.5), component(run, 2));
  // The ground is read under both ends, so neither hangs in the air where
  // the slope changes under the strip (the foot of a town's levelled
  // ground is such a place).
  const half = mul(len, 0.5);
  const ahead = probe(b, farmed, "cropAhead", "hA", mul(tx, half), mul(tz, half));
  const behind = probe(b, ahead, "cropBehind", "hB", mul(tx, mul(half, -1)), mul(tz, mul(half, -1)));
  const rise = sub(attribute("hA"), attribute("hB"));
  const gentle = b.keep(behind, "cropStripsGentle", lt(abs(rise), 2.2));
  // A row is a ridge: the gable, laid with its ridge down the row.
  const laid = g.add(
    orientAlongVector,
    { direction: vec(mul(tx, len), rise, mul(tz, len)), axis: "+x" },
    "cropLie",
  );
  g.connect(gentle, "out", laid, "in");
  const ridge = sqrt(add(mul(len, len), mul(rise, rise)));
  const sized = b.attr(laid, "cropSize", "scale", vec(ridge, add(attribute("tall"), 0.12), add(2.2, mul(attribute("tall"), 0.7))), 3);
  const level = mul(add(attribute("hA"), attribute("hB")), 0.5);
  b.spawn(b.move(sized, "cropGround", vec(0, sub(level, 0.12), 0)), "crops", "roof");
}

/** A number in [0, 1) that belongs to the nearest town, one per `tag`: its character. */
function townRoll(tag: string): Field {
  return draw(`town:${tag}`, vec(floor(mul(component(attribute("site", 3), 2), 65536)), 0, 0));
}

/** Wall colours, warm to cool; a town draws from a window of neighbours. */
const WALLS: readonly (readonly [number, number, number])[] = [
  [0.83, 0.72, 0.5],
  [0.86, 0.8, 0.68],
  [0.78, 0.62, 0.48],
  [0.66, 0.42, 0.34],
  [0.9, 0.87, 0.82],
  [0.74, 0.76, 0.72],
  [0.62, 0.66, 0.7],
];
/** Roof colours: tile, thatch, slate, moss. */
const ROOFS: readonly (readonly [number, number, number])[] = [
  [0.66, 0.33, 0.21],
  [0.55, 0.22, 0.17],
  [0.47, 0.29, 0.2],
  [0.6, 0.5, 0.32],
  [0.38, 0.36, 0.34],
  [0.3, 0.33, 0.39],
  [0.31, 0.38, 0.31],
];
/** How much of a palette one town's houses range over. */
const PALETTE_WINDOW = 0.45;

/** A town's own stretch of a palette: where its character puts it, and each lot's draw within that. */
function townPalette(table: readonly (readonly [number, number, number])[], townTag: string, lotTag: string): Field {
  return palette(add(mul(townRoll(townTag), 1 - PALETTE_WINDOW), mul(roll(lotTag), PALETTE_WINDOW)), table);
}

/**
 * The lots of a town, both sides of every east-west street inside its
 * outline, off its square and off its main street. `houses` are the built
 * ones, standing on the town's ground and carrying `storeys`, `w`, `d`,
 * `tall`, `pitch`; `vacant` are the rest. Both carry `key`, `facing` and
 * `core`: 1 at the middle of town, 0 at its edge.
 *
 * Density falls from the middle. The core is three storeys of wide fronts
 * that nearly meet across the lot line, hardly a gap in the row; the edge
 * is cottages with as many empty plots as full ones.
 */
function townLots(b: Builder): { houses: NodeHandle; vacant: NodeHandle } {
  const setback = ROAD_W / 2 + 10;
  const slots: [number, number, number][] = [];
  for (let dx = -2 * LOT; dx <= 2 * LOT; dx += LOT) {
    // +1: the street is to the south (+z) of the lot; -1: to the north.
    slots.push([dx, -setback, 1], [dx, setback, -1]);
  }
  const inside = b.keep(b.perBlock("lot", 0, slots), "lotsOffSquare", sub(1, b.F.inSquare));
  const offAvenue = b.keep(b.nearRoad(inside, "lot", AVENUE_CLEAR, 1), "lotsOffAvenue", lt(attribute("road"), 0.5));
  const keyed = b.attr(offAvenue, "lotKey", "key", latticeKey(), 3);
  const cored = b.attr(keyed, "lotCore", "core", sub(1, smoothstep(0.15, 0.7, b.F.townT)));
  const grounded = b.move(cored, "lotGround", vec(0, component(attribute("site", 3), 0), 0));

  // A dense town fills more of its edge; every town fills its middle.
  const core = attribute("core");
  const filled = lerp(add(0.4, mul(townRoll("density"), 0.3)), 0.97, sub(1, smoothstep(0.35, 1, b.F.townT)));
  const taken = b.attr(grounded, "lotTaken", "taken", lt(roll("vacant"), filled));
  const vacant = b.keep(taken, "lotsVacant", lt(attribute("taken"), 0.5));
  const occupied = b.keep(taken, "lotsBuilt", gt(attribute("taken"), 0.5));

  const storeys = add(
    1,
    add(gt(add(roll("st"), mul(core, 0.75)), 0.62), gt(add(roll("st2"), mul(core, 0.8)), 1.05)),
  );
  const st = b.attr(occupied, "storeys", "storeys", storeys);
  const w = b.attr(st, "houseWidth", "w", add(between("w", 6.5, 9), mul(core, between("w", 4.5, 9))));
  const d = b.attr(w, "houseDepth", "d", add(between("d", 7, 9), mul(core, 0.5)));
  const tall = b.attr(d, "houseHeight", "tall", add(mul(attribute("storeys"), 2.9), 0.5));
  // A wide town house carries a shallower roof than a cottage.
  const houses = b.attr(tall, "roofPitch", "pitch", mul(between("pitch", 1.8, 3.1), sub(1, mul(core, 0.3))));
  return { houses, vacant };
}

/** The top of a street's carriageway and of its pavement above a town's ground. */
const STREET_TOP = 0.05;
const PAVEMENT_TOP = 0.17;

/**
 * A town's streets as flat slabs, cut into pieces a lot long so the edge of
 * town can be as ragged as its outline: each piece stands or not on its own
 * reading of `edge`, a street's margin past the houses. `pavements` adds
 * the two strips beside every piece, stopping short of each crossing.
 */
function townStreets(b: Builder, pavements: boolean): void {
  const g = b.g;
  const lay = (up: NodeHandle, id: string, top: number): NodeHandle =>
    b.move(up, id, vec(0, add(component(attribute("site", 3), 0), top - 0.1), 0));
  const asphalt: readonly [number, number, number] = [0.22, 0.22, 0.24];
  const paving: readonly [number, number, number] = [0.62, 0.6, 0.56];
  const walk = ROAD_W / 2 + 0.75;
  /** How far a pavement stops from the centre of the street it meets. */
  const corner = ROAD_W / 2 + 1.5;
  const merged = (id: string, parts: readonly NodeHandle[]): NodeHandle => {
    const node = g.add(mergePoints, {}, id);
    for (const part of parts) g.connect(part, "out", node, "in");
    return node;
  };

  // East-west pieces, five to a block; north-south pieces, two to a block.
  const pieceZ = BLOCK_Z / 2;
  const ew = b.perBlock(
    "ew",
    STREET_MARGIN,
    [-2, -1, 0, 1, 2].map((i) => [i * LOT, 0] as const),
  );
  const ns = b.perBlock("ns", STREET_MARGIN, [
    [-BLOCK_X / 2, -pieceZ / 2],
    [-BLOCK_X / 2, pieceZ / 2],
  ]);
  const ewRoad = b.attr(ew, "ewSize", "scale", vec(LOT, 1, ROAD_W), 3);
  const nsRoad = b.attr(ns, "nsSize", "scale", vec(ROAD_W, 1, pieceZ), 3);
  const roads = b.attr(merged("streetPieces", [ewRoad, nsRoad]), "streetTint", "tint", vec(...asphalt), 3);
  b.spawn(lay(roads, "streetGround", STREET_TOP), "roadsTown", "slab");
  if (!pavements) return;

  // A piece that touches a crossing gives up `corner` of its pavement there.
  const px = component(position(), 0);
  const pz = component(position(), 2);
  const inBlockX = sub(px, mul(floor(div(px, BLOCK_X)), BLOCK_X));
  const firstX = lt(inBlockX, LOT);
  const lastX = gt(inBlockX, BLOCK_X - LOT);
  const ewLen = sub(LOT, mul(add(firstX, lastX), corner));
  const ewShift = mul(sub(firstX, lastX), corner / 2);
  const ewWalk = b.attr(ew, "ewWalkSize", "scale", vec(ewLen, 1, 1.5), 3);
  const inBlockZ = sub(pz, mul(floor(div(pz, BLOCK_Z)), BLOCK_Z));
  const firstZ = lt(inBlockZ, pieceZ);
  const nsShift = mul(sub(mul(firstZ, 2), 1), corner / 2);
  const nsWalk = b.attr(ns, "nsWalkSize", "scale", vec(1.5, 1, pieceZ - corner), 3);
  const strips = merged("pavementStrips", [
    b.move(ewWalk, "ewWalkNorth", vec(ewShift, 0, -walk)),
    b.move(ewWalk, "ewWalkSouth", vec(ewShift, 0, walk)),
    b.move(nsWalk, "nsWalkWest", vec(-walk, 0, nsShift)),
    b.move(nsWalk, "nsWalkEast", vec(walk, 0, nsShift)),
  ]);
  b.spawn(lay(b.attr(strips, "pavementTint", "tint", vec(...paving), 3), "pavementGround", PAVEMENT_TOP), "pavement", "slab");
}

type SquarePart = BoxPart;

/**
 * Parts placed on the square of every town whose point is in this cell,
 * standing on the town's ground; offsets are from the square's centre.
 */
function onSquare(b: Builder, id: string, parts: readonly SquarePart[], townTint?: Field): NodeHandle {
  if (b.towns === undefined) throw new Error("planet levels: onSquare before the town list");
  const here = b.squareTowns ?? (b.squareTowns = b.clip(b.towns, "townsOwned"));
  const plan = attribute("plan", 4);
  return boxes(
    b,
    id,
    here,
    parts,
    component(attribute("site", 3), 0),
    {
      x: sub(component(plan, 0), component(position(), 0)),
      z: sub(component(plan, 1), component(position(), 2)),
    },
    townTint,
  );
}

/** The top of a square's paving above the town's ground: over every street and pavement it covers. */
const SQUARE_TOP = 0.3;
/**
 * The town hall, on the north lot row of the square: a hall 24 x 10 with
 * its ridge along the street, and a clock tower flush against its west end.
 */
const HALL = { x: 3, z: -13.5, w: 24, d: 10, tall: 6.2, roof: 3 } as const;
const TOWER = { x: -11.75, z: -11.25, w: 5.5, tall: 9.4, cap: 2.6 } as const;
const STONE: readonly [number, number, number] = [0.72, 0.7, 0.66];

/** The hall's walls and roof take the town's character. */
function hallWall(): Field {
  return palette(townRoll("hallWall"), WALLS);
}
function hallRoof(): Field {
  return palette(townRoll("roofs"), ROOFS);
}

/**
 * The square as it reads from across town: its paving, the hall and its
 * tower, a monument on the south side, and a tree at each corner.
 */
function townSquare(b: Builder): void {
  // Paving: 6 x 5 flags (a `lookup` table holds 32), the row the street runs through laid darker so the
  // street still reads as crossing the square.
  const cols = 6;
  const rows = 5;
  const fx = (SQUARE_HALF_X * 2) / cols;
  const fz = (SQUARE_HALF_Z * 2) / rows;
  const flags: SquarePart[] = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const light = (i + j) % 2 === 0 ? 1 : 0.93;
      const tone = j === (rows - 1) / 2 ? 0.74 : light;
      flags.push({
        at: [-SQUARE_HALF_X + fx * (i + 0.5), SQUARE_TOP - 0.1, -SQUARE_HALF_Z + fz * (j + 0.5)],
        size: [fx - 0.14, 1, fz - 0.14],
        tint: [SQUARE_COLOR[0] * tone, SQUARE_COLOR[1] * tone, SQUARE_COLOR[2] * tone],
      });
    }
  }
  b.spawn(onSquare(b, "squareFlag", flags), "pavementSquare", "slab");

  const base = SQUARE_TOP;
  b.spawn(
    onSquare(
      b,
      "squareBuilt",
      [
        { at: [HALL.x, 0, HALL.z], size: [HALL.w, HALL.tall, HALL.d], tint: STONE, own: 1 },
        { at: [TOWER.x, 0, TOWER.z], size: [TOWER.w, TOWER.tall, TOWER.w], tint: STONE, own: 0.6 },
        // The monument: two steps and a needle, on the south lot row.
        { at: [0, base, 13], size: [7, 0.45, 7], tint: STONE },
        { at: [0, base + 0.45, 13], size: [4.4, 0.55, 4.4], tint: [0.64, 0.62, 0.59] },
        { at: [0, base + 1, 13], size: [1, 4.6, 1], tint: [0.8, 0.78, 0.72] },
        // The hall's steps.
        { at: [HALL.x, base, HALL.z + HALL.d / 2 + 0.9], size: [8, 0.3, 1.8], tint: STONE },
      ],
      hallWall(),
    ),
    "hall",
    "body",
  );
  b.spawn(
    onSquare(
      b,
      "squareRoofed",
      [
        // No overhang at the gable ends: the west one is the tower's wall.
        { at: [HALL.x, HALL.tall, HALL.z], size: [HALL.w, HALL.roof, HALL.d + 0.9], tint: STONE, own: 1 },
        { at: [TOWER.x, TOWER.tall, TOWER.z], size: [TOWER.w + 0.6, TOWER.cap, TOWER.w + 0.6], tint: STONE, own: 1 },
      ],
      hallRoof(),
    ),
    "hallRoofs",
    "roof",
  );

  const corners: SquarePart[] = [];
  for (const cx of [-1, 1]) {
    for (const cz of [-1, 1]) {
      corners.push({
        at: [cx * (SQUARE_HALF_X - 9), base, cz * (SQUARE_HALF_Z - 6.5)],
        size: [5.6, 7.6, 5.6],
        tint: [0.86, 0.92, 0.78],
      });
    }
  }
  b.townTrees.push(b.attr(onSquare(b, "squareTree", corners), "squareTreeTurn", "rot", yaw(0), 4));
}

/** Everything a town planted, as one output of one asset. */
function spawnTownTrees(b: Builder): void {
  const all = b.g.add(mergePoints, {}, "townPlanting");
  for (const cloud of b.townTrees) b.g.connect(cloud, "out", all, "in");
  b.spawn(all, "townTrees", "birch");
}

// --- region ------------------------------------------------------------

function makeRegion(F: PlanetFields): LevelDef {
  const b = new Builder(F);
  const townsIn = townInput(b);
  roadInput(b, true);
  const plane = b.terrain(RUNGS[1].cellSize, PATCH);

  // Canopy: one mound per 50 u of forest. The district level replaces it
  // with trees, so this is drawn through the holed material.
  const lat = b.lattice("canopyLattice", CANOPY_PITCH, CANOPY_PITCH, CANOPY_PITCH / 2, CANOPY_PITCH / 2);
  const keyed = b.attr(lat, "canopyKey", "key", latticeKey(), 3);
  const jittered = b.move(keyed, "canopyJitter", vec(between("jx", -12, 12), 0, between("jz", -12, 12)));
  const likely = b.keep(b.climate(jittered, "canopy"), "canopyCandidates", gt(attribute("wood"), CANOPY_COVER));
  // A mound is 100 u and more across: clear of a road by half of that, so
  // the road is a cutting through the canopy and not a seam under it.
  const routed = b.nearRoad(b.outlineOf(b.base(likely, "canopy"), "canopy"), "canopy", 52, 4);
  const used = b.landUse(b.ground(routed, "canopy"), "canopy");
  const stands = b.keep(used, "canopyStands", gt(attribute("forest"), CANOPY_COVER));
  const size = b.attr(stands, "canopySize", "scale", vec(between("w", 100, 125), between("t", 30, 42), between("w2", 100, 125)), 3);
  const shade = between("shade", 0.75, 1.05);
  const tinted = b.attr(size, "canopyTint", "tint", vec(mul(shade, 0.17), mul(shade, 0.37), mul(shade, 0.16)), 3);
  b.spawn(b.drop(tinted, "canopy", -3), "canopy", "canopy");

  // The town, until the district level arrives: the SAME lots, each one a
  // box the size of its house and the colour of its roof, greyed by the
  // distance it is seen from; the same streets, without their pavements;
  // the hall and its tower as two boxes.
  const haze: readonly [number, number, number] = [0.62, 0.6, 0.57];
  const { houses } = townLots(b);
  const boxed = b.attr(
    houses,
    "blockSize",
    "scale",
    vec(attribute("w"), add(attribute("tall"), mul(attribute("pitch"), 0.5)), attribute("d")),
    3,
  );
  const roofed = b.attr(boxed, "blockTint", "tint", lerp(townPalette(ROOFS, "roofs", "roof"), [...haze], 0.25), 3);
  const hall = onSquare(
    b,
    "blockHall",
    [
      { at: [HALL.x, 0, HALL.z], size: [HALL.w, HALL.tall + HALL.roof / 2, HALL.d], tint: haze, own: 0.7 },
      { at: [TOWER.x, 0, TOWER.z], size: [TOWER.w, TOWER.tall + TOWER.cap / 2, TOWER.w], tint: haze, own: 0.7 },
    ],
    hallRoof(),
  );
  const blocks = b.g.add(mergePoints, {}, "blocksAndHall");
  b.g.connect(roofed, "out", blocks, "in");
  b.g.connect(hall, "out", blocks, "in");
  b.spawn(blocks, "blocks", "body");
  townStreets(b, false);

  return boundedLevel(b, RUNGS[1], townsIn, plane);
}

// --- district ----------------------------------------------------------

function makeDistrict(F: PlanetFields): LevelDef {
  const b = new Builder(F);
  const townsIn = townInput(b);
  roadInput(b, true);
  const plane = b.terrain(RUNGS[2].cellSize, PATCH);

  // Trees, as far stand-ins: the street level redraws them. Inside a forest
  // one instance is a clump of four (the page's `treeFar`), as wide as the
  // ground they share and as tall as the near ones; a tree of a hedge line
  // or a lone one is drawn the way the street level draws it.
  const stand = b.g.add(mergePoints, {}, "treesAndTreeLines");
  b.g.connect(trees(b, 0, 2), "out", stand, "in");
  b.g.connect(hedgerows(b, true), "out", stand, "in");
  const single = max(attribute("leafy"), lt(attribute("forest"), 0.2));
  const alone = b.attr(b.keep(stand, "treesSingle", single), "treesGrown", "small", 0);
  b.spawn(b.drop(dressTrees(b, alone), "single"), "loneTrees", "pine", "species");
  const clumps = b.keep(stand, "treeClumps", sub(1, single));
  const spread = mul(between("size", 0.94, 1.06), TREE_PITCH * 2);
  const tall = mul(between("tall", 12, 15.4), stunted());
  const turned = b.attr(b.attr(clumps, "farSize", "scale", vec(spread, tall, spread), 3), "farTurn", "rot", yaw(between("yaw", 0, 6.283)), 4);
  const farTint = b.attr(turned, "farTint", "tint", mul(vec(...FOREST_GREEN), between("shade", 0.72, 1.08)), 3);
  b.spawn(b.drop(farTint, "far"), "trees", "treeFar");

  townStreets(b, true);
  // Seen from a distance, over a mesh four times coarser than the street's:
  // thick, and proud of the ground by the error that mesh can make.
  highway(b, 4, 0.1, 1.4, true);

  const { houses, vacant } = townLots(b);
  const body = b.attr(houses, "bodySize", "scale", vec(attribute("w"), attribute("tall"), attribute("d")), 3);
  b.spawn(b.attr(body, "bodyTint", "tint", townPalette(WALLS, "walls", "wall"), 3), "houses", "body");
  const roof = b.attr(houses, "roofSize", "scale", vec(add(attribute("w"), 0.8), attribute("pitch"), add(attribute("d"), 0.8)), 3);
  const roofUp = b.move(roof, "roofLift", vec(0, attribute("tall"), 0));
  b.spawn(b.attr(roofUp, "roofTint", "tint", townPalette(ROOFS, "roofs", "roof"), 3), "roofs", "roof");

  // Trees the town planted. They belong to the lot's own lattice, so they
  // keep clear of the house, the fences and each other by construction:
  // one behind a house (most houses at the edge of town, fewer in the
  // middle of it), one in half the front gardens, and one on most of the
  // empty plots, which is what makes the edge of town green.
  const street = attribute("facing");
  const core = attribute("core");
  const turn = (up: NodeHandle, id: string): NodeHandle =>
    b.attr(up, `${id}Turn`, "rot", yaw(between("yaw", 0, 6.283)), 4);
  const gardenTree = b.keep(houses, "gardensPlanted", lt(roll("garden"), lerp(0.92, 0.4, core)));
  const gardenAt = b.move(
    gardenTree,
    "gardenPlace",
    vec(between("gx", -4, 4), 0, mul(street, between("gz", -9, -11))),
  );
  const gardenSize = b.attr(
    gardenAt,
    "gardenSize",
    "scale",
    vec(between("gs", 5, 7), between("gt", 5.5, 8), between("gs", 5, 7)),
    3,
  );
  b.townTrees.push(
    b.attr(
      turn(gardenSize, "garden"),
      "gardenTint",
      "tint",
      vec(between("sh", 0.8, 1.05), between("sh", 0.8, 1.05), 0.85),
      3,
    ),
  );
  const frontTree = b.keep(houses, "frontsPlanted", lt(roll("front"), 0.5));
  const frontAt = b.move(frontTree, "frontPlace", vec(5, 0, mul(street, ROAD_W / 2 + 10 - 6.7)));
  const frontSize = b.attr(
    frontAt,
    "frontSize",
    "scale",
    vec(between("fs", 3.6, 4.4), between("ft", 4.5, 6), between("fs", 3.6, 4.4)),
    3,
  );
  b.townTrees.push(
    b.attr(
      turn(frontSize, "front"),
      "frontTint",
      "tint",
      vec(between("sh", 0.85, 1.1), between("sh", 0.9, 1.1), 0.8),
      3,
    ),
  );
  const plotTree = b.keep(vacant, "plotsPlanted", lt(roll("plot"), lerp(0.8, 0.25, core)));
  const plotAt = b.move(plotTree, "plotPlace", vec(between("px", -5, 5), 0, between("pz", -5, 5)));
  const plotSize = b.attr(
    plotAt,
    "plotSize",
    "scale",
    vec(between("ps", 6, 8.5), between("pt", 7, 10.5), between("ps", 6, 8.5)),
    3,
  );
  b.townTrees.push(
    b.attr(
      turn(plotSize, "plot"),
      "plotTint",
      "tint",
      vec(between("sh", 0.74, 1), between("sh", 0.8, 1.02), 0.78),
      3,
    ),
  );

  farmTracks(b);
  farmsteads(b);
  townSquare(b);
  spawnTownTrees(b);

  return boundedLevel(b, RUNGS[2], townsIn, plane);
}

// --- street ------------------------------------------------------------

function makeStreet(F: PlanetFields): LevelDef {
  const b = new Builder(F);
  const townsIn = townInput(b);
  roadInput(b, false);
  const plane = b.terrain(RUNGS[3].cellSize, PATCH);

  // The trees themselves. Cooked with a halo so the undergrowth below can
  // keep clear of a trunk that belongs to the cell next door.
  const wide = trees(b, TREE_PITCH);
  const mine = b.g.add(mergePoints, {}, "treesAndTreeLines");
  b.g.connect(b.clip(wide, "treesOwned"), "out", mine, "in");
  b.g.connect(hedgerows(b, false), "out", mine, "in");
  b.spawn(b.drop(dressTrees(b, mine), "tree"), "trees", "pine", "species");
  cropRows(b);

  // The understory. Saplings stand in the gaps of the tree lattice, on the
  // same lattice shifted by half its pitch, and only where the nearest
  // trunk is a full 4 u away; among themselves the pitch keeps them apart.
  const young = b.lattice("saplingLattice", TREE_PITCH, TREE_PITCH, TREE_PITCH / 2, TREE_PITCH / 2, TREE_PITCH / 2);
  const youngKey = b.attr(young, "saplingKey", "key", latticeKey(), 3);
  const youngWanted = b.keep(b.climate(youngKey, "sapling"), "saplingCandidates", lt(roll("grow"), mul(attribute("wood"), 0.6)));
  const youngLikely = b.move(youngWanted, "saplingJitter", vec(between("jx", -1.5, 1.5), 0, between("jz", -1.5, 1.5)));
  const youngUsed = b.landUse(
    b.ground(
      b.nearRoad(b.outlineOf(b.base(youngLikely, "sapling"), "sapling"), "sapling", HIGHWAY_W / 2 + 5, 3),
      "sapling",
    ),
    "sapling",
  );
  const youngGrown = b.keep(youngUsed, "saplingsGrown", lt(roll("grow"), mul(attribute("forest"), 0.6)));
  const trunkGap = b.g.add(sampleNearestPoint, { distanceAttr: "treeDist" }, "saplingTrunkDistance");
  b.g.connect(youngGrown, "out", trunkGap, "in");
  b.g.connect(wide, "out", trunkGap, "source");
  const saplings = b.attr(
    b.attr(b.keep(trunkGap, "saplingsClear", gt(attribute("treeDist"), 4)), "saplingAlpine", "alpine", F.alpine),
    "saplingSmall",
    "small",
    1,
  );
  b.g.connect(b.clip(saplings, "saplingsOwned"), "out", mine, "in");
  const trunks = b.g.add(mergePoints, {}, "trunks");
  b.g.connect(wide, "out", trunks, "in");
  b.g.connect(saplings, "out", trunks, "in");

  // The forest floor: bushes, thick under a closed stand, clear of every trunk.
  const floorLat = b.lattice("floorLattice", 5, 5, 2.5, 2.5);
  const fk = b.attr(floorLat, "floorKey", "key", latticeKey(), 3);
  // The climate is read on the lattice, before the jitter: it does not turn in 1.4 u.
  const fc = b.keep(b.climate(fk, "floor"), "floorCandidates", lt(roll("grow"), mul(attribute("wood"), 0.5)));
  const fl = b.move(fc, "floorJitter", vec(between("jx", -1.4, 1.4), 0, between("jz", -1.4, 1.4)));
  const fu = b.landUse(
    b.ground(
      b.nearRoad(b.outlineOf(b.base(fl, "floor"), "floor"), "floor", HIGHWAY_W / 2 + 2, 2),
      "floor",
    ),
    "floor",
  );
  const growth = b.keep(fu, "floorKept", lt(roll("grow"), mul(attribute("forest"), 0.5)));
  const clear = b.g.add(sampleNearestPoint, { distanceAttr: "treeDist" }, "trunkDistance");
  b.g.connect(growth, "out", clear, "in");
  b.g.connect(trunks, "out", clear, "source");
  const apart = b.keep(clear, "clearOfTrunks", gt(attribute("treeDist"), 2.2));
  const fs = b.attr(apart, "floorSize", "scale", vec(between("s", 2.4, 3.8), between("t", 2.2, 4.2), between("s", 2.4, 3.8)), 3);
  const ft = b.attr(b.attr(fs, "floorTurn", "rot", yaw(between("yaw", 0, 6.283)), 4), "floorTint", "tint", vec(between("sh", 0.75, 1.05), between("sh", 0.75, 1.05), between("sh", 0.7, 0.95)), 3);
  b.spawn(b.drop(ft, "floor"), "undergrowth", "bush");

  highway(b, 8, -0.1, 0.5);

  // --- the town up close ----------------------------------------------
  const { houses: lots } = townLots(b);
  const street = attribute("facing"); // +1: the street is to the south (+z); -1: to the north
  const front = mul(street, mul(attribute("d"), 0.5));
  const trim: readonly [number, number, number] = [0.25, 0.2, 0.17];
  const glass: readonly [number, number, number] = [0.2, 0.27, 0.33];
  const fitting = (id: string, offset: Field, size: Field, tint: readonly [number, number, number], only?: Field): void => {
    const src = only === undefined ? lots : b.keep(lots, `${id}Storey`, only);
    const sized = b.attr(src, `${id}Size`, "scale", size, 3);
    b.spawn(b.attr(b.move(sized, `${id}Place`, offset), `${id}Tint`, "tint", vec(...tint), 3), id, "body");
  };
  fitting("doors", vec(0, 0, add(front, mul(street, 0.02))), vec(1.05, 2.1, 0.14), trim);
  const quarter = mul(attribute("w"), 0.29);
  fitting("windowsLeft", vec(mul(quarter, -1), 1.0, front), vec(1.2, 1.25, 0.12), glass);
  fitting("windowsRight", vec(quarter, 1.0, front), vec(1.2, 1.25, 0.12), glass);
  const upper = ge(attribute("storeys"), 2);
  fitting("upperLeft", vec(mul(quarter, -1), 3.9, front), vec(1.2, 1.25, 0.12), glass, upper);
  fitting("upperMiddle", vec(0, 3.9, front), vec(1.2, 1.25, 0.12), glass, upper);
  fitting("upperRight", vec(quarter, 3.9, front), vec(1.2, 1.25, 0.12), glass, upper);
  const third = ge(attribute("storeys"), 3);
  fitting("topLeft", vec(mul(quarter, -1), 6.8, front), vec(1.2, 1.25, 0.12), glass, third);
  fitting("topMiddle", vec(0, 6.8, front), vec(1.2, 1.25, 0.12), glass, third);
  fitting("topRight", vec(quarter, 6.8, front), vec(1.2, 1.25, 0.12), glass, third);
  // The path from the gate to the door.
  const pathLength = sub(13 - 4.8, mul(attribute("d"), 0.5));
  {
    const sized = b.attr(lots, "pathsSize", "scale", vec(1.3, 0.5, pathLength), 3);
    const placed = b.move(sized, "pathsPlace", vec(0, -0.02, add(front, mul(street, mul(pathLength, 0.5)))));
    b.spawn(b.attr(placed, "pathsTint", "tint", vec(0.7, 0.66, 0.6), 3), "paths", "slab");
  }
  fitting("chimneys", vec(mul(attribute("w"), 0.3), attribute("tall"), mul(attribute("d"), 0.25)), vec(0.7, 2.6, 0.7), [0.45, 0.3, 0.26]);

  // Front fences: two runs per lot with the gate between them, at the pavement's back edge.
  const fenceZ = mul(street, ROAD_W / 2 + 10 - (ROAD_W / 2 + 1.8));
  const wood: readonly [number, number, number] = [0.86, 0.84, 0.78];
  fitting("fencesLeft", vec(-5.4, 0, fenceZ), vec(8.2, 0.95, 0.1), wood);
  fitting("fencesRight", vec(5.4, 0, fenceZ), vec(8.2, 0.95, 0.1), wood);
  // Side fences run from the front fence to the middle of the block, one
  // per shared boundary, and none on the boundary that is a street.
  const lotX = component(position(), 0);
  const inBlock = sub(lotX, mul(floor(mul(lotX, 1 / BLOCK_X)), BLOCK_X));
  fitting("fencesSide", vec(LOT / 2, 0, mul(street, -(BLOCK_Z / 2 + 4.8) / 2 + 13)), vec(0.1, 1.2, BLOCK_Z / 2 - 4.8), [0.5, 0.4, 0.3], lt(inBlock, BLOCK_X - LOT));

  const hedge = b.keep(lots, "hedgesPlanted", gt(roll("hedge"), 0.35));
  const hp = b.move(hedge, "hedgePlace", vec(between("hx", -2.6, -3.6), 0, add(front, mul(street, 1.4))));
  const hs = b.attr(hp, "hedgeSize", "scale", vec(between("hs", 2.6, 3.4), between("hs", 2.6, 3.4), between("hs", 2.6, 3.4)), 3);
  b.spawn(b.attr(hs, "hedgeTint", "tint", vec(0.8, 0.95, 0.75), 3), "hedges", "bush");

  // What stands in a street keeps off the square and off the main street,
  // and is asked about the outline a little inside the last street piece.
  const kerbside = (id: string, clearance: number, offsets: readonly (readonly [number, number, number?])[]): NodeHandle =>
    b.keep(
      b.nearRoad(b.perBlock(id, STREET_MARGIN - 7, offsets), id, clearance, 1),
      `${id}OffAvenue`,
      lt(attribute("road"), 0.5),
    );

  // Parked cars: kerbside bays on a 10 u pitch along each east-west
  // street, a third of them taken. A bay is clear of the crossing by rule
  // and of its neighbours by pitch, so no two cars can touch.
  const bayZ = ROAD_W / 2 - 1.05;
  const baySlots: [number, number, number][] = [];
  for (let dx = -45; dx <= 45; dx += 10) baySlots.push([dx, -bayZ, 1], [dx, bayZ, -1]);
  const bayX = component(position(), 0);
  const bayOff = abs(sub(bayX, mul(floor(add(mul(bayX, 1 / BLOCK_X), 0.5)), BLOCK_X)));
  const parked = b.keep(
    b.attr(kerbside("bay", HIGHWAY_W / 2 + 4.5, baySlots), "bayKey", "key", latticeKey(), 3),
    "baysTaken",
    mul(mul(sub(1, F.inSquare), gt(bayOff, 12)), lt(roll("parked"), 0.3)),
  );
  const carGround = b.move(parked, "carGround", vec(between("nudge", -1.5, 1.5), add(component(attribute("site", 3), 0), STREET_TOP), 0));
  const carPaint = palette(roll("paint"), [
    [0.62, 0.12, 0.1],
    [0.15, 0.25, 0.45],
    [0.8, 0.8, 0.78],
    [0.2, 0.2, 0.22],
    [0.75, 0.6, 0.2],
    [0.35, 0.45, 0.4],
  ]);
  const carPart = (id: string, lift: number, size: readonly [number, number, number], tint: Field): void => {
    const sized = b.attr(carGround, `${id}Size`, "scale", vec(...size), 3);
    b.spawn(b.attr(b.move(sized, `${id}Lift`, vec(0, lift, 0)), `${id}Tint`, "tint", tint, 3), id, "body");
  };
  carPart("carChassis", 0, [3.7, 0.42, 1.5], vec(0.1, 0.1, 0.11));
  carPart("carBodies", 0.3, [4.2, 0.62, 1.72], carPaint);
  carPart("carCabins", 0.92, [2.1, 0.55, 1.5], vec(0.16, 0.2, 0.24));

  // Street lamps at two corners of every crossing.
  const lamps = kerbside("lamp", HIGHWAY_W / 2 + 3, [[-BLOCK_X / 2 + ROAD_W / 2 + 2.5, ROAD_W / 2 + 0.75]]);
  const lampSize = b.attr(lamps, "lampSize", "scale", vec(4.2, 4.2, 4.2), 3);
  const lampTint = b.attr(lampSize, "lampTint", "tint", vec(0.55, 0.55, 0.5), 3);
  const lampsStreet = b.move(
    lampTint,
    "lampGround",
    vec(0, add(component(attribute("site", 3), 0), add(mul(F.inSquare, SQUARE_TOP - 0.12), 0.12)), 0),
  );

  // Lane markings: dashes down the middle of each east-west street.
  const dashes = b.perBlock(
    "dash",
    STREET_MARGIN - 7,
    [-45, -35, -25, -15, -5, 5, 15, 25, 35, 45].map((dx) => [dx, 0] as const),
  );
  // Not across a crossing: keep a dash only clear of the nearest north-south street.
  const dashX = component(position(), 0);
  const offCrossing = abs(sub(dashX, mul(floor(add(mul(dashX, 1 / BLOCK_X), 0.5)), BLOCK_X)));
  const dk = b.keep(dashes, "dashesClear", gt(offCrossing, 8));
  const dSize = b.attr(dk, "dashSize", "scale", vec(3.2, 1, 0.16), 3);
  const dTint = b.attr(dSize, "dashTint", "tint", vec(0.85, 0.83, 0.74), 3);
  b.spawn(b.move(dTint, "dashGround", vec(0, add(component(attribute("site", 3), 0), -0.03), 0)), "laneMarks", "slab");

  // --- the square up close ---------------------------------------------
  const hallFront = HALL.z + HALL.d / 2;
  const towerFront = TOWER.z + TOWER.w / 2;
  const towerWest = TOWER.x - TOWER.w / 2;
  const face: readonly [number, number, number] = [0.93, 0.9, 0.8];
  const dark: readonly [number, number, number] = [0.12, 0.11, 0.1];
  const bench: readonly [number, number, number] = [0.42, 0.3, 0.2];
  const hallWindows: SquarePart[] = [-9.4, -5.6, 5.6, 9.4].map((dx) => ({
    at: [HALL.x + dx, SQUARE_TOP + 1.5, hallFront],
    size: [1.6, 2.9, 0.12],
    tint: glass,
  }));
  b.spawn(
    onSquare(b, "squareTrim", [
      { at: [HALL.x, SQUARE_TOP + 0.3, hallFront + 0.03], size: [2.6, 3.4, 0.16], tint: trim },
      ...hallWindows,
      { at: [TOWER.x, SQUARE_TOP + 1.2, towerFront], size: [1, 2.4, 0.12], tint: glass },
      // The clock, on the two faces of the tower the square can see.
      { at: [TOWER.x, 6.1, towerFront + 0.02], size: [2.7, 2.7, 0.12], tint: face },
      { at: [TOWER.x, 7.45, towerFront + 0.1], size: [0.16, 1.05, 0.06], tint: dark },
      { at: [TOWER.x + 0.36, 7.37, towerFront + 0.1], size: [0.8, 0.16, 0.06], tint: dark },
      { at: [towerWest - 0.02, 6.1, TOWER.z], size: [0.12, 2.7, 2.7], tint: face },
      { at: [towerWest - 0.1, 7.45, TOWER.z], size: [0.06, 1.05, 0.16], tint: dark },
      { at: [towerWest - 0.1, 7.37, TOWER.z + 0.36], size: [0.06, 0.16, 0.8], tint: dark },
      // Benches either side of the monument.
      { at: [-6.6, SQUARE_TOP, 13], size: [0.7, 0.5, 2.8], tint: bench },
      { at: [6.6, SQUARE_TOP, 13], size: [0.7, 0.5, 2.8], tint: bench },
      { at: [0, SQUARE_TOP, 19.6], size: [2.8, 0.5, 0.7], tint: bench },
    ]),
    "hallTrim",
    "body",
  );
  const squareLamps: SquarePart[] = [];
  for (const cx of [-1, 1]) {
    for (const cz of [-1, 1]) {
      squareLamps.push({ at: [cx * 19, SQUARE_TOP, cz * 7], size: [4.2, 4.2, 4.2], tint: [0.55, 0.55, 0.5] });
    }
  }
  const allLamps = b.g.add(mergePoints, {}, "lampsAll");
  b.g.connect(lampsStreet, "out", allLamps, "in");
  b.g.connect(onSquare(b, "squareLamp", squareLamps), "out", allLamps, "in");
  b.spawn(allLamps, "lamps", "lamp");
  b.spawn(
    onSquare(b, "squarePlanter", [
      { at: [HALL.x - 7.2, SQUARE_TOP, hallFront + 1.5], size: [2.3, 2.1, 2.3], tint: [0.8, 0.95, 0.75] },
      { at: [HALL.x + 7.2, SQUARE_TOP, hallFront + 1.5], size: [2.3, 2.1, 2.3], tint: [0.8, 0.95, 0.75] },
    ]),
    "planters",
    "bush",
  );

  return boundedLevel(b, RUNGS[3], townsIn, plane);
}

/**
 * The meshes the graph supplies, as `role: "asset"` outputs: a unit wall
 * box standing on y = 0, a unit gabled roof (ridge along x) standing on
 * y = 0, and a unit paving slab centred on its own point. Cooked once,
 * outside the World: a level cannot carry an asset output.
 */
export function makeAssetGraph(): Graph {
  const g = new Graph();
  const body = g.add(meshPrimitive, { shape: "box", size: [1, 1, 1], center: [0, 0.5, 0] }, "wallBox");
  g.output(body, "out", "body", { role: "asset" });
  const slab = g.add(meshPrimitive, { shape: "box", size: [1, 0.2, 1], center: [0, 0, 0] }, "pavingSlab");
  g.output(slab, "out", "slab", { role: "asset" });
  // A three-sided cylinder is a prism standing on end; lay it down with
  // its first corner up, then stretch it to a unit box standing on y = 0.
  const prism = g.add(meshPrimitive, { shape: "cylinder", size: [1, 1, 1], sides: 3 }, "prism");
  const laid = g.add(transformPoints, { rotateEuler: [-90, 90, 0] }, "layDown");
  const unit = g.add(transformPoints, { scale: [1, 1 / 0.75, 1 / 0.8660254], translate: [0, 1 / 3, 0] }, "gable");
  g.connect(prism, "out", laid, "in");
  g.connect(laid, "out", unit, "in");
  g.output(unit, "out", "roof", { role: "asset" });
  return g;
}

/** The five levels and the graphs behind them, for one world seed. */
export interface PlanetLevels {
  readonly levels: readonly LevelDef[];
  readonly fields: PlanetFields;
}

export function makePlanetLevels(seed: number): PlanetLevels {
  const fields = makeFields(seed);
  return {
    fields,
    levels: [
      makePlanet(fields),
      makeContinent(fields),
      makeRegion(fields),
      makeDistrict(fields),
      makeStreet(fields),
    ],
  };
}
