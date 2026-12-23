/**
 * Every cell's instances of an asset in ONE draw, whatever the number of
 * cells: `InstancePool` with three.js round it.
 *
 * An instance is a 64-byte record that says where it rests on its BODY, and a
 * body is one matrix. Moving a joint, or the world's origin, rewrites matrices
 * and no instance. Records reach the shader as four `uvec4` attributes of one
 * vertex buffer, so both renderers can read them, and none of the eight that
 * WebGPU allows goes to a matrix or a channel; bodies are a float texture.
 *
 * Words of a record, for a shader or a host of its own:
 *
 * | Words | An instance                    | A link                           |
 * |-------|--------------------------------|----------------------------------|
 * | 0-2   | place on the body, f32         | where it begins, f32             |
 * | 3     | body slot, u32                 | body slot, u32                   |
 * | 4-7   | rotation, quaternion, f32      | where it ends, f32; then radius  |
 * | 8-10  | scale, f32                     | the first three of its shape     |
 * | 11    | random, 0 to 1, f32            | the last of its shape            |
 * | 12    | along, f32                     | random, 0 to 1, f32              |
 * | 13    | birth, f32                     | birth, f32                       |
 * | 14    | group, then groupIndex << 16   | 0xffffffff                       |
 * | 15    | flags                          | flags                            |
 *
 * 0xffff in a half of word 14 is none. Flags: bit 0 is set on a record in use,
 * bits 1-2 are `side` + 1, and the rest are 0.
 */
import {
  type BufferGeometry,
  DataTexture,
  FloatType,
  Group,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  type Material,
  Mesh,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  RGBAFormat,
} from "three";
import type { AttrType, Attribute, Geometry } from "../data/index.js";
import { hashCombine, hashFloat } from "../random/index.js";
import { InstancePool, POOL_RECORD_WORDS, type PoolRange } from "./instancePool.js";
import { POOL_LINK_GLSL, POOL_PIECE_GLSL } from "./pooledShaders.js";

type Vec3 = readonly [number, number, number];

const W = POOL_RECORD_WORDS;
/** The attributes a record is read through, four words each. */
export const POOL_ATTRIBUTES = ["poolA", "poolB", "poolC", "poolD"] as const;
/** Bodies in a row of the texture, four texels each. */
const BODIES_A_ROW = 256;
const LIVE = 1;
const NONE = 0xffff;
/** Salts the ids, so that this draw is no other's. */
const RANDOM = 0x706f6f6c;
/** Gaps are closed once they are over a quarter of what is live, this many records a pool a frame: 256 KB. */
const COMPACT_STEP = 4096;

function fail(message: string): never {
  throw new Error(`PooledInstances: ${message}`);
}

/** What moves a rig, as `RigMotion` from `pcg-ts/rig` has it: body 0 never moves, and the rest are as far from rest as `at` says. */
export interface PooledMotion {
  readonly count: number;
  /** 16 per body, column-major: from where it rests to where it is, in the world. */
  readonly matrices: Float32Array;
  at(body: number, point: ArrayLike<number>, out: number[]): number[];
  readonly links: {
    readonly count: number;
    readonly kind: readonly string[];
    readonly primitive: Int32Array;
    readonly ends: Float32Array;
    readonly shape: Float32Array;
    readonly radius: Float32Array;
    /** 1 for a link that never moves. */
    readonly still: Uint8Array;
  };
}

export interface PooledInstancesOptions {
  /** Records each asset's pool starts with room for; it doubles when it has to. Default 1024. */
  readonly capacity?: number;
  /** The point of the world drawn at 0,0,0; see `setOrigin`. */
  readonly origin?: Vec3;
  /** What to do with a piece or link that has no mesh. Default "error". */
  readonly missing?: "error" | "skip";
}

export interface PooledAddOptions {
  /** The point string attribute that names each instance's asset. Default "pieceType". */
  readonly assetAttr?: string;
  /** What moves the rig, and its links. Left out, everything stands at rest and no link is drawn. */
  readonly motion?: PooledMotion;
  /**
   * A point of the world near the instances, such as the cell's `min`, that
   * their records are measured from. An f32 holds 0.5 mm at 8 km: far out, this
   * and `setOrigin` keep the picture still. Default 0,0,0.
   */
  readonly origin?: Vec3;
  /** Any number the host wants its shaders to know the cell by, such as the time it arrived. Default 0. */
  readonly birth?: number;
}

/** One `add`, to `pose` and `remove` by. */
export interface PooledCell {
  /** Instances drawn; links are apart. */
  readonly instances: number;
  readonly links: number;
}

interface Part {
  readonly pool: InstancePool;
  readonly range: PoolRange;
}
interface LinkPart extends Part {
  /** Each record's link in the motion, those that move first. */
  readonly rows: readonly number[];
  readonly moving: number;
}
interface Cell extends PooledCell {
  readonly origin: Vec3;
  readonly motion: PooledMotion | undefined;
  readonly bodies: PoolRange;
  readonly parts: readonly Part[];
  readonly linkParts: readonly LinkPart[];
}

/**
 * One mesh over a channel's records. The array is shared, and the GPU buffer
 * over it is the mesh's own: three tracks what it has uploaded by attribute, so
 * two geometries over one buffer hide each other's uploads when one of the
 * meshes is not drawn for a while.
 */
interface Drawing {
  readonly mesh: Mesh<InstancedBufferGeometry, Material | Material[]>;
  /** The caller's geometry as it was given, to begin again from when the pool grows. */
  readonly shape: BufferGeometry;
  buffer: InstancedInterleavedBuffer;
  /** Ranges given to `buffer` that no renderer has taken yet. */
  pending: PoolRange[];
}

/** One asset, or one kind of link: its records, and everything drawn from them. */
interface Channel {
  readonly pool: InstancePool;
  readonly drawings: Drawing[];
}

interface PatchedCompile {
  (...args: Parameters<Material["onBeforeCompile"]>): void;
  pooledBy?: { readonly pools: PooledInstances; readonly link: boolean };
}
/** A material as it was before it was patched. */
interface Patched {
  readonly material: Material;
  readonly compile: PatchedCompile;
  readonly before: Material["onBeforeCompile"];
  readonly key: Material["customProgramCacheKey"];
}

const bufferOver = (pool: InstancePool): InstancedInterleavedBuffer => new InstancedInterleavedBuffer(pool.words, W, 1);

function bind(geometry: BufferGeometry, buffer: InstancedInterleavedBuffer): void {
  POOL_ATTRIBUTES.forEach((name, i) => geometry.setAttribute(name, new InterleavedBufferAttribute(buffer, 4, i * 4, false)));
}

function column(geo: Geometry, domain: "point" | "primitive", name: string, type: AttrType, size: number): Attribute["data"] | undefined {
  const a = geo.attrs[domain].get(name);
  if (a === undefined) return undefined;
  if (a.type !== type || a.tupleSize !== size) fail(`${domain} attribute "${name}" is ${a.type} x${a.tupleSize}, and must be ${type} x${size}`);
  return a.data;
}

export class PooledInstances {
  /** Everything drawn: one mesh per call of `mesh` and `links`. Leave its transform alone when shaders read the world from it. */
  readonly object = new Group();
  /** For a ShaderMaterial of the host's own, which gets it without asking when passed to `mesh` or `links`. Its value is replaced when bodies outgrow it. */
  readonly bodies: { value: DataTexture };
  private readonly capacity: number;
  private readonly skip: boolean;
  private readonly assets = new Map<string, Channel>();
  private readonly kinds = new Map<string, Channel>();
  private readonly cells = new Set<Cell>();
  private readonly slots = new InstancePool(BODIES_A_ROW);
  private origin: Vec3;
  /** The texture before this one, which a renderer still holds until it has drawn with the new one. */
  private retired: DataTexture | undefined;
  private readonly patched: Patched[] = [];
  /** Shadow materials: one of each kind a mesh, as three writes the mesh's own maps into them. */
  private readonly shadows: Material[] = [];
  /** The renderer that draws these. A second one sets `shared`. */
  private renderer: unknown;
  private shared = false;
  private disposed = false;

  constructor(options: PooledInstancesOptions = {}) {
    this.capacity = options.capacity ?? 1024;
    const { missing = "error" } = options;
    if (missing !== "error" && missing !== "skip") fail(`missing is "${String(missing)}"; it must be one of: error, skip`);
    this.skip = missing === "skip";
    this.origin = [...(options.origin ?? [0, 0, 0])] as unknown as Vec3;
    if (!this.origin.every(Number.isFinite)) fail(`origin must be three finite numbers, got ${this.origin.join(", ")}`);
    this.bodies = { value: this.bodyTexture() };
  }

  /**
   * Draw every instance of `asset` with this geometry and material, in one
   * call. Call it again for an asset that is drawn in several ways: the records
   * are shared. The geometry is copied. The material stays the caller's, but
   * a stock or shader material is patched to read records, and can draw nothing
   * else until `dispose`. Set an `onBeforeCompile` of your own before this. A node
   * material is left alone: give it `pooledNodes`.
   */
  mesh<M extends Material | Material[]>(asset: string, geometry: BufferGeometry, material: M): Mesh<InstancedBufferGeometry, M> {
    return this.draw(this.assets, asset, geometry, material, false);
  }

  /**
   * Draw every link of a kind, "cable" or "brace", along its curve. The
   * geometry is a tube of radius 1 lying from x = 0 to x = 1, with enough rings
   * to bend; its normals are worked out from its positions.
   */
  links<M extends Material | Material[]>(kind: "cable" | "brace", geometry: BufferGeometry, material: M): Mesh<InstancedBufferGeometry, M> {
    if (kind !== "cable" && kind !== "brace") fail(`links was given the kind "${String(kind)}"; it must be one of: cable, brace`);
    return this.draw(this.kinds, kind, geometry, material, true);
  }

  /**
   * Add a cell's instances: points with `P`, a string naming the asset, and
   * whatever a rig has besides. All of it is read here, so the geometry can go.
   * Nothing is drawn until `update`.
   */
  add(geo: Geometry, options: PooledAddOptions = {}): PooledCell {
    this.alive("add");
    const { motion, assetAttr = "pieceType", birth = 0 } = options;
    const origin = [...(options.origin ?? [0, 0, 0])] as unknown as Vec3;
    if (!origin.every(Number.isFinite)) fail(`add was given the origin ${origin.join(", ")}; it must be three finite numbers`);
    if (!Number.isFinite(Math.fround(birth))) fail(`add was given birth ${birth}; it must be a finite number, within what an f32 holds`);
    const n = geo.pointCount;
    const names = geo.attrs.point.get(assetAttr);
    if (n > 0 && (names === undefined || names.type !== "string" || names.tupleSize !== 1)) {
      fail(`the points have no string attribute "${assetAttr}" to name each one's asset; set \`assetAttr\` to the one that does`);
    }
    const P = column(geo, "point", "P", "f32", 3);
    if (n > 0 && P === undefined) fail(`the points have no position "P"`);
    const rot = column(geo, "point", "rot", "f32", 4);
    const scale = column(geo, "point", "scale", "f32", 3);
    const id = column(geo, "point", "pieceId", "u32", 2);
    const seed = column(geo, "point", "seed", "u32", 1);
    const along = column(geo, "point", "along", "f32", 1);
    const group = column(geo, "point", "group", "i32", 1);
    const groupIndex = column(geo, "point", "groupIndex", "i32", 1);
    const side = column(geo, "point", "side", "i32", 1);
    const body = motion === undefined ? undefined : column(geo, "point", "bodyIndex", "i32", 1);

    if (n > 0 && body === undefined && (motion?.count ?? 1) > 1) {
      fail(`the motion has ${motion!.count} bodies, and the points have no "bodyIndex" to say which each is on; add the \`rig\` output of the last rig node, or leave \`motion\` out`);
    }

    // Everything that can be refused is, before a record is taken.
    const channelOf: (Channel | undefined)[] = [];
    const counts = new Map<Channel, number>();
    for (let i = 0; i < n; i++) {
      const code = names!.data[i];
      if (!(code in channelOf)) channelOf[code] = this.channel(this.assets, names!.getString(i), `point ${i} has ${assetAttr}`, "mesh");
      const c = channelOf[code];
      if (c === undefined) continue;
      counts.set(c, (counts.get(c) ?? 0) + 1);
      if (body !== undefined && !(body[i] >= 0 && body[i] < motion!.count)) {
        fail(`point ${i} has bodyIndex ${body[i]}, and the motion has ${motion!.count} bodies; make the motion from the \`bodies\` and \`rig\` of the same rig node`);
      }
      for (const [name, g] of [["group", group], ["groupIndex", groupIndex]] as const) {
        if (g !== undefined && !(g[i] >= -1 && g[i] < NONE)) fail(`point ${i} has ${name} ${g[i]}, and a record holds -1 to ${NONE - 1}; split the rig, or number the pieces in smaller groups`);
      }
    }
    const linkRows = new Map<Channel, number[]>();
    const linkId = column(geo, "primitive", "linkId", "u32", 2);
    for (let l = 0; l < (motion?.links.count ?? 0); l++) {
      const c = this.channel(this.kinds, motion!.links.kind[l], `link ${l} is of kind`, "links");
      if (c === undefined) continue;
      const rows = linkRows.get(c);
      if (rows === undefined) linkRows.set(c, [l]);
      else rows.push(l);
    }

    const bodies = this.slots.alloc(motion?.count ?? 1);
    const next = new Map<Channel, { range: PoolRange; at: number }>();
    for (const [c, count] of counts) next.set(c, { range: c.pool.alloc(count), at: 0 });
    let instances = 0;
    for (let i = 0; i < n; i++) {
      const c = channelOf[names!.data[i]];
      if (c === undefined) continue;
      instances++;
      const { words, floats } = c.pool;
      const to = next.get(c)!;
      const o = (to.range.start + to.at++) * W;
      for (let k = 0; k < 3; k++) {
        floats[o + k] = P![i * 3 + k] - origin[k];
        floats[o + 8 + k] = scale === undefined ? 1 : scale[i * 3 + k];
      }
      words[o + 3] = bodies.start + (body === undefined ? 0 : body[i]);
      for (let k = 0; k < 4; k++) floats[o + 4 + k] = rot === undefined ? (k === 3 ? 1 : 0) : rot[i * 4 + k];
      floats[o + 11] = id !== undefined ? this.random(id[i * 2], id[i * 2 + 1]) : seed !== undefined ? this.random(seed[i], 0) : 0;
      floats[o + 12] = along === undefined ? 0 : along[i];
      floats[o + 13] = birth;
      words[o + 14] = ((group === undefined ? NONE : group[i] & NONE) | ((groupIndex === undefined ? NONE : groupIndex[i] & NONE) << 16)) >>> 0;
      words[o + 15] = LIVE | (((side === undefined ? 0 : Math.sign(side[i])) + 1) << 1);
    }
    const linkParts: LinkPart[] = [];
    let links = 0;
    for (const [c, rows] of linkRows) {
      const range = c.pool.alloc(rows.length);
      const { still } = motion!.links;
      rows.sort((a, b) => still[a] - still[b] || a - b);
      const { words, floats } = c.pool;
      rows.forEach((l, r) => {
        const o = (range.start + r) * W;
        const q = motion!.links.primitive[l];
        words[o + 3] = bodies.start;
        floats[o + 7] = motion!.links.radius[l];
        floats[o + 12] = linkId === undefined ? 0 : this.random(linkId[q * 2], linkId[q * 2 + 1]);
        floats[o + 13] = birth;
        words[o + 14] = 0xffffffff;
        words[o + 15] = LIVE | (1 << 1);
      });
      links += rows.length;
      linkParts.push({ pool: c.pool, range, rows, moving: rows.filter((l) => still[l] === 0).length });
    }
    const cell: Cell = { instances, links, origin, motion, bodies, parts: [...next].map(([c, { range }]) => ({ pool: c.pool, range })), linkParts };
    this.cells.add(cell);
    this.place(cell);
    for (const part of linkParts) this.hang(cell, part, part.rows.length);
    return cell;
  }

  /** Take over where a cell's motion has put its bodies and links. Call it after the motion's `update()`; no instance is rewritten. */
  pose(cell: PooledCell): void {
    const c = this.held("pose", cell);
    if (c.motion === undefined) return;
    this.place(c);
    for (const part of c.linkParts) this.hang(c, part, part.moving);
  }

  remove(cell: PooledCell): void {
    const c = this.held("remove", cell);
    this.cells.delete(c);
    this.slots.free(c.bodies);
    for (const { pool, range } of [...c.parts, ...c.linkParts]) pool.free(range);
  }

  /** Draw this point of the world at 0,0,0. One matrix a body is rewritten, and no record; move the camera by the same step. */
  setOrigin(x: number, y: number, z: number): void {
    this.alive("setOrigin");
    if (!Number.isFinite(x + y + z)) fail(`setOrigin was given ${x}, ${y}, ${z}; it takes three finite numbers`);
    this.origin = [x, y, z];
    for (const c of this.cells) this.place(c);
  }

  /** Hand the renderer what has changed. Call it once a frame, before rendering. When a second renderer draws these, everything is uploaded at every change. */
  update(): void {
    this.alive("update");
    this.retired?.dispose();
    this.retired = undefined;
    if (this.slots.words !== (this.bodies.value.userData as { words?: unknown }).words) {
      this.retired = this.bodies.value;
      this.bodies.value = this.bodyTexture();
      this.slots.takeDirty();
    } else if (this.slots.takeDirty().length > 0) this.bodies.value.needsUpdate = true;
    for (const c of this.channels()) this.upload(c);
  }

  /** Instances and links in use and drawn, the second higher by the gaps not closed yet, and the bytes held for them on the GPU. */
  stats(): { live: number; drawn: number; bodies: number; bytes: number; draws: number } {
    const out = { live: 0, drawn: 0, bodies: this.slots.live, bytes: this.slots.words.byteLength, draws: this.object.children.length };
    for (const { pool, drawings } of this.channels()) {
      out.live += pool.live;
      out.drawn += pool.highWater;
      out.bytes += pool.words.byteLength * Math.max(1, drawings.length);
    }
    return out;
  }

  /** Free the buffers. The materials passed in are the caller's: they are put back as they were, and can be used again. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const { drawings } of this.channels()) for (const { mesh } of drawings) mesh.geometry.dispose();
    for (const m of this.shadows) m.dispose();
    for (const { material, compile, before, key } of this.patched) {
      if (material.onBeforeCompile !== compile) continue;
      material.onBeforeCompile = before;
      material.customProgramCacheKey = key;
      material.needsUpdate = true;
    }
    this.retired?.dispose();
    this.bodies.value.dispose();
    this.object.removeFromParent();
    this.object.clear();
    this.cells.clear();
  }

  private draw<M extends Material | Material[]>(into: Map<string, Channel>, name: string, geometry: BufferGeometry, material: M, link: boolean): Mesh<InstancedBufferGeometry, M> {
    this.alive(link ? "links" : "mesh");
    for (const taken of POOL_ATTRIBUTES) if (geometry.hasAttribute(taken)) fail(`the geometry for "${name}" has an attribute "${taken}" of its own, which is what a record is read through; rename it`);
    const materials: Material[] = Array.isArray(material) ? material : [material];
    for (const m of materials) this.mayPatch(m, link);
    for (const m of materials) this.patch(m, link);
    let channel = into.get(name);
    if (channel === undefined) {
      channel = { pool: new InstancePool(this.capacity), drawings: [] };
      into.set(name, channel);
    }
    const buffer = bufferOver(channel.pool);
    const shape = geometry.clone();
    const mesh = new Mesh(this.geometryOver(shape, buffer, channel.pool), material);
    mesh.name = name;
    // The records are all over the world, and the geometry's own sphere is of one.
    mesh.frustumCulled = false;
    mesh.customDepthMaterial = this.patch(new MeshDepthMaterial(), link);
    mesh.customDistanceMaterial = this.patch(new MeshDistanceMaterial(), link);
    this.shadows.push(mesh.customDepthMaterial, mesh.customDistanceMaterial);
    mesh.onBeforeRender = (renderer) => {
      // A renderer takes the list of what changed and leaves none for the next.
      if (this.renderer === undefined) this.renderer = renderer;
      else if (this.renderer !== renderer) this.shared = true;
    };
    channel.drawings.push({ mesh, shape, buffer, pending: [] });
    this.object.add(mesh);
    return mesh;
  }

  private channels(): Channel[] {
    return [...this.assets.values(), ...this.kinds.values()];
  }

  /** A copy: disposing a geometry deletes its buffers from under every other that shares them, and this one is disposed when the pool grows. */
  private geometryOver(shape: BufferGeometry, buffer: InstancedInterleavedBuffer, pool: InstancePool): InstancedBufferGeometry {
    const g = new InstancedBufferGeometry();
    g.copy(shape as InstancedBufferGeometry);
    bind(g, buffer);
    g.instanceCount = pool.highWater;
    return g;
  }

  private mayPatch(material: Material, link: boolean): void {
    const by = (material.onBeforeCompile as PatchedCompile).pooledBy;
    if (by === undefined || (by.pools === this && by.link === link)) return;
    fail(
      `material "${material.name}" already draws ${by.link ? "links" : "instances"} of ${by.pools === this ? "these" : "other"} pools; ` +
        "give each its own clone. clone() leaves `onBeforeCompile` out, so set yours again on the clone",
    );
  }

  /**
   * Have a material read records. The shader is told it draws an InstancedMesh
   * whose `instanceMatrix` is worked out from the record, so everything three
   * does before and after placing an instance still happens in its order. The
   * material's own `onBeforeCompile` runs first.
   */
  private patch<M extends Material>(material: M, link: boolean): M {
    if ((material as { isNodeMaterial?: boolean }).isNodeMaterial === true) return material;
    const before = material.onBeforeCompile as PatchedCompile;
    if (before.pooledBy !== undefined) return material;
    const key = material.customProgramCacheKey;
    const compile: PatchedCompile = (shader, renderer) => {
      before.call(material, shader, renderer);
      // Not into the object given: that is a ShaderMaterial's own, which the host may share with a material of other pools.
      shader.uniforms = { ...shader.uniforms, poolBodies: this.bodies };
      let code = shader.vertexShader.replace(/void\s+main\s*\(\s*\)\s*\{/, (main) => `${main}\n  instanceMatrix = poolMatrix();`);
      if (link) {
        code = code
          .replace("#include <beginnormal_vertex>", "#include <beginnormal_vertex>\n  objectNormal = poolRound(position);")
          .replace("#include <begin_vertex>", "#include <begin_vertex>\n  transformed = poolBent(position);");
      }
      shader.vertexShader = `${link ? POOL_LINK_GLSL : POOL_PIECE_GLSL}\n${code}`;
    };
    compile.pooledBy = { pools: this, link };
    material.onBeforeCompile = compile;
    // Asked again each time, as the host's own may change with `needsUpdate`. By default it is the text of onBeforeCompile, which is now this one's.
    material.customProgramCacheKey = () => `${key.call(material)}|${before.toString()}|pooled ${link ? "links" : "instances"}`;
    this.patched.push({ material, compile, before, key });
    return material;
  }

  private channel(among: Map<string, Channel>, name: string, what: string, method: string): Channel | undefined {
    const c = among.get(name);
    if (c === undefined && !this.skip) {
      fail(`${what} "${name}", which has no mesh; those that have: ${[...among.keys()].join(", ") || "none"}. Call ${method}("${name}", geometry, material) before adding, or make the pools with missing: "skip"`);
    }
    return c;
  }

  private random(hi: number, lo: number): number {
    return hashFloat(hashCombine(hi, lo, RANDOM));
  }

  /** Write where each of a cell's bodies is. */
  private place(cell: Cell): void {
    const { floats } = this.slots;
    const { origin, motion, bodies } = cell;
    const moved = [0, 0, 0];
    for (let b = 0; b < bodies.count; b++) {
      const o = (bodies.start + b) * W;
      if (motion === undefined) {
        for (let k = 0; k < 3; k++) {
          floats[o + k * 5] = 1;
          moved[k] = origin[k];
        }
      } else {
        for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) floats[o + c * 4 + r] = motion.matrices[b * 16 + c * 4 + r];
        motion.at(b, origin, moved);
      }
      // In doubles until here: two far places that are near each other leave a small number.
      for (let k = 0; k < 3; k++) floats[o + 12 + k] = moved[k] - this.origin[k];
      floats[o + 15] = 1;
    }
    this.slots.touch(bodies);
  }

  /** Write where the first `count` links of a part hang. */
  private hang(cell: Cell, { pool, range, rows }: LinkPart, count: number): void {
    const { ends, shape } = cell.motion!.links;
    const { floats } = pool;
    for (let r = 0; r < count; r++) {
      const l = rows[r];
      const o = (range.start + r) * W;
      for (let k = 0; k < 3; k++) {
        floats[o + k] = ends[l * 6 + k] - cell.origin[k];
        floats[o + 4 + k] = ends[l * 6 + 3 + k] - cell.origin[k];
      }
      for (let k = 0; k < 4; k++) floats[o + 8 + k] = shape[l * 4 + k];
    }
    pool.touch(range, 0, count);
  }

  private bodyTexture(): DataTexture {
    const { floats, words, capacity } = this.slots;
    const t = new DataTexture(floats, BODIES_A_ROW * 4, capacity / BODIES_A_ROW, RGBAFormat, FloatType);
    t.userData.words = words;
    t.needsUpdate = true;
    return t;
  }

  private upload(c: Channel): void {
    const { pool } = c;
    if ((pool.highWater - pool.live) * 4 > pool.live) pool.compact(COMPACT_STEP);
    const dirty = pool.takeDirty();
    for (const d of c.drawings) {
      const { mesh, buffer } = d;
      if (buffer.array !== pool.words) {
        // A new geometry and not the same one again: three's WebGPU side frees what a geometry holds only the first time it is disposed.
        const old = mesh.geometry;
        d.buffer = bufferOver(pool);
        d.pending = [];
        mesh.geometry = this.geometryOver(d.shape, d.buffer, pool);
        old.dispose();
      } else if (dirty.length > 0) {
        // A renderer clears the list when it has taken it. What none has taken goes again.
        d.pending = buffer.updateRanges.length === 0 ? dirty : [...d.pending, ...dirty];
        if (d.pending.length > 256) d.pending = [{ start: 0, count: pool.highWater }];
        buffer.clearUpdateRanges();
        // With no list, each renderer uploads the whole array.
        if (!this.shared) for (const r of d.pending) buffer.addUpdateRange(r.start * W, r.count * W);
        buffer.needsUpdate = true;
      }
      mesh.geometry.instanceCount = pool.highWater;
    }
  }

  private held(method: string, cell: PooledCell): Cell {
    this.alive(method);
    if (!this.cells.has(cell as Cell)) fail(`${method} was given a cell that is not here; it was removed already, or came from other pools`);
    return cell as Cell;
  }

  private alive(method: string): void {
    if (this.disposed) fail(`${method} was called after dispose()`);
  }
}
