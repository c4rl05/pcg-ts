/**
 * Drawing a rig that moves. The solver settled where every piece rests and how
 * far it can go; `RigMotion` turns joint values into one matrix a body and one
 * curve a cable, and the shaders here apply them. No instance is rewritten.
 */
import { type Geometry } from "pcg-ts";
import { RigMotion } from "pcg-ts/rig";
import {
  DataTexture,
  FloatType,
  type IUniform,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  type Material,
  Mesh,
  MeshDepthMaterial,
  type MeshStandardMaterial,
  RGBADepthPacking,
  RGBAFormat,
  ShaderChunk,
} from "three";
import { CHANNELS } from "./graph.js";
import { cableGeometry } from "./pieces.js";

/** `mat4 bodyMatrix()`: how far the instance's body is from where it rests, in the world. */
export const BODY_GLSL = /* glsl */ `
  in int ${CHANNELS.body};
  uniform highp sampler2D uBodies;
  mat4 bodyMatrix() {
    return mat4(
      texelFetch(uBodies, ivec2(0, ${CHANNELS.body}), 0),
      texelFetch(uBodies, ivec2(1, ${CHANNELS.body}), 0),
      texelFetch(uBodies, ivec2(2, ${CHANNELS.body}), 0),
      texelFetch(uBodies, ivec2(3, ${CHANNELS.body}), 0));
  }`;

/** Shared by every material that moves with a body; its value is the texture of the rig on show. */
export const bodies: IUniform<DataTexture | null> = { value: null };

/** Where a stock material says `instanceMatrix`, have it say the body's matrix times that. */
function ride<M extends Material>(material: M): M {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uBodies = bodies;
    shader.vertexShader =
      `${BODY_GLSL}\n` +
      shader.vertexShader
        .replace("void main() {", "void main() {\n  mat4 moved = bodyMatrix() * instanceMatrix;")
        .replace(/#include <(defaultnormal_vertex|project_vertex|worldpos_vertex)>/g, (_, name: keyof typeof ShaderChunk) =>
          ShaderChunk[name].replaceAll("instanceMatrix", "moved"),
        );
  };
  material.customProgramCacheKey = () => "rides-a-body";
  return material;
}

const CABLE_GLSL = /* glsl */ `
  in vec3 aFrom;
  in vec3 aTo;
  in vec4 aShape;
  in float aRadius;
  // sinh, exact near 0, where a cable is nearly straight.
  float sh(float x) { return abs(x) < 0.25 ? x * (1.0 + x * x / 6.0 * (1.0 + x * x / 20.0)) : sinh(x); }
  vec3 along(float f) {
    vec3 p = mix(aFrom, aTo, f);
    float g = aShape.y * (f - 1.0);
    if (aShape.y != 0.0) p.y = aFrom.y + aShape.x * sh(aShape.y * f) * (aShape.z * sh(g) + aShape.w * cosh(g));
    return p;
  }
  // A cable hangs in one upright plane, so the way out of that plane is the same all along it.
  vec3 cableNormal() {
    vec3 t = normalize(along(position.x + 0.004) - along(position.x - 0.004));
    vec2 flat2 = aTo.xz - aFrom.xz;
    vec3 side = dot(flat2, flat2) < 1e-8 ? vec3(1.0, 0.0, 0.0) : normalize(vec3(-flat2.y, 0.0, flat2.x));
    return side * position.y + cross(t, side) * position.z;
  }`;

function hang<M extends Material>(material: M): M {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      `${CABLE_GLSL}\n` +
      shader.vertexShader
        .replace("#include <beginnormal_vertex>", "vec3 objectNormal = cableNormal();")
        .replace("#include <begin_vertex>", "vec3 transformed = along(position.x) + cableNormal() * aRadius;");
  };
  material.customProgramCacheKey = () => "hangs";
  return material;
}

const depth = (): MeshDepthMaterial => new MeshDepthMaterial({ depthPacking: RGBADepthPacking });

/** Materials for instances that move, and what draws their shadows. */
export const riding = (material: MeshStandardMaterial): MeshStandardMaterial => ride(material);
export const ridingDepth = ride(depth());
export const hanging = (material: MeshStandardMaterial): MeshStandardMaterial => hang(material);
const hangingDepth = hang(depth());

/** The part of a rig that moves, on the page's side: its joints, and the buffers the shaders read. */
export class Moving {
  readonly motion: RigMotion;
  readonly cables: Mesh<InstancedBufferGeometry, MeshStandardMaterial>;
  readonly cableCount: number;
  private readonly texture: DataTexture;
  private readonly hung: InstancedBufferAttribute[];
  private readonly rows: readonly number[];
  private readonly ends: readonly [Float32Array, Float32Array];
  private readonly shape: Float32Array;

  constructor(rig: Geometry, bodyCloud: Geometry, cableMaterial: MeshStandardMaterial) {
    this.motion = new RigMotion(bodyCloud, rig);
    const { count, matrices, links } = this.motion;
    // Four texels a row, a row a body.
    this.texture = new DataTexture(matrices, 4, count, RGBAFormat, FloatType);
    // The wires are links too, and are drawn elsewhere: nothing they tie moves.
    this.rows = links.kind.flatMap((kind, l) => (kind === "cable" ? [l] : []));
    const n = this.rows.length;
    this.cableCount = n;
    this.ends = [new Float32Array(n * 3), new Float32Array(n * 3)];
    this.shape = new Float32Array(n * 4);
    const geometry = new InstancedBufferGeometry();
    const tube = cableGeometry();
    geometry.index = tube.index;
    geometry.setAttribute("position", tube.getAttribute("position"));
    geometry.instanceCount = n;
    this.hung = [new InstancedBufferAttribute(this.ends[0], 3), new InstancedBufferAttribute(this.ends[1], 3), new InstancedBufferAttribute(this.shape, 4)];
    ["aFrom", "aTo", "aShape"].forEach((name, i) => geometry.setAttribute(name, this.hung[i]!));
    geometry.setAttribute("aRadius", new InstancedBufferAttribute(Float32Array.from(this.rows, (l) => links.radius[l]!), 1));
    this.cables = new Mesh(geometry, cableMaterial);
    this.cables.customDepthMaterial = hangingDepth;
    this.cables.frustumCulled = false;
    this.cables.visible = n > 0;
    bodies.value = this.texture;
  }

  /** Every pole swings and every bar turns, each in its own time, `amount` (0 to 1) of the way to its limits. */
  pose(seconds: number, amount: number): void {
    const { motion } = this;
    for (let i = 1; i < motion.count; i++) {
      const rate = motion.tag[i] === "pin" ? 1.9 : 0.7;
      motion.set(i, motion.max[i]! * amount * Math.sin(seconds * rate + i * 2.4));
    }
    motion.update();
    this.texture.needsUpdate = true;
    const { ends, shape } = motion.links;
    this.rows.forEach((l, i) => {
      for (let k = 0; k < 3; k++) {
        this.ends[0][i * 3 + k] = ends[l * 6 + k]!;
        this.ends[1][i * 3 + k] = ends[l * 6 + 3 + k]!;
      }
      for (let k = 0; k < 4; k++) this.shape[i * 4 + k] = shape[l * 4 + k]!;
    });
    for (const a of this.hung) a.needsUpdate = true;
  }

  dispose(): void {
    this.texture.dispose();
    this.cables.geometry.dispose();
  }
}
