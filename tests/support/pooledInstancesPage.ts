/**
 * BROWSER HALF of `tests/pooledInstancesRender.test.ts`: the same scene drawn
 * from `PooledInstances` and as one ordinary mesh per piece, whose matrix this
 * page works out itself. The two pictures are compared here, pixel by pixel,
 * after each step a pool goes through. Bundled by path, never imported.
 */
import {
  AmbientLight,
  type BufferGeometry,
  BoxGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DataTexture,
  DirectionalLight,
  Float32BufferAttribute,
  GLSL3,
  Group,
  type Material,
  Matrix4,
  Mesh,
  MeshNormalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  NoToneMapping,
  OrthographicCamera,
  Quaternion,
  Scene,
  ShaderMaterial,
  Vector3,
  WebGLRenderTarget,
  WebGLRenderer,
} from "three";
import type { Geometry } from "../../src/data/index.js";
import { RigMotion, linkCurve } from "../../src/rig/index.js";
import type { Vec3 } from "../../src/rig/index.js";
import { type Body, bodiesOf, rigOf } from "../../src/rig/motion.testsupport.js";
import { randomQuat, rng } from "../../src/rig/rig.testsupport.js";
import { type PooledCell, PooledInstances, pooledNodes } from "../../src/three/index.js";

const SIZE = 256;
const RADIAL = 6;
const RINGS = 24;

export interface StepResult {
  readonly name: string;
  /** Pixels that something was drawn on, in the picture made of ordinary meshes. */
  readonly covered: number;
  /** Pixels a channel of which is over 6 of 255 apart. */
  readonly different: number;
  readonly drawn: number;
  readonly live: number;
}
export interface PooledResult {
  readonly webgl: Record<string, StepResult[]>;
  readonly webgpu: Record<string, StepResult[]>;
  /** WebGPURenderer on its WebGL side. */
  readonly fallback: Record<string, StepResult[]>;
  readonly skipped?: string;
}

interface Cell {
  readonly rig: Geometry;
  readonly motion: RigMotion;
  readonly origin: Vec3;
  readonly birth: number;
  handle?: PooledCell;
}

const morphing = (g: BufferGeometry): BufferGeometry => {
  const P = g.getAttribute("position");
  g.morphAttributes.position = [new Float32BufferAttribute(Array.from({ length: P.count * 3 }, (_, i) => (i % 3 === 0 ? P.getX((i / 3) | 0) * 1.5 : 0)), 3)];
  g.morphTargetsRelative = true;
  return g;
};
const MORPHS: Record<string, BufferGeometry> = { box: morphing(new BoxGeometry(0.5, 0.3, 0.2)), cone: morphing(new ConeGeometry(0.2, 0.5, 7)) };
const ASSETS: Record<string, BufferGeometry> = { box: new BoxGeometry(0.5, 0.3, 0.2), cone: new ConeGeometry(0.2, 0.5, 7) };

/** Pieces and cables thrown about a place, on bodies that hang from one another. */
function cellAt(seed: number, at: Vec3, pieces: number, bodies: number, cables: number): Cell {
  const r = rng(seed);
  const near = (): Vec3 => [0, 1, 2].map((k) => at[k]! + (r() - 0.5) * 6) as unknown as Vec3;
  const list = Array.from({ length: bodies }, (_, i): Body => ({
    parent: i === 0 || r() < 0.5 ? 0 : 1 + Math.floor(r() * i),
    type: (["hinge", "slide", "ball"] as const)[i % 3]!,
    at: near(),
    rot: randomQuat(r),
    swing: 40,
    min: i % 3 === 1 ? -1 : -90,
    max: i % 3 === 1 ? 1 : 90,
  }));
  const places = Array.from({ length: pieces }, () => near());
  const links = Array.from({ length: cables }, () => {
    const a = Math.floor(r() * pieces);
    const b = (a + 1 + Math.floor(r() * (pieces - 1))) % pieces;
    return { a, b, rest: Math.hypot(...places[a]!.map((v, k) => v - places[b]![k]!)) * (1 + r() * 0.4) + 0.01, kind: r() < 0.3 ? "brace" : "cable" };
  });
  const rig = rigOf(places.map((p) => ({ at: p, rot: randomQuat(r), body: Math.floor(r() * (bodies + 1)) })), links);
  const pts = rig.attrs.point;
  const type = pts.add("pieceType", "string", 1, "");
  const id = pts.add("pieceId", "u32", 2, [0, 0]);
  const [group, groupIndex, side] = ["group", "groupIndex", "side"].map((n) => pts.add(n, "i32", 1, -1));
  const along = pts.add("along", "f32", 1, 0);
  for (let i = 0; i < pieces; i++) {
    type.setString(i, r() < 0.5 ? "box" : "cone");
    id.setTuple(i, [Math.floor(r() * 2 ** 32), Math.floor(r() * 2 ** 32)]);
    pts.require("scale").setTuple(i, [0.5 + r(), 0.5 + r(), 0.5 + r()]);
    group!.set(i, Math.floor(r() * 7) - 1);
    groupIndex!.set(i, Math.floor(r() * 65536) - 1);
    side!.set(i, Math.floor(r() * 3) - 1);
    along.set(i, r() * 8);
  }
  return { rig, motion: new RigMotion(bodiesOf(list), rig), origin: at, birth: r() };
}

function pose(c: Cell, t: number): void {
  for (let i = 1; i < c.motion.count; i++) {
    c.motion.set(i, c.motion.max[i]! * Math.sin(t + i));
    if (c.motion.type[i] === "ball") c.motion.setSwing(i, 30 * Math.sin(t * 2 + i), 30 * Math.cos(t + i));
  }
  c.motion.update();
}

function tube(): BufferGeometry {
  const g = new CylinderGeometry(1, 1, 1, RADIAL, RINGS, true);
  // From upright about 0 to along x from 0 to 1.
  g.rotateZ(-Math.PI / 2);
  g.translate(0.5, 0, 0);
  return g;
}

/** A tube round `linkCurve`'s own points, in the shader's frame. */
function cableTube(m: RigMotion, l: number, rest: number): BufferGeometry {
  const e = m.links.ends;
  const [a, b] = [new Vector3().fromArray(e, l * 6), new Vector3().fromArray(e, l * 6 + 3)];
  // Straight links are not hung.
  const straight = m.links.shape[l * 4 + 1] === 0;
  const at = (f: number): Vector3 => {
    if (straight || f < 0 || f > 1) return a.clone().lerp(b, f);
    const n = 2401;
    curve ??= linkCurve(a.toArray(), b.toArray(), rest, n);
    return new Vector3().fromArray(curve, Math.round(f * (n - 1)) * 3);
  };
  let curve: Float32Array | undefined;
  const g = tube();
  const P = g.getAttribute("position");
  const N = g.getAttribute("normal");
  const over = new Vector3(b.x - a.x, 0, b.z - a.z);
  const side = over.lengthSq() < 1e-8 ? new Vector3(1, 0, 0) : new Vector3(-over.z, 0, over.x).normalize();
  for (let i = 0; i < P.count; i++) {
    const f = P.getX(i);
    const h = 0.0025;
    const t = at(Math.min(1, f + h)).sub(at(Math.max(0, f - h))).normalize();
    const out = side.clone().multiplyScalar(P.getY(i)).add(t.cross(side).multiplyScalar(P.getZ(i)));
    N.setXYZ(i, out.x, out.y, out.z);
    const p = at(f).add(out.multiplyScalar(m.links.radius[l]!));
    P.setXYZ(i, p.x, p.y, p.z);
  }
  return g;
}

interface Look {
  readonly instances: Material;
  readonly links: Material;
  /** The ordinary material for one piece, or for a link. */
  plain(cell: Cell, piece: number | undefined, random: number): Material;
  readonly lit: boolean;
  readonly morphed?: boolean;
}

/** The scene as ordinary meshes, each with a matrix of its own. */
function plainScene(cells: readonly Cell[], origin: Vec3, look: Look): Group {
  const group = new Group();
  const back = new Vector3(...origin).negate();
  for (const c of cells) {
    const pts = c.rig.attrs.point;
    const [P, rot, scale] = ["P", "rot", "scale"].map((n) => pts.require(n).data);
    const [type, body] = [pts.require("pieceType"), pts.require("bodyIndex").data];
    for (let i = 0; i < c.rig.pointCount; i++) {
      const mesh = new Mesh((look.morphed ? MORPHS : ASSETS)[type.getString(i)]!, look.plain(c, i, 0));
      if (look.morphed) mesh.morphTargetInfluences = [0.8];
      mesh.matrixAutoUpdate = false;
      const rest = new Matrix4().compose(new Vector3().fromArray(P!, i * 3), new Quaternion().fromArray(rot!, i * 4), new Vector3().fromArray(scale!, i * 3));
      mesh.matrix.fromArray(c.motion.matrices, body[i]! * 16).multiply(rest).premultiply(new Matrix4().makeTranslation(back));
      group.add(mesh);
    }
    const lengths = c.rig.attrs.primitive.get("restLength")?.data;
    for (let l = 0; l < c.motion.links.count; l++) {
      const mesh = new Mesh(cableTube(c.motion, l, lengths![c.motion.links.primitive[l]!]!), look.plain(c, undefined, 0));
      mesh.position.copy(back);
      group.add(mesh);
    }
  }
  group.traverse((o) => {
    o.castShadow = o.receiveShadow = look.lit;
    o.frustumCulled = false;
  });
  return group;
}

/** What a pool goes through in a host, one step at a time. */
function* steps(pools: PooledInstances, cells: Cell[]): Generator<{ name: string; origin: Vec3 }> {
  let origin: Vec3 = [0, 0, 0];
  const add = (c: Cell): void => {
    c.handle = pools.add(c.rig, { motion: c.motion, origin: c.origin, birth: c.birth });
    cells.push(c);
  };
  add(cellAt(1, [-3, 0, 0], 30, 5, 6));
  add(cellAt(2, [3, 1, 0], 25, 0, 4));
  yield { name: "two cells at rest", origin };
  pose(cells[0]!, 1);
  pools.pose(cells[0]!.handle!);
  yield { name: "one moved", origin };
  pools.remove(cells.shift()!.handle!);
  yield { name: "one removed, below the other", origin };
  // Past the records, and past the 256 bodies, that there was room for.
  add(cellAt(3, [-2, -2, 1], 90, 300, 20));
  pose(cells[1]!, 2);
  pools.pose(cells[1]!.handle!);
  yield { name: "grown", origin };
  origin = [1.5, -1, 0.5];
  pools.setOrigin(...origin);
  yield { name: "the origin moved", origin };
  for (let i = 0; i < 4; i++) add(cellAt(10 + i, [i * 2 - 3, 2, 0], 12 + i * 5, i, 2));
  for (const k of [1, 1, 2]) pools.remove(cells.splice(k, 1)[0]!.handle!);
  yield { name: "gaps closed", origin };
  while (cells.length > 0) pools.remove(cells.pop()!.handle!);
  yield { name: "empty", origin };
  add(cellAt(20, [0, 0, 0], 40, 3, 5));
  pose(cells[0]!, 3);
  pools.pose(cells[0]!.handle!);
  yield { name: "filled again", origin };
}

function camera(): OrthographicCamera {
  const c = new OrthographicCamera(-8, 8, 8, -8, 0.1, 60);
  c.position.set(9, 7, 20);
  c.lookAt(0, 0, 0);
  c.updateMatrixWorld();
  return c;
}

function sceneFor(lit: boolean): Scene {
  const scene = new Scene();
  if (!lit) return scene;
  const light = new DirectionalLight(0xffffff, 3);
  light.position.set(-6, 14, 9);
  light.castShadow = true;
  Object.assign(light.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 1, far: 40 });
  light.shadow.mapSize.set(1024, 1024);
  light.shadow.normalBias = 0.05;
  const floor = new Mesh(new BoxGeometry(20, 0.1, 20), new MeshStandardMaterial({ color: 0x8899aa }));
  floor.position.y = -6;
  floor.receiveShadow = true;
  scene.add(light, new AmbientLight(0xffffff, 0.5), floor);
  return scene;
}

function compare(name: string, pooled: Uint8Array, plain: Uint8Array, pools: PooledInstances): StepResult {
  let covered = 0;
  let different = 0;
  for (let i = 0; i < plain.length; i += 4) {
    if (plain[i]! + plain[i + 1]! + plain[i + 2]! > 0) covered++;
    if ([0, 1, 2].some((k) => Math.abs(plain[i + k]! - pooled[i + k]!) > 6)) different++;
  }
  const { drawn, live } = pools.stats();
  return { name, covered, different, drawn, live };
}

async function run1(
  look: (pools: PooledInstances) => Promise<Look>,
  pixels: (scene: Scene, step: number) => Promise<Uint8Array>,
  sabotage: boolean,
): Promise<StepResult[]> {
  const pools = new PooledInstances({ capacity: 8 });
  const l = await look(pools);
  // Everything twice, one lot shown at even steps and the other at odd: what is hidden must not miss a change.
  for (let twin = 0; twin < 2; twin++) {
    for (const [id, geometry] of Object.entries(l.morphed ? MORPHS : ASSETS)) {
      const mesh = pools.mesh(id, geometry, l.instances);
      if (l.morphed) mesh.morphTargetInfluences = [0.8];
    }
    for (const kind of ["cable", "brace"] as const) pools.links(kind, tube(), l.links);
  }
  for (const mesh of pools.object.children) mesh.castShadow = mesh.receiveShadow = l.lit;
  const scene = sceneFor(l.lit);
  const cells: Cell[] = [];
  const out: StepResult[] = [];
  let step = 0;
  for (const { name, origin } of steps(pools, cells)) {
    pools.object.children.forEach((mesh, i) => {
      mesh.visible = i < 4 === (step % 2 === 0);
    });
    pools.update();
    scene.add(pools.object);
    const a = await pixels(scene, step);
    scene.remove(pools.object);
    // The comparison has to be able to fail: draw the plain one from joints a little further on.
    if (sabotage) for (const c of cells) pose(c, 1.5);
    const plain = plainScene(cells, origin, l);
    scene.add(plain);
    out.push(compare(name, a, await pixels(scene, step), pools));
    scene.remove(plain);
    step++;
  }
  pools.dispose();
  return out;
}

const NORMAL: Look = { instances: new MeshNormalMaterial(), links: new MeshNormalMaterial(), plain: () => NORMALS, lit: false };
const NORMALS = new MeshNormalMaterial();
/** Out along the normal by up to 0.15, in stripes. */
const stripes = new DataTexture(Uint8Array.from({ length: 8 * 4 }, (_, i) => (i % 4 === 3 || (i >> 2) % 2 === 0 ? 255 : 40)), 8, 1);
stripes.needsUpdate = true;
const BUMPED = new MeshNormalMaterial({ displacementMap: stripes, displacementScale: 0.15 });
const STANDARD = new MeshStandardMaterial({ color: 0xd08040, roughness: 0.6 });

/** What a record carries besides its place, as a colour. */
function dataColour(c: Cell, i: number | undefined): Color {
  if (i === undefined) return new Color(c.birth, 0.2, 0.9);
  const pts = c.rig.attrs.point;
  const at = (n: string): number => pts.require(n).data[i]!;
  const g = at("groupIndex");
  return new Color((at("group") + 1) / 7, ((g < 0 ? 0 : g) % 256) / 255, (at("side") + 1 + at("along") / 8) / 3);
}
const flat = new Map<string, Material>();

async function webgl(sabotage: boolean): Promise<Record<string, StepResult[]>> {
  const renderers = [0, 1].map(() => {
    const renderer = new WebGLRenderer({ antialias: false });
    renderer.setSize(SIZE, SIZE);
    renderer.setClearColor(0x000000, 0);
    renderer.shadowMap.enabled = true;
    renderer.toneMapping = NoToneMapping;
    return renderer;
  });
  const target = new WebGLRenderTarget(SIZE, SIZE, { colorSpace: NoColorSpace });
  let taking = false;
  const view = camera();
  const pixels = async (scene: Scene, step: number): Promise<Uint8Array> => {
    const renderer = renderers[taking ? (step >> 1) % 2 : 0]!;
    renderer.setRenderTarget(target);
    renderer.render(scene, view);
    const px = new Uint8Array(SIZE * SIZE * 4);
    renderer.readRenderTargetPixels(target, 0, 0, SIZE, SIZE, px);
    const err = renderer.getContext().getError();
    if (err !== 0) throw new Error(`WebGL error ${err}, drawing ${scene.children.map((o) => `${o.type} of ${o.children.length}`).join(", ")}`);
    return px;
  };
  const shader = (colour: string): ShaderMaterial =>
    new ShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: `out vec3 vColour; void main() { vColour = ${colour}; gl_Position = projectionMatrix * modelViewMatrix * vec4(poolPoint(position), 1.0); }`,
      fragmentShader: "in vec3 vColour; layout(location = 0) out vec4 frag; void main() { frag = vec4(vColour, 1.0); }",
    });
  const { MeshBasicMaterial } = await import("three");
  const plainFlat = (c: Cell, i: number | undefined): Material => {
    const colour = dataColour(c, i);
    const key = colour.toArray().join();
    if (!flat.has(key)) flat.set(key, new MeshBasicMaterial({ color: colour }));
    return flat.get(key)!;
  };
  const looks: Record<string, () => Look> = {
    normals: () => ({ ...NORMAL, instances: new MeshNormalMaterial(), links: new MeshNormalMaterial() }),
    // Morphed and displaced, which three does before it places an instance.
    shaped: () => ({ instances: BUMPED.clone(), links: new MeshNormalMaterial(), plain: (_, i) => (i === undefined ? NORMALS : BUMPED), lit: false, morphed: true }),
    shadows: () => ({ instances: STANDARD.clone(), links: STANDARD.clone(), plain: () => STANDARD, lit: true }),
    data: () => ({
      instances: shader("vec3(float(poolGroup() + 1) / 7.0, float(max(poolGroupIndex(), 0) % 256) / 255.0, (float(poolSide() + 1) + poolAlong() / 8.0) / 3.0)"),
      links: shader("vec3(poolBirth(), 0.2, 0.9)"),
      plain: plainFlat,
      lit: false,
    }),
  };
  const out: Record<string, StepResult[]> = {};
  // One look is enough to show that the comparison can fail.
  for (const [name, look] of Object.entries(looks)) if (!sabotage || name === "normals") out[name] = await run1(async () => look(), pixels, sabotage);
  taking = true;
  out["renderers taking turns"] = await run1(async () => looks.normals!(), pixels, sabotage);
  for (const renderer of renderers) renderer.dispose();
  return out;
}

async function webgpu(sabotage: boolean, forceWebGL: boolean): Promise<Record<string, StepResult[]> | string> {
  if (!forceWebGL && navigator.gpu === undefined) return "navigator.gpu is undefined";
  const three = await import("three/webgpu");
  const tsl = (await import("three/tsl")) as unknown as Record<string, (...a: unknown[]) => unknown>;
  const renderer = new three.WebGPURenderer({ antialias: false, forceWebGL });
  await renderer.init();
  if (!forceWebGL && (renderer.backend as unknown as { isWebGLBackend?: boolean }).isWebGLBackend === true) return "WebGPURenderer fell back to its WebGL backend";
  renderer.setSize(SIZE, SIZE, false);
  renderer.setClearColor(0x000000, 0);
  renderer.shadowMap.enabled = true;
  renderer.toneMapping = NoToneMapping;
  const target = new three.RenderTarget(SIZE, SIZE, { colorSpace: NoColorSpace });
  const view = camera();
  const pixels = async (scene: Scene): Promise<Uint8Array> => {
    // Shadow maps are drawn once a frame here, and a second scene in the same one would be given the first's.
    await new Promise(requestAnimationFrame);
    renderer.setRenderTarget(target);
    renderer.render(scene, view);
    return (await renderer.readRenderTargetPixelsAsync(target, 0, 0, SIZE, SIZE)) as unknown as Uint8Array;
  };
  const out: Record<string, StepResult[]> = {};
  const plainNormal = new three.MeshNormalNodeMaterial();
  const plainBumped = new three.MeshNormalNodeMaterial();
  Object.assign(plainBumped, { displacementMap: stripes, displacementScale: 0.15, displacementBias: 0 });
  const plainStandard = new three.MeshStandardNodeMaterial({ color: 0xd08040, roughness: 0.6 });
  type AnyNode = { [k: string]: (...a: unknown[]) => AnyNode };
  const looks: Record<string, (p: PooledInstances) => Promise<Look>> = {
    normals: async (p) => {
      const n = await pooledNodes(p);
      const [instances, links] = [new three.MeshNormalNodeMaterial(), new three.MeshNormalNodeMaterial()];
      instances.positionNode = n.position as never;
      links.positionNode = n.linkPosition as never;
      return { instances, links, plain: () => plainNormal, lit: false };
    },
    shaped: async (p) => {
      const n = await pooledNodes(p);
      const [instances, links] = [plainBumped.clone(), new three.MeshNormalNodeMaterial()];
      instances.positionNode = n.position as never;
      links.positionNode = n.linkPosition as never;
      return { instances, links, plain: (_, i) => (i === undefined ? plainNormal : plainBumped), lit: false, morphed: true };
    },
    shadows: async (p) => {
      const n = await pooledNodes(p);
      const [instances, links] = [plainStandard.clone(), plainStandard.clone()];
      instances.positionNode = n.position as never;
      links.positionNode = n.linkPosition as never;
      return { instances, links, plain: () => plainStandard, lit: true };
    },
    data: async (p) => {
      const n = await pooledNodes(p);
      const [instances, links] = [new three.MeshBasicNodeMaterial(), new three.MeshBasicNodeMaterial()];
      instances.positionNode = n.position as never;
      links.positionNode = n.linkPosition as never;
      const f = (v: unknown): AnyNode => tsl.float!(v) as AnyNode;
      const [group, index, side, along] = [n.group, n.groupIndex, n.side, n.along] as unknown as AnyNode[];
      instances.colorNode = tsl.vec3!(f(group!.add!(1)).div!(7), f(index!.max!(0).mod!(256)).div!(255), f(side!.add!(1)).add!(along!.div!(8)).div!(3)) as never;
      links.colorNode = tsl.vec3!(n.birth, 0.2, 0.9) as never;
      const plains = new Map<string, Material>();
      return {
        instances,
        links,
        plain: (c, i) => {
          const colour = dataColour(c, i);
          const key = colour.toArray().join();
          if (!plains.has(key)) plains.set(key, new three.MeshBasicNodeMaterial({ color: colour }));
          return plains.get(key)!;
        },
        lit: false,
      };
    },
  };
  for (const [name, look] of Object.entries(looks)) if (!sabotage || name === "normals") out[name] = await run1(look, pixels, sabotage);
  renderer.dispose();
  return out;
}

const harness = window as unknown as { __pcgChannels: { state: string; run(request: { sabotage: boolean }): Promise<PooledResult> } };
harness.__pcgChannels = {
  state: "ready",
  async run({ sabotage }) {
    const gl = await webgl(sabotage);
    const gpu = await webgpu(sabotage, false);
    const fallback = (await webgpu(sabotage, true)) as Record<string, StepResult[]>;
    return typeof gpu === "string" ? { webgl: gl, webgpu: {}, fallback, skipped: gpu } : { webgl: gl, webgpu: gpu, fallback };
  },
};
