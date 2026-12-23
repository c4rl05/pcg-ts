/**
 * trusses: a world of stage truss with no end, solved a block at a time.
 *
 * WHAT NEEDS A HOST HERE IS THE STREAM. The graph makes one cube of 21.6 m and
 * knows nothing of the next. The page asks for the cubes round the camera, a
 * worker solves each alone, and the trusses go on from one into another
 * because `rigPorts` had both sides work out the same crossings. "Show blocks"
 * draws the cubes and a mark at each crossing: blue where that block carried
 * the truss through to another of its ports, red where the run ends inside.
 *
 * WHAT IT DRAWS does not grow with the blocks. All of them share one
 * `PooledInstances`: a block that lands writes its records into it, one that
 * leaves gives them back, and each piece is drawn once however many blocks
 * hold it. A bar swings by the matrices of its joints and no record is written.
 *
 * The page never joins, moves or trims a truss. The way the camera flies is a
 * formula both it and the graph have (`laneAt`), and the graph keeps it clear.
 */
import { type CellCoord, type CellOutputs, type CookBackend, type Geometry, type Graph, World } from "pcg-ts";
import { type PooledCell, PooledInstances } from "pcg-ts/three";
import { CookWorkerPool, type CookWorkerLike } from "pcg-ts/worker";
import "pcg-ts/rig";
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  BoxGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  Fog,
  GLSL3,
  Group,
  HemisphereLight,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  type Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  Quaternion,
  Scene,
  ShaderMaterial,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createFpsMeter } from "../../shared/fps.js";
import { type GraphPanelHandle, attachGraphPanel } from "../../shared/graph/panel.js";
import { createOverlay } from "../../shared/overlay.js";
import { attachWordmark } from "../../shared/wordmark.js";
import { beamGeometry, lensGeometry } from "../rig/pieces.js";
import { connections } from "./connect.js";
import { OUTPUTS, type TrussOptions, blockLevel, buildBlockGraph, laneAt } from "./graph.js";
import { BLOCK } from "./kit.js";
import { drawings, portGeometry } from "./pieces.js";
import { SWING_RANGE, Swinging } from "./swinging.js";

const query = new URLSearchParams(location.search);
const number = (name: string, fallback: number): number => {
  const v = Number(query.get(name) ?? fallback);
  return Number.isFinite(v) ? v : fallback;
};

const state = {
  seed: number("seed", 7),
  ports: number("ports", 0.35),
  branches: number("branches", 0.5),
  lamps: number("lamps", 0.42),
  cables: number("cables", 0.04),
  swings: number("swings", 0.25),
  swing: !query.has("noswing"),
  scatter: query.has("scatter"),
  speed: number("speed", 7),
  fly: !query.has("orbit"),
  blocks: query.has("blocks"),
  beams: true,
  fog: !query.has("nofog"),
};

/** How far ahead of the camera the middle of the wanted blocks is, and how far from there a block's middle may be. */
const LEAD = 40;
const RADIUS = 60;
const RETAIN = 68;

// ------------------------------------------------------------------ //
// The scene.
// ------------------------------------------------------------------ //

const BACKGROUND = 0x07080b;
const renderer = new WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setClearColor(BACKGROUND, 1);
renderer.toneMapping = ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
// Reset by the loop: three would do it between the shadows and the picture, and count only the second.
renderer.info.autoReset = false;
document.body.appendChild(renderer.domElement);

const scene = new Scene();
const fog = new Fog(BACKGROUND, 18, 92);
scene.fog = state.fog ? fog : null;
const camera = new PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.05, 260);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

scene.add(new HemisphereLight(0xb9c6dd, 0x2a2e38, 1.3));
const key = new DirectionalLight(0xfff2e0, 3.4);
key.castShadow = true;
key.shadow.mapSize.set(4096, 4096);
key.shadow.bias = -0.0004;
key.shadow.normalBias = 0.02;
/** Shadows reach this far from a point ahead of the camera. */
const SHADOW = 26;
Object.assign(key.shadow.camera, { left: -SHADOW, right: SHADOW, top: SHADOW, bottom: -SHADOW, near: 1, far: 90 });
scene.add(key, key.target);
const KEY_FROM = new Vector3(-16, 30, -9).normalize().multiplyScalar(45);
const rim = new DirectionalLight(0x7fa4ff, 1.4);
rim.position.set(14, -9, 18);
scene.add(rim);

// ------------------------------------------------------------------ //
// Materials.
// ------------------------------------------------------------------ //

/**
 * Colour and chase, from where the lamp is in the WORLD. A block numbers its
 * rows from 0, so a pattern driven by `group` would start again at each border.
 */
const LAMP_GLSL = /* glsl */ `
  uniform float uTime;
  uniform float uNow;
  uniform vec2 uFog;
  vec3 lampAt() { return (modelMatrix * vec4(poolPoint(vec3(0.0)), 1.0)).xyz; }
  vec3 lampColour(vec3 p) {
    float k = sin(p.x * 0.071 + 1.0) + sin(p.y * 0.12) + sin(p.z * 0.053 + 2.0);
    return mix(vec3(1.0, 0.56, 0.2), vec3(0.22, 0.5, 1.0), smoothstep(-0.12, 0.12, k));
  }
  // A lamp comes up over its first second and a half.
  float lampLevel(vec3 p) { return smoothstep(0.0, 1.5, uNow - poolBirth()) * (0.25 + 0.75 * pow(0.5 + 0.5 * sin(uTime * 2.2 - dot(p, vec3(0.62, 0.62, 0.62))), 2.0)); }
  float clearAir(vec4 mv) { return 1.0 - smoothstep(uFog.x, uFog.y, -mv.z); }`;
/** `uNow` is seconds since the page opened, and runs on when `?still` stops the rest: births are given in it. */
const lampUniforms = { uTime: { value: 0 }, uNow: { value: 0 }, uFog: { value: [fog.near, fog.far] } };
const setFog = (on: boolean): void => {
  scene.fog = on ? fog : null;
  lampUniforms.uFog.value = on ? [fog.near, fog.far] : [1e6, 2e6];
};
setFog(state.fog);

/**
 * A material that draws from pools draws from no others, so each stream has a
 * set of its own. The uniforms' values are shared, and the list of them is
 * not: the pools add one to it.
 */
const lensMaterial = (): ShaderMaterial => new ShaderMaterial({
  glslVersion: GLSL3,
  uniforms: { ...lampUniforms },
  vertexShader: `${LAMP_GLSL}
    out vec3 vColour;
    void main() {
      vec3 p = lampAt();
      vec4 mv = modelViewMatrix * vec4(poolPoint(position), 1.0);
      vColour = mix(lampColour(p), vec3(1.0), 0.45) * (0.35 * smoothstep(0.0, 1.5, uNow - poolBirth()) + 1.4 * lampLevel(p)) * clearAir(mv);
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `in vec3 vColour; layout(location = 0) out vec4 frag; void main() { frag = vec4(min(vColour, 1.0), 1.0); }`,
});

const beamMaterial = (): ShaderMaterial => new ShaderMaterial({
  glslVersion: GLSL3,
  uniforms: { ...lampUniforms },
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
      vec3 p = vec3(0.565 + position.x * 4.6, position.yz * 0.62);
      vec3 from = lampAt();
      vec4 mv = modelViewMatrix * vec4(poolPoint(p), 1.0);
      vAlong = position.x;
      vColour = lampColour(from) * lampLevel(from) * clearAir(mv);
      vNormalView = mat3(modelViewMatrix) * poolNormal(vec3(-0.12, normalize(position.yz)));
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

const shapes = drawings();
const lensShape = lensGeometry();
const beamShape = beamGeometry();
/** A cable before it hangs: along X from 0 to 1, a circle of radius 1 round it. */
const cableShape = new CylinderGeometry(1, 1, 1, 5, 20, true).translate(0, 0.5, 0).rotateZ(-Math.PI / 2);

/** What one stream draws with: a mesh for each piece, two more for its lamps, and one for the cables. */
interface Drawn {
  readonly pools: PooledInstances;
  readonly beams: Mesh;
  dispose(): void;
}

function makeDrawn(): Drawn {
  const pools = new PooledInstances();
  const aluminium = new MeshStandardMaterial({ color: 0xc3c8cf, roughness: 0.42, metalness: 0.35 });
  const casing = new MeshStandardMaterial({ color: 0x62666e, roughness: 0.5, metalness: 0.25 });
  const cable = new MeshStandardMaterial({ color: 0x25282e, roughness: 0.6, metalness: 0.05 });
  for (const [id, geometry] of Object.entries(shapes)) {
    const mesh = pools.mesh(id, geometry, id === "head" ? casing : aluminium);
    mesh.castShadow = mesh.receiveShadow = true;
  }
  pools.links("cable", cableShape, cable).castShadow = true;
  const [lens, beam] = [lensMaterial(), beamMaterial()];
  pools.mesh("head", lensShape, lens);
  const beams = pools.mesh("head", beamShape, beam);
  beams.visible = state.beams;
  return {
    pools,
    beams,
    dispose: () => {
      pools.dispose();
      for (const m of [aluminium, casing, cable, lens, beam]) m.dispose();
    },
  };
}

const cubeEdges = new EdgesGeometry(new BoxGeometry(BLOCK, BLOCK, BLOCK));
const cubeMaterial = new LineBasicMaterial({ color: 0x8fa3bd, transparent: true, opacity: 0.55 });
const portMark = portGeometry();
const portMaterial = new MeshBasicMaterial({ side: DoubleSide });
const THROUGH = new Color(0x35b6ff);
const ENDS = new Color(0xff4b3a);

// ------------------------------------------------------------------ //
// One block on the page.
// ------------------------------------------------------------------ //

interface Block {
  /** Its records in the stream's pools. */
  readonly cell: PooledCell;
  readonly swinging: Swinging;
  readonly middle: Vector3;
  readonly marks: Group;
  /** What this block alone holds on the GPU: its marks. */
  readonly free: readonly { dispose(): void }[];
  readonly truss: number;
  readonly lamps: number;
  readonly cables: number;
  readonly ports: number;
  readonly through: number;
}

function geometryOf(outputs: CellOutputs, name: string): Geometry {
  for (const item of outputs[name] ?? []) if (item.kind === "geometry") return item.geo;
  throw new Error(`trusses: a block came back with no "${name}"`);
}

/** The cube of a block and a mark at each of its ports, a little inside, so that both blocks' marks show at a shared one. */
function marksOf(coord: CellCoord, rig: Geometry, joined: ReturnType<typeof connections>, free: { dispose(): void }[]): Group {
  const marks = new Group();
  const cube = new LineSegments(cubeEdges, cubeMaterial);
  cube.position.set((coord[0]! + 0.5) * BLOCK, (coord[1]! + 0.5) * BLOCK, (coord[2]! + 0.5) * BLOCK);
  marks.add(cube);
  if (joined.ports === 0) return marks;
  const mesh = new InstancedMesh(portMark, portMaterial, joined.ports);
  const P = rig.attrs.point.require("P").data;
  const rot = rig.attrs.point.require("rot").data;
  const at = new Vector3();
  const turn = new Quaternion();
  // The piece lies along its own X, out of the border; the mark faces along Z.
  const face = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
  const one = new Vector3(1, 1, 1);
  const m = new Matrix4();
  joined.at.forEach((port, i) => {
    turn.fromArray(rot, port.index * 4);
    at.set(0.05, 0, 0).applyQuaternion(turn).add(new Vector3().fromArray(P, port.index * 3));
    mesh.setMatrixAt(i, m.compose(at, turn.multiply(face), one));
    mesh.setColorAt(i, port.joined ? THROUGH : ENDS);
  });
  free.push(mesh);
  marks.add(mesh);
  return marks;
}

function makeBlock(coord: CellCoord, outputs: CellOutputs, pools: PooledInstances): Block {
  const rig = geometryOf(outputs, OUTPUTS.rig);
  const swinging = new Swinging(geometryOf(outputs, OUTPUTS.bodies), rig);
  const origin = [coord[0]! * BLOCK, coord[1]! * BLOCK, coord[2]! * BLOCK] as const;
  const cell = pools.add(rig, { motion: swinging.motion, origin, birth: performance.now() / 1000 });
  let lamps = 0;
  if (rig.pointCount > 0) {
    const type = rig.attrs.point.require("pieceType");
    for (let i = 0; i < rig.pointCount; i++) if (type.getString(i) === "head") lamps++;
  }
  const joined = connections(rig);
  const free: { dispose(): void }[] = [];
  return {
    cell,
    swinging,
    middle: new Vector3(...origin).addScalar(BLOCK / 2),
    marks: marksOf(coord, rig, joined, free),
    free,
    truss: rig.pointCount - lamps,
    lamps,
    cables: cell.links,
    ports: joined.ports,
    through: joined.joined,
  };
}

// ------------------------------------------------------------------ //
// The stream.
// ------------------------------------------------------------------ //

const WORKERS = Math.max(2, Math.min(10, (navigator.hardwareConcurrency || 4) - 2));
const pool = new CookWorkerPool({
  workers: WORKERS,
  // The cast is over one word: the DOM's `postMessage` takes a mutable list.
  createWorker: () => new Worker(new URL("./cookWorker.ts", import.meta.url), { type: "module" }) as CookWorkerLike,
});

/** From the middle of a block to its corner. */
const REACH = (BLOCK * Math.sqrt(3)) / 2;
const toBlock = new Vector3();

/** One world of blocks, for one set of options. */
class Stream {
  readonly group = new Group();
  readonly marks = new Group();
  readonly drawn = makeDrawn();
  readonly graph: Graph;
  readonly blocks = new Map<string, Block>();
  /** Milliseconds from asking a worker for a block to having it, the last few hundred. */
  readonly times: number[] = [];
  pending = Infinity;
  private readonly world: World;
  private readonly abort = new AbortController();
  private updating = false;
  private failed = 0;
  /** The last place asked for. */
  private readonly wanted = new Vector3();
  private readonly settledAt = new Vector3(Infinity, 0, 0);

  constructor(o: TrussOptions) {
    this.graph = buildBlockGraph(o);
    this.marks.visible = state.blocks;
    this.group.add(this.drawn.pools.object, this.marks);
    // Never more asked for at once than there are workers, so this is the solve and the way there and back, and no queue.
    const timed: CookBackend = {
      cookCell: async (req) => {
        const from = performance.now();
        const out = await pool.cookCell(req);
        this.times.push(performance.now() - from);
        if (this.times.length > 400) this.times.shift();
        return out;
      },
    };
    this.world = new World({
      seed: o.seed,
      // The page turns a block into records as it lands, and has no use for it after.
      levels: [{ ...blockLevel(this.graph, RADIUS, RETAIN), keepOutputs: false }],
      maxCellsPerLevel: 1024,
      pool: timed,
      onCellReady: (_level, coord, outputs) => {
        if (this.abort.signal.aborted) return;
        this.drop(coord.join());
        const block = makeBlock(coord, outputs, this.drawn.pools);
        this.blocks.set(coord.join(), block);
        this.marks.add(block.marks);
      },
      onCellEvicted: (_level, coord) => this.drop(coord.join()),
    });
  }

  private drop(name: string): void {
    const block = this.blocks.get(name);
    if (block === undefined) return;
    this.drawn.pools.remove(block.cell);
    this.marks.remove(block.marks);
    for (const f of block.free) f.dispose();
    this.blocks.delete(name);
  }

  /** Ask for the blocks round `at`, unless one asking is still out or nothing has changed. */
  pump(at: Vector3): void {
    this.wanted.copy(at);
    if (this.updating || this.abort.signal.aborted || performance.now() - this.failed < 2000) return;
    if (this.pending === 0 && this.settledAt.distanceTo(at) < BLOCK / 8) return;
    this.updating = true;
    const from = at.clone();
    this.world
      .update([at.x, at.y, at.z], { signal: this.abort.signal, maxCooksPerUpdate: WORKERS })
      .then((stats) => {
        this.pending = stats.pending;
        this.settledAt.copy(from);
      })
      .catch((err: unknown) => {
        // Aborting is how a stream is retired. Anything else is a failure, said and tried again.
        if (this.abort.signal.aborted) return;
        console.error("trusses: a block failed", err);
        this.failed = performance.now();
      })
      .finally(() => {
        this.updating = false;
        // The next lot at once, not a frame from now: a page drawn slowly should not also fill slowly.
        if (this.pending > 0) this.pump(this.wanted);
      });
  }

  /** Move the joints of the blocks near the camera and not behind it, and return how many moved. */
  pose(seconds: number, strength: number, eye: Vector3, facing: Vector3): number {
    let moving = 0;
    for (const { cell, swinging, middle } of this.blocks.values()) {
      if (swinging.joints === 0 || middle.distanceTo(eye) > SWING_RANGE + REACH || toBlock.subVectors(middle, eye).dot(facing) < -REACH) continue;
      const n = swinging.pose(seconds, strength, eye);
      if (n < 0) continue;
      moving += n;
      this.drawn.pools.pose(cell);
    }
    return moving;
  }

  dispose(): void {
    this.abort.abort();
    for (const name of [...this.blocks.keys()]) this.drop(name);
    scene.remove(this.group);
    this.drawn.dispose();
  }
}

/** On show, and being made to take its place: the old one stays up until the new one is whole. */
let live: Stream | undefined;
let next: Stream | undefined;
/** Off the scene, and let go once its successor has been drawn: until then its shaders are kept, and are the successor's too. */
let retired: Stream | undefined;

function rebuild(): void {
  next?.dispose();
  const { seed, ports, branches, lamps, cables, swings, scatter } = state;
  next = new Stream({ seed, ports, branches, lamps, cables, swings, scatter });
  delete document.body.dataset.ready;
}

let graphPanel: GraphPanelHandle | undefined;
function takeOver(): void {
  // The first of all is shown as it fills; there is nothing to leave up meanwhile.
  if (next === undefined || (live !== undefined && next.pending !== 0)) return;
  if (live !== undefined) scene.remove(live.group);
  retired = live;
  live = next;
  next = undefined;
  scene.add(live.group);
  const graphs = [{ name: "One block", graph: live.graph }];
  if (graphPanel) graphPanel.set(graphs);
  else graphPanel = attachGraphPanel(graphs, { into: graphSlot, title: "Graph" });
}

// ------------------------------------------------------------------ //
// The panel.
// ------------------------------------------------------------------ //

const overlay = createOverlay({
  title: "Endless trusses",
  info:
    "Every cube of 21.6 m is solved alone, on a worker, in any order. Where trusses cross from one to the next is " +
    "worked out by both, from the same numbers, so they meet. Tick Show blocks: a blue mark is a crossing the block " +
    "carried through to another, a red one a run that ends inside it. " +
    "The blocks share one set of buffers, so more of them are no more draws. The bars were given room for their whole swing.",
});
overlay.addSeed(state.seed, (seed) => {
  state.seed = seed;
  rebuild();
});
const slider = (label: string, name: "ports" | "branches" | "lamps" | "cables" | "swings", max: number, step: number): void => {
  overlay.addSlider(label, { min: 0, max, step, value: state[name] }, (v) => {
    state[name] = v;
    rebuild();
  });
};
slider("Ports", "ports", 0.8, 0.01);
slider("Branches", "branches", 1, 0.05);
slider("Lamps", "lamps", 1, 0.05);
slider("Cables", "cables", 0.2, 0.01);
slider("Swinging bars", "swings", 1, 0.05);
overlay.addSlider("Speed", { min: 0, max: 25, step: 0.5, value: state.speed }, (v) => {
  state.speed = v;
});
overlay.addCheckbox("Scatter the ports", state.scatter, (on) => {
  state.scatter = on;
  rebuild();
});
overlay.addCheckbox("Fly", state.fly, (on) => {
  state.fly = on;
  controls.enabled = !on;
  if (!on) aim();
});
overlay.addCheckbox("Show blocks", state.blocks, (on) => {
  state.blocks = on;
  for (const s of [live, next]) if (s !== undefined) s.marks.visible = on;
});
overlay.addCheckbox("Swing", state.swing, (on) => {
  state.swing = on;
});
overlay.addCheckbox("Beams", state.beams, (on) => {
  state.beams = on;
  for (const s of [live, next]) if (s !== undefined) s.drawn.beams.visible = on;
});
overlay.addCheckbox("Fog", state.fog, (on) => {
  state.fog = on;
  setFog(on);
});

const statFps = overlay.addStat("FPS");
const statDraws = overlay.addStat("Draws");
const statBlocks = overlay.addStat("Blocks");
const statTruss = overlay.addStat("Truss pieces");
const statLamps = overlay.addStat("Lamps");
const statCables = overlay.addStat("Cables");
const statSwinging = overlay.addStat("Swinging");
const statPorts = overlay.addStat("Ports joined through");
const statCook = overlay.addStat("Median block");
const graphSlot = overlay.addSlot();
attachWordmark();

function report(): void {
  if (live === undefined) return;
  statDraws(renderer.info.render.calls.toLocaleString());
  statSwinging(`${swingingNow.toLocaleString()} joints`);
  const sum = { truss: 0, lamps: 0, cables: 0, ports: 0, through: 0 };
  for (const b of live.blocks.values()) for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += b[k];
  statBlocks(live.blocks.size.toLocaleString());
  statTruss(sum.truss.toLocaleString());
  statLamps(sum.lamps.toLocaleString());
  statCables(sum.cables.toLocaleString());
  statPorts(sum.ports === 0 ? "none" : `${((sum.through / sum.ports) * 100).toFixed(0)}%`);
  const sorted = [...live.times].sort((a, b) => a - b);
  if (sorted.length > 0) statCook(`${sorted[sorted.length >> 1]!.toFixed(0)} ms`);
}

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ------------------------------------------------------------------ //
// The loop.
// ------------------------------------------------------------------ //

/** Metres flown, from `?at=`. */
let flown = number("at", 0);
let clock = number("t", 0);
const still = query.has("still");
const ahead = new Vector3();
const lead = new Vector3();
const facing = new Vector3();
/** How far ahead on its way the camera looks. */
const LOOK = 11;

function aim(): void {
  camera.position.set(...laneAt(flown));
  ahead.set(...laneAt(flown + LOOK));
  camera.lookAt(ahead);
  controls.target.copy(ahead);
}
aim();
controls.enabled = !state.fly;
/** `?cam=x,y,z,tx,ty,tz` with `?orbit`: where to look from and at what, measured from the camera's place on its way. */
const pose = query.get("cam")?.split(",").map(Number);
if (pose?.length === 6 && pose.every(Number.isFinite)) {
  const o = camera.position.clone();
  camera.position.set(o.x + pose[0]!, o.y + pose[1]!, o.z + pose[2]!);
  controls.target.set(o.x + pose[3]!, o.y + pose[4]!, o.z + pose[5]!);
}

const tickFps = createFpsMeter(statFps);
const TEXEL = (2 * SHADOW) / 4096;
const lightTurn = new Quaternion().setFromRotationMatrix(new Matrix4().lookAt(KEY_FROM, new Vector3(), new Vector3(0, 1, 0)));
const lightBack = lightTurn.clone().invert();
let last = performance.now();
let reported = 0;
/** How far the joints swing, 0 to 1: it eases to where the checkbox says. */
let strength = state.swing ? 1 : 0;
let swingingNow = 0;
/** Whether the first blocks have all landed. */
let settled = false;

renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  if (!still) clock += dt;
  lampUniforms.uTime.value = clock;
  lampUniforms.uNow.value = now / 1000;
  if (state.fly) {
    // It waits for the first blocks, and then for nothing.
    if (!still && settled) flown += dt * state.speed;
    aim();
    lead.set(...laneAt(flown + LEAD));
  } else {
    controls.update();
    camera.getWorldDirection(lead).multiplyScalar(LEAD).add(camera.position);
  }
  (next ?? live)?.pump(lead);
  takeOver();
  if (next === undefined && live?.pending === 0) {
    settled = true;
    document.body.dataset.ready = "1";
  }
  // The shadow map goes with the camera, a whole texel at a time, or every edge would crawl.
  camera.getWorldDirection(key.target.position).multiplyScalar(SHADOW * 0.7).add(camera.position).applyQuaternion(lightBack);
  key.target.position.x = Math.round(key.target.position.x / TEXEL) * TEXEL;
  key.target.position.y = Math.round(key.target.position.y / TEXEL) * TEXEL;
  key.target.position.applyQuaternion(lightTurn);
  key.position.copy(key.target.position).add(KEY_FROM);
  if (live !== undefined) {
    const to = state.swing ? 1 : 0;
    strength += (to - strength) * (1 - Math.exp(-dt * 2.5));
    if (Math.abs(to - strength) < 0.002) strength = to;
    swingingNow = live.pose(clock, strength, camera.position, camera.getWorldDirection(facing));
    live.drawn.pools.update();
  }
  renderer.info.reset();
  renderer.render(scene, camera);
  retired?.dispose();
  retired = undefined;
  tickFps();
  if (now - reported > 500) {
    reported = now;
    report();
  }
});

rebuild();
