/**
 * The field atlas: the planet's own fields, baked to textures, so the two
 * coarsest levels can be drawn per FRAGMENT instead of per vertex.
 *
 * WHY. The planet level's mesh has a vertex every 1000 u and the
 * continent's every 250 u. A colour interpolated across a triangle that
 * size is a smear, and a coastline that is the edge of such a triangle is
 * a staircase; from 40 km down to 5 km that is the whole picture.
 *
 * WHICH PART OF THE PICTURE IS SHADER, AND WHICH IS GRAPH. The graphs
 * decide everything that is anywhere: the relief, the climate, which towns
 * exist, how far each one's farmland reaches and what every field grows.
 * This file draws those decisions, from the moment the globe appears until
 * the district level's own meshes arrive. Graph, looked up from a texture:
 *
 * - height, snow cover, forest density, farmland weight, bare-ground colour
 *   and the distance to a town's outline (`atlasBake.ts` runs the graphs'
 *   own `PlanetFields` expressions over a grid of positions);
 * - which parcels make one field, and its crop (`bakeParcels`, the same).
 *
 * Shader, worked out per pixel:
 *
 * - the coast, where the height crosses zero under this fragment, and the
 *   colour of the water by its depth;
 * - the edges of snow, forest and beach, and the shading of slopes;
 * - the parcel lattice and the hedge lines on it, the street lattice, and
 *   the crowns of the forest's roof. All three exist in the graphs too, as
 *   hedges, streets and canopy mounds, and are RESTATED here, because a
 *   texel is 31 u at best and a street is 9 u wide: baked, either is a
 *   blur with a staircase for an edge.
 *
 * Every number the two share is a constant of `fields.ts` (the sun's
 * bearing, of `bend.ts`), imported here and never retyped.
 *
 * TWO TIERS, because one texture cannot be both wide and fine: `wide`
 * covers the planet level's whole map, `near` the country round the
 * landing town at four times the density. A texel costs some thirty
 * octaves of noise, and the two tiers are two million texels, so the bake
 * runs in workers, a strip at a time, and the page only copies strips
 * into place. The page does bake one thing itself: a `wide` of 128 texels
 * a side, in slices, the moment the towns are known. It is a coarse
 * picture, but it is the globe, and it is on screen before a worker has
 * finished loading its modules; each later tier replaces it in place.
 * Where a worker cannot be started the page bakes a smaller plan itself,
 * in the same slices.
 */
import {
  ClampToEdgeWrapping,
  DataTexture,
  HalfFloatType,
  LinearFilter,
  NearestFilter,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
  Vector2,
  Vector4,
  type WebGLProgramParametersWithUniforms,
} from "three";
import {
  add,
  component,
  createPointCloud,
  evaluateField,
  gt,
  mul,
  position,
  vec,
  type Field,
  type Geometry,
} from "pcg-ts";
import { TOWN_EDGE_BIAS, f32Column, makeBaker, toHalf, townColumns, type Grid, type Strip } from "./atlasBake.js";
import type { AtlasReply, AtlasRequest } from "./atlasWorker.js";
import { SUN_DIRECTION, type BendOptions, type Hole } from "./bend.js";
import {
  BEACH,
  BLOCK_X,
  BLOCK_Z,
  CANOPY_COVER,
  CANOPY_PITCH,
  CROPS,
  FARM_BEND,
  FARM_COVER,
  FARM_PAINT,
  PARCEL_X,
  PARCEL_Z,
  ROCK_COLOR,
  SAND_COLOR,
  SHALLOWS,
  SNOW_COLOR,
  STREET_COLOR,
  STREET_MARGIN,
  STREET_PAINT_HALF,
  URBAN_COLOR,
  URBAN_PAINT,
  cropIndex,
  parcelIn,
  type PlanetFields,
} from "./fields.js";
import { PLANET_HALF } from "./levels.js";

/** Half the edge of the `near` tier, in world units. */
const NEAR_HALF = 16000;
/** Milliseconds of baking a main-thread slice aims for: before there is a picture to hold up, and after. */
const FIRST_SLICE_MS = 14;
const SLICE_MS = 7;
/** Texels a worker is handed at a time: a tenth of a second or so of work. */
const STRIP_TEXELS = 8192;
/** Milliseconds a worker may owe a strip without a word before it is taken for dead. */
const WORKER_SILENCE_MS = 20000;
/** Milliseconds over which the `near` tier fades in once it has landed. */
const NEAR_ARRIVAL_MS = 1400;
/**
 * The parcel table: one texel per parcel, `CROP_COLS` by `CROP_ROWS` of them
 * centred on the map's origin (33 km east and west, 43 km north and
 * south), which is further than the page lets the camera's target go. Past
 * it the table repeats.
 */
const CROP_COLS = 512;
const CROP_ROWS = 1024;

interface Job {
  readonly tier: "wide" | "near";
  readonly n: number;
  /** Baked by the page itself, in slices, whether or not there are workers. */
  readonly page?: boolean;
}

/** The order things land in: the globe at once, a sharper one, the country below, the whole again. */
const PLAN: readonly Job[] = [
  { tier: "wide", n: 128, page: true },
  { tier: "wide", n: 512 },
  { tier: "near", n: 1024 },
  { tier: "wide", n: 1024 },
];
/** What the page bakes by itself when it has no workers: a quarter of the texels. */
const PLAN_ALONE: readonly Job[] = [
  { tier: "wide", n: 128, page: true },
  { tier: "wide", n: 512, page: true },
  { tier: "near", n: 512, page: true },
];

function texture(data: Uint16Array | Uint8Array, n: number): DataTexture {
  const t = new DataTexture(data, n, n, RGBAFormat, data instanceof Uint16Array ? HalfFloatType : UnsignedByteType);
  t.magFilter = LinearFilter;
  t.minFilter = LinearFilter;
  t.wrapS = ClampToEdgeWrapping;
  t.wrapT = ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

/** A 1 x 1 stand-in: deep water, no snow, no forest, no farmland; no town near. */
function blank(kind: "field" | "ground"): DataTexture {
  return kind === "field"
    ? texture(new Uint16Array([toHalf(-2000), 0, 0, 0]), 1)
    : texture(new Uint8Array([90, 110, 70, 255]), 1);
}

/** The parcel table as a texture, read unfiltered: see `uAtlasCrops`. */
function cropTexture(data: Uint8Array): DataTexture {
  const t = new DataTexture(data, CROP_COLS, CROP_ROWS, RGBAFormat, UnsignedByteType);
  t.magFilter = NearestFilter;
  t.minFilter = NearestFilter;
  t.wrapS = RepeatWrapping;
  t.wrapT = RepeatWrapping;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

export interface AtlasStats {
  /** Jobs finished, of `jobs`. */
  readonly stage: number;
  readonly jobs: number;
  /** Where the bake ran: in this many workers, or on the page (0). */
  readonly workers: number;
  /** Milliseconds of baking, summed over every strip wherever it ran. */
  readonly bakeMs: number;
  /** The longest the PAGE was held by the atlas in one go: a slice, a strip copied in, a texture made. */
  readonly maxPageMs: number;
  /** Wall-clock milliseconds from `start` to the first job and to the last. */
  readonly firstMs: number;
  readonly wallMs: number;
  readonly failed: string | undefined;
}

export interface Atlas {
  readonly uniforms: {
    readonly uAtlasOn: { value: number };
    readonly uAtlasWideH: { value: DataTexture };
    readonly uAtlasWideC: { value: DataTexture };
    readonly uAtlasNearH: { value: DataTexture };
    readonly uAtlasNearC: { value: DataTexture };
    /**
     * One texel per parcel: its crop as an index into `CROPS`, then its
     * place in its field along the row and down the column, each 0 for a
     * field one parcel across, 1 for the first of two and 2 for the second.
     */
    readonly uAtlasCrops: { value: DataTexture };
    /** Centre x, centre z, half extent, weight. */
    readonly uAtlasNear: { value: Vector4 };
    /** World units a texel covers: wide, near. */
    readonly uAtlasTexel: { value: Vector2 };
    readonly uSeaRough: { value: number };
  };
  /**
   * Bake for this world: its seed, the fields made from it, and the planet
   * level's town list, with the `near` tier centred on (cx, cz). Abandons
   * a bake in progress. `onStage` is called as each job of THIS bake lands.
   */
  start(
    seed: number,
    fields: PlanetFields,
    towns: Geometry | undefined,
    cx: number,
    cz: number,
    onStage: () => void,
  ): void;
  /** How much of the `near` tier shows, 0..1; the page lowers it with altitude, every frame. */
  setNearFade(fade: number): void;
  stats(): AtlasStats;
}

export function createAtlas(): Atlas {
  const uniforms: Atlas["uniforms"] = {
    uAtlasOn: { value: 0 },
    uAtlasWideH: { value: blank("field") },
    uAtlasWideC: { value: blank("ground") },
    uAtlasNearH: { value: blank("field") },
    uAtlasNearC: { value: blank("ground") },
    uAtlasCrops: { value: cropTexture(new Uint8Array(CROP_COLS * CROP_ROWS * 4)) },
    uAtlasNear: { value: new Vector4(0, 0, NEAR_HALF, 0) },
    uAtlasTexel: { value: new Vector2(1000, 31.25) },
    uSeaRough: { value: 0.9 },
  };
  let run = 0;
  let nearLandedAt = -1;
  let plan: readonly Job[] = PLAN;
  let stage = 0;
  let workerCount = 0;
  let bakeMs = 0;
  let maxPageMs = 0;
  let startedAt = 0;
  let firstMs = 0;
  let wallMs = 0;
  let failed: string | undefined;
  let workers: Worker[] = [];

  const stopWorkers = (): void => {
    for (const w of workers) w.terminate();
    workers = [];
  };

  const atlas: Atlas = {
    uniforms,
    setNearFade(fade) {
      const t = nearLandedAt < 0 ? 0 : Math.min(1, (performance.now() - nearLandedAt) / NEAR_ARRIVAL_MS);
      uniforms.uAtlasNear.value.w = fade * t * t * (3 - 2 * t);
    },
    stats: () => ({ stage, jobs: plan.length, workers: workerCount, bakeMs, maxPageMs, firstMs, wallMs, failed }),
    start(seed, F, townsGeo, cx, cz, onStage) {
      const mine = ++run;
      stopWorkers();
      nearLandedAt = -1;
      plan = PLAN;
      stage = 0;
      workerCount = 0;
      bakeMs = 0;
      maxPageMs = 0;
      firstMs = 0;
      wallMs = 0;
      failed = undefined;
      startedAt = performance.now();
      uniforms.uAtlasOn.value = 0;
      // Whole texels of the finest wide grid, so the two tiers sample the
      // same lattice of positions where they overlap.
      const snap = (2 * PLANET_HALF) / 1024;
      const nx = Math.round(cx / snap) * snap;
      const nz = Math.round(cz / snap) * snap;
      uniforms.uAtlasNear.value.set(nx, nz, NEAR_HALF, 0);
      const towns = townColumns(townsGeo);
      const gridOf = (job: Job): Grid =>
        job.tier === "wide"
          ? { n: job.n, half: PLANET_HALF, ox: 0, oz: 0 }
          : { n: job.n, half: NEAR_HALF, ox: nx, oz: nz };

      /** The textures of one job, filling. */
      interface Sheet {
        readonly field: Uint16Array;
        readonly ground: Uint8Array;
        left: number;
      }
      let sheets: (Sheet | undefined)[] = [];
      /** Texels a side of each tier on screen: a coarser one that lands late must not replace it. */
      const shown = { wide: 0, near: 0 };
      /** Jobs of the page's own that have landed: what a fall back to `PLAN_ALONE` keeps. */
      let pageLanded = 0;

      const held = (t0: number): void => {
        maxPageMs = Math.max(maxPageMs, performance.now() - t0);
      };

      const land = (job: Job, sheet: Sheet): void => {
        const texel = (2 * (job.tier === "wide" ? PLANET_HALF : NEAR_HALF)) / job.n;
        const sharper = job.n > shown[job.tier];
        if (sharper) shown[job.tier] = job.n;
        if (sharper && job.tier === "wide") {
          uniforms.uAtlasWideH.value.dispose();
          uniforms.uAtlasWideC.value.dispose();
          uniforms.uAtlasWideH.value = texture(sheet.field, job.n);
          uniforms.uAtlasWideC.value = texture(sheet.ground, job.n);
          uniforms.uAtlasTexel.value.x = texel;
          uniforms.uAtlasOn.value = 1;
        } else if (sharper) {
          uniforms.uAtlasNearH.value.dispose();
          uniforms.uAtlasNearC.value.dispose();
          uniforms.uAtlasNearH.value = texture(sheet.field, job.n);
          uniforms.uAtlasNearC.value = texture(sheet.ground, job.n);
          uniforms.uAtlasTexel.value.y = texel;
          nearLandedAt = performance.now();
        }
        stage++;
        if (job.page === true) pageLanded++;
        if (stage === 1) firstMs = performance.now() - startedAt;
        if (stage >= plan.length) {
          wallMs = performance.now() - startedAt;
          stopWorkers();
        }
        onStage();
      };

      /** Put rows `[j0, j1)` of job `index` in place; land the job when it is whole. */
      const place = (index: number, j0: number, j1: number, strip: Strip): void => {
        const job = plan[index];
        let sheet = sheets[index];
        if (sheet === undefined) {
          sheet = { field: new Uint16Array(job.n * job.n * 4), ground: new Uint8Array(job.n * job.n * 4), left: job.n };
          sheets[index] = sheet;
        }
        sheet.field.set(strip.field, j0 * job.n * 4);
        sheet.ground.set(strip.ground, j0 * job.n * 4);
        sheet.left -= j1 - j0;
        if (sheet.left === 0) land(job, sheet);
      };

      /** A field read an attribute the chain does not write: draw the levels' own vertex colours, and say why. */
      const abandon = (message: string): void => {
        if (failed !== undefined) return;
        failed = message;
        console.warn(`planet atlas: bake abandoned, the coarse levels keep their vertex colours (${message})`);
        stopWorkers();
        pageJobs.length = 0;
        uniforms.uAtlasOn.value = 0;
        stage = plan.length;
        onStage();
      };

      /**
       * The page's own share: the jobs queued here, a few rows at a time
       * with a frame let through between, and then the parcel table.
       */
      const pageJobs: number[] = [];
      let pageBusy = false;
      const bakeOnPage = (): void => {
        if (pageBusy) return;
        pageBusy = true;
        const bake = makeBaker(F, towns);
        const crops = bakeParcels();
        let row = 0;
        let rows = 2;
        const slice = (): void => {
          if (mine !== run || failed !== undefined) return;
          const t0 = performance.now();
          // The parcel table waits for the first tier: from orbit a parcel
          // is a pixel, and the globe is what the page is waiting for.
          if (stage > 0 && !crops.done()) {
            crops.step();
            held(t0);
            setTimeout(slice, 0);
            return;
          }
          const index = pageJobs[0];
          const job = index === undefined ? undefined : plan[index];
          if (index === undefined || job === undefined) {
            if (crops.done()) pageBusy = false;
            else setTimeout(slice, 0);
            return;
          }
          const j1 = Math.min(job.n, row + rows);
          try {
            place(index, row, j1, bake(gridOf(job), row, j1));
          } catch (err) {
            abandon(err instanceof Error ? err.message : String(err));
            return;
          }
          const ms = performance.now() - t0;
          bakeMs += ms;
          held(t0);
          // Size the next slice from what this one cost.
          const aim = stage === 0 ? FIRST_SLICE_MS : SLICE_MS;
          rows = Math.max(1, Math.min(64, Math.floor((aim * (j1 - row)) / Math.max(0.05, ms))));
          row = j1;
          if (row >= job.n) {
            pageJobs.shift();
            row = 0;
            rows = 1;
          }
          setTimeout(slice, 0);
        };
        setTimeout(slice, 0);
      };

      /**
       * Every parcel in the table, by the graphs' own draws: which field
       * it belongs to (`parcelIn`, at its centre), and that field's
       * `cropIndex`, which is what `cropLookup` rounds into `CROPS`. A
       * band of rows a step.
       */
      const bakeParcels = (): { done(): boolean; step(): void } => {
        const data = new Uint8Array(CROP_COLS * CROP_ROWS * 4);
        const band = 16;
        const cloud = createPointCloud(CROP_COLS * band);
        const P = f32Column(cloud, "P");
        const field = parcelIn(
          mul(add(component(position(), 0), 0.5), PARCEL_X),
          mul(add(component(position(), 2), 0.5), PARCEL_Z),
        );
        const half = (size: Field, at: Field, one: number): Field => mul(gt(size, one), add(1, gt(at, one)));
        const entry = vec(
          cropIndex(field.key),
          half(field.wide, field.u, PARCEL_X),
          half(field.deep, field.v, PARCEL_Z),
        );
        let j = 0;
        return {
          done: () => j >= CROP_ROWS,
          step() {
            for (let b = 0, k = 0; b < band; b++) {
              for (let i = 0; i < CROP_COLS; i++, k++) {
                P[k * 3] = i - CROP_COLS / 2;
                P[k * 3 + 1] = 0;
                P[k * 3 + 2] = j + b - CROP_ROWS / 2;
              }
            }
            const drawn = evaluateField(entry, { geo: cloud, domain: "point", seed: 0 }).data;
            for (let k = 0, o = j * CROP_COLS * 4; k < CROP_COLS * band; k++, o += 4) {
              // `lookup` rounds to the nearest entry and clamps.
              data[o] = Math.min(CROPS.length - 1, Math.max(0, Math.round(drawn[k * 3])));
              data[o + 1] = drawn[k * 3 + 1];
              data[o + 2] = drawn[k * 3 + 2];
            }
            j += band;
            if (j >= CROP_ROWS) {
              uniforms.uAtlasCrops.value.dispose();
              uniforms.uAtlasCrops.value = cropTexture(data);
            }
          },
        };
      };

      /** No workers: the page bakes a smaller plan, all of it. What it had begun for itself it keeps. */
      let alone = false;
      const goAlone = (): void => {
        if (alone || mine !== run || failed !== undefined) return;
        alone = true;
        stopWorkers();
        workerCount = 0;
        plan = PLAN_ALONE;
        stage = pageLanded;
        for (let i = 0; i < plan.length; i++) {
          if (PLAN[i].page === true) continue;
          sheets[i] = undefined;
          pageJobs.push(i);
        }
        sheets.length = plan.length;
        bakeOnPage();
      };

      plan.forEach((job, index) => {
        if (job.page === true) pageJobs.push(index);
      });
      bakeOnPage();

      // The workers' strips, in the order the plan wants them landed.
      const strips: { index: number; j0: number; j1: number }[] = [];
      plan.forEach((job, index) => {
        if (job.page === true) return;
        const rows = Math.max(1, Math.floor(STRIP_TEXELS / job.n));
        for (let j0 = 0; j0 < job.n; j0 += rows) strips.push({ index, j0, j1: Math.min(job.n, j0 + rows) });
      });
      let nextStrip = 0;
      /** Hand a worker its next strip; false when there are none left. */
      const feed = (worker: Worker): boolean => {
        const id = nextStrip++;
        const s = strips[id];
        if (s === undefined) return false;
        const request: AtlasRequest = { kind: "strip", id, grid: gridOf(plan[s.index]), j0: s.j0, j1: s.j1 };
        worker.postMessage(request);
        return true;
      };
      try {
        const count = Math.max(1, Math.min(4, (navigator.hardwareConcurrency ?? 4) - 2));
        for (let i = 0; i < count; i++) {
          const worker = new Worker(new URL("./atlasWorker.ts", import.meta.url), { type: "module" });
          workers.push(worker);
          worker.onerror = goAlone;
          let owed = 0;
          let silence = 0;
          const listen = (): void => {
            clearTimeout(silence);
            if (owed > 0) silence = window.setTimeout(goAlone, WORKER_SILENCE_MS);
          };
          worker.onmessage = (ev: MessageEvent<AtlasReply>) => {
            if (mine !== run || alone) return;
            const reply = ev.data;
            if (reply.kind === "failed") {
              abandon(reply.message);
              return;
            }
            const t0 = performance.now();
            const s = strips[reply.id];
            bakeMs += reply.ms;
            place(s.index, s.j0, s.j1, reply.strip);
            held(t0);
            owed--;
            if (feed(worker)) owed++;
            listen();
          };
          const world: AtlasRequest = { kind: "world", seed, towns };
          worker.postMessage(world);
          // Two strips in hand, so a worker never waits on the page for its next.
          for (let k = 0; k < 2; k++) if (feed(worker)) owed++;
          listen();
        }
        workerCount = count;
      } catch {
        goAlone();
      }
    },
  };
  return atlas;
}

const WIDE = (2 * PLANET_HALF).toFixed(1);
const glsl = (v: number): string => v.toFixed(3);
const glslVec3 = (c: readonly [number, number, number]): string => `vec3( ${c.map(glsl).join(", ")} )`;
/** `CROPS[i].color` for a float index `i`, as a GLSL expression. */
const CROP_GLSL = CROPS.slice(0, -1).reduceRight(
  (rest, crop, i) => `( i < ${i}.5 ? ${glslVec3(crop.color)} : ${rest} )`,
  glslVec3(CROPS[CROPS.length - 1].color),
);

/**
 * The lookup, and the surface it gives. Fragment stage. `cover` is 1 where
 * a level with a coast of its own has wholly arrived (always 0 on the land materials):
 * there the sea is only the sea, because the ground is drawn by a mesh
 * fine enough to have a coast of its own.
 */
const ATLAS_GLSL = /* glsl */ `
  uniform float uAtlasOn;
  uniform sampler2D uAtlasWideH;
  uniform sampler2D uAtlasWideC;
  uniform sampler2D uAtlasNearH;
  uniform sampler2D uAtlasNearC;
  uniform sampler2D uAtlasCrops;
  uniform vec4 uAtlasNear;
  uniform vec2 uAtlasTexel;
  uniform float uSeaRough;

  float atlasNear( vec2 f, out vec2 q ) {
    q = ( f - uAtlasNear.xy ) / ( 2.0 * uAtlasNear.z ) + 0.5;
    vec2 e = min( q, 1.0 - q );
    return uAtlasNear.w * smoothstep( 0.0, 0.05, min( e.x, e.y ) );
  }
  // ( height, snow cover, forest density, farmland weight )
  vec4 atlasField( vec2 f ) {
    vec4 v = texture2D( uAtlasWideH, f / ${WIDE} + 0.5 );
    vec2 q;
    float k = atlasNear( f, q );
    if ( k > 0.0 ) v = mix( v, texture2D( uAtlasNearH, q ), k );
    return v;
  }
  // ( bare ground colour, distance to the nearest town's outline )
  vec4 atlasGround( vec2 f ) {
    vec4 c = texture2D( uAtlasWideC, f / ${WIDE} + 0.5 );
    vec2 q;
    float k = atlasNear( f, q );
    if ( k > 0.0 ) c = mix( c, texture2D( uAtlasNearC, q ), k );
    return vec4( c.rgb * c.rgb, c.a * 255.0 - ${glsl(TOWN_EDGE_BIAS)} );
  }
  float atlasGrain( vec2 p ) {
    vec3 q = fract( vec3( p.xyx ) * 0.1031 );
    q += dot( q, q.yzx + 33.33 );
    return fract( ( q.x + q.y ) * q.z );
  }
  // fields.ts, toFarm and fromFarm: the map to farmland coordinates and back.
  vec2 atlasToFarm( vec2 p ) {
    float u = p.x + ${glsl(FARM_BEND.x.swing)} * sin( p.y / ${glsl(FARM_BEND.x.over)} );
    return vec2( u, p.y + ${glsl(FARM_BEND.z.swing)} * sin( u / ${glsl(FARM_BEND.z.over)} ) );
  }
  vec2 atlasFromFarm( vec2 q ) {
    float z = q.y - ${glsl(FARM_BEND.z.swing)} * sin( q.x / ${glsl(FARM_BEND.z.over)} );
    return vec2( q.x - ${glsl(FARM_BEND.x.swing)} * sin( z / ${glsl(FARM_BEND.x.over)} ), z );
  }
  // The parcel table's entry for the parcel key names: its crop, and which
  // half of its field it is along the row and down the column.
  vec3 atlasCrop( vec2 key ) {
    return floor( texture2D( uAtlasCrops, ( key + 0.5 ) / vec2( ${CROP_COLS}.0, ${CROP_ROWS}.0 ) + 0.5 ).rgb * 255.0 + 0.5 );
  }
  // One sample of the farmland at p: the colour of its crop times how
  // farmed the parcel is, and that weight. The weight is read at the
  // parcel's CENTRE, so the edge of the farmland is the edge of a parcel.
  vec4 atlasParcel( vec2 p ) {
    vec2 size = vec2( ${glsl(PARCEL_X)}, ${glsl(PARCEL_Z)} );
    vec2 key = floor( atlasToFarm( p ) / size );
    float farm = smoothstep( ${glsl(FARM_COVER[0])}, ${glsl(FARM_COVER[1])}, atlasField( atlasFromFarm( ( key + 0.5 ) * size ) ).w );
    float i = atlasCrop( key ).x;
    return vec4( ${CROP_GLSL} * farm, farm );
  }
  // Distance from p to the nearest edge of its field.
  float atlasFieldEdge( vec2 p ) {
    vec2 size = vec2( ${glsl(PARCEL_X)}, ${glsl(PARCEL_Z)} );
    vec2 q = atlasToFarm( p );
    vec2 key = floor( q / size );
    vec2 part = atlasCrop( key ).yz;
    vec2 lo = q - key * size;
    vec2 hi = size - lo;
    lo += step( 1.5, part ) * size;
    hi += ( step( 0.5, part ) - step( 1.5, part ) ) * size;
    vec2 d = min( lo, hi );
    return min( d.x, d.y );
  }
  // How much of a pixel px wide a line of half-width w covers, d from its middle.
  float atlasLine( float d, float w, float px ) {
    return min( clamp( ( w + 0.5 * px - d ) / px, 0.0, 1.0 ), 2.0 * w / px );
  }
  // The roof of the forest from above: a crown on the lattice the region
  // level stands its canopy mounds on, lit from the side the sun is on,
  // so that the forest beyond the last mound is the same forest. 1 on
  // average.
  float atlasCanopy( vec2 f ) {
    vec2 cell = f / ${glsl(CANOPY_PITCH)};
    vec2 n = floor( cell );
    float best = 9.0;
    vec2 to = vec2( 0.0 );
    for ( int a = -1; a <= 1; a++ ) {
      for ( int b = -1; b <= 1; b++ ) {
        vec2 m = n + vec2( float( a ), float( b ) );
        vec2 d = cell - ( m + 0.5 + ( vec2( atlasGrain( m ), atlasGrain( m + 17.0 ) ) - 0.5 ) * 0.8 );
        float q = dot( d, d );
        if ( q < best ) { best = q; to = d; }
      }
    }
    return 1.08 - 0.26 * smoothstep( 0.1, 0.7, sqrt( best ) ) + 0.24 * dot( to, normalize( vec2( ${glsl(SUN_DIRECTION.x)}, ${glsl(SUN_DIRECTION.z)} ) ) );
  }
  // The sea by its depth: the seabed range of fields.ts is the shallows.
  vec3 atlasSea( float h ) {
    float d = max( -h, 0.0 );
    vec3 c = mix( vec3( 0.075, 0.33, 0.37 ), vec3( 0.022, 0.165, 0.30 ), smoothstep( 0.0, ${glsl(SHALLOWS)}, d ) );
    return mix( c, vec3( 0.010, 0.082, 0.205 ), smoothstep( 60.0, 800.0, d ) );
  }
  void atlasSurface( vec2 f, float cover, out vec3 albedo, out vec3 flatNormal, out float land, out float fineTier ) {
    // A pixel's footprint on the map, before anything branches.
    vec2 fx = dFdx( f );
    vec2 fy = dFdy( f );
    // World units this pixel covers: the grain below is finer than a
    // pixel from high up, and is faded out before it can shimmer.
    float px = max( length( abs( fx ) + abs( fy ) ), 0.001 );
    float fine = 1.0 - smoothstep( 14.0, 44.0, px );

    vec4 s = atlasField( f );
    float h = s.x;
    vec2 q;
    fineTier = atlasNear( f, q );
    float st = fineTier > 0.5 ? uAtlasTexel.y : uAtlasTexel.x;
    float hx = ( atlasField( f + vec2( st, 0.0 ) ).x - atlasField( f - vec2( st, 0.0 ) ).x ) / ( 2.0 * st );
    float hz = ( atlasField( f + vec2( 0.0, st ) ).x - atlasField( f - vec2( 0.0, st ) ).x ) / ( 2.0 * st );
    float slope = length( vec2( hx, hz ) );
    float g1 = atlasGrain( floor( f / 26.0 ) );

    vec4 ground = atlasGround( f );
    vec3 c = ground.rgb;
    float edge = ground.a;

    // Farmland: four samples across the pixel, so a parcel's edge is as
    // sharp as the screen and no sharper.
    vec4 crop = 0.25 * ( atlasParcel( f + 0.125 * fx + 0.375 * fy ) + atlasParcel( f - 0.125 * fx - 0.375 * fy )
      + atlasParcel( f + 0.375 * fx - 0.125 * fy ) + atlasParcel( f - 0.375 * fx + 0.125 * fy ) );
    // The higher the camera, the more of the land's own tone comes through:
    // at full strength a field a few pixels wide is confetti.
    float paint = ${glsl(FARM_PAINT)} * ( 1.0 - 0.3 * smoothstep( 3.0, 12.0, px ) );
    c = mix( c, crop.rgb / max( crop.a, 0.001 ), crop.a * paint );
    // A hedge line on every field's edge, once a pixel is small enough to
    // hold one. The district level plants most of those edges, not all:
    // from this height it is the fields that read, not which edge.
    c = mix( c, vec3( 0.21, 0.35, 0.15 ), atlasLine( atlasFieldEdge( f ), 2.0, px ) * crop.a * 0.8 * ( 1.0 - smoothstep( 9.0, 26.0, px ) ) );

    // The town: built ground inside its outline, and its streets on the
    // street lattice as far as the outline grown by STREET_MARGIN.
    c = mix( c, ${glslVec3(URBAN_COLOR)}, ( 1.0 - smoothstep( -0.5 * px, 0.5 * px, edge ) ) * ${glsl(URBAN_PAINT)} );
    vec2 block = vec2( ${glsl(BLOCK_X)}, ${glsl(BLOCK_Z)} );
    vec2 off = abs( f - floor( f / block + 0.5 ) * block );
    float street = 1.0 - ( 1.0 - atlasLine( off.x, ${glsl(STREET_PAINT_HALF)}, px ) ) * ( 1.0 - atlasLine( off.y, ${glsl(STREET_PAINT_HALF)}, px ) );
    c = mix( c, ${glslVec3(STREET_COLOR)}, street * ( 1.0 - smoothstep( -0.5 * px, 0.5 * px, edge - ${glsl(STREET_MARGIN)} ) ) );

    // Forest: the density the graphs thin their trees by, drawn as cover
    // above the value the region level plants a canopy mound at,
    // in the colour and value those mounds are.
    float wood = smoothstep( ${glsl(CANOPY_COVER - 0.07)}, ${glsl(CANOPY_COVER + 0.07)}, s.z + ( g1 - 0.5 ) * 0.12 * fine ) * ( 1.0 - crop.a );
    c = mix( c, vec3( 0.150, 0.325, 0.140 ) * mix( 1.0, atlasCanopy( f ), 1.0 - smoothstep( 7.0, 26.0, px ) ), wood * 0.94 );
    // Bare rock where the ground is too steep to hold anything.
    c = mix( c, ${glslVec3(ROCK_COLOR)}, smoothstep( 0.5, 1.0, slope ) * 0.75 );
    // The beach band of fields.ts.
    c = mix( ${glslVec3(SAND_COLOR)}, c, smoothstep( ${glsl(BEACH[0])}, ${glsl(BEACH[1])}, h ) );
    // The snow line: the baked cover, cut per fragment.
    float snow = smoothstep( 0.3, 0.46, s.y + ( g1 - 0.5 ) * 0.16 * fine );
    c = mix( c, ${glslVec3(SNOW_COLOR)}, snow * ( 0.93 - 0.4 * smoothstep( 0.7, 1.3, slope ) ) );

    // The coast is where the height crosses zero UNDER THIS FRAGMENT.
    float w = max( fwidth( h ) * 0.75, 0.02 );
    land = smoothstep( -w, w, h ) * ( 1.0 - cover );
    albedo = mix( atlasSea( h ), c, land );
    // Relief is drawn a little steeper than it is: a 40 u hill seen from
    // 20 km is otherwise no shading at all.
    flatNormal = normalize( vec3( -hx * 2.2 * land, 1.0, -hz * 2.2 * land ) );
  }
`;

/**
 * The shader edit that makes a wrapped lit material draw the atlas.
 *
 * - `"land"`: the planet and continent terrain, wholly.
 * - `"fine"`: the region terrain, but only as far as the `near` tier
 *   reaches. That tier's texels are half the region mesh's vertex spacing,
 *   so inside it the atlas is the better picture of the same fields; out
 *   of it the mesh's own vertex colours are, and they show instead.
 * - `"sea"`: the sea, which draws the same surface, so that it does not
 *   matter which of the two wins the depth test along a coast. `finer` is
 *   the disc the first level NOT drawn from the atlas has arrived in; the
 *   sea needs it, to be only the sea there.
 */
export function atlasExtension(
  atlas: Atlas,
  kind: "land" | "fine" | "sea",
  finer?: Hole,
): NonNullable<BendOptions["extend"]> {
  const region = finer;
  return {
    key: `atlas-${kind}`,
    apply(shader: WebGLProgramParametersWithUniforms) {
      for (const [name, uniform] of Object.entries(atlas.uniforms)) shader.uniforms[name] = uniform;
      if (region !== undefined) {
        shader.uniforms["uRegionCenter"] = region.center;
        shader.uniforms["uRegionRadius"] = region.radius;
        shader.uniforms["uRegionRing"] = region.ring;
      }
      const cover =
        region !== undefined
          ? // Only where that level is WHOLLY in. Across its ring it is
            // still part transparent, and what shows through it must be
            // the land the atlas draws, not open water.
            "( uRegionRadius > 0.0 && distance( vFlat, uRegionCenter ) < uRegionRadius - uRegionRing ? 1.0 : 0.0 )"
          : "0.0";
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <clipping_planes_pars_fragment>",
          "#include <clipping_planes_pars_fragment>\n" +
            (region !== undefined
              ? "uniform vec2 uRegionCenter;\nuniform float uRegionRadius;\nuniform float uRegionRing;\n"
              : "") +
            ATLAS_GLSL,
        )
        .replace(
          "#include <color_fragment>",
          /* glsl */ `#include <color_fragment>
          vec3 atlasNormal = vec3( 0.0, 1.0, 0.0 );
          float atlasLand = ${kind === "sea" ? "0.0" : "1.0"};
          float atlasMix = 0.0;
          if ( uAtlasOn > 0.5 ) {
            vec3 atlasAlbedo;
            float atlasFine;
            atlasSurface( vFlat, ${cover}, atlasAlbedo, atlasNormal, atlasLand, atlasFine );
            atlasMix = ${kind === "fine" ? "atlasFine" : "1.0"};
            diffuseColor.rgb = mix( diffuseColor.rgb, atlasAlbedo, atlasMix );
            atlasLand = mix( 1.0, atlasLand, atlasMix );
          }
          `,
        )
        .replace(
          "#include <roughnessmap_fragment>",
          "#include <roughnessmap_fragment>\nroughnessFactor = mix( uSeaRough, 0.95, atlasLand );\n",
        )
        .replace(
          "#include <normal_fragment_maps>",
          "#include <normal_fragment_maps>\n" +
            "if ( atlasMix > 0.0 ) normal = normalize( mix( normal, normalize( ( viewMatrix * vec4( bendCarry( vFlat, atlasNormal ), 0.0 ) ).xyz ), atlasMix ) );\n",
        );
    },
  };
}
