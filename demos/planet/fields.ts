/**
 * The planet's shared fields: renderer-free, and the reason one place reads
 * as one place at every scale.
 *
 * THE WORLD IS FLAT, AND THE GLOBE IS A PROJECTION OF IT. Every graph here
 * works in a flat map — x east, z south, y up, sea level at y = 0 — whose
 * origin is the point the page orbits above. The page wraps that map onto
 * a sphere in the vertex shader with an azimuthal equidistant projection (a
 * point at flat distance r from the origin lands r along a great circle
 * from the pole of the projection), and it applies the SAME wrap at every
 * altitude, so there is no blend between a "globe mode" and a "ground
 * mode" to pop. The cost is honest and stated: the far hemisphere is
 * stretched round its own antipode, so the page never shows it, and the
 * land is faded to open ocean before the stretch becomes visible.
 *
 * Two consequences for everything below. First, a field is a function of
 * FLAT position, so every noise reads `flat()` — P with its y zeroed —
 * and answers the same whether it is asked about a terrain vertex before
 * it was lifted or a tree after it was dropped. Second, the continent a
 * visitor sees from orbit and the hill a house stands on are one function:
 * each level samples the same expression at its own spacing and nothing
 * else, so refinement can add detail and never contradict.
 *
 * What a pure function of position cannot say is WHERE THE TOWNS ARE: that
 * is a competition (the best sites win, and each one clears a radius), so
 * the unbounded planet level settles it once and every level below reads
 * the settled list through its parent. The fields that depend on it read
 * the attributes `sampleNearestPoint` leaves on a point — `townDist`,
 * `site` = (ground height, town radius, rank) and `plan` = (square centre
 * x, square centre z, the town's own x, its z) — which is the seam between "function of
 * position" and "decided above".
 *
 * A TOWN IS NOT A DISC. Its ground is flattened inside a circle, because
 * the page's camera probe has to mirror that with arithmetic, but what is
 * BUILT on it is `townEdge`: the distance to an outline whose radius is the
 * town's own times a noise of position and of the town's rank. No two towns
 * share an outline, and everything that asks "is this town?" — a lot, a
 * street piece, the paint on the ground, where the farmland begins — asks
 * that one number at a margin of its own.
 */
import {
  abs,
  add,
  attribute,
  clamp,
  component,
  cos,
  distance,
  div,
  fbm,
  floor,
  ge,
  gt,
  hashCombine,
  le,
  length,
  lerp,
  lookup,
  lt,
  max,
  mul,
  perlinNoise,
  position,
  pow,
  ramp,
  select,
  sin,
  smoothstep,
  sqrt,
  sub,
  valueNoise,
  vec,
  type Field,
} from "pcg-ts";

/** Planet radius in world units. Small on purpose: the horizon visibly curves from a rooftop. */
export const PLANET_RADIUS = 30000;
const R = PLANET_RADIUS;

/** Flat position of the pole the ice cap grows from: 55 degrees of arc north of the origin. */
export const POLE: readonly [number, number, number] = [0, 0, -0.96 * R];

/** The town street lattice. Every level that draws a street or a house reads these. */
export const BLOCK_X = 100;
export const BLOCK_Z = 56;
/** House pitch along a street; five lots to a block. */
export const LOT = 20;
/** Carriageway width. */
export const ROAD_W = 6;
/**
 * The MOST of a town's radius its streets and houses reach; the outline
 * noise only ever pulls in from here. The ground is exactly flat out to 0.75.
 */
export const BUILT_FRACTION = 0.68;
/** The least of that reach the outline noise leaves. */
export const BUILT_FLOOR = 0.5;
/** A street piece is laid this far past the outline, so the last house on it still has a street. */
export const STREET_MARGIN = 15;
/**
 * The town square: a rectangle on the street lattice, `plan` its centre. It
 * spans two lots either way along the east-west street through it and the
 * two lot rows that face that street, so clearing it is dropping whole lots.
 */
export const SQUARE_HALF_X = 2 * LOT;
export const SQUARE_HALF_Z = BLOCK_Z / 2;
/** The last tree stands this far below the snowline. */
export const TREELINE_BELOW_SNOW = 180;
/** The parcel lattice of the farmland, in farmland coordinates (`toFarm`): parcels this long and this deep. */
export const PARCEL_X = 130;
export const PARCEL_Z = 84;
/**
 * How farmland coordinates (u, v) leave the map's (x, z): u is x pushed
 * aside by a sine of z, and v is z pushed aside by a sine of u, `swing`
 * units either way with a radian every `over` units. Two shears, so the
 * way back is exact (`fromFarm`), and no two towns' fields lie quite the
 * same way round. The atlas's shader evaluates the same two lines.
 */
export const FARM_BEND = { x: { swing: 330, over: 1050 }, z: { swing: 250, over: 1150 } } as const;
export const FLAT_FRACTION = 0.75;
export const BLEND_FRACTION = 1.5;
/**
 * How far from its town's own point farmland can reach, at the least and at
 * the most. Between the two it is a noise of the PARCEL's position that
 * says (see `farm`), so no level may cull farmland nearer than the second.
 */
export const FARM_REACH_MIN = 430;
export const FARM_REACH_MAX = 1800;

/**
 * The roads between towns. The planet level settles them as runs of
 * samples no more than `ROAD_STEP` apart, each carrying `seg` = (its own
 * x, its own z, the road's unit direction there x, z); every level below
 * finds a point's nearest sample and reads the road off that one tuple.
 */
export const ROAD_STEP = 40;
/** The most a road's course is pushed aside from the straight line between its towns, about. */
export const ROAD_BEND = 420;
/** Carriageway width of a road between towns. */
export const HIGHWAY_W = 7;
/** The one colour a road is at every scale: painted into the ground, and laid on it. */
export const ROAD_COLOR: readonly [number, number, number] = [0.5, 0.47, 0.42];
/** A street as it is painted into a town's ground, and half the width it is painted at. */
export const STREET_COLOR: readonly [number, number, number] = [0.3, 0.3, 0.31];
export const STREET_PAINT_HALF = ROAD_W / 2 + 1.5;
/** Built ground: the grey it is taken toward, and how far. */
export const URBAN_COLOR: readonly [number, number, number] = [0.47, 0.46, 0.44];
export const URBAN_PAINT = 0.35;
/**
 * How far a field's ground is taken toward the colour of its crop, and the
 * farmland weights between which it gets there: the outermost fields are
 * half grown over, so farmland thins out into the land round it.
 */
export const FARM_PAINT = 0.9;
export const FARM_COVER: readonly [number, number] = [0.2, 0.85];
/** Bare rock, beach sand and lying snow, at every scale. */
export const ROCK_COLOR: readonly [number, number, number] = [0.43, 0.4, 0.37];
export const SAND_COLOR: readonly [number, number, number] = [0.84, 0.78, 0.57];
export const SNOW_COLOR: readonly [number, number, number] = [0.94, 0.96, 0.98];
/** The heights between which a beach gives way to what grows behind it, and the depth the shallows end at. */
export const BEACH: readonly [number, number] = [2, 8];
export const SHALLOWS = 70;
/** A closed canopy: the forest density it begins at, and the pitch of the lattice its mounds stand on. */
export const CANOPY_COVER = 0.45;
export const CANOPY_PITCH = 50;
/** The paving of a town square, painted and laid alike. */
export const SQUARE_COLOR: readonly [number, number, number] = [0.66, 0.63, 0.57];

/** Map position to farmland coordinates. */
export function toFarm(px: Field, pz: Field): { u: Field; v: Field } {
  const u = add(px, mul(sin(div(pz, FARM_BEND.x.over)), FARM_BEND.x.swing));
  return { u, v: add(pz, mul(sin(div(u, FARM_BEND.z.over)), FARM_BEND.z.swing)) };
}

/** Farmland coordinates to map position: `toFarm` undone. */
export function fromFarm(u: Field, v: Field): { x: Field; z: Field } {
  const pz = sub(v, mul(sin(div(u, FARM_BEND.z.over)), FARM_BEND.z.swing));
  return { x: sub(u, mul(sin(div(pz, FARM_BEND.x.over)), FARM_BEND.x.swing)), z: pz };
}

/**
 * The way a line of the parcel lattice runs across the map at farmland
 * position (u, v): east along a row where `east` is 1, south down a column
 * where it is 0. As (unit x, unit z, map units per farmland unit).
 */
export function farmRun(u: Field, v: Field, east: Field | number): Field {
  const slopeX = mul(cos(div(fromFarm(u, v).z, FARM_BEND.x.over)), FARM_BEND.x.swing / FARM_BEND.x.over);
  const slopeZ = mul(cos(div(u, FARM_BEND.z.over)), FARM_BEND.z.swing / FARM_BEND.z.over);
  const dx = select(east, add(1, mul(slopeX, slopeZ)), mul(slopeX, -1));
  const dz = select(east, mul(slopeZ, -1), 1);
  const size = length(vec(dx, 0, dz));
  return vec(div(dx, size), div(dz, size), size);
}

/** The farmland coordinates a box of the map can hold, as a box: what a level sizes its farmland lattices to. */
export function farmBox(
  min: readonly [number, number],
  max: readonly [number, number],
): { min: [number, number]; max: [number, number] } {
  // A sine over an interval stays within its curvature of its own ends.
  const swept = (bend: { readonly swing: number; readonly over: number }, a: number, b: number): [number, number] => {
    const ends = [bend.swing * Math.sin(a / bend.over), bend.swing * Math.sin(b / bend.over)];
    const bow = (bend.swing * (b - a) ** 2) / (8 * bend.over ** 2);
    return [Math.min(...ends) - bow, Math.max(...ends) + bow];
  };
  const [x0, x1] = swept(FARM_BEND.x, min[1], max[1]);
  const u: [number, number] = [min[0] + x0, max[0] + x1];
  const [z0, z1] = swept(FARM_BEND.z, u[0], u[1]);
  return { min: [u[0], min[1] + z0], max: [u[1], max[1] + z1] };
}

/**
 * One field of the farmland as a point sees it: `key` names it for `draw`,
 * `u` and `v` are the point's own place in it from its north-west corner,
 * and `wide` and `deep` are its size. All in farmland coordinates.
 */
export interface Parcel {
  readonly key: Field;
  readonly u: Field;
  readonly v: Field;
  readonly wide: Field;
  readonly deep: Field;
}

/**
 * The field holding farmland position (u, v). The lattice is taken two
 * parcels by two at a time, alternate pairs of rows offset by one parcel,
 * and each such square draws whether its parcels are joined along the row,
 * down the column, both or neither: so a field is one parcel, two either
 * way round, or four.
 */
export function parcelIn(u: Field, v: Field): Parcel {
  const col = floor(div(u, PARCEL_X));
  const row = floor(div(v, PARCEL_Z));
  const pair = floor(div(row, 2));
  const shift = sub(pair, mul(floor(div(pair, 2)), 2));
  const westmost = sub(mul(floor(div(add(col, shift), 2)), 2), shift);
  const northmost = mul(pair, 2);
  const joined = draw("joined", vec(westmost, 0, northmost));
  const joinX = lt(joined, 0.62);
  const joinZ = mul(gt(joined, 0.22), lt(joined, 0.85));
  const west = select(joinX, westmost, col);
  const north = select(joinZ, northmost, row);
  return {
    key: vec(west, 0, north),
    u: sub(u, mul(west, PARCEL_X)),
    v: sub(v, mul(north, PARCEL_Z)),
    wide: mul(add(joinX, 1), PARCEL_X),
    deep: mul(add(joinZ, 1), PARCEL_Z),
  };
}

/** The field holding map position (px, pz). */
export function parcelAt(px: Field, pz: Field): Parcel {
  const at = toFarm(px, pz);
  return parcelIn(at.u, at.v);
}

/**
 * What a parcel can grow. `color` is the ground under it, from any height;
 * `rows` is how tall its drilled rows stand, 0 for a crop
 * that has none (pasture).
 */
export const CROPS: readonly { readonly color: readonly [number, number, number]; readonly rows: number }[] = [
  { color: [0.78, 0.7, 0.32], rows: 0.7 },
  { color: [0.44, 0.6, 0.22], rows: 0.45 },
  { color: [0.5, 0.42, 0.22], rows: 0.3 },
  { color: [0.86, 0.78, 0.42], rows: 0.35 },
  { color: [0.6, 0.66, 0.3], rows: 0 },
  { color: [0.33, 0.5, 0.2], rows: 1.1 },
];

/** A parcel's crop, drawn from its key, as an index into `CROPS` for `lookup`. */
export function cropIndex(key: Field): Field {
  return sub(mul(draw("crop", key), CROPS.length - 0.001), 0.5);
}

/** A colour per crop, looked up for the parcel `key` names. */
export function cropLookup(key: Field, table: readonly (readonly [number, number, number])[]): Field {
  const i = cropIndex(key);
  return vec(
    lookup(i, table.map((c) => c[0])),
    lookup(i, table.map((c) => c[1])),
    lookup(i, table.map((c) => c[2])),
  );
}

/** P with y zeroed: the argument of every noise. */
export function flat(): Field {
  return mul(position(), [1, 0, 1]);
}

const x = (): Field => component(position(), 0);
const z = (): Field => component(position(), 2);

/** A tag as a noise seed (FNV-1a). */
function tagSeed(tag: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < tag.length; i++) h = Math.imul(h ^ tag.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * A draw in [0, 1) that depends on `key` and `tag` and on NOTHING else:
 * not on the node that evaluates it, so two nodes, and two levels, asking
 * about one lot or one parcel get one answer. (`randomFrom` folds in the
 * cooking node's seed, which makes it a different draw in every node; the
 * same lot was three storeys to the node that sized it and one to the node
 * that glazed it wherever their ids differed.) `key` is a tuple of whole
 * numbers: value noise at a lattice point is that point's own hash, with
 * no neighbour blended in, so the draw is uniform and independent.
 */
export function draw(tag: string, key: Field): Field {
  return valueNoise({ seed: tagSeed(tag), frequency: 1, position: key });
}

/**
 * A per-point key that is a function of flat position alone, for the
 * anchored lattices: `draw(tag, key)` then gives the same number for the
 * same lattice point whichever cell or level generated it. The position is
 * taken to the nearest quarter unit, which every lattice here that two
 * levels share lands on exactly.
 */
export function latticeKey(): Field {
  return vec(floor(add(mul(x(), 4), 0.5)), 0, floor(add(mul(z(), 4), 0.5)));
}

export interface PlanetFields {
  /** Continent value in [0, 1]; the coast sits near 0.5. Reads P only. */
  readonly cont: Field;
  /** Mountain height contribution in world units. Reads `cont`. */
  readonly mtn: Field;
  /** Height before any town flattens it. Reads `cont`, `mtn`. */
  readonly baseHeight: Field;
  /** `baseHeight` closed over its own noise: reads P only, for the camera probe. */
  readonly probeHeight: Field;
  /** 1 inside a town's flat ground, 0 outside its blend ring. Reads `townDist`, `site`. */
  readonly townMask: Field;
  /** Final ground height. Reads `bh`, `tmask`, `site`. */
  readonly height: Field;
  /** Rainfall in [0, 1]. Reads P only. */
  readonly moisture: Field;
  /** The most forest the climate allows here, in [0, 1]. Reads P only. */
  readonly woodPotential: Field;
  /** Snow cover in [0, 1]. Reads `h`. */
  readonly snowCover: Field;
  /** Forest density in [0, 1]. Reads `h`, `mtn`, `tmask`, `moist`, `snow`, `farm`, `road`. */
  readonly forest: Field;
  /** How near the treeline the ground is: 0 in lowland forest, 1 at the last tree. Reads `h`. */
  readonly alpine: Field;
  /** Farmland weight in [0, 1]. Reads `h`, `mtn`, `bh`, `townDist`, `site`, `edge`, `snow`, `road`. */
  readonly farm: Field;
  /**
   * Distance to the nearest road's centreline, in world units, and huge
   * where no road is near. Reads `roadDist`, `seg`. Each chain turns it
   * into `road`, a 0..1 cover at a half-width of its own choosing.
   */
  readonly roadLine: Field;
  /** The offset that bends a road's course, in world units (x, 0, z). Reads `townDist`, `site`. */
  readonly roadBend: Field;
  /** Ground colour. Reads everything above plus `forest`, `farm`, `built`, `edge`, `plan`. */
  readonly color: Field;
  /**
   * `color` without the three things that are edges rather than tones: the
   * crop of each parcel, the grey of built ground and the streets painted
   * on it. The page's atlas bakes this one, and draws those three itself,
   * per pixel, from the same lattices (`atlas.ts`). Reads what `color`
   * does, less `farm` and `built`.
   */
  readonly bareColor: Field;
  /**
   * Distance to the nearest town's built outline in world units: negative
   * inside, positive outside, huge where there is no town. Reads
   * `townDist`, `site`.
   */
  readonly townEdge: Field;
  /** 1 where the ground under a town was land worth levelling. Reads `bh`, `site`. */
  readonly buildable: Field;
  /** 1 where a town's houses may stand. Reads `edge`, `bh`, `site`. */
  readonly built: Field;
  /** 1 where a town's streets run: `built`, grown by `STREET_MARGIN`. Reads `edge`, `bh`, `site`. */
  readonly paved: Field;
  /** 1 inside the nearest town's square. Reads `plan`, `townDist`, `site`. */
  readonly inSquare: Field;
  /** 0 at a town's centre, 1 on its outline, whichever way that lies. Reads `townDist`, `edge`. */
  readonly townT: Field;
  /** Radians of arc from the ice pole. */
  readonly polar: Field;
}

/** Build the field set for one world seed. */
export function makeFields(seed: number): PlanetFields {
  const s = (k: number): number => hashCombine(seed, k) >>> 0;
  const fp = flat();
  const r = length(fp);

  // --- continents ------------------------------------------------------
  // Normalized fBm is bell-shaped round 0.5, so a coast at 0.5 is about
  // half land. The bump keeps the landing hemisphere from being open sea,
  // the fade drowns everything before the projection's far side.
  const contRaw = fbm(perlinNoise, {
    seed: s(1),
    frequency: 1 / 21000,
    octaves: 5,
    normalized: true,
    position: fp,
  });
  const cont = sub(
    add(contRaw, mul(sub(1, smoothstep(0, 0.45 * R, r)), 0.05)),
    mul(smoothstep(1.45 * R, 2.0 * R, r), 0.4),
  );

  // Mountains and base height are written as functions of the continent
  // value so they can be built twice: once over the `cont` and `mtn`
  // attributes a graph has already written (each noise evaluated once per
  // point), and once closed over the noise itself, for the page's camera
  // probe, which has a position and no attributes.
  const belt = fbm(perlinNoise, {
    seed: s(2),
    frequency: 1 / 8200,
    octaves: 2,
    normalized: true,
    position: fp,
  });
  // A ridge is 1 - |noise|, whose crest is a crease: left sharp it is a
  // knife blade a kilometre tall seen from its foot. Two octaves keep the
  // flanks broad and the square root rounds the crest; the relief
  // finer than that comes from the hills and detail terms.
  const ridgeNoise = fbm(perlinNoise, { seed: s(3), frequency: 1 / 3600, octaves: 2, position: fp });
  const ridge = sub(1, sqrt(add(mul(ridgeNoise, ridgeNoise), 0.02)));
  const mtnOf = (cv: Field): Field =>
    mul(
      mul(mul(smoothstep(0.5, 0.64, belt), smoothstep(0.53, 0.6, cv)), pow(clamp(ridge, 0.001, 1), 2.0)),
      1050,
    );
  const hillNoise = fbm(perlinNoise, { seed: s(4), frequency: 1 / 1000, octaves: 3, position: fp });
  const detailNoise = fbm(perlinNoise, { seed: s(5), frequency: 1 / 64, octaves: 2, position: fp });
  const baseOf = (cv: Field, mv: Field): Field => {
    const landv = smoothstep(0.5, 0.56, cv);
    const elev = ramp(cv, [
      [0.15, -2600],
      [0.42, -700],
      [0.49, -60],
      [0.5, 0],
      [0.512, 9],
      [0.56, 55],
      [0.64, 230],
      [0.8, 620],
    ]);
    const hills = mul(hillNoise, mul(add(0.25, mul(landv, 0.75)), 42));
    const detail = mul(detailNoise, mul(landv, 1.5));
    return add(add(elev, mv), add(hills, detail));
  };
  const c = attribute("cont");
  const m = attribute("mtn");
  const mtn = mtnOf(c);
  const baseHeight = baseOf(c, m);
  const probeHeight = baseOf(cont, mtnOf(cont));

  // --- towns -----------------------------------------------------------
  const townDist = attribute("townDist");
  const site = attribute("site", 3);
  const townY = component(site, 0);
  const townR = component(site, 1);
  const townMask = sub(
    1,
    smoothstep(mul(townR, FLAT_FRACTION), mul(townR, BLEND_FRACTION), townDist),
  );
  // The outline. The noise is read at the point's own position, pushed
  // aside by the town's rank so that two towns on similar ground still
  // differ; normalized fBm keeps to the middle of its range, hence the
  // narrow smoothstep.
  const rank = component(site, 2);
  const outline = fbm(perlinNoise, {
    seed: s(10),
    frequency: 1 / 240,
    octaves: 2,
    normalized: true,
    position: add(fp, vec(mul(rank, 5171), 0, mul(rank, 3319))),
  });
  const reach = mul(townR, BUILT_FRACTION);
  const townEdge = add(
    sub(townDist, mul(reach, add(BUILT_FLOOR, mul(1 - BUILT_FLOOR, smoothstep(0.34, 0.66, outline))))),
    mul(le(townR, 1), 1e9),
  );

  // A town levels its ground, but it does not build on what was sea or on
  // a slope it had to cut a cliff into.
  const natural = attribute("bh");
  const buildable = mul(gt(natural, 4), lt(abs(sub(natural, townY)), 40));
  const edge = attribute("edge");
  // `townDist - edge` is the outline's own radius in this direction.
  const townT = div(townDist, max(sub(townDist, edge), 1));
  const built = mul(lt(edge, 0), buildable);
  const paved = mul(lt(edge, STREET_MARGIN), buildable);
  const plan = attribute("plan", 4);
  const inSquare = mul(
    mul(le(abs(sub(x(), component(plan, 0))), SQUARE_HALF_X), le(abs(sub(z(), component(plan, 1))), SQUARE_HALF_Z)),
    mul(gt(townR, 1), lt(townDist, 200)),
  );

  // --- roads ----------------------------------------------------------
  // The nearest SAMPLE is a point; the road is the line through it. Read
  // against the sample's own direction, the distance is exact across the
  // road and capped along it at half a step, so a road is a straight band
  // that ends where its samples do, whatever spacing asks.
  const seg = attribute("seg", 4);
  const rdx = sub(x(), component(seg, 0));
  const rdz = sub(z(), component(seg, 1));
  const rtx = component(seg, 2);
  const rtz = component(seg, 3);
  const across = abs(sub(mul(rdx, rtz), mul(rdz, rtx)));
  const along = abs(add(mul(rdx, rtx), mul(rdz, rtz)));
  const roadLine = add(
    max(across, sub(along, ROAD_STEP / 2 + 1)),
    // A miss leaves `seg` at its default, which would read as a road
    // through the origin.
    mul(ge(attribute("roadDist"), 1e8), 1e9),
  );
  const rd = attribute("road");
  // How far a road's course is pushed off the straight line between its two
  // towns. Nothing within a town's own radius, so a road still arrives
  // along the main street and ends at the square.
  const bendOf = (k: number): Field =>
    fbm(perlinNoise, { seed: s(k), frequency: 1 / 2400, octaves: 2, position: fp });
  const roadBend = mul(
    vec(bendOf(12), 0, bendOf(13)),
    mul(smoothstep(1, 3.4, div(townDist, max(townR, 1))), ROAD_BEND),
  );

  // --- ice -------------------------------------------------------------
  const polar = div(distance(fp, [...POLE]), R);
  const iceNoise = fbm(perlinNoise, { seed: s(6), frequency: 1 / 3000, octaves: 2, position: fp });
  const ice = sub(1, smoothstep(0.27, 0.33, add(polar, mul(iceNoise, 0.01))));

  const tm = attribute("tmask");
  const flattened = lerp(attribute("bh"), townY, tm);
  // The shelf: sea ice is terrain lifted just clear of the water.
  const height = lerp(flattened, max(flattened, 7), ice);

  // --- climate ---------------------------------------------------------
  const h = attribute("h");
  const moisture = fbm(perlinNoise, {
    seed: s(7),
    frequency: 1 / 6500,
    octaves: 3,
    normalized: true,
    position: fp,
  });
  const moist = attribute("moist");
  const snowline = ramp(polar, [
    [0.3, -200],
    [0.6, 420],
    [1.3, 1250],
  ]);
  const snowCover = smoothstep(0, 170, sub(h, add(snowline, mul(iceNoise, 90))));
  const snow = attribute("snow");

  // --- farmland: whole parcels round each town, as far as the land invites
  // Not a ring. How far a town's farmland reaches is a noise read at the
  // CENTRE of the parcel a point is in, plus a draw of the parcel's own, so
  // a parcel is farmed or it is not and the outer edge of the farmland is
  // the edge of somebody's field; the reach differs by more from one parcel
  // to the next than a parcel is long. It is a distance in world units
  // rather than in town radii so that it is continuous where the nearest
  // town changes. The ground then has its say, point by point: farmland
  // keeps off the shore, the mountains and the snow, and off ground that
  // stands far above or below the town it belongs to.
  const spot = toFarm(x(), z());
  const here = parcelIn(spot.u, spot.v);
  const centre = fromFarm(
    add(spot.u, sub(mul(here.wide, 0.5), here.u)),
    add(spot.v, sub(mul(here.deep, 0.5), here.v)),
  );
  const lobes = fbm(perlinNoise, {
    seed: s(11),
    frequency: 1 / 1250,
    octaves: 2,
    normalized: true,
    position: vec(centre.x, 0, centre.z),
  });
  const fallow = 380;
  const fringe = 260;
  const farmReach = add(
    add(FARM_REACH_MIN, mul(smoothstep(0.33, 0.67, lobes), FARM_REACH_MAX - FARM_REACH_MIN - fallow - fringe)),
    mul(draw("fallow", here.key), fallow),
  );
  const level = sub(1, smoothstep(26, 58, abs(sub(natural, townY))));
  // It begins where the town's own outline ends, not at a radius.
  const farm = mul(
    mul(
      mul(smoothstep(24, 70, edge), mul(sub(1, smoothstep(0, fringe, sub(townDist, farmReach))), level)),
      mul(gt(townR, 1), smoothstep(4, 9, h)),
    ),
    mul(mul(sub(1, smoothstep(40, 110, m)), sub(1, snow)), sub(1, rd)),
  );

  // --- forest ----------------------------------------------------------
  const groves = fbm(perlinNoise, {
    seed: s(8),
    frequency: 1 / 1500,
    octaves: 2,
    normalized: true,
    position: fp,
  });
  // What the rain and the grove pattern allow, before the ground has a
  // say. A function of position alone, and an upper bound on `forest`, so
  // a tree lattice can reject most of its candidates on two cheap noises
  // before it pays for the height of the rest.
  const woodPotential = mul(
    smoothstep(0.47, 0.56, groves),
    smoothstep(0.36, 0.5, moisture),
  );
  // The treeline rides under the snowline, so it sits low near the pole
  // and high in the warm belt, and it wanders with the same noise the snow
  // does. `alpine` is the last 180 u of climb to it: 0 in the lowland
  // forest, 1 where the last tree stands.
  const belowSnow = sub(add(snowline, mul(iceNoise, 90)), h);
  const alpine = sub(1, smoothstep(TREELINE_BELOW_SNOW, TREELINE_BELOW_SNOW + 180, belowSnow));
  const forest = mul(
    mul(attribute("wood"), mul(smoothstep(6, 14, h), smoothstep(TREELINE_BELOW_SNOW, TREELINE_BELOW_SNOW + 150, belowSnow))),
    mul(
      mul(sub(1, smoothstep(300, 560, m)), sub(1, tm)),
      mul(mul(sub(1, snow), sub(1, smoothstep(0, 0.5, farm))), sub(1, rd)),
    ),
  );

  // --- colour ----------------------------------------------------------
  const f = attribute("forest");
  const fm = attribute("farm");
  const wet = smoothstep(0.36, 0.62, moist);
  const grass = lerp([0.6, 0.57, 0.3], [0.27, 0.47, 0.17], wet);
  const tundra = lerp([0.5, 0.49, 0.4], grass, smoothstep(0.42, 0.78, polar));
  // The dry belt: far from the pole and short of rain.
  const arid = mul(smoothstep(1.05, 1.4, polar), sub(1, smoothstep(0.34, 0.5, moist)));
  const biome = lerp(tundra, [0.8, 0.66, 0.42], arid);
  const wooded = lerp(biome, [0.13, 0.3, 0.13], mul(f, 0.85));

  // Everything from the bare ground up, twice: once whole, for a mesh's
  // vertex colours, and once without the parcels, the built ground and the
  // streets, for the atlas (`bareColor`).
  const paint = (dressed: boolean): Field => {
    // Parcels: a brick-offset lattice of fields, each one crop from a table.
    const farmed = dressed
      ? lerp(wooded, cropLookup(parcelAt(x(), z()).key, CROPS.map((c) => c.color)), mul(smoothstep(FARM_COVER[0], FARM_COVER[1], fm), FARM_PAINT))
      : wooded;

    const rocky = lerp(farmed, [...ROCK_COLOR], smoothstep(170, 520, m));
    const shore = lerp([...SAND_COLOR], rocky, smoothstep(BEACH[0], BEACH[1], h));
    const seabed = lerp([0.07, 0.18, 0.27], shore, smoothstep(-SHALLOWS, 0.5, h));
    // Snow does not lie evenly: rock shows through it in bands, which is
    // what gives a white slope something to read up close.
    const outcrop = smoothstep(
      -0.05,
      0.3,
      fbm(perlinNoise, { seed: s(9), frequency: 1 / 110, octaves: 2, position: fp }),
    );
    const snowy = lerp(seabed, [...SNOW_COLOR], mul(snow, add(0.35, mul(outcrop, 0.65))));

    // Gardens and verges follow the outline, so the paint is not a disc either.
    const yard = lerp(snowy, [0.36, 0.5, 0.24], mul(sub(1, smoothstep(-10, 45, edge)), 0.75));
    const urban = dressed ? lerp(yard, [...URBAN_COLOR], mul(ge(attribute("built"), 0.5), URBAN_PAINT)) : yard;
    // A road between towns is painted the same way, for the same reason,
    // and it is what a level too coarse to lay one draws instead.
    const routed = lerp(urban, [...ROAD_COLOR], mul(rd, mul(0.95, ge(h, 0.5))));
    // Streets are painted into the ground as well as built on it, so a town
    // reads as a town from an altitude where its slabs are a pixel wide.
    const sx = abs(sub(x(), mul(floor(add(div(x(), BLOCK_X), 0.5)), BLOCK_X)));
    const sz = abs(sub(z(), mul(floor(add(div(z(), BLOCK_Z), 0.5)), BLOCK_Z)));
    const onStreet = mul(max(le(sx, STREET_PAINT_HALF), le(sz, STREET_PAINT_HALF)), paved);
    const streeted = dressed ? lerp(routed, [...STREET_COLOR], onStreet) : routed;
    return lerp(streeted, [...SQUARE_COLOR], inSquare);
  };
  const color = paint(true);
  const bareColor = paint(false);

  return {
    cont,
    mtn,
    baseHeight,
    probeHeight,
    townMask,
    height,
    moisture,
    snowCover,
    woodPotential,
    forest,
    farm,
    roadLine,
    roadBend,
    alpine,
    color,
    bareColor,
    townEdge,
    buildable,
    built,
    paved,
    inSquare,
    townT,
    polar,
  };
}

/** The same smoothstep the grammar evaluates, for the host's camera probe. */
function smooth(e0: number, e1: number, v: number): number {
  if (e1 <= e0) return v >= e0 ? 1 : 0;
  const t = Math.min(1, Math.max(0, (v - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/**
 * Ground height from a base height and the nearest town, mirroring
 * `townMask` and the flatten step of `height` (the ice shelf aside, which
 * the camera never needs to stand on). The page uses it to keep the camera
 * above ground it has not cooked yet.
 */
export function flattenHeight(base: number, dist: number, townY: number, townR: number): number {
  if (!(townR > 0) || !Number.isFinite(dist)) return base;
  const mask = 1 - smooth(townR * FLAT_FRACTION, townR * BLEND_FRACTION, dist);
  return base + (townY - base) * mask;
}
