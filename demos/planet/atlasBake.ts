/**
 * The atlas bake itself: renderer-free, so it runs in a worker as well as
 * on the page (`atlas.ts` says what the atlas is and why).
 *
 * WHAT IS BAKED IS THE GRAPH'S, NOT A COPY OF IT. Every texel is the
 * `PlanetFields` expression the five graphs evaluate (`fields.ts`), run
 * here by `evaluateField` over a grid of flat positions, in the same order
 * a terrain chain writes its attributes (`CHAIN` below, then `color`).
 *
 * The nearest town is found by arithmetic rather than by the node the
 * graphs use; it is the same nearest point, and EVERY numeric attribute the
 * planet level left on it is copied across under its own name, so a field
 * that starts reading a new one finds it. Roads are left out (`road` is
 * 0): a road is 7 u wide and a texel 31 u at best, so the page draws them
 * as geometry instead (`roads.ts`).
 *
 * THREE THINGS ARE EDGES, AND AN EDGE DOES NOT SURVIVE A TEXEL: the parcels
 * of the farmland, the outline of a town's built ground, and its streets.
 * The colour baked here is `bareColor`, the ground without them, and beside
 * it go the two numbers the shader needs to draw them itself, per pixel,
 * from the lattices `fields.ts` defines: the farmland weight, and the
 * distance to the town's outline (`TOWN_EDGE_BIAS` says how it is stored).
 */
import { createPointCloud, evaluateField, type Geometry } from "pcg-ts";
import { STREET_MARGIN, type PlanetFields } from "./fields.js";

/**
 * The town-outline distance is stored in a byte as `edge + TOWN_EDGE_BIAS`,
 * clamped: a unit a step, from 100 u inside the outline to 155 u outside.
 * Ground a town could not build on is stored as far outside.
 */
export const TOWN_EDGE_BIAS = 100;

/** A float column of a cloud's points, to write. */
export function f32Column(geo: Geometry, name: string): Float32Array {
  const data = geo.attrs.point.require(name).writable();
  if (!(data instanceof Float32Array)) throw new Error(`planet atlas: point attribute "${name}" is not an f32 column`);
  return data;
}

/** The planet level's settled town list, as plain columns a worker can be sent. */
export interface TownColumns {
  readonly count: number;
  /** x, y, z per town. */
  readonly P: Float32Array;
  /** Every other numeric point attribute: `site`, and whatever else the level writes. */
  readonly attrs: readonly { readonly name: string; readonly size: number; readonly data: Float32Array }[];
}

/** A square grid of texel centres: `n` a side, `half` its half extent, centred on (ox, oz). */
export interface Grid {
  readonly n: number;
  readonly half: number;
  readonly ox: number;
  readonly oz: number;
}

/** Rows `[j0, j1)` of a grid, baked. */
export interface Strip {
  /** RGBA half floats per texel: height, snow cover, forest density, farmland weight. */
  readonly field: Uint16Array;
  /** RGBA bytes per texel: bare-land colour, stored as its square root, and the town-outline distance. */
  readonly ground: Uint8Array;
}

/** The numeric attributes of the town list other than the standard ones. */
export function townColumns(towns: Geometry | undefined): TownColumns {
  if (towns === undefined) return { count: 0, P: new Float32Array(0), attrs: [] };
  const pts = towns.attrs.point;
  const count = towns.pointCount;
  const standard = createPointCloud(0).attrs.point;
  const attrs: { name: string; size: number; data: Float32Array }[] = [];
  for (const name of pts.names()) {
    if (standard.has(name)) continue;
    const attr = pts.require(name);
    if (attr.type === "string") continue;
    attrs.push({
      name,
      size: attr.tupleSize,
      data: Float32Array.from(attr.data.subarray(0, count * attr.tupleSize)),
    });
  }
  return { count, P: Float32Array.from(pts.require("P").data.subarray(0, count * 3)), attrs };
}

/**
 * Nearest-town lookup over a bucket grid; exact for any town within
 * `REACH`. Past it no field reads a town at all (a town's blend ring ends
 * at 1.5 radii of a radius under 500, and its farmland at `FARM_REACH_MAX`),
 * so "none" and "the true nearest" are the same answer.
 */
const REACH = 4096;

function bucketTowns(towns: TownColumns): Map<number, number[]> {
  const grid = new Map<number, number[]>();
  for (let row = 0; row < towns.count; row++) {
    const key = (Math.floor(towns.P[row * 3] / REACH) + 512) * 4096 + (Math.floor(towns.P[row * 3 + 2] / REACH) + 512);
    const list = grid.get(key);
    if (list === undefined) grid.set(key, [row]);
    else list.push(row);
  }
  return grid;
}

/**
 * The attributes a terrain chain writes before `color` can be read, in the
 * order it writes them, each with the field it is (`Builder.terrain` in
 * `levels.ts`). The town attributes land between `bh` and `edge`.
 */
const CHAIN: readonly (readonly [string, keyof PlanetFields])[] = [
  ["cont", "cont"],
  ["mtn", "mtn"],
  ["bh", "baseHeight"],
  ["edge", "townEdge"],
  ["built", "built"],
  ["tmask", "townMask"],
  ["h", "height"],
  ["moist", "moisture"],
  ["wood", "woodPotential"],
  ["snow", "snowCover"],
  ["farm", "farm"],
  ["forest", "forest"],
];

function makeChunk(count: number, towns: TownColumns): Geometry {
  const geo = createPointCloud(count);
  const pts = geo.attrs.point;
  for (const [name] of CHAIN) pts.add(name, "f32", 1, 0);
  pts.add("townDist", "f32", 1, 1e9);
  for (const c of towns.attrs) if (!pts.has(c.name)) pts.add(c.name, "f32", c.size, 0);
  // No road is near any texel: the page draws the roads as geometry.
  pts.add("road", "f32", 1, 0);
  pts.add("roadDist", "f32", 1, 1e9);
  pts.add("seg", "f32", 4, [0, 0, 0, 0]);
  return geo;
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** A number as the bits of an IEEE half float, rounded to nearest. */
export function toHalf(value: number): number {
  f32[0] = value;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const man = x & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    const m = (man | 0x800000) >> (1 - exp);
    return sign | ((m + 0x1000) >> 13);
  }
  if (exp >= 31) return sign | 0x7c00;
  return (sign | (exp << 10) | (man >> 13)) + ((man >> 12) & 1);
}

/** The nearest town to a flat position, and how far it is; row -1 when none is within `REACH`. */
function townFinder(towns: TownColumns): (x: number, z: number) => { row: number; dist: number } {
  const buckets = bucketTowns(towns);
  const found = { row: -1, dist: 1e9 };
  return (x, z) => {
    const gx = Math.floor(x / REACH);
    const gz = Math.floor(z / REACH);
    let best = -1;
    let dist = Infinity;
    for (let a = gx - 1; a <= gx + 1; a++) {
      for (let b = gz - 1; b <= gz + 1; b++) {
        const list = buckets.get((a + 512) * 4096 + (b + 512));
        if (list === undefined) continue;
        for (const row of list) {
          const d = Math.hypot(towns.P[row * 3] - x, towns.P[row * 3 + 2] - z);
          if (d < dist) {
            dist = d;
            best = row;
          }
        }
      }
    }
    const near = best >= 0 && dist <= REACH;
    found.row = near ? best : -1;
    found.dist = near ? dist : 1e9;
    return found;
  };
}

/**
 * A chunk of `count` points and the two steps that settle it: `place` puts
 * point `k` at a flat position and copies its nearest town's attributes
 * across, and `run` then writes every attribute of `CHAIN`.
 */
interface Settler {
  readonly geo: Geometry;
  column(name: string): Float32Array;
  place(k: number, x: number, z: number): void;
  run(): void;
}

function makeSettler(F: PlanetFields, towns: TownColumns, count: number): Settler {
  const geo = makeChunk(count, towns);
  const column = (name: string): Float32Array => f32Column(geo, name);
  const find = townFinder(towns);
  const P = column("P");
  const townDist = column("townDist");
  const carry = towns.attrs.map((c) => ({ ...c, to: column(c.name) }));
  return {
    geo,
    column,
    place(k, x, z) {
      P[k * 3] = x;
      P[k * 3 + 1] = 0;
      P[k * 3 + 2] = z;
      const { row, dist } = find(x, z);
      townDist[k] = dist;
      for (const c of carry) {
        for (let e = 0; e < c.size; e++) c.to[k * c.size + e] = row >= 0 ? c.data[row * c.size + e] : 0;
      }
    },
    run() {
      // One context per pass over unchanged attributes: a field shared by
      // two expressions (the rainfall, the ice noise) is paid for once.
      const ctx = { geo, domain: "point" as const, seed: 0 };
      for (const [name, key] of CHAIN) {
        column(name).set((evaluateField(F[key], ctx).data as Float32Array).subarray(0, count));
      }
    },
  };
}

/** A function that bakes rows of any grid, for one world's fields and towns. */
export function makeBaker(F: PlanetFields, towns: TownColumns): (grid: Grid, j0: number, j1: number) => Strip {
  let chunk: Settler | undefined;
  let chunkCount = 0;
  return (grid, j0, j1) => {
    const n = grid.n;
    const texel = (2 * grid.half) / n;
    const count = (j1 - j0) * n;
    if (chunk === undefined || chunkCount !== count) {
      chunk = makeSettler(F, towns, count);
      chunkCount = count;
    }
    const { geo, column } = chunk;
    let k = 0;
    for (let j = j0; j < j1; j++) {
      const z = grid.oz - grid.half + (j + 0.5) * texel;
      for (let i = 0; i < n; i++, k++) chunk.place(k, grid.ox - grid.half + (i + 0.5) * texel, z);
    }
    chunk.run();
    const h = column("h");
    const snow = column("snow");
    const forest = column("forest");
    const farm = column("farm");
    const edge = column("edge");
    const paved = evaluateField(F.paved, { geo, domain: "point" as const, seed: 0 }).data as Float32Array;
    const field = new Uint16Array(count * 4);
    const ground = new Uint8Array(count * 4);
    for (let p = 0, o = 0; p < count; p++, o += 4) {
      field[o] = toHalf(Math.max(-30000, Math.min(30000, h[p])));
      field[o + 1] = toHalf(snow[p]);
      field[o + 2] = toHalf(forest[p]);
      field[o + 3] = toHalf(farm[p]);
      // Within reach of a town's streets and not paved: ground the town
      // could not build on, which the shader must not draw as town.
      const e = edge[p] < STREET_MARGIN && paved[p] < 0.5 ? 255 : edge[p] + TOWN_EDGE_BIAS;
      ground[o + 3] = Math.min(255, Math.max(0, e)) + 0.5;
      // The colour is baked as BARE LAND: above the beach, with no snow
      // and no forest on it. Those three are what the shader puts back
      // per fragment, from the columns just stored, and a texel that
      // straddles a coast must not carry seabed blue onto the land.
      h[p] = Math.max(h[p], 8);
      snow[p] = 0;
      forest[p] = 0;
    }
    const colour = evaluateField(F.bareColor, { geo, domain: "point" as const, seed: 0 }).data as Float32Array;
    for (let p = 0, o = 0; p < count; p++, o += 4) {
      // Stored as a square root: eight bits spent evenly on what the eye
      // sees. The shader squares it.
      ground[o] = Math.sqrt(Math.min(1, Math.max(0, colour[p * 3]))) * 255 + 0.5;
      ground[o + 1] = Math.sqrt(Math.min(1, Math.max(0, colour[p * 3 + 1]))) * 255 + 0.5;
      ground[o + 2] = Math.sqrt(Math.min(1, Math.max(0, colour[p * 3 + 2]))) * 255 + 0.5;
    }
    return { field, ground };
  };
}
