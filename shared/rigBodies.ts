/**
 * Drawing rigs that move, for the pages that do. `RigMotion` works out one
 * matrix a body each frame, a texture carries them, and a stock material is
 * patched to apply its instance's one. No instance is rewritten.
 */
import { DataTexture, FloatType, type IUniform, type Material, MeshDepthMaterial, RGBADepthPacking, RGBAFormat, ShaderChunk } from "three";

/** The rig column that says which body an instance is part of, as `spawnInstances` hands it on. */
export const BODY_CHANNEL = "bodyIndex";

/** `mat4 bodyMatrix()`: how far the instance's body is from where it rests, in the world. */
export const BODY_GLSL = /* glsl */ `
  in int ${BODY_CHANNEL};
  uniform highp sampler2D uBodies;
  mat4 bodyMatrix() {
    return mat4(
      texelFetch(uBodies, ivec2(0, ${BODY_CHANNEL}), 0),
      texelFetch(uBodies, ivec2(1, ${BODY_CHANNEL}), 0),
      texelFetch(uBodies, ivec2(2, ${BODY_CHANNEL}), 0),
      texelFetch(uBodies, ivec2(3, ${BODY_CHANNEL}), 0));
  }`;

/** Shared by every material that moves with a body; its value is the texture of the rig on show. */
export const bodies: IUniform<DataTexture | null> = { value: null };

/** A texture over the matrices of a `RigMotion`: four texels a row, a row a body. */
export const bodyTexture = (matrices: Float32Array, count: number): DataTexture => new DataTexture(matrices, 4, count, RGBAFormat, FloatType);

/** Where a stock material says `instanceMatrix`, have it say the body's matrix times that. */
export function riding<M extends Material>(material: M): M {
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

/** What draws the shadows of whatever rides. */
export const ridingDepth = riding(new MeshDepthMaterial({ depthPacking: RGBADepthPacking }));
