/**
 * What `PooledInstances` writes, refuses and hands to three. That shaders read
 * it back as the same picture is `tests/pooledInstancesRender.test.ts`.
 */
import { BoxGeometry, Matrix4, MeshBasicMaterial, MeshStandardMaterial, Quaternion, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { Geometry } from "../data/index.js";
import { RigMotion } from "../rig/index.js";
import { bodiesOf, rigOf } from "../rig/motion.testsupport.js";
import { type Quat, randomQuat, rng } from "../rig/rig.testsupport.js";
import { type PooledCell, PooledInstances, type PooledInstancesOptions } from "./pooledInstances.js";

type Vec3 = readonly [number, number, number];
const box = new BoxGeometry();

/** Pieces called "a", or "b" for every third, with a rig's columns. */
function rigAt(places: readonly Vec3[], bodies: readonly number[] = [], links: Parameters<typeof rigOf>[1] = [], seed = 1): Geometry {
  const r = rng(seed);
  const geo = rigOf(places.map((at, i) => ({ at, rot: randomQuat(r) as Quat, body: bodies[i] ?? 0 })), links);
  const pts = geo.attrs.point;
  const type = pts.add("pieceType", "string", 1, "");
  const id = pts.add("pieceId", "u32", 2, [0, 0]);
  for (const name of ["group", "groupIndex", "side"]) pts.add(name, "i32", 1, -1);
  pts.add("along", "f32", 1, 0);
  places.forEach((_, i) => {
    type.setString(i, i % 3 === 2 ? "b" : "a");
    id.setTuple(i, [seed, i]);
  });
  return geo;
}

function poolsFor(options?: PooledInstancesOptions): PooledInstances {
  const pools = new PooledInstances(options);
  for (const id of ["a", "b"]) pools.mesh(id, box, new MeshBasicMaterial());
  pools.links("cable", box, new MeshBasicMaterial());
  return pools;
}

/** The records of a mesh, as the renderer is given them. */
function recordsOf(pools: PooledInstances, name: string): { words: Uint32Array; floats: Float32Array; count: number } {
  const mesh = pools.object.children.find((m) => m.name === name) as ReturnType<PooledInstances["mesh"]>;
  const words = (mesh.geometry.getAttribute("poolA") as unknown as { data: { array: Uint32Array } }).data.array;
  return { words, floats: new Float32Array(words.buffer), count: mesh.geometry.instanceCount };
}

/** Where a point of record `i` is drawn, worked out the way a shader does. */
function drawn(pools: PooledInstances, name: string, i: number, p: Vec3): Vector3 {
  const { words, floats } = recordsOf(pools, name);
  const o = i * 16;
  const at = new Vector3(...p)
    .multiply(new Vector3().fromArray(floats, o + 8))
    .applyQuaternion(new Quaternion().fromArray(floats, o + 4))
    .add(new Vector3().fromArray(floats, o));
  return at.applyMatrix4(new Matrix4().fromArray(pools.bodies.value.image.data as Float32Array, words[o + 3]! * 16));
}

const PLACES: readonly Vec3[] = [[1, 2, 3], [4, 5, 6], [7, 8, 9], [-1, 0, 2]];

describe("PooledInstances", () => {
  it("writes the documented record", () => {
    const geo = rigAt(PLACES);
    const pts = geo.attrs.point;
    pts.require("group").set(1, 65534);
    pts.require("groupIndex").set(1, 3);
    pts.require("side").set(1, 1);
    pts.require("along").set(1, 12.5);
    pts.require("scale").setTuple(1, [1, 2, 3]);
    const pools = poolsFor();
    const cell = pools.add(geo, { origin: [1, 1, 1], birth: 7.5 });
    pools.update();
    expect([cell.instances, cell.links]).toEqual([4, 0]);
    const { words, floats, count } = recordsOf(pools, "a");
    expect(count).toBe(3);
    expect([...floats.subarray(16, 19)]).toEqual([3, 4, 5]);
    expect([...floats.subarray(20, 24)]).toEqual([...pts.require("rot").data.subarray(4, 8)]);
    expect([...floats.subarray(24, 27)]).toEqual([1, 2, 3]);
    expect(floats[27]).toBeGreaterThanOrEqual(0);
    expect(floats[27]).toBeLessThan(1);
    expect([floats[28], floats[29]]).toEqual([12.5, 7.5]);
    expect(words[30]).toBe(((3 << 16) | 65534) >>> 0);
    expect(words[31]).toBe(1 | (2 << 1));
    // The first has no group and side -1.
    expect([words[14], words[15]]).toEqual([0xffffffff, 1]);
    expect(recordsOf(pools, "b").count).toBe(1);
  });

  it("gives a piece the same random number in any cell and any order", () => {
    const pools = poolsFor();
    pools.add(rigAt([[0, 0, 0]], [], [], 5));
    pools.add(rigAt(PLACES));
    pools.update();
    const other = poolsFor();
    other.add(rigAt(PLACES));
    other.update();
    const of = (p: PooledInstances, from: number): number[] => [0, 1, 2].map((i) => recordsOf(p, "a").floats[(from + i) * 16 + 11]!);
    expect(of(pools, 1)).toEqual(of(other, 0));
    expect(new Set(of(other, 0)).size).toBe(3);
  });

  it("draws any point cloud, with what it lacks left plain", () => {
    const geo = rigOf([{ at: [1, 2, 3], body: 0 }]);
    for (const name of ["bodyIndex", "body", "seed", "scale", "rot"]) geo.attrs.point.remove(name);
    geo.attrs.point.add("model", "string", 1, "").setString(0, "a");
    const pools = poolsFor();
    pools.add(geo, { assetAttr: "model" });
    pools.update();
    const { floats, words } = recordsOf(pools, "a");
    expect([...floats.subarray(0, 3), ...floats.subarray(4, 14)]).toEqual([1, 2, 3, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0]);
    expect([words[14], words[15]]).toEqual([0xffffffff, 1 | (1 << 1)]);
  });

  it("moves bodies and links with their motion, and rewrites no instance", () => {
    const places: Vec3[] = [[0, 0, 0], [2, 1, 0], [3, 3, 3], [2, 0, 1]];
    const geo = rigAt(places, [0, 1, 0, 1], [{ a: 0, b: 1, rest: 3 }]);
    const motion = new RigMotion(bodiesOf([{ at: [2, 2, 0] }]), geo);
    const pools = poolsFor({ origin: [0.5, 0, 0] });
    const cell = pools.add(geo, { motion, origin: [1, 0, 0] });
    pools.update();
    const before = recordsOf(pools, "a").words.slice();
    motion.set(1, 40);
    motion.update();
    pools.pose(cell);
    pools.update();
    expect(recordsOf(pools, "a").words).toEqual(before);
    // Records of "a": pieces 0, 1 and 3.
    [0, 1, 3].forEach((piece, i) => {
      const want = motion.at(piece === 0 ? 0 : 1, places[piece]!, [0, 0, 0]);
      expect(drawn(pools, "a", i, [0, 0, 0]).distanceTo(new Vector3(want[0]! - 0.5, want[1], want[2]))).toBeLessThan(1e-6);
    });
    const { floats, words } = recordsOf(pools, "cable");
    expect([...floats.subarray(4, 7)].map((v, k) => v + [1, 0, 0][k]!)).toEqual([...motion.links.ends.subarray(3, 6)].map((v) => expect.closeTo(v, 5)));
    expect([...floats.subarray(8, 12)]).toEqual([...motion.links.shape]);
    expect(floats[7]).toBe(motion.links.radius[0]);
    // Its ends are the motion's, so it hangs from the body that never moves.
    expect(words[3]).toBe(recordsOf(pools, "a").words[3]);
  });

  it("rewrites no link that hangs from what stands", () => {
    const places: Vec3[] = [[0, 0, 0], [2, 1, 0], [3, 3, 3], [2, 0, 1]];
    const geo = rigAt(places, [0, 1, 0, 0], [{ a: 0, b: 2, rest: 9 }, { a: 0, b: 1, rest: 3 }, { a: 2, b: 3, rest: 5 }]);
    const motion = new RigMotion(bodiesOf([{ at: [2, 2, 0] }]), geo);
    expect([...motion.links.still]).toEqual([1, 0, 1]);
    const pools = poolsFor();
    const cell = pools.add(geo, { motion });
    pools.update();
    const { floats } = recordsOf(pools, "cable");
    // The one that moves is first, then the others in their order.
    const hung = (r: number): number[] => [...floats.subarray(r * 16 + 4, r * 16 + 7), ...floats.subarray(r * 16 + 8, r * 16 + 12)];
    const asked = (l: number): number[] => [...motion.links.ends.subarray(l * 6 + 3, l * 6 + 6), ...motion.links.shape.subarray(l * 4, l * 4 + 4)];
    const before = [0, 1, 2].map(hung);
    expect(before).toEqual([1, 0, 2].map(asked));
    motion.set(1, 40);
    motion.update();
    pools.pose(cell);
    expect([0, 1, 2].map(hung)).toEqual([1, 0, 2].map(asked));
    expect(hung(0)).not.toEqual(before[0]);
  });

  it("keeps a world 100 km out still, given origins", () => {
    const far = 100_000;
    const pools = poolsFor();
    pools.add(rigAt([[far + 0.25, 0, 0]]), { origin: [far, 0, 0] });
    pools.setOrigin(far - 3.001, 0, 0);
    pools.update();
    expect(drawn(pools, "a", 0, [0, 0, 0]).x).toBeCloseTo(3.251, 6);
  });

  it("gives everything back", () => {
    const pools = poolsFor();
    const cells = Array.from({ length: 6 }, (_, i) => pools.add(rigAt(PLACES, [], [], i + 1)));
    pools.update();
    for (const c of cells) pools.remove(c);
    pools.update();
    expect(pools.stats()).toMatchObject({ live: 0, drawn: 0, bodies: 0, draws: 3 });
    expect(recordsOf(pools, "a").count).toBe(0);
  });

  it("refuses with the thing and the fix, and leaves nothing behind", () => {
    const pools = poolsFor();
    const refuses = (geo: Geometry, why: string, options = {}): void => {
      expect(() => pools.add(geo, options)).toThrow(why);
      expect(pools.stats()).toMatchObject({ live: 0, bodies: 0 });
    };
    const other = rigAt(PLACES);
    other.attrs.point.require("pieceType").setString(3, "wedge");
    refuses(other, 'point 3 has pieceType "wedge", which has no mesh; those that have: a, b. Call mesh("wedge", geometry, material)');
    const many = rigAt(PLACES);
    many.attrs.point.require("group").set(2, 65535);
    refuses(many, "point 2 has group 65535, and a record holds -1 to 65534");
    refuses(rigAt(PLACES), 'no string attribute "model"', { assetAttr: "model" });
    refuses(rigAt(PLACES), "birth NaN", { birth: Number.NaN });
    refuses(rigAt(PLACES), "within what an f32 holds", { birth: 1e39 });
    const bodiless = rigAt(PLACES);
    const moving = new RigMotion(bodiesOf([{}]), bodiless);
    bodiless.attrs.point.remove("bodyIndex");
    refuses(bodiless, 'the motion has 2 bodies, and the points have no "bodyIndex"', { motion: moving });
    expect(() => new PooledInstances({ missing: "ignore" as never })).toThrow('missing is "ignore"; it must be one of: error, skip');
    refuses(rigAt(PLACES), "three finite numbers", { origin: [0, Number.NaN, 0] });
    const braced = rigAt(PLACES, [], [{ a: 0, b: 1, rest: 9, kind: "brace" }]);
    refuses(braced, 'link 0 is of kind "brace", which has no mesh; those that have: cable. Call links("brace"', { motion: new RigMotion(bodiesOf([]), braced) });
    const jointed = rigAt(PLACES, [0, 1, 0, 0]);
    refuses(jointed, "point 1 has bodyIndex 1, and the motion has 1 bodies", { motion: new RigMotion(bodiesOf([])) });
    expect(poolsFor({ missing: "skip" }).add(other).instances).toBe(3);
  });

  it("refuses cells that are gone, materials of other pools, and use after dispose", () => {
    const pools = poolsFor();
    const cell = pools.add(rigAt(PLACES));
    pools.remove(cell);
    expect(() => pools.remove(cell)).toThrow("removed already");
    expect(() => pools.pose({} as PooledCell)).toThrow("came from other pools");
    const material = new MeshStandardMaterial({ name: "steel" });
    pools.mesh("a", box, material);
    expect(() => pools.links("cable", box, material)).toThrow('material "steel" already draws instances of these pools; give each its own clone');
    expect(() => poolsFor().mesh("a", box, material)).toThrow("of other pools");
    expect(() => poolsFor().mesh("a", box, material.clone())).not.toThrow();
    pools.dispose();
    pools.dispose();
    expect(() => pools.update()).toThrow("after dispose()");
  });

  it("runs a material's own patch first", () => {
    const pools = poolsFor();
    const material = new MeshBasicMaterial();
    material.onBeforeCompile = (s) => {
      s.vertexShader = s.vertexShader.replace("void main() {", "// mine\nvoid main() {");
    };
    const before = material.customProgramCacheKey();
    pools.mesh("a", box, material);
    const given = {};
    const shader = { uniforms: given as Record<string, unknown>, vertexShader: "void main() {\n#include <project_vertex>\n}", fragmentShader: "" };
    material.onBeforeCompile(shader as never, undefined as never);
    expect(shader.vertexShader).toContain("// mine");
    expect(shader.vertexShader).toContain("void main() {\n  instanceMatrix = poolMatrix();");
    expect(shader.uniforms.poolBodies).toBe(pools.bodies);
    expect(given).not.toHaveProperty("poolBodies");
    expect(material.customProgramCacheKey()).not.toBe(before);
  });

  it("asks for a material's own program key each time, and puts the material back at the end", () => {
    const pools = poolsFor();
    const material = new MeshBasicMaterial();
    let version = "one";
    const [compile, key] = [material.onBeforeCompile, () => version];
    material.customProgramCacheKey = key;
    pools.mesh("a", box, material);
    const first = material.customProgramCacheKey();
    version = "two";
    expect(material.customProgramCacheKey()).not.toBe(first);
    pools.dispose();
    expect(material.onBeforeCompile).toBe(compile);
    expect(material.customProgramCacheKey).toBe(key);
    expect(() => poolsFor().mesh("a", box, material)).not.toThrow();
  });

  it("patches none of a material list when one is refused", () => {
    const taken = new MeshBasicMaterial({ name: "taken" });
    poolsFor().mesh("a", box, taken);
    const free = new MeshBasicMaterial();
    const compile = free.onBeforeCompile;
    const pools = poolsFor();
    expect(() => pools.mesh("a", box, [free, taken])).toThrow("clone() leaves `onBeforeCompile` out");
    expect(free.onBeforeCompile).toBe(compile);
    expect(pools.stats().draws).toBe(3);
  });

  it("gives each mesh a buffer of its own over the shared records, and new ones when they grow", () => {
    const pools = new PooledInstances({ capacity: 1 });
    const [one, two] = [0, 1].map(() => pools.mesh("a", box, new MeshBasicMaterial()));
    pools.mesh("b", box, new MeshBasicMaterial());
    const bufferOf = (m: typeof one): { array: Uint32Array; updateRanges: unknown[] } => (m!.geometry.getAttribute("poolA") as unknown as { data: { array: Uint32Array; updateRanges: unknown[] } }).data;
    const before = one!.geometry;
    let freed = 0;
    before.addEventListener("dispose", () => freed++);
    pools.add(rigAt(PLACES));
    pools.update();
    expect(one!.geometry).not.toBe(before);
    expect(freed).toBe(1);
    expect(bufferOf(one)).not.toBe(bufferOf(two));
    expect(bufferOf(one).array).toBe(bufferOf(two).array);
    // Nothing has drawn them, so both still hold what changed since.
    const cell = pools.add(rigAt([[0, 0, 0]]));
    pools.update();
    pools.remove(cell);
    pools.update();
    for (const m of [one, two]) expect(bufferOf(m).updateRanges.length).toBeGreaterThan(0);
    expect(box.hasAttribute("poolA")).toBe(false);
  });
});
