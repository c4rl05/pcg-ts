/**
 * Orbit to rooftops: one planet, five levels, one continuous zoom.
 *
 * WHAT THIS PAGE IS FOR. The library's runtime claims that a world can be
 * generated hierarchically — an unbounded level above, cell levels below,
 * each finer one constrained by the one above it — and that the result is
 * one place rather than five scenes. This page is that claim with a camera
 * on it: start above a globe, scroll, and end up over the roofs of a town
 * that was chosen from orbit, on ground whose height is the same function
 * the continent was drawn from.
 *
 * WHAT THE HOST OWNS. Four things, all of them about looking and none
 * about content: the wrap that draws a flat map as a sphere (`bend.ts`),
 * the hole each coarse level gets where a finer one has arrived, the
 * shader that draws the graphs' fields per pixel where a mesh is too
 * coarse to hold them (`atlas.ts`, whose header says what is shader and
 * what is graph), and the sea, which is a sphere of radius R and so has
 * nothing to generate. The sky and the air are a colour and a fog, and
 * from orbit there is a night side, a cloud field and the lights of the
 * towns (`sky.ts`), all three gone before the camera is low enough to see
 * a house. Everything else on screen — where the coast runs, what grows,
 * which block has a three-storey house on it — came out of the five graphs
 * in the panel.
 *
 * NOTHING HERE CUTS. The camera is one rig from 62 km to 29 m: a target on
 * the ground, a distance, and a pitch that is a function of the distance.
 * The streaming viewpoint is that target at the camera's height above it,
 * and the levels are cube-celled, so height is what switches a level on:
 * detail arrives because the runtime decided the viewpoint was now close
 * enough, never because the page swapped a scene.
 */
import {
  AmbientLight,
  BackSide,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  DirectionalLight,
  FogExp2,
  Group,
  HemisphereLight,
  IcosahedronGeometry,
  InstancedMesh,
  Mesh,
  MeshDepthMaterial,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  RGBADepthPacking,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Vector3,
  WebGLRenderer,
  AdditiveBlending,
  type Material,
} from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import {
  World,
  collectGraphAssets,
  cook,
  createPointCloud,
  evaluateField,
  type CellCoord,
  type CellOutputs,
} from "pcg-ts";
import { ownsGeometry, toBufferGeometry, toInstancedMeshes, type AssetMap } from "pcg-ts/three";
import { createPlaceholderAssets } from "../../shared/assets.js";
import { createOverlay } from "../../shared/overlay.js";
import { attachGraphPanel } from "../../shared/graph/panel.js";
import { attachWordmark } from "../../shared/wordmark.js";
import { atlasExtension, createAtlas } from "./atlas.js";
import { f32Column } from "./atlasBake.js";
import { SUN_DIRECTION, bendDirection, bendMaterial, bendPoint, daylight, makeHole, type Hole } from "./bend.js";
import { BLOCK_Z, HIGHWAY_W, LOT, PLANET_RADIUS, flattenHeight, type PlanetFields } from "./fields.js";
import { LEVEL_NAMES, REPLACED, RUNGS, makeAssetGraph, makePlanetLevels } from "./levels.js";
import { createRoads, type RoadSample } from "./roads.js";
import { createClouds, createTownLights } from "./sky.js";

const R = PLANET_RADIUS;
const query = new URLSearchParams(location.search);
const still = query.has("still");

/**
 * Per-frame cook budget in ms, and the larger bite taken while there is no
 * planet yet: nothing is on screen to stutter, and every yield before the
 * planet level is in is time the page stays black.
 */
const BUDGET_MS = 8;
const FIRST_BUDGET_MS = 120;
const MAX_COOKS_PER_UPDATE = 3;

/** Camera distance limits: orbit, and over the roofs of a town, about 29 m up. */
const FAR_DISTANCE = 62000;
const NEAR_DISTANCE = 92;

/** Named scales, as camera distances. `?cam=<name>` starts at one; the panel flies to them. */
const SCALES: Readonly<Record<string, number>> = {
  orbit: FAR_DISTANCE,
  continent: 15000,
  region: 3600,
  district: 620,
  rooftops: NEAR_DISTANCE,
};
/** Radians a second the camera circles the town once the descent that plays itself has landed, until somebody touches something. */
const AUTO_ORBIT_RATE = 0.075;

/** How far a coarser level's terrain is sunk under the finer one laid over it, per level. */
const SINK: Readonly<Record<string, number>> = {
  planet: 12,
  continent: 5,
  region: 1.4,
  district: 0.18,
  street: 0,
};
/**
 * And how much further where the finer one has arrived: about the most a
 * triangle of the level can stand above the ground it approximates, away
 * from the mountains. The planet has none: the continent over it draws the
 * same atlas, so which of the two wins a pixel cannot be seen.
 */
const RING_SINK: Readonly<Record<string, number>> = {
  continent: 30,
  region: 7,
  district: 1.2,
};
/** The share of a disc's radius its ring takes: where a level dissolves into the one above it. */
const RING_SHARE = 0.32;

// --- renderer ----------------------------------------------------------

const renderer = new WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
// Nothing is shown until there is a planet to show: the sea is drawn from
// the first frame, the land a second or two later, and an ocean-only ball
// is not this page's first picture. `reveal` fades the canvas in.
renderer.domElement.style.opacity = "0";
document.body.appendChild(renderer.domElement);
function reveal(shown: boolean): void {
  renderer.domElement.style.transition = shown ? "opacity 0.5s ease-out" : "none";
  renderer.domElement.style.opacity = shown ? "1" : "0";
}

const scene = new Scene();
const SPACE = new Color(0x02040a);
const SKY = new Color(0x9fc6ea);
scene.background = SPACE.clone();
const fog = new FogExp2(SKY.getHex(), 0);
scene.fog = fog;

const camera = new PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.5, 600000);
scene.add(new HemisphereLight(0xcfe2ff, 0x4a4438, 0.95));
scene.add(new AmbientLight(0xffffff, 0.18));
const sun = new DirectionalLight(0xfff0d8, 2.1);
scene.add(sun);
scene.add(sun.target);
/**
 * Which side of the globe is night. The sun's compass bearing is the
 * light's; its height is NOT. The light stands 38 degrees up, which from
 * orbit would leave night as a sliver on the limb. So the globe is shaded
 * as if the sun stood GLOBE_SUN_ELEVATION above the horizon OF THE LANDING
 * TOWN: the terminator then crosses the disc that many degrees of arc
 * down-sun of the town (about 7 km of map), wherever on the map the town
 * turned out to be. Two things follow, and both are the point. The
 * opening, which looks straight down at the town, always has night across
 * a third of the disc; and the town itself always stands in full day, by
 * the same margin, so the descent never ends in the dark. By the time a
 * shadow could give the difference in height away the globe's shading has
 * faded out (`NIGHT_FLOOR`) and the light is the only sun there is.
 */
const GLOBE_SUN_ELEVATION = (14 * Math.PI) / 180;
function aimGlobeSun(x: number, z: number): void {
  const along = Math.hypot(SUN_DIRECTION.x, SUN_DIRECTION.z);
  const c = Math.cos(GLOBE_SUN_ELEVATION) / along;
  bendDirection(x, z, SUN_DIRECTION.x * c, Math.sin(GLOBE_SUN_ELEVATION), SUN_DIRECTION.z * c, daylight.sun.value);
}
aimGlobeSun(0, 0);
/** Camera altitudes between which the night side fades in. Below the first, light is the scene's alone. */
const NIGHT_FLOOR = 6000;
const NIGHT_CEILING = 20000;
/** The town lights are gone below the first of these; the clouds likewise. */
const LIGHTS_FADE: readonly [number, number] = [5000, 9000];
const CLOUDS_FADE: readonly [number, number] = [9000, 25000];
/** The roads between towns fade IN below these: higher up a road is a tenth of a pixel. */
const ROADS_FADE: readonly [number, number] = [7000, 10500];
/** The atlas's fine tier is used below these; above them a pixel is wider than its texels. */
const NEAR_TIER_FADE: readonly [number, number] = [22000, 34000];
/**
 * The heading the page opens on. From orbit the camera looks straight
 * down, so the heading only turns the disc: this one puts the sun off the
 * left of the picture and the night side, with the lights of its towns,
 * across the right-hand third, the terminator leaning rather than upright.
 */
const OPENING_HEADING = Math.atan2(-SUN_DIRECTION.z, -SUN_DIRECTION.x) + 0.45;

/**
 * Shadows. The light casts from the first frame, though nothing that
 * casts exists above a kilometre and a half: switching it on at some
 * altitude instead changes the light state every lit material was
 * compiled against, and all of them recompile in the one frame, mid-fall. The
 * shadow pass draws through the same wrap as the picture (a depth material
 * bent like every other), and the lookup uses the wrapped position, so a
 * shadow lands where the wrapped caster puts it. The light's box follows
 * the target and widens with distance: 15 cm texels over the roofs, a metre
 * over a district.
 */
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.05;
sun.castShadow = true;
/** Levels whose instances cast: the two close enough for a shadow to be seen. */
const CASTERS: readonly string[] = ["district", "street"];

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// --- the sea and the air: the two things with nothing to generate -------

/**
 * The sea is the sphere itself, drawn as a fan of rings in the flat map
 * and wrapped like everything else, so its surface is exact under the
 * camera (a tessellated sphere of radius R sags metres between its
 * vertices, which moves a coastline) and coarse only where it is far.
 */
function seaGeometry(): BufferGeometry {
  const rings = 150;
  const around = 144;
  const positions: number[] = [0, 0, 0];
  const growth = Math.pow((2.5 * R) / 2, 1 / (rings - 1));
  let radius = 2;
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < around; j++) {
      const a = (j / around) * Math.PI * 2;
      positions.push(Math.sin(a) * radius, 0, Math.cos(a) * radius);
    }
    radius *= growth;
  }
  const index: number[] = [];
  for (let j = 0; j < around; j++) index.push(0, 1 + j, 1 + ((j + 1) % around));
  for (let i = 0; i < rings - 1; i++) {
    const a = 1 + i * around;
    const b = a + around;
    for (let j = 0; j < around; j++) {
      const k = (j + 1) % around;
      index.push(a + j, b + j, b + k, a + j, b + k, a + k);
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  return geo;
}

/**
 * One disc per level: where the level BELOW it has arrived. See `Hole` in
 * `bend.ts` for how a level uses its own and its parent's.
 */
const holes: Record<string, Hole> = {};
for (const name of LEVEL_NAMES) holes[name] = makeHole();

/** The fields of `fields.ts` as textures, for the three coarsest levels and the sea. */
const atlas = createAtlas();

/**
 * The sea draws the atlas too, land included, so along a coast it does not
 * matter whether the sea or a 1000 u triangle of land wins the depth test:
 * both show what the height says is under that pixel. It is matt from high
 * up. A glossy sphere this small mirrors the sun as a white disc a tenth
 * of the planet wide, which read as a fault in the picture; near the
 * water the page lowers the roughness and the sun lies on the sea as a
 * path, where that is what it looks like.
 */
const sea = new Mesh(
  seaGeometry(),
  bendMaterial(new MeshStandardMaterial({ color: 0x1c5a86, roughness: 0.9, metalness: 0 }), {
    sphereNormal: true,
    extend: atlasExtension(atlas, "sea", holes["region"]),
  }),
);
sea.frustumCulled = false;
scene.add(sea);

/** A rim of scattered light round the limb; it fades as the camera enters it. */
const airMaterial = new ShaderMaterial({
  uniforms: { uStrength: { value: 1 }, uSunDir: daylight.sun, uNight: daylight.amount },
  vertexShader: /* glsl */ `
    varying vec3 vNormalV;
    varying vec3 vViewV;
    varying vec3 vOut;
    void main() {
      vOut = normalize( position );
      vec4 mv = modelViewMatrix * vec4( position, 1.0 );
      vNormalV = normalize( normalMatrix * normal );
      vViewV = normalize( -mv.xyz );
      gl_Position = projectionMatrix * mv;
    }
  `,
  fragmentShader: /* glsl */ `
    uniform float uStrength;
    uniform vec3 uSunDir;
    uniform float uNight;
    varying vec3 vNormalV;
    varying vec3 vViewV;
    varying vec3 vOut;
    void main() {
      float rim = 1.0 - abs( dot( normalize( vNormalV ), normalize( vViewV ) ) );
      // The shell is seen from behind: grazing at its own edge (rim 1),
      // steepest where it meets the planet's limb (rim about 0.7).
      float depth = clamp( ( 1.0 - rim ) / 0.3, 0.0, 1.0 );
      // No sun, no scattered light: the rim goes out round the night side.
      float lit = mix( 1.0, 0.04 + 0.96 * smoothstep( -0.25, 0.15, dot( normalize( vOut ), uSunDir ) ), uNight );
      gl_FragColor = vec4( vec3( 0.36, 0.62, 1.0 ) * depth * depth * 0.85 * uStrength * lit, 1.0 );
    }
  `,
  side: BackSide,
  blending: AdditiveBlending,
  transparent: true,
  depthWrite: false,
});
const air = new Mesh(new SphereGeometry(R * 1.045, 96, 64), airMaterial);
air.position.set(0, -R, 0);
air.frustumCulled = false;
air.renderOrder = -1;
scene.add(air);

/** The cloud field shares the sea's fan: wide enough to pass the limb, fine under the camera. */
const clouds = createClouds(sea.geometry);
scene.add(clouds.mesh);
const townLights = createTownLights();
scene.add(townLights.points);
/** The roads between towns, until the district level arrives and lays them as slabs. */
const roads = createRoads(holes["region"]);
scene.add(roads.mesh);

/**
 * The sky from inside the air: pale at the horizon, deeper overhead. A
 * shell round the camera that writes no depth, so it is only ever behind
 * the world; "up" is the wrap's normal where the camera stands.
 */
const skyMaterial = new ShaderMaterial({
  uniforms: {
    uUp: { value: new Vector3(0, 1, 0) },
    uInAir: { value: 0 },
    uHorizon: { value: new Color(0xc9def0) },
    uZenith: { value: new Color(0x4f8fd0) },
    uSpace: { value: SPACE.clone() },
  },
  vertexShader: /* glsl */ `
    varying vec3 vDir;
    void main() {
      vDir = position;
      gl_Position = projectionMatrix * viewMatrix * vec4( position + cameraPosition, 1.0 );
    }
  `,
  fragmentShader: /* glsl */ `
    uniform vec3 uUp;
    uniform float uInAir;
    uniform vec3 uHorizon;
    uniform vec3 uZenith;
    uniform vec3 uSpace;
    varying vec3 vDir;
    void main() {
      float lift = dot( normalize( vDir ), uUp );
      vec3 sky = mix( uHorizon, uZenith, pow( clamp( lift, 0.0, 1.0 ), 0.55 ) );
      gl_FragColor = vec4( mix( uSpace, sky, uInAir ), 1.0 );
    }
  `,
  side: BackSide,
  depthWrite: false,
  depthTest: false,
  fog: false,
});
const sky = new Mesh(new SphereGeometry(1000, 24, 16), skyMaterial);
sky.frustumCulled = false;
sky.renderOrder = -10;
scene.add(sky);

// --- materials: one per (level, role), shared by every cell -------------

/**
 * Terrain. The planet and the continent draw the atlas; so does the
 * region, as far as the atlas's fine tier reaches, because that tier is
 * twice as dense as the region's own vertices (elsewhere, and on the two
 * finest levels, a mesh draws its vertex colours). Every level but the planet is transparent
 * only so that it can fade in across its ring (see `Hole`); the meshes of
 * one level never overlap, and levels are drawn coarse to fine.
 */
const terrainMaterials: Record<string, Material> = {};
LEVEL_NAMES.forEach((name, i) => {
  const atlased = i < 2 ? "land" : i === 2 ? "fine" : undefined;
  terrainMaterials[name] = bendMaterial(
    new MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: 0.95,
      metalness: 0,
      transparent: i > 0,
    }),
    {
      hole: i < LEVEL_NAMES.length - 1 ? holes[name] : undefined,
      cover: i > 0 ? holes[LEVEL_NAMES[i - 1]] : undefined,
      sink: SINK[name] ?? 0,
      ringSink: RING_SINK[name],
      extend: atlased !== undefined ? atlasExtension(atlas, atlased) : undefined,
    },
  );
});

/** Base colour per asset id; an instance's `tint` multiplies it. */
const ASSET_COLOURS: Readonly<Record<string, number>> = {
  canopy: 0xffffff,
  treeFar: 0xffffff,
  pine: 0xffffff,
  birch: 0x8fbf5a,
  bush: 0x5f9c48,
  boulder: 0x8c8578,
  lamp: 0xffffff,
  body: 0xffffff,
  roof: 0xffffff,
  slab: 0xffffff,
};

/**
 * How an instance layer of `level` crosses the rings: it dissolves in,
 * instance by instance, where its level arrives, and (when a finer level
 * redraws it) out where that one does.
 */
function instanceRings(level: string, replaced: boolean): { cover?: Hole; hole?: Hole; whole: true } {
  const i = LEVEL_NAMES.indexOf(level);
  return {
    cover: i > 0 ? holes[LEVEL_NAMES[i - 1]] : undefined,
    hole: replaced ? holes[level] : undefined,
    whole: true,
  };
}

const instanceMaterials = new Map<string, Material>();
function instanceMaterial(level: string, assetId: string, replaced: boolean): Material {
  const key = `${level}:${replaced ? "replaced" : "kept"}:${assetId}`;
  let m = instanceMaterials.get(key);
  if (m === undefined) {
    m = bendMaterial(
      new MeshStandardMaterial({
        color: ASSET_COLOURS[assetId] ?? 0xffffff,
        flatShading: true,
        roughness: 0.9,
        metalness: 0,
      }),
      instanceRings(level, replaced),
    );
    instanceMaterials.set(key, m);
  }
  return m;
}

/** The shadow pass's material for the same layer: an instance that has dissolved casts nothing. */
const depthMaterials = new Map<string, Material>();
function depthMaterial(level: string, replaced: boolean): Material {
  const key = `${level}:${replaced ? "replaced" : "kept"}`;
  let m = depthMaterials.get(key);
  if (m === undefined) {
    m = bendMaterial(new MeshDepthMaterial({ depthPacking: RGBADepthPacking }), instanceRings(level, replaced));
    depthMaterials.set(key, m);
  }
  return m;
}

// --- assets: placeholder vegetation, and the meshes the graph supplies ---

/** Four pines from far off, on a unit square of ground and at most a unit tall. */
function treeClump(): BufferGeometry {
  const trees: readonly (readonly [number, number, number])[] = [
    [-0.27, -0.22, 1],
    [0.24, -0.28, 0.8],
    [-0.2, 0.27, 0.72],
    [0.28, 0.21, 0.9],
  ];
  return mergeGeometries(trees.map(([x, z, tall]) => new ConeGeometry(0.13, tall * 0.85, 7, 1, true).translate(x, tall * 0.575, z)));
}

const assetGraph = makeAssetGraph();
const placeholders = createPlaceholderAssets().known;
const inert = new MeshStandardMaterial();
const assets: AssetMap = {
  pine: { geometry: placeholders["pine"].geometry, material: inert },
  birch: { geometry: placeholders["birch"].geometry, material: inert },
  bush: { geometry: placeholders["bush"].geometry, material: inert },
  boulder: { geometry: placeholders["boulder"].geometry, material: inert },
  lamp: { geometry: placeholders["lamp"].geometry, material: inert },
  treeFar: { geometry: treeClump(), material: inert },
  canopy: { geometry: new IcosahedronGeometry(0.5, 1).scale(1, 0.62, 1).translate(0, 0.1, 0), material: inert },
};

async function cookAssets(): Promise<void> {
  const result = await cook(assetGraph);
  const meshes = collectGraphAssets(assetGraph.describe().outputs, result.outputs);
  for (const [id, geo] of meshes) {
    assets[id] = { geometry: toBufferGeometry(geo, { normals: false }), material: inert };
  }
}

// --- overlay -----------------------------------------------------------

const overlay = createOverlay({
  title: "Planet",
  info: "One generated planet, five levels, one fall from orbit to the rooftops of a town. Touch anything to take over.",
});
// Four rows, two or three numbers each: the readout is here to be glanced
// at, and nine rows of it covered a fifth of the picture.
const setScale = overlay.addStat("Scale");
const setLevels = overlay.addStat("Levels / cells");
const setNodes = overlay.addStat("Nodes / instances");
const setWork = overlay.addStat("Tris / pending / cook");
const graphSlot = overlay.addSlot();

// --- world -------------------------------------------------------------

interface CellRecord {
  readonly group: Group;
  readonly instances: number;
}

interface Town {
  readonly x: number;
  readonly z: number;
  readonly y: number;
  readonly r: number;
}

interface Rig {
  readonly world: World;
  readonly group: Group;
  readonly fields: PlanetFields;
  readonly cells: Map<string, CellRecord>;
  readonly loaded: Record<string, Set<string>>;
  readonly abort: AbortController;
  towns: Town[];
  /** Cells that threw, as `level:x,z`: reported once, and not asked for again. */
  readonly failed: Set<string>;
  /** The cell being cooked: what an update that throws is put down to. */
  cooking: string | undefined;
  nodesCooked: number;
  cookMs: number;
  cookCount: number;
  cookMax: number;
  disposed: boolean;
}

let seed = Number(query.get("seed") ?? 20261109) >>> 0;
let rig: Rig | undefined;
/** The last update found nothing to cook and nothing waiting. */
let idle = false;
let pending = 0;

function disposeCell(record: CellRecord): void {
  record.group.traverse((obj) => {
    if (obj instanceof InstancedMesh) {
      if (ownsGeometry(obj)) obj.geometry.dispose();
      obj.dispose();
    } else if (obj instanceof Mesh) {
      obj.geometry.dispose();
    }
  });
  record.group.removeFromParent();
}

function readTowns(outputs: CellOutputs): Town[] {
  const item = outputs["towns"]?.[0];
  if (item === undefined || item.kind !== "geometry") return [];
  const P = item.geo.attrs.point.require("P").data;
  const site = item.geo.attrs.point.require("site").data;
  const towns: Town[] = [];
  for (let i = 0; i < item.geo.pointCount; i++) {
    towns.push({ x: P[i * 3], z: P[i * 3 + 2], y: site[i * 3], r: site[i * 3 + 1] });
  }
  return towns;
}

/** The planet level's road samples, each set on the ground the camera probe reports under it. */
function readRoads(r: Rig, outputs: CellOutputs): RoadSample[] {
  const item = outputs["roads"]?.[0];
  if (item === undefined || item.kind !== "geometry" || item.geo.pointCount === 0) return [];
  const n = item.geo.pointCount;
  const pts = item.geo.attrs.point;
  const seg = pts.require("seg").data;
  const step = pts.get("step")?.data;
  const cloud = createPointCloud(n);
  const P = f32Column(cloud, "P");
  for (let i = 0; i < n; i++) {
    P[i * 3] = seg[i * 4];
    P[i * 3 + 2] = seg[i * 4 + 1];
  }
  const base = evaluateField(r.fields.probeHeight, { geo: cloud, domain: "point", seed: 0 }).data;
  const samples: RoadSample[] = [];
  for (let i = 0; i < n; i++) {
    const x = seg[i * 4];
    const z = seg[i * 4 + 1];
    const near = nearestTown(r, x, z);
    const y = near.town === undefined ? base[i] : flattenHeight(base[i], near.dist, near.town.y, near.town.r);
    samples.push({
      x,
      y: Math.max(y, 0) + 2,
      z,
      tx: seg[i * 4 + 2],
      tz: seg[i * 4 + 3],
      step: step === undefined ? 40 : Number(step[i]),
    });
  }
  return samples;
}

function nearestTown(r: Rig, x: number, z: number): { town: Town | undefined; dist: number } {
  let town: Town | undefined;
  let dist = Infinity;
  for (const t of r.towns) {
    const d = Math.hypot(t.x - x, t.z - z);
    if (d < dist) {
      dist = d;
      town = t;
    }
  }
  return { town, dist };
}

function buildCell(r: Rig, level: string, coord: CellCoord, outputs: CellOutputs): void {
  const key = `${level}:${coord.join(",")}`;
  const group = new Group();
  group.name = key;
  const replaced = REPLACED[level] ?? [];
  const casts = CASTERS.includes(level);
  const order = LEVEL_NAMES.indexOf(level);
  let instances = 0;
  for (const name of Object.keys(outputs)) {
    if (name === "towns") continue;
    const isReplaced = replaced.includes(name);
    for (const item of outputs[name] ?? []) {
      if (item.kind === "geometry") {
        if (item.geo.primitiveCount === 0) continue;
        const mesh = new Mesh(toBufferGeometry(item.geo, { normals: false }), terrainMaterials[level]);
        mesh.frustumCulled = false;
        mesh.receiveShadow = true;
        // Coarse to fine: a finer level fades in OVER the one it refines.
        mesh.renderOrder = order;
        group.add(mesh);
      } else if (item.kind === "instances") {
        const meshes = toInstancedMeshes(item.batches, assets, {
          materialFor: (batch) => instanceMaterial(level, batch.assetId, isReplaced),
        });
        for (const mesh of meshes) {
          mesh.frustumCulled = false;
          mesh.receiveShadow = true;
          if (casts && name !== "laneMarks" && !name.startsWith("roads") && !name.startsWith("pavement")) {
            mesh.castShadow = true;
            mesh.customDepthMaterial = depthMaterial(level, isReplaced);
          }
          instances += mesh.count;
          group.add(mesh);
        }
      }
    }
  }
  const previous = r.cells.get(key);
  if (previous !== undefined) disposeCell(previous);
  r.group.add(group);
  r.cells.set(key, { group, instances });
  r.loaded[level]?.add(coordKey(coord));
}

function coordKey(coord: CellCoord): string {
  return coord.length === 3 ? `${coord[0]},${coord[2]}` : coord.join(",");
}

const panel = attachGraphPanel([], { into: graphSlot, title: "Planet" });

/** Whether a cell can be had: neither it nor any cell it lies in has thrown. */
function stands(r: Rig, level: string, coord: CellCoord): boolean {
  if (r.failed.size === 0) return true;
  const own = RUNGS.findIndex((rung) => rung.name === level);
  for (let i = own; i >= 0; i--) {
    const k = RUNGS[own].cellSize / RUNGS[i].cellSize;
    const above = coord.map((c) => Math.floor(c * k));
    if (r.failed.has(`${RUNGS[i].name}:${above[0]},${above[above.length - 1]}`)) return false;
  }
  return true;
}

/** The planet level is in: its towns, its roads, where to land, and the atlas, which needs the towns. */
function settlePlanet(r: Rig, outputs: CellOutputs): void {
  r.towns = readTowns(outputs);
  townLights.set(r.towns, seed);
  roads.set(readRoads(r, outputs));
  chooseLanding(r);
  const towns = outputs["towns"]?.[0];
  // The picture appears with the first atlas tier, when the land is drawn
  // the way it will stay. A bake can outlive its world: only the world on
  // screen may show the canvas.
  atlas.start(seed, r.fields, towns?.kind === "geometry" ? towns.geo : undefined, view.x, view.z, () => {
    if (r.disposed) return;
    reveal(true);
    if (revealedAt < 0) revealedAt = performance.now();
  });
}

function buildWorld(): void {
  if (rig !== undefined) {
    rig.disposed = true;
    rig.abort.abort();
    for (const record of rig.cells.values()) disposeCell(record);
    scene.remove(rig.group);
  }
  const built = makePlanetLevels(seed);
  const group = new Group();
  scene.add(group);
  const loaded: Record<string, Set<string>> = {};
  for (const name of LEVEL_NAMES) loaded[name] = new Set();
  const nodeCounts = new Map(built.levels.map((l) => [l.name, l.graph.describe().nodes.length]));
  const world = new World({
    seed,
    levels: built.levels.map((level) => ({
      ...level,
      cellFilter: level.cellFilter && ((cell) => level.cellFilter?.(cell) === true && stands(next, level.name, cell.coord)),
      bind(graph, ctx) {
        next.cooking = `${level.name}:${coordKey(ctx.coord)}`;
        level.bind?.(graph, ctx);
      },
    })),
    onCellReady: (level, coord, outputs) => {
      next.cooking = undefined;
      if (next.disposed) return;
      next.nodesCooked += nodeCounts.get(level) ?? 0;
      try {
        buildCell(next, level, coord, outputs);
        if (level === "planet") settlePlanet(next, outputs);
      } catch (err) {
        // The World has the cell and will not cook it again: it is only not drawn.
        console.error(`planet: cell ${level}:${coordKey(coord)} could not be drawn`, err);
      }
    },
    onCellEvicted: (level, coord) => {
      if (next.disposed) return;
      const key = `${level}:${coord.join(",")}`;
      const record = next.cells.get(key);
      if (record !== undefined) disposeCell(record);
      next.cells.delete(key);
      next.loaded[level]?.delete(coordKey(coord));
    },
  });
  const next: Rig = {
    world,
    group,
    fields: built.fields,
    cells: new Map(),
    loaded,
    abort: new AbortController(),
    towns: [],
    failed: new Set(),
    cooking: undefined,
    nodesCooked: 0,
    cookMs: 0,
    cookCount: 0,
    cookMax: 0,
    disposed: false,
  };
  rig = next;
  idle = false;
  reveal(false);
  revealedAt = -1;
  for (const name of LEVEL_NAMES) holes[name].radius.value = 0;
  void pump(next);
  panel.set([
    ...built.levels.map((l) => ({ name: l.name, graph: l.graph })),
    { name: "assets", graph: assetGraph },
  ]);
}

// --- the camera rig ----------------------------------------------------

/** Where the camera is looking, in the flat map; `distance` is how far back it sits. */
const view = { x: 0, z: 0, distance: FAR_DISTANCE, heading: OPENING_HEADING, tilt: 0 };
/** A flight in progress: the rig eases toward these. */
let flight: { x: number; z: number; distance: number; heading: number; seconds: number } | undefined;
/** A flight asked for before there was a town to fly to: it sets off when there is one. */
let held: (() => void) | undefined;
/** The spot the page lands on, once the planet level has said where the towns are. */
let landing: { x: number; z: number; heading: number } | undefined;

/** Pitch above the horizon as a function of distance: straight down from orbit, across the roofs at the end. */
const PITCH_STOPS: readonly (readonly [number, number])[] = [
  [Math.log(NEAR_DISTANCE), 18.2],
  [Math.log(250), 25],
  [Math.log(1200), 40],
  [Math.log(6000), 62],
  [Math.log(24000), 88],
  [Math.log(FAR_DISTANCE), 90],
];

function pitchFor(distance: number): number {
  const t = Math.log(distance);
  for (let i = 1; i < PITCH_STOPS.length; i++) {
    const [t1, p1] = PITCH_STOPS[i];
    if (t <= t1) {
      const [t0, p0] = PITCH_STOPS[i - 1];
      const k = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
      const e = k * k * (3 - 2 * k);
      return ((p0 + (p1 - p0) * e) * Math.PI) / 180;
    }
  }
  return Math.PI / 2;
}

/**
 * The lowest the camera goes: over any ground, whatever the controls ask,
 * so it clears the tallest thing a graph stands there (a pine, 15.5 u) with
 * 13 u to spare. It is the height the last scale already has.
 */
const LOWEST = Math.sin(pitchFor(NEAR_DISTANCE)) * NEAR_DISTANCE;

/** The pitch the camera looks down at: the distance's own, tilted by hand, and never from under `LOWEST`. */
function pitchNow(): number {
  const least = Math.asin(Math.min(1, LOWEST / view.distance));
  return Math.min(Math.PI / 2, Math.max(least, pitchFor(view.distance) + view.tilt));
}

function chooseLanding(r: Rig): void {
  // The widest town within reach of the middle of the map, where the wrap
  // is least stretched; failing that, simply the nearest.
  let best: Town | undefined;
  let score = -Infinity;
  for (const t of r.towns) {
    const d = Math.hypot(t.x, t.z);
    const s = (d < 0.2 * R ? 1000 : 0) + t.r - d * 0.02;
    if (s > score) {
      score = s;
      best = t;
    }
  }
  // On the town's square, south-east of its middle and looking north-west:
  // past the monument, at the hall and its tower. On a planet of no towns,
  // the middle of the map.
  const square = best === undefined ? { x: 0, z: 0 } : squareOf(best);
  landing = { x: square.x + 7.2, z: square.z + 9.4, heading: -0.238 };
  view.x = landing.x;
  view.z = landing.z;
  aimGlobeSun(landing.x, landing.z);
  const named = query.get("cam");
  const start = named !== null ? SCALES[named] : undefined;
  const alt = Number(query.get("alt"));
  if (start !== undefined) view.distance = start;
  else if (Number.isFinite(alt) && alt > 0) view.distance = Math.min(FAR_DISTANCE, Math.max(NEAR_DISTANCE, alt));
  if (view.distance < 3000) view.heading = landing.heading;
  const heading = Number(query.get("heading"));
  if (query.has("heading") && Number.isFinite(heading)) view.heading = (heading * Math.PI) / 180;
  held?.();
  held = undefined;
}

/** The centre of a town's square: its own point moved onto the street lattice (`plan` in `levels.ts`). */
function squareOf(town: Town): { x: number; z: number } {
  return { x: Math.floor(town.x / LOT + 0.5) * LOT, z: Math.floor(town.z / BLOCK_Z + 0.5) * BLOCK_Z };
}

const probe = createPointCloud(1);
const probeP = probe.attrs.point.require("P");

/** Ground height at a flat position: the shared field, then the nearest town's flattening. */
function groundAt(r: Rig, x: number, z: number): number {
  probeP.setTuple(0, [x, 0, z]);
  const base = evaluateField(r.fields.probeHeight, { geo: probe, domain: "point", seed: 0 }).data[0];
  const { town, dist } = nearestTown(r, x, z);
  return Math.max(town === undefined ? base : flattenHeight(base, dist, town.y, town.r), 0);
}

const camFlat = new Vector3();
const targetFlat = new Vector3();
const tmpA = new Vector3();
const tmpB = new Vector3();
/** The streaming viewpoint: the target, at the camera's height above it. */
const viewpoint: [number, number, number] = [0, FAR_DISTANCE, 0];

function placeCamera(r: Rig | undefined): void {
  const pitch = pitchNow();
  const hx = Math.sin(view.heading);
  const hz = -Math.cos(view.heading);
  const groundT = r === undefined ? 0 : groundAt(r, view.x, view.z);
  targetFlat.set(view.x, groundT, view.z);
  const back = Math.cos(pitch) * view.distance;
  camFlat.set(view.x - hx * back, groundT + Math.sin(pitch) * view.distance, view.z - hz * back);
  if (r !== undefined) camFlat.y = Math.max(camFlat.y, groundAt(r, camFlat.x, camFlat.z) + LOWEST);
  bendPoint(camFlat.x, camFlat.y, camFlat.z, camera.position);
  bendPoint(targetFlat.x, targetFlat.y, targetFlat.z, tmpA);
  // "Up" is the flat map's up-of-view, carried through the wrap: it stays
  // well defined looking straight down, where the sphere's normal does not.
  const fx = targetFlat.x - camFlat.x;
  const fy = targetFlat.y - camFlat.y;
  const fz = targetFlat.z - camFlat.z;
  const fl = Math.hypot(fx, fy, fz) || 1;
  // right = (cos h, 0, sin h); up = right x forward.
  const rx = Math.cos(view.heading);
  const rz = Math.sin(view.heading);
  const ux = (0 * fz - rz * fy) / fl;
  const uy = (rz * fx - rx * fz) / fl;
  const uz = (rx * fy - 0 * fx) / fl;
  bendDirection(camFlat.x, camFlat.z, ux, uy, uz, tmpB);
  camera.up.copy(tmpB).normalize();
  camera.lookAt(tmpA);

  viewpoint[0] = view.x;
  viewpoint[1] = Math.max(0, camFlat.y - groundT);
  viewpoint[2] = view.z;

  // The air: black above it, sky inside it, and a haze that hides the
  // edge of what has been generated at the height it would be seen from.
  const altitude = Math.max(1, camFlat.y);
  const inAir = 1 - smooth(2500, 30000, altitude);
  (scene.background as Color).copy(SPACE).lerp(SKY, inAir);
  fog.color.copy(SPACE).lerp(skyMaterial.uniforms["uHorizon"].value as Color, inAir);
  skyMaterial.uniforms["uInAir"].value = inAir;
  bendDirection(camFlat.x, camFlat.z, 0, 1, 0, skyMaterial.uniforms["uUp"].value as Vector3);
  fog.density = (1.25 / Math.max(2200, altitude * 9)) * inAir;
  airMaterial.uniforms["uStrength"].value = smooth(1500, 14000, altitude);
  daylight.amount.value = smooth(NIGHT_FLOOR, NIGHT_CEILING, altitude);
  townLights.setFade(smooth(LIGHTS_FADE[0], LIGHTS_FADE[1], altitude));
  townLights.setPixelScale(renderer.domElement.height / (2 * Math.tan((camera.fov * Math.PI) / 360)));
  clouds.setFade(smooth(CLOUDS_FADE[0], CLOUDS_FADE[1], altitude));
  clouds.mesh.position.set(view.x, clouds.mesh.position.y, view.z);
  roads.setFade(1 - smooth(ROADS_FADE[0], ROADS_FADE[1], altitude));
  // Never thinner than two pixels, never thinner than the road.
  const perPixel = (2 * Math.tan((camera.fov * Math.PI) / 360) * view.distance) / window.innerHeight;
  roads.setWidth(Math.max(HIGHWAY_W, perPixel * 2.1));
  atlas.setNearFade(1 - smooth(NEAR_TIER_FADE[0], NEAR_TIER_FADE[1], altitude));
  atlas.uniforms.uSeaRough.value = 0.4 + 0.52 * smooth(250, 2200, altitude);
  // The near plane follows the height above the GROUND, not above the sea:
  // on a mountain the two differ by the mountain, and a near plane sized
  // from sea level clips away the slope the camera is standing on.
  camera.near = Math.min(200, Math.min(viewpoint[1], view.distance) * 0.02);
  camera.updateProjectionMatrix();
  sea.position.set(view.x, 0, view.z);

  const half = Math.min(1100, view.distance * 1.7);
  sun.target.position.copy(tmpA);
  sun.position.copy(tmpA).addScaledVector(SUN_DIRECTION, half * 3 + 200);
  const box = sun.shadow.camera;
  box.left = -half;
  box.right = half;
  box.top = half;
  box.bottom = -half;
  box.near = 1;
  box.far = half * 6 + 400;
  box.updateProjectionMatrix();
}

function smooth(e0: number, e1: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** How fast a disc opens toward the size its cells allow, per second. It closes at once. */
const DISC_OPEN_RATE = 2.2;
/** Every disc is the size its cells allow: nothing is still dissolving in. */
let discsSettled = false;

/**
 * The disc each level gets: the largest round the viewpoint that the level
 * below has entirely arrived in. Measured against the cells actually
 * present, every frame, so a disc never opens over ground that is still
 * cooking and closes the moment a cell under it is evicted. It OPENS
 * gradually, though: cells arrive one at a time and the largest disc they
 * allow grows in jumps, which would be a level popping in ring by ring.
 */
function updateHoles(r: Rig, dt: number): void {
  let settled = true;
  for (let i = 0; i < RUNGS.length; i++) {
    const rung = RUNGS[i];
    const hole = holes[LEVEL_NAMES[i]];
    hole.center.value.x = viewpoint[0];
    hole.center.value.y = viewpoint[2];
    const dy = viewpoint[1] - rung.cellSize / 2;
    const reach2 = rung.radius * rung.radius - dy * dy;
    let radius = reach2 > 0 ? Math.sqrt(reach2) - rung.cellSize * 0.73 : 0;
    if (radius > 0) {
      const s = rung.cellSize;
      const have = r.loaded[rung.name];
      const x0 = Math.floor((viewpoint[0] - radius) / s);
      const x1 = Math.floor((viewpoint[0] + radius) / s);
      const z0 = Math.floor((viewpoint[2] - radius) / s);
      const z1 = Math.floor((viewpoint[2] + radius) / s);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          if (have.has(`${cx},${cz}`)) continue;
          const dx = Math.max(cx * s - viewpoint[0], 0, viewpoint[0] - (cx + 1) * s);
          const dz = Math.max(cz * s - viewpoint[2], 0, viewpoint[2] - (cz + 1) * s);
          radius = Math.min(radius, Math.hypot(dx, dz));
        }
      }
    }
    const target = Math.max(0, radius - rung.cellSize * 0.02);
    const now = hole.radius.value;
    let next = target;
    if (target > now) {
      next = now + (target - now) * Math.min(1, dt * DISC_OPEN_RATE);
      if (target - next < rung.cellSize * 0.004) next = target;
      else settled = false;
    }
    hole.radius.value = next;
    hole.ring.value = next * RING_SHARE;
  }
  discsSettled = settled;
}

async function runUpdate(r: Rig): Promise<void> {
  const budgetMs = r.cells.has("planet:0,0") ? BUDGET_MS : FIRST_BUDGET_MS;
  try {
    const stats = await r.world.update([viewpoint[0], viewpoint[1], viewpoint[2]], {
      budgetMs,
      maxCooksPerUpdate: MAX_COOKS_PER_UPDATE,
      signal: r.abort.signal,
    });
    if (r.disposed) return;
    pending = stats.pending;
    idle = stats.pending === 0 && stats.cooked.length === 0;
    const bounded = stats.cooked.filter((c) => c.level !== "planet").length;
    if (bounded > 0) {
      r.cookMs += stats.elapsedMs;
      r.cookCount += bounded;
      r.cookMax = Math.max(r.cookMax, stats.elapsedMs / bounded);
    }
  } catch (err) {
    // An aborted update is how a rebuild retires the old world.
    if (r.disposed) return;
    // The World would cook the cell that threw again next time, ahead of
    // everything farther off; `stands` leaves it out, and the level above
    // goes on drawing that ground.
    const what = r.cooking ?? String(err);
    r.cooking = undefined;
    pending = 0;
    idle = false;
    if (r.failed.has(what)) return;
    r.failed.add(what);
    console.error(`planet: ${what} failed`, err);
  }
}

/**
 * Cooking runs on its own loop rather than once a frame: a display that
 * refreshes slowly (or a tab the browser is throttling) would otherwise
 * set the pace of generation. Each pass spends one budget and yields.
 */
async function pump(r: Rig): Promise<void> {
  // Without the planet cell there is nothing to stream under.
  while (!r.disposed && !r.failed.has("planet:0,0")) {
    await runUpdate(r);
    await new Promise((resolve) => setTimeout(resolve, pending > 0 || !r.cells.has("planet:0,0") ? 0 : 50));
  }
}

// --- input -------------------------------------------------------------

const keys = new Set<string>();
let userMoved = false;

function clampView(): void {
  view.distance = Math.min(FAR_DISTANCE, Math.max(NEAR_DISTANCE, view.distance));
  const limit = 0.55 * R;
  const d = Math.hypot(view.x, view.z);
  if (d > limit) {
    view.x *= limit / d;
    view.z *= limit / d;
  }
  // Not past where the camera stops answering: the way back would be dead travel.
  view.tilt = Math.max(-0.5, Math.min(0.9, pitchNow() - pitchFor(view.distance)));
}

/** The visitor has the camera: no flight, under way or held, goes on. */
function takeOver(): void {
  flight = undefined;
  held = undefined;
  userMoved = true;
}

/** Fall (under 1) or rise (over 1) by a factor of the camera's distance. */
function zoom(factor: number): void {
  takeOver();
  view.distance *= factor;
  clampView();
}

renderer.domElement.addEventListener(
  "wheel",
  (ev) => {
    ev.preventDefault();
    zoom(Math.exp(ev.deltaY * 0.0011));
  },
  { passive: false },
);

/** Every pointer that is down, where it was last seen: one drags or turns, two pinch. */
const pointers = new Map<number, { x: number; y: number }>();
let turning = false;
function pinchSpan(): number {
  const [a, b] = [...pointers.values()];
  return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
}
renderer.domElement.style.touchAction = "none";
renderer.domElement.addEventListener("pointerdown", (ev) => {
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  turning = ev.button !== 0 || ev.shiftKey;
  renderer.domElement.setPointerCapture(ev.pointerId);
});
const release = (ev: PointerEvent): void => void pointers.delete(ev.pointerId);
renderer.domElement.addEventListener("pointerup", release);
renderer.domElement.addEventListener("pointercancel", release);
renderer.domElement.addEventListener("pointermove", (ev) => {
  const at = pointers.get(ev.pointerId);
  if (at === undefined) return;
  const span = pointers.size === 2 ? pinchSpan() : 0;
  const dx = ev.clientX - at.x;
  const dy = ev.clientY - at.y;
  at.x = ev.clientX;
  at.y = ev.clientY;
  if (span > 0) {
    zoom(span / pinchSpan());
    return;
  }
  takeOver();
  if (turning) {
    view.heading -= dx * 0.005;
    view.tilt += dy * 0.004;
  } else {
    // Drag the ground: a pixel is worth what it covers at this distance.
    const perPixel = (2 * Math.tan((camera.fov * Math.PI) / 360) * view.distance) / window.innerHeight;
    const hx = Math.sin(view.heading);
    const hz = -Math.cos(view.heading);
    const forward = (dy * perPixel) / Math.max(0.35, Math.sin(pitchNow()));
    view.x += -Math.cos(view.heading) * dx * perPixel + hx * forward;
    view.z += -Math.sin(view.heading) * dx * perPixel + hz * forward;
  }
  clampView();
});
window.addEventListener("keydown", (ev) => {
  // A key typed into the panel is the panel's: a letter picks an option there.
  if (ev.target instanceof Element && ev.target.closest("input, select, textarea") !== null) return;
  keys.add(ev.key.toLowerCase());
});
window.addEventListener("keyup", (ev) => keys.delete(ev.key.toLowerCase()));
// A key let go while another window has the focus is never heard of here.
window.addEventListener("blur", () => keys.clear());

function steer(dt: number): void {
  let forward = 0;
  let strafe = 0;
  let turn = 0;
  if (keys.has("w") || keys.has("arrowup")) forward += 1;
  if (keys.has("s") || keys.has("arrowdown")) forward -= 1;
  if (keys.has("d")) strafe += 1;
  if (keys.has("a")) strafe -= 1;
  if (keys.has("e") || keys.has("arrowright")) turn += 1;
  if (keys.has("q") || keys.has("arrowleft")) turn -= 1;
  if (forward === 0 && strafe === 0 && turn === 0) return;
  takeOver();
  const speed = view.distance * 0.7 * dt;
  const hx = Math.sin(view.heading);
  const hz = -Math.cos(view.heading);
  view.x += (hx * forward + Math.cos(view.heading) * strafe) * speed;
  view.z += (hz * forward + Math.sin(view.heading) * strafe) * speed;
  view.heading += turn * dt * 0.9;
  clampView();
}

/** Fly to the landing town at `distance`. `heading` defaults to the square's below 3 km, and to no turn above. */
function flyTo(distance: number, seconds: number, heading?: number): void {
  if (landing === undefined) {
    held = () => flyTo(distance, seconds, heading);
    return;
  }
  flight = {
    x: landing.x,
    z: landing.z,
    distance,
    heading: heading ?? (distance < 3000 ? landing.heading : view.heading),
    seconds,
  };
}

function advanceFlight(dt: number): void {
  if (flight === undefined) return;
  // Ease in log-distance: every decade of the fall takes the same time.
  const k = Math.min(1, dt / Math.max(0.05, flight.seconds));
  const ln = Math.log(view.distance) + (Math.log(flight.distance) - Math.log(view.distance)) * k;
  view.distance = Math.exp(ln);
  view.x += (flight.x - view.x) * Math.min(1, k * 2.5);
  view.z += (flight.z - view.z) * Math.min(1, k * 2.5);
  let dh = flight.heading - view.heading;
  dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  view.heading += dh * Math.min(1, k * 2);
  view.tilt += (0 - view.tilt) * Math.min(1, k * 2);
  flight.seconds -= dt;
  if (flight.seconds <= 0) {
    view.distance = flight.distance;
    flight = undefined;
  }
}

// --- panel -------------------------------------------------------------

overlay.addSeed(seed, (next) => {
  seed = next >>> 0;
  landing = undefined;
  flight = undefined;
  held = undefined;
  view.distance = FAR_DISTANCE;
  view.heading = OPENING_HEADING;
  view.tilt = 0;
  view.x = 0;
  view.z = 0;
  buildWorld();
});
overlay.addSelect(
  "Fly to",
  [{ value: "", label: "choose a scale" }, ...Object.keys(SCALES).map((k) => ({ value: k, label: k }))],
  "",
  (value) => {
    // Chosen: the keys are the camera's again.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const d = SCALES[value];
    if (d === undefined) return;
    // Choosing a scale is taking over: the circling stops.
    userMoved = true;
    const decades = Math.abs(Math.log(d / view.distance));
    flyTo(d, 3 + decades * 3.2);
  },
);
overlay.addNote("Scroll or pinch to fall and rise, drag to move over the ground, right-drag or shift-drag to turn. WASD and QE do the same.");
attachWordmark();

// --- the loop ----------------------------------------------------------

function scaleName(distance: number): string {
  if (distance > 30000) return "orbit";
  if (distance > 7000) return "continent";
  if (distance > 1500) return "region";
  if (distance > 250) return "district";
  return "rooftops";
}

function formatDistance(v: number): string {
  return v >= 1000 ? `${(v / 1000).toFixed(1)} km` : `${v.toFixed(v < 10 ? 1 : 0)} m`;
}

/** A count short enough to share a row: 1,234,567 as 1.23M. The exact figure is in `window.planet.stats()`. */
function compact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
  return n.toLocaleString();
}

let settledFrames = 0;
/** Play the descent once the opening globe has settled; off for captures. */
let autoplay = !still && !query.has("cam") && !query.has("alt");
/** The descent that played itself has been launched: once it lands, circle the town. */
let circling = false;
/** When the canvas was shown, in `performance.now()` terms; negative until it is. */
let revealedAt = -1;
/** Milliseconds the opening is held before the descent starts by itself, from when the canvas began to show. */
const AUTO_HOLD_MS = 1300;

let lastStats = 0;
/** How long the clouds have been drifting; it stays 0 under `?still`. */
let cloudSeconds = 0;
let last = performance.now();

function frame(): void {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  const r = rig;
  steer(dt);
  advanceFlight(dt);
  if (!still) cloudSeconds += dt;
  clouds.setTime(cloudSeconds);
  if (!still && !userMoved && flight === undefined) {
    if (view.distance > 20000) view.heading += dt * 0.025;
    // The descent has landed over the roofs: go round the town, slowly,
    // until somebody touches a control.
    else if (circling) view.heading += dt * AUTO_ORBIT_RATE;
  }
  // Ready once the planet is in, nothing is pending or still dissolving
  // in, the atlas has every tier, and a few frames of that settled picture
  // have actually been drawn.
  const baked = atlas.stats();
  const settled = r !== undefined && r.cells.has("planet:0,0") && idle && discsSettled;
  if (settled && baked.stage >= baked.jobs && (flight === undefined || circling)) {
    settledFrames++;
    if (settledFrames === 4) document.body.dataset["ready"] = "1";
  } else if (document.body.dataset["ready"] !== "1") {
    settledFrames = 0;
  }
  // The fall plays itself: nobody should have to find the scroll wheel to
  // see what the page is for. Any input cancels it. It waits for the
  // opening to have been looked at, not for the atlas's finer tiers,
  // which land while it is still above the height they are used from.
  if (autoplay && settled && revealedAt >= 0 && now - revealedAt > AUTO_HOLD_MS) {
    if (!userMoved) {
      flyTo(NEAR_DISTANCE, 40, view.heading + 1.1);
      circling = true;
    }
    autoplay = false;
  }
  placeCamera(r);
  if (r !== undefined) {
    updateHoles(r, dt);
  }
  renderer.render(scene, camera);

  if (r !== undefined && now - lastStats > 200) {
    lastStats = now;
    let live = 0;
    let instances = 0;
    const perLevel: string[] = [];
    for (const name of LEVEL_NAMES) {
      const n = name === "planet" ? (r.cells.has("planet:0,0") ? 1 : 0) : r.loaded[name].size;
      if (n > 0) live++;
      perLevel.push(`${n}`);
    }
    for (const c of r.cells.values()) instances += c.instances;
    // Scale and altitude; levels live, then cells live and how they split
    // by level; nodes cooked and instances; triangles drawn, cells pending,
    // and the mean / worst cook of a bounded cell in ms.
    setScale(`${scaleName(view.distance)} · ${formatDistance(viewpoint[1])}`);
    setLevels(`${live} of ${LEVEL_NAMES.length} · ${r.cells.size} (${perLevel.join("/")})`);
    setNodes(`${r.nodesCooked.toLocaleString()} · ${instances.toLocaleString()}`);
    const cookText = r.cookCount > 0 ? `${(r.cookMs / r.cookCount).toFixed(0)}/${r.cookMax.toFixed(0)} ms` : "—";
    setWork(`${compact(renderer.info.render.triangles)} · ${pending} · ${cookText}`);
  }
}

/** For captures and the console: the numbers the readout shows, and the camera. */
const handle = {
  view,
  flyTo,
  stats: () => ({
    pending,
    cells: rig?.cells.size ?? 0,
    perLevel: Object.fromEntries(LEVEL_NAMES.map((n) => [n, n === "planet" ? 1 : (rig?.loaded[n].size ?? 0)])),
    nodesCooked: rig?.nodesCooked ?? 0,
    instances: [...(rig?.cells.values() ?? [])].reduce((a, c) => a + c.instances, 0),
    triangles: renderer.info.render.triangles,
    drawCalls: renderer.info.render.calls,
    cookAvgMs: rig !== undefined && rig.cookCount > 0 ? rig.cookMs / rig.cookCount : 0,
    cookMaxMs: rig?.cookMax ?? 0,
    towns: rig?.towns.length ?? 0,
    landing,
    atlas: atlas.stats(),
    discs: Object.fromEntries(LEVEL_NAMES.map((n) => [n, Math.round(holes[n].radius.value)])),
    flying: flight !== undefined,
    circling: circling && !userMoved && flight === undefined,
  }),
};
Object.assign(window, { planet: handle });

void cookAssets().then(() => {
  buildWorld();
  renderer.setAnimationLoop(frame);
});
