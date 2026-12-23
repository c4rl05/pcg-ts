/**
 * rig: a structure that grows and knows what is around it.
 *
 * WHAT NEEDS A HOST HERE IS THE CAMERA'S PATH AND THE LAMPS. The page hands
 * the graph a closed path; every pass keeps clear of it, and "Fly" then
 * takes the camera down that path at speed. Nothing on the page steers round
 * a truss or tests for one: the way through is there because the rig was
 * grown round it.
 *
 * THE CLOCK IS THE HOST'S TOO. Some bars hang on joints. The graph has no
 * time in it: it kept room for the whole of every swing, and the page moves
 * the joints within the limits it was given (`moving.ts`), testing nothing.
 *
 * The lamps show what the columns are for. Each lamp carries the row it is
 * in (`group`) and its place along that row (`groupIndex`), and the shader
 * makes the colour from the first and the chase from the second. The graph
 * has no clock and the shader has no idea where anything is.
 */
import { type Geometry, type Graph, type InstanceBatch, cook, isDeviceResidentInstances } from "pcg-ts";
import { type InstancedAsset, materialListOf, ownsGeometry, ownsMaterial, toBufferGeometry, toInstancedMeshes } from "pcg-ts/three";
import "pcg-ts/rig";
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  CatmullRomCurve3,
  DirectionalLight,
  DoubleSide,
  Fog,
  GLSL3,
  HemisphereLight,
  type IUniform,
  type InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  TubeGeometry,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createFpsMeter } from "../../shared/fps.js";
import { type GraphPanelHandle, attachGraphPanel } from "../../shared/graph/panel.js";
import { createOverlay } from "../../shared/overlay.js";
import { makeRecooker } from "../../shared/recook.js";
import { BODY_GLSL, bodies, riding, ridingDepth } from "../../shared/rigBodies.js";
import { attachWordmark } from "../../shared/wordmark.js";
import { CHANNELS, OUTPUTS, PASSES, type RigOptions, buildRigGraph, flightPath } from "./graph.js";
import { Moving, hanging } from "./moving.js";
import { beamGeometry, lensGeometry, pieceGeometries, screenGeometry } from "./pieces.js";

const query = new URLSearchParams(location.search);

const state = {
  seed: Number(query.get("seed") ?? 16),
  trusses: 420,
  lampEvery: 0.85,
  branches: 0.12,
  cables: 0.16,
  swings: 0.3,
  swing: 1,
  clear: 1.1,
  fly: query.has("fly"),
  showPath: false,
  beams: true,
};

// ------------------------------------------------------------------ //
// The scene.
// ------------------------------------------------------------------ //

const BACKGROUND = 0x07080b;
const renderer = new WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setClearColor(BACKGROUND, 1);
renderer.toneMapping = ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new Scene();
scene.fog = new Fog(BACKGROUND, 26, 90);
const camera = new PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.05, 300);
camera.position.set(17, 12, 21);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 5, 0);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.54;
controls.autoRotate = !query.has("still");
controls.autoRotateSpeed = 0.25;

scene.add(new HemisphereLight(0xb9c6dd, 0x20232a, 1.1));
const key = new DirectionalLight(0xfff2e0, 2.6);
key.position.set(-16, 24, 14);
key.castShadow = true;
key.shadow.mapSize.set(4096, 4096);
key.shadow.bias = -0.0004;
key.shadow.normalBias = 0.02;
Object.assign(key.shadow.camera, { left: -19, right: 19, top: 17, bottom: -17, near: 1, far: 60 });
scene.add(key, key.target);
const rim = new DirectionalLight(0x7fa4ff, 1.1);
rim.position.set(14, 9, -18);
scene.add(rim);

const floor = new Mesh(new PlaneGeometry(240, 240), new MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.92 }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);

const flat = flightPath();
const flight = new CatmullRomCurve3(
  Array.from({ length: flat.length / 3 }, (_, i) => new Vector3(flat[i * 3], flat[i * 3 + 1], flat[i * 3 + 2])),
  true,
);
const pathMaterial = new MeshBasicMaterial({ color: 0x5fd0ff, transparent: true, opacity: 0.13, side: DoubleSide, depthWrite: false });
let pathTube: Mesh | undefined;
function drawPath(): void {
  if (pathTube !== undefined) {
    scene.remove(pathTube);
    pathTube.geometry.dispose();
    pathTube = undefined;
  }
  if (!state.showPath || state.fly) return;
  pathTube = new Mesh(new TubeGeometry(flight, 240, Math.max(state.clear, 0.03), 20, true), pathMaterial);
  scene.add(pathTube);
}

// ------------------------------------------------------------------ //
// Materials.
// ------------------------------------------------------------------ //

const aluminium = riding(new MeshStandardMaterial({ color: 0xc3c8cf, roughness: 0.42, metalness: 0.35 }));
const casing = riding(new MeshStandardMaterial({ color: 0x62666e, roughness: 0.5, metalness: 0.25 }));

/** Colour by row, brightness by place in the row and time: both lamp shaders share it. */
const LAMP_GLSL = /* glsl */ `
  ${BODY_GLSL}
  in int ${CHANNELS.group};
  in int ${CHANNELS.groupIndex};
  uniform float uTime;
  vec3 lampColour() {
    // Two looks, A and B, by the row's parity.
    vec3 a = vec3(1.0, 0.56, 0.2);
    vec3 b = vec3(0.22, 0.5, 1.0);
    return (${CHANNELS.group} & 1) == 0 ? a : b;
  }
  float lampLevel() {
    float phase = float(${CHANNELS.groupIndex}) * 0.55 + float(${CHANNELS.group}) * 1.7;
    return 0.25 + 0.75 * pow(0.5 + 0.5 * sin(uTime * 2.2 - phase), 2.0);
  }`;

const lampUniforms = (): Record<string, IUniform> => ({ uTime: { value: 0 }, uBodies: bodies });

const lensMaterial = new ShaderMaterial({
  glslVersion: GLSL3,
  uniforms: lampUniforms(),
  vertexShader: `${LAMP_GLSL}
    out vec3 vColour;
    void main() {
      vColour = mix(lampColour(), vec3(1.0), 0.45) * (0.35 + 1.4 * lampLevel());
      gl_Position = projectionMatrix * modelViewMatrix * bodyMatrix() * instanceMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `in vec3 vColour; layout(location = 0) out vec4 frag; void main() { frag = vec4(min(vColour, 1.0), 1.0); }`,
});

const beamMaterial = new ShaderMaterial({
  glslVersion: GLSL3,
  uniforms: lampUniforms(),
  transparent: true,
  depthWrite: false,
  blending: AdditiveBlending,
  side: DoubleSide,
  vertexShader: `${LAMP_GLSL}
    out vec3 vColour;
    out float vAlong;
    out vec3 vNormalView;
    out vec3 vView;
    void main() {
      const float LENGTH = 4.6;
      const float SPREAD = 0.62;
      vec3 p = vec3(0.565 + position.x * LENGTH, position.yz * SPREAD);
      vAlong = position.x;
      vColour = lampColour() * lampLevel();
      mat4 moved = bodyMatrix() * instanceMatrix;
      vec4 mv = modelViewMatrix * moved * vec4(p, 1.0);
      vNormalView = mat3(modelViewMatrix) * mat3(moved) * vec3(-0.12, normalize(position.yz));
      vView = mv.xyz;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `
    in vec3 vColour;
    in float vAlong;
    in vec3 vNormalView;
    in vec3 vView;
    layout(location = 0) out vec4 frag;
    void main() {
      float facing = abs(dot(normalize(vNormalView), normalize(vView)));
      float fade = pow(1.0 - vAlong, 2.2) * smoothstep(0.3, 2.5, -vView.z);
      frag = vec4(vColour * facing * facing * fade * 0.2, 1.0);
    }`,
});

// The screen: coloured bars that turn round its four faces, broken into pixels.
const screenMaterial = new ShaderMaterial({
  glslVersion: GLSL3,
  uniforms: lampUniforms(),
  vertexShader: `out vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0); }`,
  fragmentShader: `
    uniform float uTime;
    in vec2 vUv;
    layout(location = 0) out vec4 frag;
    void main() {
      vec2 grid = vec2(192.0, 26.0);
      vec2 cell = floor(vUv * grid) / grid;
      vec2 dot2 = fract(vUv * grid) - 0.5;
      // Whole turns in u, so the seam between the last face and the first does not show.
      float a = sin(6.2832 * (cell.x * 3.0 + cell.y * 0.35) - uTime * 1.1);
      float b = sin(6.2832 * (cell.x * 5.0 - cell.y * 0.6) + uTime * 0.7);
      float level = smoothstep(0.1, 1.0, 0.5 + 0.5 * a * b);
      vec3 colour = mix(vec3(0.05, 0.12, 0.34), mix(vec3(0.22, 0.5, 1.0), vec3(1.0, 0.56, 0.2), 0.5 + 0.5 * a), level);
      frag = vec4(colour * (0.75 + 0.25 * smoothstep(0.5, 0.3, length(dot2))), 1.0);
    }`,
});
const cableMaterial = hanging(new MeshStandardMaterial({ color: 0x15171b, roughness: 0.65, metalness: 0.05 }));
const wireMaterial = new MeshStandardMaterial({ color: 0x9aa0a8, roughness: 0.35, metalness: 0.6 });

const assets: Record<string, InstancedAsset> = {};
for (const [id, geometry] of Object.entries(pieceGeometries())) {
  assets[id] = { geometry, material: id === "head" ? casing : aluminium };
}
const faces = screenGeometry();
const lens = lensGeometry();
const beam = beamGeometry();

// ------------------------------------------------------------------ //
// The build.
// ------------------------------------------------------------------ //

/** Seconds the page has played for, from `?t=`. The graph never sees it. */
let clock = Number(query.get("t") ?? 0);
let meshes: InstancedMesh[] = [];
let lit: ShaderMaterial[] = [];
let beams: InstancedMesh[] = [];
/** The wires, which the graph hands back as finished tubes. */
let wires: Mesh | undefined;
let moving: Moving | undefined;

function clearRig(): void {
  for (const mesh of meshes) {
    scene.remove(mesh);
    mesh.dispose();
    if (ownsMaterial(mesh)) for (const m of materialListOf(mesh.material)) m.dispose();
    if (ownsGeometry(mesh)) mesh.geometry.dispose();
  }
  if (wires !== undefined) {
    scene.remove(wires);
    wires.geometry.dispose();
    wires = undefined;
  }
  if (moving !== undefined) {
    scene.remove(moving.cables);
    moving.dispose();
    moving = undefined;
  }
  meshes = [];
  lit = [];
  beams = [];
}

function draw(batches: readonly InstanceBatch[], wireTubes: Geometry, rig: Geometry, bodyCloud: Geometry): void {
  clearRig();
  moving = new Moving(rig, bodyCloud, cableMaterial);
  moving.pose(clock, state.swing);
  const solid = toInstancedMeshes(batches, assets, {
    requireChannels: [CHANNELS.body],
    // Shared, not cloned: a clone would leave the shader patch behind.
    materialFor: (batch) => assets[batch.assetId]!.material,
  });
  for (const mesh of solid) {
    mesh.customDepthMaterial = ridingDepth;
    // Its bounds are those of the rig at rest.
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
  }
  const heads = batches.filter((b) => b.assetId === "head");
  // Shared for a second reason: a clone would copy the bodies' texture, and stay where it was.
  const lamp = (material: ShaderMaterial) => ({ requireChannels: [CHANNELS.body, CHANNELS.group, CHANNELS.groupIndex], materialFor: () => material });
  const lenses = toInstancedMeshes(heads, { head: { geometry: lens, material: lensMaterial } }, lamp(lensMaterial));
  beams = toInstancedMeshes(heads, { head: { geometry: beam, material: beamMaterial } }, lamp(beamMaterial));
  for (const mesh of beams) mesh.visible = state.beams;
  // Culled by the unit cone, a beam would go out while it still crosses the frame.
  for (const mesh of [...lenses, ...beams]) mesh.frustumCulled = false;
  const screens = toInstancedMeshes(batches.filter((b) => b.assetId === "screen"), { screen: { geometry: faces, material: screenMaterial } });
  if (wireTubes.primitiveCount > 0) wires = new Mesh(toBufferGeometry(wireTubes), wireMaterial);
  for (const mesh of [wires, moving.cables]) {
    if (mesh === undefined) continue;
    // Thinner than the shadow map can tell from their own shadow, so they cast and do not catch.
    mesh.castShadow = true;
    scene.add(mesh);
  }
  meshes = [...solid, ...lenses, ...beams, ...screens];
  lit = [...lenses, ...beams, ...screens].flatMap((m) => materialListOf(m.material) as ShaderMaterial[]);
  scene.add(...meshes);
}

function batchesOf(graphOut: Awaited<ReturnType<typeof cook>>): readonly InstanceBatch[] {
  for (const item of graphOut.outputs[OUTPUTS.instances] ?? []) {
    if (item.kind === "instances" && !isDeviceResidentInstances(item)) return item.batches;
  }
  throw new Error("rig: the graph produced no instances");
}

function geometryOf(graphOut: Awaited<ReturnType<typeof cook>>, name: string): Geometry {
  for (const item of graphOut.outputs[name] ?? []) if (item.kind === "geometry") return item.geo;
  throw new Error(`rig: the graph produced no "${name}"`);
}

const overlay = createOverlay({
  title: "Rig",
  info:
    "Trusses, branches, lamps and cables, added one at a time in eight passes. Each is tested against " +
    "everything already standing, a cable along the whole curve it hangs in, and nothing may enter the " +
    "camera's path: tick Fly to go down it. The bars that swing were given room for the whole of their swing, " +
    "and their cables the slack.",
});

/** `?cam=x,y,z,tx,ty,tz`: where to look from, and at what. */
const pose = query.get("cam")?.split(",").map(Number);
if (pose?.length === 6 && pose.every(Number.isFinite)) {
  camera.position.set(pose[0]!, pose[1]!, pose[2]!);
  controls.target.set(pose[3]!, pose[4]!, pose[5]!);
}

let graphPanel: GraphPanelHandle | undefined;
let graph: Graph | undefined;
let builtFor = "";

const recook = makeRecooker(async () => {
  const { seed, trusses, lampEvery, branches, cables, swings, clear } = state;
  const options: RigOptions = { seed, trusses, lampEvery, branches, cables, swings, clear };
  const key = JSON.stringify(options);
  if (graph === undefined || builtFor !== key) graph = buildRigGraph(options);
  builtFor = key;
  const times = new Map<string, number>();
  const out = await cook(graph, { onNodeDone: (n) => times.set(n.id, n.elapsedMs) });
  const batches = batchesOf(out);
  draw(batches, geometryOf(out, OUTPUTS.wires), geometryOf(out, OUTPUTS.rig), geometryOf(out, OUTPUTS.bodies));
  drawPath();
  const count = (id: string): number => batches.filter((b) => b.assetId === id).reduce((n, b) => n + b.count, 0);
  const lamps = count("head");
  const all = batches.reduce((n, b) => n + b.count, 0);
  statTruss((all - lamps - count("screen")).toLocaleString());
  statLamps(lamps.toLocaleString());
  statSwings(count("bar").toLocaleString());
  statCables((moving?.cableCount ?? 0).toLocaleString());
  let total = 0;
  for (const pass of PASSES) total += times.get(pass) ?? 0;
  statSolve(`${total.toFixed(1)} ms`);
  const graphs = [{ name: "Rig", graph }];
  if (graphPanel) graphPanel.set(graphs);
  else graphPanel = attachGraphPanel(graphs, { into: graphSlot, title: "Graph" });
  document.body.dataset.ready = "1";
});

overlay.addSeed(state.seed, (seed) => {
  state.seed = seed;
  recook();
});
overlay.addSlider("Trusses", { min: 50, max: 1200, step: 10, value: state.trusses }, (v) => {
  state.trusses = v;
  recook();
});
overlay.addSlider("Branches", { min: 0, max: 0.5, step: 0.01, value: state.branches }, (v) => {
  state.branches = v;
  recook();
});
overlay.addSlider("Swinging bars", { min: 0, max: 1, step: 0.05, value: state.swings }, (v) => {
  state.swings = v;
  recook();
});
overlay.addSlider("Lamp every", { min: 0.55, max: 3, step: 0.05, value: state.lampEvery }, (v) => {
  state.lampEvery = v;
  recook();
});
overlay.addSlider("Cables", { min: 0, max: 1, step: 0.01, value: state.cables }, (v) => {
  state.cables = v;
  recook();
});
overlay.addSlider("Path radius", { min: 0, max: 2.5, step: 0.1, value: state.clear }, (v) => {
  state.clear = v;
  recook();
});
overlay.addSlider("Swing", { min: 0, max: 1, step: 0.05, value: state.swing }, (v) => {
  // The rig is not cooked again: it already has the room.
  state.swing = v;
});
overlay.addCheckbox("Fly", state.fly, (on) => {
  state.fly = on;
  controls.enabled = !on;
  if (!on) {
    camera.position.set(17, 12, 21);
    camera.up.set(0, 1, 0);
  }
  drawPath();
});
overlay.addCheckbox("Show path", state.showPath, (on) => {
  state.showPath = on;
  drawPath();
});
overlay.addCheckbox("Beams", state.beams, (on) => {
  state.beams = on;
  for (const mesh of beams) mesh.visible = on;
});

const statFps = overlay.addStat("FPS");
const statTruss = overlay.addStat("Truss pieces");
const statLamps = overlay.addStat("Lamps");
const statSwings = overlay.addStat("Swinging bars");
const statCables = overlay.addStat("Cables");
const statSolve = overlay.addStat("Solve, eight passes");
const graphSlot = overlay.addSlot();
attachWordmark();

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ------------------------------------------------------------------ //
// The loop.
// ------------------------------------------------------------------ //

const tickFps = createFpsMeter(statFps);
const still = query.has("still");
/** Where along the path `?fly&u=` starts, 0 to 1. */
let u = Number(query.get("u") ?? 0) % 1;
let last = performance.now();
const ahead = new Vector3();
controls.enabled = !state.fly;

renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  if (!still) clock += dt;
  for (const m of lit) m.uniforms.uTime!.value = clock;
  moving?.pose(clock, state.swing);
  if (state.fly) {
    // 5 metres a second, whatever the path's length.
    if (!still) u = (u + (dt * 5) / flight.getLength()) % 1;
    flight.getPointAt(u, camera.position);
    flight.getPointAt((u + 0.045) % 1, ahead);
    camera.lookAt(ahead);
  } else controls.update();
  renderer.render(scene, camera);
  tickFps();
});

recook();
