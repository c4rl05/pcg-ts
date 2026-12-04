/**
 * A sculpted coast, contoured by a worker pool and dressed on the GPU.
 *
 * WHAT THE VISITOR IS LOOKING AT. One density field — `field.ts` — is the
 * whole landscape: terraced limestone islands whose cliffs lean and
 * undercut, sea stacks, hoops of rock standing in the shallows, and
 * tunnels at the waterline that open as sea caves. Nothing is a heightmap,
 * so nothing is limited to one surface per column.
 *
 * FOUR STREAMED LEVELS draw it (see `levels.ts` for the graphs):
 *
 *   far, mid   the horizon and the middle distance: contour, smooth, paint
 *              — and for `mid` a forest placed by the tree rule from the
 *              height function — cooked on a worker pool, drawn as rings;
 *   near       the 2 m contour, cooked on the pool and never drawn;
 *   dress      reads `near` cube for cube and does everything that READS
 *              the surface — paint, occlusion, nine placement rules — with
 *              the field probes lowered to WGSL and run on the GPU device.
 *
 * THE PAGE DOES NOT SHOW WHAT IT HAS NOT COOKED. It opens behind a veil
 * and lifts it when the land in view has landed; in flight the camera's speed
 * is governed by how far out the dressed ring reaches, and each world is
 * asked for the cells AHEAD of the camera first. A streamed world that lets
 * its visitor outrun it is showing its scaffolding, and the fix is to fly
 * at the speed the cook can sustain rather than to hope.
 *
 * THE GPU CLAIM IS MEASURED ON THE PAGE. The dress level cooks through a
 * resolver that can be switched off, or alternated batch by batch ("A/B"),
 * and the panel keeps the two running means side by side. With no device
 * the same graphs cook on the CPU and the panel says why; when a field
 * cannot lower, the library's fallback reason is printed as it was counted.
 *
 * WHAT THE GPU DOES NOT DO HERE: it does not contour. `meshFromField`
 * resolves its field on the CPU by design — a corner's inside/outside is a
 * compare, and a compare has no tolerance — so the meshing is the pool's.
 */
import {
  ACESFilmicToneMapping,
  AmbientLight,
  Color,
  DirectionalLight,
  FogExp2,
  Group,
  HemisphereLight,
  Mesh,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PointLight,
  Scene,
  Vector3,
  WebGLRenderer,
  type InstancedMesh,
  type Material,
} from "three";
import {
  World,
  createPointCloud,
  evaluateField,
  serializeGraph,
  type CellCoord,
  type CellOutputs,
  type DataItem,
  type Field,
  type GpuCookStats,
  type GpuFieldResolver,
  type Graph,
  type UpdateOptions,
} from "pcg-ts";
import { materialListOf, ownsGeometry, ownsMaterial, toBufferGeometry, toInstancedMeshes } from "pcg-ts/three";
import { CookWorkerPool, type CookWorkerLike } from "pcg-ts/worker";
import { createOverlay } from "../../shared/overlay.js";
import { attachGraphPanel } from "../../shared/graph/panel.js";
import { attachWordmark } from "../../shared/wordmark.js";
import { createGpuPaths, fmtFallbacks, requestGpuDevice, splitFallbacks } from "../../shared/gpu.js";
import { createTerrainAssets } from "./assets.js";
import { createCollision } from "./collision.js";
import { DEFAULT_SHAPE, SEA, type TerrainShape } from "./field.js";
import { CookStatsTap, createGpuCookStats } from "./gpu.js";
import {
  DRESS_OUTPUT,
  FOREST_OUTPUT,
  coveredRadius,
  makeConfig,
  makeTerrainLevels,
  type TerrainConfig,
  type TerrainLevels,
} from "./levels.js";
import { createSky, landMaterial, makeRing, patchRing, ringCamera, type Ring } from "./materials.js";

// --- page parameters ---------------------------------------------------

const query = new URLSearchParams(location.search);
/** `?still`: no motion, rings open at once — a frame a capture can repeat. */
const STILL = query.has("still");

type Pose = readonly [number, number, number, number, number];
/**
 * Named viewpoints: position, yaw and pitch. `?cam=<name>` opens on one,
 * and `?cam=x,y,z,yaw,pitch` on any pose, which is how these were found.
 * They belong to the default seed and shape; another seed is another coast.
 */
const VIEWS: Record<string, Pose> = {
  hero: [-640, 150, -430, 0.896, -0.28],
  coast: [-900, 115, -200, 1.7, -0.1],
  arch: [-450, 62, -285, 1.36, -0.05],
  overview: [-800, 130, -640, 0.95, -0.12],
  cliff: [-330, 80, -380, 0.5, -0.05],
  ledges: [-279, 87, -271, 0.44, 0.06],
  stack: [-651, 55, -471, 0.588, 0.05],
  cave: [-187, 65.4, -176, -1.45, 0.03],
  valley: [-150, 56, -110, 2.6, 0],
};

function initialPose(): Pose {
  const cam = query.get("cam");
  if (cam !== null) {
    const named = VIEWS[cam];
    if (named !== undefined) return named;
    const parts = cam.split(",").map(Number);
    if (parts.length === 5 && parts.every(Number.isFinite)) return parts as unknown as Pose;
  }
  return VIEWS["hero"] as Pose;
}

// --- renderer, light, sky ----------------------------------------------

const HORIZON = 0xb4c8dc;
const renderer = new WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.2;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

/**
 * THE VEIL. The canvas is covered until the opening view has its land, with
 * one quiet line saying what is cooking. Plain DOM: a div and a line.
 */
const veil = document.createElement("div");
veil.style.cssText =
  "position:fixed;inset:0;background:#000;display:flex;align-items:flex-end;justify-content:center;" +
  "padding-bottom:12vh;font:13px/1.4 'JetBrains Mono',ui-monospace,monospace;color:#8a8a8a;" +
  "transition:opacity .9s ease;pointer-events:none;z-index:1";
document.body.appendChild(veil);
let revealed = false;
function reveal(): void {
  if (revealed) return;
  revealed = true;
  // `?still` is a frame with nothing moving in it, a fade included.
  if (STILL) return veil.remove();
  veil.addEventListener("transitionend", () => veil.remove(), { once: true });
  veil.style.opacity = "0";
}

const scene = new Scene();
scene.background = new Color(HORIZON);
// Aerial perspective, and it is doing structural work: depth between one
// headland and the next is the only thing that separates their silhouettes.
scene.fog = new FogExp2(HORIZON, 0.002);

const camera = new PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.4, 12000);
scene.add(camera);

/**
 * A LOW SUN, FROM THE SIDE. Sculpted rock under a high light is a grey
 * mass; raked, every ledge throws a line and an arch shows its thickness.
 */
const SUN = new Vector3(-0.66, 0.4, 0.46).normalize();
const sun = new DirectionalLight(0xffdfb8, 3.6);
const SHADOW_HALF = 250;
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.camera.left = -SHADOW_HALF;
sun.shadow.camera.right = SHADOW_HALF;
sun.shadow.camera.top = SHADOW_HALF;
sun.shadow.camera.bottom = -SHADOW_HALF;
sun.shadow.camera.near = 10;
sun.shadow.camera.far = 1800;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.9;
scene.add(sun, sun.target);
const SKY_FILL = 0.7;
const skyFill = new HemisphereLight(0xa9c4ea, 0x5a4a38, SKY_FILL);
scene.add(skyFill);
scene.add(new AmbientLight(0xffffff, 0.08));
/**
 * THE LAMP. No sun reaches a cave and nothing here bounces it, so the visitor
 * carries a light: off under open sky, up to full under rock. It hangs above
 * and beside the eye, because a light at the eye flattens what it lights.
 */
const LAMP = 13;
const lamp = new PointLight(0xffdcb0, 0, 90, 1.0);
lamp.position.set(2.5, 2, 0);
camera.add(lamp);

/** Keep the shadow box round the viewer, moving in whole texels so it does not swim. */
const sunX = new Vector3().crossVectors(new Vector3(0, 1, 0), SUN).normalize();
const sunY = new Vector3().crossVectors(SUN, sunX).normalize();
const shadowAt = new Vector3();
function placeSun(center: Vector3): void {
  const texel = (2 * SHADOW_HALF) / sun.shadow.mapSize.x;
  const x = Math.round(center.dot(sunX) / texel) * texel;
  const y = Math.round(center.dot(sunY) / texel) * texel;
  shadowAt.set(0, 0, 0).addScaledVector(sunX, x).addScaledVector(sunY, y).addScaledVector(SUN, center.dot(SUN));
  sun.target.position.copy(shadowAt);
  sun.position.copy(shadowAt).addScaledVector(SUN, 900);
}

const sky = createSky({ sun: SUN, horizon: HORIZON, zenith: 0x3e6fb0, seaLevel: SEA });
scene.add(sky.dome, sky.water, sky.seabed);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// --- the three drawn rings ----------------------------------------------

/**
 * dress draws from the camera out to `dressRing.outer`; mid takes over
 * there and runs to `midRing.outer`; far has the rest. Adjacent rings are
 * handed the same radius each frame, and cross over the same width, so the
 * hand-over cannot open a gap.
 */
const NEAR_BAND = 5;
const FAR_BAND = 24;
const dressRing = makeRing(0, 0, NEAR_BAND, NEAR_BAND);
const midRing = makeRing(0, 0, NEAR_BAND, FAR_BAND);
const farRing = makeRing(0, 1e9, FAR_BAND, FAR_BAND);
const assets = createTerrainAssets();

// --- overlay ------------------------------------------------------------

const overlay = createOverlay({
  title: "Terrain",
  info:
    "One density field is the whole coast: cliffs that undercut, sea stacks, arches, caves. A worker " +
    "pool contours it at three resolutions; a fourth level reads the surface — colour, occlusion and " +
    "nine placement rules — with its field probes compiled to WGSL and run on the GPU device.",
});
const setPath = overlay.addStat("Fields on");
const setRing = overlay.addStat("Dressed to");
const setCells = overlay.addStat("Cells live");
const setPending = overlay.addStat("Pending");
const setTris = overlay.addStat("Triangles");
const setInstances = overlay.addStat("Instances");
const setNodes = overlay.addStat("Nodes cooked");
const setGpuMs = overlay.addStat("Dress · GPU");
const setCpuMs = overlay.addStat("Dress · CPU");
const setDevice = overlay.addStat("Device");
const setFallback = overlay.addStat("Fallbacks");
const setDraw = overlay.addStat("Drawn");

// --- state --------------------------------------------------------------

type PathMode = "gpu" | "cpu" | "ab";
let shape: TerrainShape = { ...DEFAULT_SHAPE };
/** `?near=<metres>` opens with a smaller or larger near ring. */
let dressRadius = Math.max(128, Math.min(320, Number(query.get("near")) || 256));
/** `?path=cpu|ab` opens on that path, so a capture can measure either. */
let pathMode: PathMode = ((): PathMode => {
  const p = query.get("path");
  return p === "cpu" || p === "ab" ? p : "gpu";
})();
/** The opening move: the scripted fly-through, until the visitor touches anything. */
let touring = !STILL && !query.has("cam");
let gpu: GpuFieldResolver | undefined;
let tap: CookStatsTap | undefined;
let gpuReason = "probing…";
const gpuTotals: GpuCookStats = createGpuCookStats();

interface CellEntry {
  readonly objects: (Mesh | InstancedMesh)[];
  readonly triangles: number;
  readonly instances: number;
}

type LevelName = "far" | "mid" | "near" | "dress";
const LEVELS: readonly LevelName[] = ["far", "mid", "near", "dress"];

interface Loop {
  readonly name: LevelName;
  readonly world: World;
  readonly graph: Graph;
  readonly nodes: number;
  updating: boolean;
  pending: number;
  /** Where the camera was when this world last settled with nothing pending. */
  settledAt: Vector3 | undefined;
  /** When the last update failed, or 0; see `pump`. */
  failedAt: number;
}

interface Rig {
  readonly levels: TerrainLevels;
  readonly group: Group;
  /** Filled one level at a time; see `buildWorld`. */
  readonly loops: Partial<Record<LevelName, Loop>>;
  readonly cells: Record<LevelName, Map<string, CellEntry>>;
  readonly abort: AbortController;
  nodesCooked: number;
  /** Running totals for the two dress paths: ms spent and cells cooked. */
  readonly timing: Record<"gpu" | "cpu", { ms: number; cells: number }>;
  abFlip: boolean;
  disposed: boolean;
}

let rig: Rig | undefined;
let field: Field<1> | undefined;

/** One pool for every world, sized under the core count: the main thread has a frame to draw. */
const WORKERS = Math.max(2, Math.min(14, (navigator.hardwareConcurrency || 4) - 2));
const pool = new CookWorkerPool({
  workers: WORKERS,
  // The cast is over one word: the DOM's `postMessage` takes a mutable list.
  createWorker: () => new Worker(new URL("./cookWorker.ts", import.meta.url), { type: "module" }) as CookWorkerLike,
});
const key = (coord: CellCoord): string => coord.join(",");
const EMPTY: CellEntry = { objects: [], triangles: 0, instances: 0 };

function disposeEntry(group: Group, entry: CellEntry): void {
  for (const obj of entry.objects) {
    group.remove(obj);
    if ((obj as InstancedMesh).isInstancedMesh === true) {
      const inst = obj as InstancedMesh;
      if (ownsMaterial(inst)) for (const m of materialListOf(inst.material)) m.dispose();
      if (ownsGeometry(inst)) inst.geometry.dispose();
      inst.dispose();
    } else {
      obj.geometry.dispose();
      (obj.material as Material).dispose();
    }
  }
}

/** Land meshes and instance batches of one cell, all tested against `ring`. */
function cellObjects(
  outputs: CellOutputs,
  instanceOutput: string,
  ring: Ring,
  shadows: boolean,
): CellEntry {
  const objects: (Mesh | InstancedMesh)[] = [];
  let triangles = 0;
  let instances = 0;
  for (const item of (outputs["land"] ?? []) as readonly DataItem[]) {
    if (item.kind !== "geometry" || item.geo.primitiveCount === 0) continue;
    const mesh = new Mesh(toBufferGeometry(item.geo), landMaterial(ring));
    mesh.castShadow = shadows;
    mesh.receiveShadow = true;
    objects.push(mesh);
    triangles += item.geo.primitiveCount;
  }
  for (const item of outputs[instanceOutput] ?? []) {
    if (item.kind !== "instances") continue;
    for (const batch of item.batches) {
      if (batch.count === 0) continue;
      // One batch at a time, so the mesh that comes back is known to be
      // this asset's without leaning on the order of a longer list.
      for (const mesh of toInstancedMeshes([batch], assets.map)) {
        // `clone()` does not carry `onBeforeCompile`, so the ring test is
        // put on the mesh's own material.
        for (const m of materialListOf(mesh.material)) patchRing(m, ring);
        mesh.castShadow = shadows && assets.castsShadow.has(batch.assetId);
        mesh.receiveShadow = true;
        objects.push(mesh);
        instances += batch.count;
      }
    }
  }
  return { objects, triangles, instances };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/**
 * Build the four worlds ONE AT A TIME, yielding between them. Parsing a
 * level's fields and laying out its cell filter is tens to hundreds of
 * milliseconds; done in one go before the first frame it was a second-long
 * task with nothing on screen. `far` starts cooking while `dress` is still
 * being parsed.
 */
async function buildWorld(): Promise<void> {
  if (rig !== undefined) {
    const old = rig;
    old.disposed = true;
    old.abort.abort();
    for (const name of LEVELS) for (const entry of old.cells[name].values()) disposeEntry(old.group, entry);
    scene.remove(old.group);
  }
  const group = new Group();
  scene.add(group);
  const cells: Rig["cells"] = { far: new Map(), mid: new Map(), near: new Map(), dress: new Map() };
  let nearWorld: World | undefined;
  const levels = makeTerrainLevels(makeConfig(shape, dressRadius), (coord) =>
    nearWorld?.getCell("near", coord)?.outputs["rock"],
  );
  field = levels.field;
  // A pose is a promise about where the camera is, not about what the rock
  // does under another seed or shape: the land may just have risen round it.
  collision.surface(camera.position);
  const next: Rig = {
    levels,
    group,
    cells,
    abort: new AbortController(),
    loops: {},
    nodesCooked: 0,
    timing: { gpu: { ms: 0, cells: 0 }, cpu: { ms: 0, cells: 0 } },
    abFlip: false,
    disposed: false,
  };
  rig = next;
  notReady();
  settleMs = {};
  builtAt = performance.now();

  // Outermost first: the opening shot is the horizon, and the dressing
  // is meant to be seen arriving.
  for (const name of ["far", "mid", "near", "dress"] as const) {
    if (next.disposed) return;
    const built = levels.make[name]();
    const nodes = serializeGraph(built.graph).nodes.length;
    const world = new World({
      seed: shape.seed,
      levels: [built.level],
      maxCellsPerLevel: 4096,
      ...(name !== "dress" ? { pool } : {}),
      onCellReady: (_level, coord, outputs) => {
        if (next.disposed) return;
        next.nodesCooked += nodes;
        const entry =
          name === "near"
            ? EMPTY
            : name === "dress"
              ? cellObjects(outputs, DRESS_OUTPUT, dressRing, true)
              : cellObjects(outputs, FOREST_OUTPUT, name === "far" ? farRing : midRing, false);
        const previous = cells[name].get(key(coord));
        if (previous !== undefined) disposeEntry(group, previous);
        for (const obj of entry.objects) group.add(obj);
        cells[name].set(key(coord), entry);
      },
      onCellEvicted: (_level, coord) => {
        if (next.disposed) return;
        const entry = cells[name].get(key(coord));
        if (entry !== undefined) disposeEntry(group, entry);
        cells[name].delete(key(coord));
      },
    });
    if (name === "near") nearWorld = world;
    next.loops[name] = { name, world, graph: built.graph, nodes, updating: false, pending: 1, settledAt: undefined, failedAt: 0 };
    await tick();
  }
  if (next.disposed) return;
  const L = next.loops as Record<LevelName, Loop>;
  panel.set([
    { name: "Dress · 64 m cubes", graph: L.dress.graph },
    { name: "Mid ring and its forest", graph: L.mid.graph },
    { name: "Far ring", graph: L.far.graph },
    { name: "Near contour", graph: L.near.graph },
  ]);
  outline.textContent = describeGraphs(L);
}

/** The graphs as text: what the thumbnail is too small to say. */
function describeGraphs(L: Record<LevelName, Loop>): string {
  const lines: string[] = [];
  for (const name of ["dress", "mid", "far", "near"] as const) {
    const json = serializeGraph(L[name].graph);
    lines.push(`${name} — ${json.nodes.length} nodes`);
    for (const node of json.nodes) lines.push(`  ${node.id}  (${node.type})`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Set when `near` lands cells: `dress` has new cubes to read. */
let dressDirty = false;
/** Ready describes the world on screen; anything that restarts cooking takes it back. */
let settledFrames = 0;
function notReady(): void {
  settledFrames = 0;
  delete document.body.dataset["ready"];
}
/** When each level first had nothing pending, in ms since the world was built. */
let settleMs: Partial<Record<LevelName, number>> = {};
let builtAt = performance.now();
/** When the first dressed cell was drawn, in ms since the page loaded. */
let firstDressedMs = 0;

/**
 * WHERE EACH WORLD IS ASKED TO LOOK: a little ahead of the camera, along
 * its velocity. A world ranks its cells by distance from the point it is
 * given, so a point ahead cooks the ground being flown INTO before the
 * ground beside and behind. The rings are still measured from the camera.
 */
const velocity = new Vector3();
const lead = new Vector3();

/** Start an update on `loop` unless one is in flight or there is nothing to do. */
function pump(r: Rig, loop: Loop): void {
  if (loop.updating || r.disposed) return;
  // A failed update is retried, but not sixty times a second.
  if (loop.failedAt !== 0 && performance.now() - loop.failedAt < 2000) return;
  const near = r.loops.near;
  const at = lead.clone();
  if (!revealed && !STILL) {
    at.addScaledVector(heading.set(Math.sin(yaw), 0, Math.cos(yaw)), OPENING_AHEAD[loop.name] ?? 0);
  }
  // A settled world has nothing to cook until the viewpoint has moved far
  // enough for the wanted set to change; a quarter of a cell is ample.
  if (loop.pending === 0 && loop.settledAt !== undefined) {
    const moved = loop.settledAt.distanceTo(at) > r.levels.config[loop.name].cell / 4;
    // `dress` also waits on `near`, which lands without the camera moving.
    const upstream = loop.name === "dress" && (dressDirty || near === undefined || near.updating || near.pending > 0);
    if (!moved && !upstream) return;
  }
  if (loop.name === "dress") dressDirty = false;
  loop.updating = true;
  let path: "gpu" | "cpu" = "cpu";
  const opts: { -readonly [K in keyof UpdateOptions]: UpdateOptions[K] } = { signal: r.abort.signal };
  if (loop.name === "dress") {
    const wantGpu = pathMode === "gpu" || (pathMode === "ab" && (r.abFlip = !r.abFlip));
    if (wantGpu && gpu !== undefined) {
      path = "gpu";
      opts.gpu = gpu;
    }
    opts.budgetMs = 12;
  } else {
    // A wave the size of the pool for `near`, half for the outer rings:
    // the next wave is re-ranked from where the camera has got to.
    opts.maxCooksPerUpdate = loop.name === "near" || !revealed ? WORKERS : Math.max(2, WORKERS >> 1);
  }
  loop.world
    .update([at.x, at.y, at.z], opts)
    .then((stats) => {
      if (r.disposed) return;
      loop.failedAt = 0;
      loop.pending = stats.pending;
      loop.settledAt = stats.pending === 0 ? at : undefined;
      // `dress` reports nothing pending while `near` has given it nothing
      // to want, so its settle time only counts once `near` is done.
      const upstreamDone =
        loop.name !== "dress" || (near !== undefined && near.pending === 0 && !near.updating && !dressDirty);
      if (stats.pending === 0 && upstreamDone && settleMs[loop.name] === undefined) {
        settleMs[loop.name] = Math.round(performance.now() - builtAt);
      }
      if (loop.name === "near" && stats.cooked.length > 0) dressDirty = true;
      if (loop.name === "dress" && stats.cooked.length > 0) {
        if (firstDressedMs === 0) firstDressedMs = Math.round(performance.now());
        r.timing[path].ms += stats.elapsedMs;
        r.timing[path].cells += stats.cooked.length;
        tap?.drainInto(gpuTotals);
      }
    })
    .catch((err: unknown) => {
      // An aborted update is how a rebuild retires a world. Anything else
      // is a real failure: said once, then retried slowly.
      if (r.disposed) return;
      if (loop.failedAt === 0) console.error(`terrain: ${loop.name} update failed`, err);
      loop.failedAt = performance.now();
    })
    .finally(() => {
      loop.updating = false;
    });
}

// --- ring radii: only as far as what has cooked ---------------------------

/**
 * Distance from the camera to the nearest cube of a level that should hold
 * surface and has not landed yet — the radius inside which that level is
 * complete. Infinity when nothing wanted is missing.
 */
function completeRadius(
  have: ReadonlyMap<string, CellEntry>,
  cell: number,
  radius: number,
  accepts: (coord: readonly number[]) => boolean,
): number {
  const { x, y, z } = camera.position;
  const lo = (v: number): number => Math.floor((v - radius) / cell);
  const hi = (v: number): number => Math.floor((v + radius) / cell);
  let best = Infinity;
  for (let cx = lo(x); cx <= hi(x); cx++) {
    for (let cy = lo(y); cy <= hi(y); cy++) {
      for (let cz = lo(z); cz <= hi(z); cz++) {
        if (have.has(`${cx},${cy},${cz}`) || !accepts([cx, cy, cz])) continue;
        const dx = Math.max(cx * cell - x, 0, x - (cx + 1) * cell);
        const dy = Math.max(cy * cell - y, 0, y - (cy + 1) * cell);
        const dz = Math.max(cz * cell - z, 0, z - (cz + 1) * cell);
        best = Math.min(best, Math.hypot(dx, dy, dz));
      }
    }
  }
  return best;
}

/**
 * Whether a cube of edge `cell` can be in view, by its bearing from the
 * camera and with room to spare: the widest window plus a cube's own width.
 * What is close is always in view, since the camera can look down at it.
 */
function inView(cell: number, c: readonly number[]): boolean {
  const dx = ((c[0] as number) + 0.5) * cell - camera.position.x;
  const dz = ((c[2] as number) + 0.5) * cell - camera.position.z;
  const d = Math.hypot(dx, dz);
  return d < cell || dx * Math.sin(yaw) + dz * Math.cos(yaw) + 0.71 * cell > 0.35 * d;
}

// --- what the veil waits for ------------------------------------------------

/**
 * How far ahead of the camera the two outer rings are ranked from while the
 * veil is down, so the land the page opens on is cooked before the land
 * behind it.
 */
const OPENING_AHEAD: Partial<Record<LevelName, number>> = { far: 450, mid: 200 };
const heading = new Vector3();
/** Beyond this the fog has nine tenths of the land; inside it a missing cube shows. */
const OPENING_FAR = 800;
/** The arch is inside this, and only the mid ring has arches: far is a heightfield. */
const OPENING_MID = 350;

/** The far ring is whole as far as the opening view can see it. */
function horizonIn(r: Rig): boolean {
  const { cell } = r.levels.config.far;
  const wanted = (c: readonly number[]): boolean => inView(cell, c) && r.levels.accepts.far(c);
  return completeRadius(r.cells.far, cell, OPENING_FAR, wanted) >= OPENING_FAR;
}

/** The dressed ring with nothing missing: its cells' guaranteed cover, less the hand-over. */
const dressReach = (cfg: TerrainConfig): number => coveredRadius(cfg.dress) - 6;

let ringTick = 0;
let dressTarget = 0;
let midTarget = 0;
/** The smallest the dressed ring has been since the veil lifted: the number a flight is judged by. */
let minRing = Infinity;
function updateRings(r: Rig, dt: number): void {
  const cfg = r.levels.config;
  if (ringTick++ % 4 === 0) {
    // Every missing cube out to the level's own radius counts, whatever the
    // world was last asked to rank from: the ring is the camera's.
    dressTarget = Math.max(
      0,
      Math.min(
        dressReach(cfg),
        completeRadius(r.cells.dress, cfg.dress.cell, coveredRadius(cfg.dress), r.levels.accepts.dress) - 4,
      ),
    );
    midTarget = Math.max(
      0,
      Math.min(
        coveredRadius(cfg.mid) - 24,
        // In view only: this ring casts no shadow, so a cube missing behind
        // the camera shows nowhere, and turning towards it draws the ring in.
        completeRadius(
          r.cells.mid,
          cfg.mid.cell,
          coveredRadius(cfg.mid),
          (c) => inView(cfg.mid.cell, c) && r.levels.accepts.mid(c),
        ) - 20,
      ),
    );
  }
  // Shrink at once — a ring must never show cells that are not there —
  // and grow over a moment, so new ground arrives as a wave, not a pop.
  const ease = (now: number, target: number): number =>
    target < now || STILL || !revealed ? target : now + (target - now) * (1 - Math.exp(-dt * 2.5));
  dressRing.outer.value = ease(dressRing.outer.value, dressTarget);
  midRing.outer.value = ease(midRing.outer.value, Math.max(midTarget, dressRing.outer.value));
  midRing.inner.value = dressRing.outer.value;
  farRing.inner.value = midRing.outer.value;
  if (revealed) minRing = Math.min(minRing, dressRing.outer.value);
}

// --- flight --------------------------------------------------------------

const pose = initialPose();
let yaw = pose[3];
let pitch = pose[4];
camera.position.set(pose[0], pose[1], pose[2]);
/** Cruising speed, m/s. Bounded: the wheel cannot ask for more than the cook can follow. */
let speed = 22;
const MAX_SPEED = 40;
const keys = new Set<string>();

/** Any input ends the tour and hands the camera — and the panel — to the visitor. */
function takeControl(): void {
  if (!touring) return;
  touring = false;
  tourBox.checked = false;
  overlay.el.style.opacity = "";
  overlay.el.style.pointerEvents = "";
}

addEventListener("keydown", (e) => {
  // A key event may be aimed at the window itself, which is not an element.
  const target = e.target as Partial<HTMLElement> | null;
  if (typeof target?.closest === "function" && target.closest("input, select, textarea") != null) return;
  keys.add(e.key.toLowerCase());
  takeControl();
});
addEventListener("keyup", (e) => keys.delete(e.key.toLowerCase()));
addEventListener("blur", () => keys.clear());

let dragging = false;
renderer.domElement.addEventListener("pointerdown", (e) => {
  dragging = true;
  renderer.domElement.setPointerCapture(e.pointerId);
  takeControl();
});
renderer.domElement.addEventListener("pointerup", () => (dragging = false));
renderer.domElement.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  yaw -= e.movementX * 0.0032;
  pitch = Math.max(-1.45, Math.min(1.45, pitch - e.movementY * 0.0032));
});
renderer.domElement.addEventListener(
  "wheel",
  (e) => {
    speed = Math.max(4, Math.min(MAX_SPEED, speed * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
    takeControl();
  },
  { passive: true },
);

/**
 * THE CAMERA ASKS THE FIELD: the density is a function, so "is there rock
 * here" has an answer in cubes that have not cooked.
 */
const PROBES = 32;
const probeCloud = createPointCloud(PROBES);
const probeP = probeCloud.attrs.point.require("P");
function probe(points: readonly (readonly [number, number, number])[]): ArrayLike<number> {
  for (let i = 0; i < PROBES; i++) probeP.setTuple(i, points[Math.min(i, points.length - 1)] as readonly number[]);
  if (field === undefined) return new Float32Array(PROBES).fill(-1e3);
  return evaluateField(field, { geo: probeCloud, domain: "point", seed: 0 }).data;
}
const densityAt = (x: number, y: number, z: number): number => probe([[x, y, z]])[0] as number;

const forward = (h: number, v: number): [number, number, number] => [
  Math.sin(h) * Math.cos(v),
  Math.sin(v),
  Math.cos(h) * Math.cos(v),
];

/** How far under rock the camera is, 0 to 1, easing as eyes do. */
let under = 0;
function updateLamp(dt: number): void {
  const { x, y, z } = camera.position;
  const v = probe([
    [x, y + 6, z],
    [x, y + 14, z],
    [x, y + 26, z],
  ]);
  const rock = Math.max(v[0] as number, v[1] as number, v[2] as number);
  const want = Math.max(0, Math.min(1, (rock + 2) / 3));
  under = STILL ? want : under + (want - under) * (1 - Math.exp(-dt * 2));
  lamp.intensity = LAMP * under;
  skyFill.intensity = SKY_FILL * (1 + 0.4 * under);
}

const collision = createCollision(probe);

/**
 * THE GOVERNOR. Flight speed is scaled by how much of its full reach the
 * dressed ring has: full speed while it is nearly all there, tapering to a
 * crawl at three fifths. The camera therefore cannot fly into ground that has
 * not been dressed. A share rather than a distance, because the reach is the
 * visitor's to choose.
 */
function governor(): number {
  const share = rig === undefined ? 0 : dressRing.outer.value / dressReach(rig.levels.config);
  return Math.max(0.12, Math.min(1, (share - 0.62) / 0.34));
}

/**
 * THE TOUR: about a minute and a half the page flies by itself, kept at the distance
 * this landscape reads best from. It opens high and wide over the sound
 * while the coast is still dressing, drops under the arch, swings out along
 * the cliff tiers, and pulls back across the water with the camera turned
 * to keep the coast in frame, ending in a slow sway about that view. Each
 * waypoint is position, speed, and whether the camera looks where it is
 * going (0) or back at the arch (1).
 *
 * It belongs to the default seed, and is flown THROUGH the collision rule,
 * so under another seed it slides round whatever is there, or cuts past it.
 */
const TOUR: readonly (readonly [number, number, number, number, number])[] = [
  [-640, 150, -430, 14, 0],
  [-540, 112, -350, 18, 0],
  [-450, 74, -292, 16, 0],
  [-380, 58, -270, 13, 0],
  [-338, 80, -236, 12, 0],
  [-352, 120, -168, 14, 1],
  [-470, 165, -130, 17, 1],
  [-680, 165, -160, 19, 1],
  [-900, 115, -200, 12, 1],
];
/** What the pull-back keeps in frame: the arch, with the tiers behind it. */
const FOCUS = new Vector3(-380, 62, -270);

/** Catmull-Rom through the tour's positions at parameter `u` in [0, n - 1]. */
function tourPoint(u: number, out: Vector3): Vector3 {
  const n = TOUR.length;
  const i = Math.max(0, Math.min(n - 2, Math.floor(u)));
  const t = Math.max(0, Math.min(1, u - i));
  const P = (k: number): readonly number[] => TOUR[Math.max(0, Math.min(n - 1, k))] as readonly number[];
  const a = P(i - 1);
  const b = P(i);
  const c = P(i + 1);
  const d = P(i + 2);
  const h = (k: number): number =>
    0.5 *
    (2 * (b[k] as number) +
      ((c[k] as number) - (a[k] as number)) * t +
      (2 * (a[k] as number) - 5 * (b[k] as number) + 4 * (c[k] as number) - (d[k] as number)) * t * t +
      (3 * (b[k] as number) - (a[k] as number) - 3 * (c[k] as number) + (d[k] as number)) * t * t * t);
  return out.set(h(0), h(1), h(2));
}

let tourU = 0;
/** Seconds spent in the closing sway. */
let swayT = 0;
const tourAt = new Vector3();
const tourLook = new Vector3();
const tourAhead = new Vector3();
function tour(dt: number): void {
  const last = TOUR.length - 1;
  const end = TOUR[last] as readonly number[];
  if (tourU < last) {
    const i = Math.min(last - 1, Math.floor(tourU));
    const a = TOUR[i] as readonly number[];
    const b = TOUR[i + 1] as readonly number[];
    const t = tourU - i;
    // Ease out over the last leg, so the path ends at rest rather than at a wall of speed.
    const settle = i === last - 1 ? Math.max(0.15, 1 - t) : 1;
    const pace = ((a[3] as number) * (1 - t) + (b[3] as number) * t) * governor() * settle;
    const span = Math.hypot((b[0] as number) - (a[0] as number), (b[1] as number) - (a[1] as number), (b[2] as number) - (a[2] as number));
    tourU = Math.min(last, tourU + (pace * dt) / Math.max(1, span));
    tourPoint(tourU, tourAt);
    // Where to look: along the path, or back at the coast, blended across the leg.
    tourPoint(Math.min(last, tourU + 0.5), tourAhead);
    const back = (a[4] as number) * (1 - t) + (b[4] as number) * t;
    tourLook.copy(tourAhead).lerp(FOCUS, back);
  } else {
    // THE SWAY: a slow arc about the focus, starting exactly where the path
    // stopped and at zero speed, so there is no seam between the two.
    swayT += dt;
    const r = Math.hypot((end[0] as number) - FOCUS.x, (end[2] as number) - FOCUS.z);
    const a0 = Math.atan2((end[0] as number) - FOCUS.x, (end[2] as number) - FOCUS.z);
    const ang = a0 + 0.2 * (1 - Math.cos(swayT * 0.07));
    tourAt.set(FOCUS.x + Math.sin(ang) * r, end[1] as number, FOCUS.z + Math.cos(ang) * r);
    tourLook.copy(FOCUS);
  }
  // Too far from the path to fly to it — the tour was started from somewhere
  // else, or this seed has walled the way off — so cut to it instead.
  const cut = camera.position.distanceTo(tourAt) > 60;
  if (cut) {
    camera.position.copy(tourAt);
    collision.surface(camera.position);
  }
  // Follow the path through the collision rule, never faster than a flight would.
  let dx = (tourAt.x - camera.position.x) * Math.min(1, dt * 3);
  let dy = (tourAt.y - camera.position.y) * Math.min(1, dt * 3);
  let dz = (tourAt.z - camera.position.z) * Math.min(1, dt * 3);
  const step = Math.hypot(dx, dy, dz);
  const cap = 24 * dt;
  if (step > cap) {
    dx *= cap / step;
    dy *= cap / step;
    dz *= cap / step;
  }
  collision.moveBy(camera.position, dx, dy, dz);
  const lx = tourLook.x - camera.position.x;
  const ly = tourLook.y - camera.position.y;
  const lz = tourLook.z - camera.position.z;
  if (Math.hypot(lx, ly, lz) > 2) {
    // Never above the horizon: a frame of sky is a frame of nothing.
    const wantPitch = Math.max(-0.6, Math.min(-0.03, Math.atan2(ly, Math.hypot(lx, lz))));
    let dyaw = Math.atan2(lx, lz) - yaw;
    while (dyaw > Math.PI) dyaw -= 2 * Math.PI;
    while (dyaw < -Math.PI) dyaw += 2 * Math.PI;
    const turn = cut ? 1 : Math.min(1, dt * 1.1);
    yaw += dyaw * turn;
    pitch += (wantPitch - pitch) * turn;
  }
}

/** The largest density the camera has stood in since the veil lifted: must stay negative. */
let maxDensity = -Infinity;
const before = new Vector3();
function fly(dt: number): void {
  before.copy(camera.position);
  const ahead = (keys.has("w") ? 1 : 0) - (keys.has("s") ? 1 : 0);
  const side = (keys.has("d") ? 1 : 0) - (keys.has("a") ? 1 : 0);
  const lift = (keys.has("e") || keys.has(" ") ? 1 : 0) - (keys.has("q") || keys.has("c") ? 1 : 0);
  const turn = (keys.has("arrowleft") ? 1 : 0) - (keys.has("arrowright") ? 1 : 0);
  const tilt = (keys.has("arrowup") ? 1 : 0) - (keys.has("arrowdown") ? 1 : 0);
  const manual = ahead !== 0 || side !== 0 || lift !== 0 || turn !== 0 || tilt !== 0;
  if (touring && revealed) {
    tour(dt);
  } else if (manual && revealed) {
    yaw += turn * 1.1 * dt;
    pitch = Math.max(-1.45, Math.min(1.45, pitch + tilt * 0.9 * dt));
    const boost = keys.has("shift") ? 1.6 : 1;
    const f = forward(yaw, pitch);
    const step = speed * boost * governor() * dt;
    collision.moveBy(
      camera.position,
      (f[0] * ahead - Math.cos(yaw) * side) * step,
      (f[1] * ahead + lift) * step,
      (f[2] * ahead + Math.sin(yaw) * side) * step,
    );
  }
  const f = forward(yaw, pitch);
  camera.lookAt(camera.position.x + f[0], camera.position.y + f[1], camera.position.z + f[2]);
  if (revealed) maxDensity = Math.max(maxDensity, densityAt(camera.position.x, camera.position.y, camera.position.z));
  if (dt > 0) {
    // Smoothed, so one frame's slide along a wall does not swing the lead.
    velocity.lerp(before.sub(camera.position).multiplyScalar(-1 / dt), Math.min(1, dt * 4));
  }
  lead.copy(camera.position).addScaledVector(velocity, 1.4);
  if (lead.distanceTo(camera.position) > 56) {
    lead.sub(camera.position).setLength(56).add(camera.position);
  }
}

// --- panel ---------------------------------------------------------------

overlay.addSeed(shape.seed, (seed) => {
  shape = { ...shape, seed };
  void buildWorld();
});
overlay.addSelect(
  "Cook fields",
  [
    { value: "gpu", label: "GPU device" },
    { value: "cpu", label: "CPU" },
    { value: "ab", label: "A/B — alternate" },
  ],
  pathMode,
  (v) => {
    pathMode = v as PathMode;
  },
);
const tourBox = overlay.addCheckbox("Tour", touring, (on) => {
  touring = on;
  if (on) {
    tourU = 0;
    swayT = 0;
  }
});
overlay.addSlider(
  "Overhang",
  { min: 0, max: 18, step: 1, value: shape.overhang, format: (v) => `${v} m` },
  (v) => {
    shape = { ...shape, overhang: v };
    void buildWorld();
  },
);
overlay.addSlider(
  "Caves",
  { min: 0, max: 0.34, step: 0.01, value: shape.caves, format: (v) => v.toFixed(2) },
  (v) => {
    shape = { ...shape, caves: v };
    void buildWorld();
  },
);
overlay.addSlider(
  "Near radius",
  { min: 128, max: 320, step: 32, value: dressRadius, format: (v) => `${v} m` },
  (v) => {
    dressRadius = v;
    void buildWorld();
  },
);
overlay.addNote(
  "The page opens on a fly-through; any key or click takes the camera. Drag to look, WASD to fly, Q/E down and up, Shift to go faster. Flight slows when " +
    "the dressed ring falls behind and recovers as the cook catches up. Overhang 0 stands the " +
    "cliffs upright; caves, arches and sea stacks stay. A/B alternates the dress level between " +
    "the two paths batch by batch.",
);
const outline = overlay.addCollapsible("Graphs, node by node");
const graphSlot = overlay.addSlot();
const panel = attachGraphPanel([], { into: graphSlot, title: "Terrain" });
attachWordmark();

// --- device ----------------------------------------------------------------

void requestGpuDevice((detail) => {
  gpu = undefined;
  tap = undefined;
  gpuReason = `device lost — ${detail}`;
}).then((probeResult) => {
  if ("error" in probeResult) {
    gpuReason = probeResult.error;
    setDevice("none");
    return;
  }
  const paths = createGpuPaths(probeResult);
  tap = new CookStatsTap(paths.fused);
  gpu = tap;
  gpuReason = "";
  setDevice(probeResult.label);
});

// --- stats -------------------------------------------------------------------

let longestTask = 0;
/** Long tasks after the veil lifted: the ones a visitor can feel. */
let longestAfterReveal = 0;
try {
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      longestTask = Math.max(longestTask, e.duration);
      if (revealed) longestAfterReveal = Math.max(longestAfterReveal, e.duration);
    }
  }).observe({ entryTypes: ["longtask"] });
} catch {
  // No long-task timing in this browser; the readout stays at zero.
}

function ms(t: { ms: number; cells: number }): string {
  return t.cells === 0 ? "—" : `${(t.ms / t.cells).toFixed(1)} ms/cell · ${t.cells} cells`;
}

function totals(r: Rig): { tris: number; inst: number } {
  let tris = 0;
  let inst = 0;
  for (const n of LEVELS) {
    for (const e of r.cells[n].values()) {
      tris += e.triangles;
      inst += e.instances;
    }
  }
  return { tris, inst };
}

function refreshStats(r: Rig): void {
  setCells(LEVELS.map((n) => `${n} ${r.cells[n].size}`).join(" · "));
  setPending(LEVELS.map((n) => r.loops[n]?.pending ?? "…").join(" · "));
  const { tris, inst } = totals(r);
  setTris(tris.toLocaleString());
  setInstances(inst.toLocaleString());
  setNodes(r.nodesCooked.toLocaleString());
  setRing(`${Math.round(dressRing.outer.value)} m · forest to ${Math.round(midRing.outer.value)} m`);
  setGpuMs(ms(r.timing.gpu));
  setCpuMs(ms(r.timing.cpu));
  const wanted = pathMode === "cpu" ? "CPU (chosen)" : pathMode === "ab" ? "GPU / CPU alternating" : "GPU device";
  setPath(gpu === undefined && pathMode !== "cpu" ? `CPU — ${gpuReason}` : wanted);
  const { real, partial } = splitFallbacks(gpuTotals.fallbacks);
  setFallback(
    gpu === undefined
      ? "—"
      : `${fmtFallbacks(real)} · ${gpuTotals.dispatches} dispatches · ${gpuTotals.fusedNodes} fused` +
          (partial > 0 ? ` · ${partial} partial` : ""),
  );
  setDraw(`${renderer.info.render.triangles.toLocaleString()} tris · ${renderer.info.render.calls} calls`);
  if (!revealed) {
    const done = LEVELS.reduce((sum, n) => sum + r.cells[n].size, 0);
    veil.textContent = `contouring and dressing the coast · ${done} cells`;
  }
}

/** What the capture script and the measurements read. */
(window as unknown as { pcgTerrain: unknown }).pcgTerrain = {
  pose: () => [camera.position.x, camera.position.y, camera.position.z, yaw, pitch],
  setPose(x: number, y: number, z: number, h: number, v: number) {
    camera.position.set(x, y, z);
    yaw = h;
    pitch = v;
    touring = false;
    notReady();
  },
  /** Hold or release a key, for a scripted flight. */
  key(name: string, down: boolean) {
    if (down) keys.add(name);
    else keys.delete(name);
  },
  setPath(mode: PathMode) {
    pathMode = mode;
  },
  rebuild: () => void buildWorld(),
  /**
   * Recook every dress cell on the current path, with the pool idle: the
   * measurement the load cannot give, because while the pool is landing
   * cells a GPU cook's wall time absorbs whatever ran during its awaits.
   */
  rebake() {
    const r = rig;
    const dress = r?.loops.dress;
    if (r === undefined || dress === undefined) return;
    r.timing.gpu = { ms: 0, cells: 0 };
    r.timing.cpu = { ms: 0, cells: 0 };
    dress.world.invalidate("dress");
    dress.pending = 1;
    dress.settledAt = undefined;
    // An update already in flight would write its own `pending` over this.
    dressDirty = true;
    notReady();
  },
  stats() {
    const r = rig;
    if (r === undefined) return undefined;
    const { tris, inst } = totals(r);
    return {
      cells: Object.fromEntries(LEVELS.map((n) => [n, r.cells[n].size])),
      pending: Object.fromEntries(LEVELS.map((n) => [n, r.loops[n]?.pending ?? -1])),
      triangles: tris,
      instances: inst,
      nodesCooked: r.nodesCooked,
      nodesPer: Object.fromEntries(LEVELS.map((n) => [n, r.loops[n]?.nodes ?? 0])),
      timing: r.timing,
      gpu: gpu !== undefined,
      gpuReason,
      fallbacks: gpuTotals.fallbacks,
      rings: [Math.round(dressRing.outer.value), Math.round(midRing.outer.value)],
      minRing: Math.round(minRing),
      maxDensity: Math.round(maxDensity * 10) / 10,
      touring,
      tourU: Math.round(tourU * 100) / 100,
      speed: Math.round(velocity.length() * 10) / 10,
      drawn: { triangles: renderer.info.render.triangles, calls: renderer.info.render.calls },
      longestTaskMs: Math.round(longestTask),
      longestAfterRevealMs: Math.round(longestAfterReveal),
      firstDressedMs,
      revealedMs,
      settleMs,
      workers: WORKERS,
    };
  },
  probe: (x: number, y: number, z: number) => probe([[x, y, z]])[0],
};

// --- run ---------------------------------------------------------------------

void buildWorld();
// The tour is watched, not operated: the panel stays out of its way.
// Faded, not removed: the graph thumbnail measures its own box, and a box
// that is not laid out is one it cannot measure.
if (touring) {
  overlay.el.style.opacity = "0";
  overlay.el.style.pointerEvents = "none";
}
lead.copy(camera.position);

let last = performance.now();
let frame = 0;
let revealedMs = 0;
let horizonSeen = false;
renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  fly(dt);
  updateLamp(dt);
  ringCamera.value.copy(camera.position);
  sky.follow(camera.position);
  const f = forward(yaw, 0);
  placeSun(new Vector3(camera.position.x + f[0] * 90, camera.position.y - 30, camera.position.z + f[2] * 90));

  const r = rig;
  if (r !== undefined) {
    // Behind the veil only what it waits for is cooked, with the whole pool;
    // after it, the ground the camera is standing in comes first.
    if (!revealed && frame % 4 === 0) horizonSeen = horizonIn(r);
    const opening: readonly LevelName[] = horizonSeen ? ["mid"] : ["far", "mid"];
    for (const name of revealed || STILL ? (["near", "dress", "mid", "far"] as const) : opening) {
      const loop = r.loops[name];
      if (loop !== undefined) pump(r, loop);
    }
    updateRings(r, dt);
    if (frame % 6 === 0) {
      refreshStats(r);
    }
  }
  renderer.render(scene, camera);
  frame++;

  if (r !== undefined) {
    const all = LEVELS.every((n) => {
      const loop = r.loops[n];
      return loop !== undefined && loop.pending === 0 && !loop.updating && loop.settledAt !== undefined;
    });
    const open =
      dressTarget > 0 &&
      Math.abs(dressRing.outer.value - dressTarget) < 1 &&
      Math.abs(midRing.outer.value - Math.max(midTarget, dressRing.outer.value)) < 1;
    // THE VEIL LIFTS ON THE LAND IN VIEW, not on the finished scene. The near
    // ring and its dressing then arrive in view, which is the page showing
    // its own work rather than hiding it.
    if (!revealed && (STILL ? all && open : horizonSeen && midTarget >= OPENING_MID)) {
      reveal();
      revealedMs = Math.round(performance.now());
    }
    // Ready means: nothing pending anywhere, the rings open as far as they
    // go, and a frame drawn after that. In flight the worlds never all
    // rest at once, so there it means the veil has lifted.
    if (document.body.dataset["ready"] !== "1") {
      settledFrames = (all && open && !dressDirty) || (!STILL && revealed) ? settledFrames + 1 : 0;
      if (settledFrames > 12) {
        refreshStats(r);
        document.body.dataset["ready"] = "1";
      }
    }
  }
});
