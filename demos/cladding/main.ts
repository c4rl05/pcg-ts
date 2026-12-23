/**
 * cladding: panels over whatever is there.
 *
 * The rig demo grows trusses; this one covers walls, with the same nodes. A
 * block's sides are face sockets, and the panels are pieces that join on them.
 * No rule says where two blocks meet or which walls are hidden: a panel that
 * does not fit there is refused, as anything that would overlap is.
 *
 * WHAT NEEDS A HOST HERE IS THE CLOCK. The hatches hang on hinges. The graph
 * gave each the room to open and left it shut; the page opens them, in a wave
 * that crosses the building, and tests nothing.
 */
import { type Geometry, type Graph, type InstanceBatch, cook, isDeviceResidentInstances } from "pcg-ts";
import { RigMotion } from "pcg-ts/rig";
import { type InstancedAsset, materialListOf, ownsGeometry, ownsMaterial, toInstancedMeshes } from "pcg-ts/three";
import {
  ACESFilmicToneMapping,
  Box3,
  type DataTexture,
  DirectionalLight,
  Fog,
  HemisphereLight,
  type InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createFpsMeter } from "../../shared/fps.js";
import { type GraphPanelHandle, attachGraphPanel } from "../../shared/graph/panel.js";
import { createOverlay } from "../../shared/overlay.js";
import { makeRecooker } from "../../shared/recook.js";
import { bodies, bodyTexture, riding, ridingDepth } from "../../shared/rigBodies.js";
import { attachWordmark } from "../../shared/wordmark.js";
import { CHANNELS, type CladdingOptions, OUTPUTS, PASSES, buildCladdingGraph } from "./graph.js";
import { BLOCKS, OPEN } from "./kit.js";
import { type Look, pieceParts } from "./pieces.js";

const query = new URLSearchParams(location.search);

const state = {
  seed: Number(query.get("seed") ?? 5),
  blocks: 14,
  overhang: 4,
  hatches: 0.5,
  windows: 0.5,
  open: 1,
  bare: query.has("bare"),
};

// ------------------------------------------------------------------ //
// The scene.
// ------------------------------------------------------------------ //

const SKY = 0xb9c0c6;
const renderer = new WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setClearColor(SKY, 1);
renderer.toneMapping = ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new Scene();
scene.fog = new Fog(SKY, 60, 170);
const camera = new PerspectiveCamera(36, window.innerWidth / window.innerHeight, 0.1, 400);
camera.position.set(27, 13, 34);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 7.5, 0);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.497;
controls.autoRotate = !query.has("still");
controls.autoRotateSpeed = 0.3;

scene.add(new HemisphereLight(0xdfe8f2, 0x8f867c, 2.1));
const sun = new DirectionalLight(0xffe9cc, 3.4);
sun.position.set(-26, 34, 30);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.bias = -0.0003;
sun.shadow.normalBias = 0.02;
Object.assign(sun.shadow.camera, { left: -26, right: 26, top: 26, bottom: -22, near: 1, far: 110 });
sun.target.position.set(0, 7, 0);
scene.add(sun, sun.target);

const floor = new Mesh(new PlaneGeometry(600, 600), new MeshStandardMaterial({ color: 0x9a9c9b, roughness: 0.95 }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);

// ------------------------------------------------------------------ //
// Materials. Each instance is a little lighter or darker by its own seed.
// ------------------------------------------------------------------ //

function toned(material: MeshStandardMaterial, spread: number): MeshStandardMaterial {
  const ride = riding(material).onBeforeCompile;
  material.onBeforeCompile = (shader, r) => {
    ride.call(material, shader, r);
    shader.uniforms.uSpread = { value: spread };
    shader.vertexShader = `in uint ${CHANNELS.seed};\nout float vTone;\n${shader.vertexShader.replace("void main() {", `void main() {\n  vTone = float(${CHANNELS.seed} >> 16u) / 65535.0;`)}`;
    shader.fragmentShader = `in float vTone;\nuniform float uSpread;\n${shader.fragmentShader.replace("#include <color_fragment>", "#include <color_fragment>\n  diffuseColor.rgb *= 1.0 + uSpread * (vTone - 0.5);")}`;
  };
  material.customProgramCacheKey = () => "rides-a-body-toned";
  return material;
}

const LOOKS: Record<Look, MeshStandardMaterial> = {
  wall: toned(new MeshStandardMaterial({ color: 0x2b2f33, roughness: 0.95 }), 0),
  panel: toned(new MeshStandardMaterial({ color: 0xd3cdc0, roughness: 0.72 }), 0.26),
  metal: toned(new MeshStandardMaterial({ color: 0x565c63, roughness: 0.55 }), 0),
  glass: toned(new MeshStandardMaterial({ color: 0x5b7f96, roughness: 0.2 }), 0.6),
  door: toned(new MeshStandardMaterial({ color: 0xd9602b, roughness: 0.55 }), 0.22),
  plant: toned(new MeshStandardMaterial({ color: 0x8b9196, roughness: 0.6, metalness: 0.2 }), 0.1),
};

/** The drawings by layer: a piece made of two looks is drawn once in each. */
const layers: { assets: Record<string, InstancedAsset>; ids: Set<string> }[] = [];
for (const [id, parts] of Object.entries(pieceParts())) {
  parts.forEach(({ look, geometry }, i) => {
    const layer = (layers[i] ??= { assets: {}, ids: new Set() });
    layer.assets[id] = { geometry, material: LOOKS[look] };
    layer.ids.add(id);
  });
}

// ------------------------------------------------------------------ //
// The build.
// ------------------------------------------------------------------ //

/** Seconds the page has played for, from `?t=`. The graph never sees it. */
let clock = Number(query.get("t") ?? 0);
let meshes: InstancedMesh[] = [];
let motion: RigMotion | undefined;
let texture: DataTexture | undefined;
/** Where each hatch comes in the wave, in radians. */
let phase = new Float32Array(0);

/** Doors open one after another as a wave goes by, and rest shut between. */
function pose(): void {
  if (motion === undefined || texture === undefined) return;
  for (let i = 1; i < motion.count; i++) {
    const w = Math.max(0, Math.sin(clock * 0.9 - phase[i]!) * 1.25 - 0.25);
    motion.set(i, -OPEN * state.open * w * w * (3 - 2 * w));
  }
  motion.update();
  texture.needsUpdate = true;
}

function clear(): void {
  for (const mesh of meshes) {
    scene.remove(mesh);
    mesh.dispose();
    if (ownsMaterial(mesh)) for (const m of materialListOf(mesh.material)) m.dispose();
    if (ownsGeometry(mesh)) mesh.geometry.dispose();
  }
  meshes = [];
  texture?.dispose();
}

function showBare(): void {
  // Behind panels a wall is only the dark of the joints between them.
  LOOKS.wall.color.set(state.bare ? 0xb4b0a6 : 0x2b2f33);
  for (const mesh of meshes) mesh.visible = !state.bare || mesh.userData["block"] === true;
}

function draw(batches: readonly InstanceBatch[], bodyCloud: Geometry): void {
  clear();
  motion = new RigMotion(bodyCloud);
  texture = bodyTexture(motion.matrices, motion.count);
  bodies.value = texture;
  const P = bodyCloud.attrs.point.require("P").data;
  phase = Float32Array.from({ length: motion.count }, (_, i) => P[i * 3]! * 0.22 + P[i * 3 + 1]! * 0.3 - P[i * 3 + 2]! * 0.22);
  pose();
  for (const { assets, ids } of layers) {
    const mine = batches.filter((b) => ids.has(b.assetId));
    if (mine.length === 0) continue;
    const made = toInstancedMeshes(mine, assets, {
      requireChannels: [CHANNELS.body, CHANNELS.seed],
      // Shared, not cloned: a clone would leave the shader patch behind.
      materialFor: (batch) => assets[batch.assetId]!.material,
    });
    made.forEach((mesh, i) => {
      mesh.customDepthMaterial = ridingDepth;
      // Its bounds are those of the rig at rest.
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData["block"] = mine[i]!.assetId in BLOCKS;
    });
    meshes.push(...made);
  }
  showBare();
  scene.add(...meshes);
}

function batchesOf(graphOut: Awaited<ReturnType<typeof cook>>): readonly InstanceBatch[] {
  for (const item of graphOut.outputs[OUTPUTS.instances] ?? []) {
    if (item.kind === "instances" && !isDeviceResidentInstances(item)) return item.batches;
  }
  throw new Error("cladding: the graph produced no instances");
}

function geometryOf(graphOut: Awaited<ReturnType<typeof cook>>, name: string): Geometry {
  for (const item of graphOut.outputs[name] ?? []) if (item.kind === "geometry") return item.geo;
  throw new Error(`cladding: the graph produced no "${name}"`);
}

const overlay = createOverlay({
  title: "Cladding",
  info:
    "Blocks set on the faces of blocks, then covered: hatches first, then large panels, then small ones in what is left. " +
    "Walls hidden behind another block get none, and panels stop where two walls meet, because a piece that would " +
    "overlap is refused. Every hatch was given room to open.",
});

/** `?cam=x,y,z,tx,ty,tz`: where to look from, and at what. */
const view = query.get("cam")?.split(",").map(Number);
if (view?.length === 6 && view.every(Number.isFinite)) {
  camera.position.set(view[0]!, view[1]!, view[2]!);
  controls.target.set(view[3]!, view[4]!, view[5]!);
}

/** Stand back far enough to see all of the first building, once. */
let framed = view !== undefined;
function frame(): void {
  if (framed) return;
  framed = true;
  const all = new Box3();
  for (const mesh of meshes) {
    if (mesh.userData["block"] !== true) continue;
    mesh.computeBoundingBox();
    all.union(mesh.boundingBox!);
  }
  const [middle, size] = [all.getCenter(new Vector3()), all.getSize(new Vector3())];
  const back = Math.max(size.y, (size.x + size.z) / 2 / camera.aspect) / 2 / Math.tan((camera.fov * Math.PI) / 360);
  controls.target.copy(middle);
  camera.position.set(0.6, 0.12, 0.78).normalize().multiplyScalar(back * 1.12 + Math.hypot(size.x, size.z) / 2).add(middle);
}

let graphPanel: GraphPanelHandle | undefined;
let graph: Graph | undefined;
let builtFor = "";

const recook = makeRecooker(async () => {
  const { seed, blocks, overhang, hatches, windows } = state;
  const options: CladdingOptions = { seed, blocks, overhang, hatches, windows };
  const key = JSON.stringify(options);
  if (graph === undefined || builtFor !== key) graph = buildCladdingGraph(options);
  builtFor = key;
  const times = new Map<string, number>();
  const out = await cook(graph, { onNodeDone: (n) => times.set(n.id, n.elapsedMs) });
  const batches = batchesOf(out);
  draw(batches, geometryOf(out, OUTPUTS.bodies));
  frame();
  const count = (of: (id: string) => boolean): number => batches.filter((b) => of(b.assetId)).reduce((n, b) => n + b.count, 0);
  const isBlock = (id: string): boolean => id in BLOCKS;
  statBlocks(count(isBlock).toLocaleString());
  statPanels(count((id) => !isBlock(id) && id !== "frame" && id !== "door" && id !== "plant").toLocaleString());
  statHatches(count((id) => id === "door").toLocaleString());
  let total = 0;
  for (const pass of PASSES) total += times.get(pass) ?? 0;
  statSolve(`${total.toFixed(1)} ms`);
  const graphs = [{ name: "Cladding", graph }];
  if (graphPanel) graphPanel.set(graphs);
  else graphPanel = attachGraphPanel(graphs, { into: graphSlot, title: "Graph" });
  document.body.dataset.ready = "1";
});

overlay.addSeed(state.seed, (seed) => {
  state.seed = seed;
  recook();
});
overlay.addSlider("Blocks", { min: 1, max: 40, step: 1, value: state.blocks }, (v) => {
  state.blocks = v;
  recook();
});
overlay.addSlider("Block overhang", { min: 0, max: 8, step: 1, value: state.overhang }, (v) => {
  state.overhang = v;
  recook();
});
overlay.addSlider("Hatches", { min: 0, max: 1, step: 0.05, value: state.hatches }, (v) => {
  state.hatches = v;
  recook();
});
overlay.addSlider("Windows", { min: 0, max: 1, step: 0.05, value: state.windows }, (v) => {
  state.windows = v;
  recook();
});
overlay.addSlider("Open", { min: 0, max: 1, step: 0.05, value: state.open }, (v) => {
  // The rig is not cooked again: it already has the room.
  state.open = v;
});
overlay.addCheckbox("Blocks only", state.bare, (on) => {
  state.bare = on;
  showBare();
});

const statFps = overlay.addStat("FPS");
const statBlocks = overlay.addStat("Blocks");
const statPanels = overlay.addStat("Panels");
const statHatches = overlay.addStat("Hatches");
const statSolve = overlay.addStat("Solve, five passes");
const graphSlot = overlay.addSlot();
attachWordmark();

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

const tickFps = createFpsMeter(statFps);
const still = query.has("still");
let last = performance.now();

renderer.setAnimationLoop(() => {
  const now = performance.now();
  if (!still) clock += Math.min((now - last) / 1000, 0.1);
  last = now;
  pose();
  controls.update();
  renderer.render(scene, camera);
  tickFps();
});

recook();
