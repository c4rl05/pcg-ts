/**
 * How a shader reads the records of `PooledInstances`, in GLSL ES 3.0. Put
 * before the vertex shader of every material the pools patch, so a
 * ShaderMaterial can call these without declaring anything. A stock material
 * calls none of them: three's own instancing code is switched on, and
 * `instanceMatrix`, which it reads, is set from `poolMatrix()`.
 */

const COMMON = /* glsl */ `
#define USE_INSTANCING
  mat4 instanceMatrix;
  in highp uvec4 poolA;
  in highp uvec4 poolB;
  in highp uvec4 poolC;
  in highp uvec4 poolD;
  uniform highp sampler2D poolBodies;
  // From where a piece rests, on its body, to where it is.
  mat4 poolBody() {
    ivec2 at = ivec2(int(poolA.w & 255u) * 4, int(poolA.w >> 8));
    return mat4(
      texelFetch(poolBodies, at, 0),
      texelFetch(poolBodies, at + ivec2(1, 0), 0),
      texelFetch(poolBodies, at + ivec2(2, 0), 0),
      texelFetch(poolBodies, at + ivec2(3, 0), 0));
  }
  bool poolLive() { return (poolD.w & 1u) != 0u; }
  float poolBirth() { return uintBitsToFloat(poolD.y); }`;

export const POOL_PIECE_GLSL = /* glsl */ `${COMMON}
  // 0 to 1, the same for a piece in every cook.
  float poolRandom() { return uintBitsToFloat(poolC.w); }
  float poolAlong() { return uintBitsToFloat(poolD.x); }
  // -1 for none.
  int poolGroup() { uint g = poolD.z & 65535u; return g == 65535u ? -1 : int(g); }
  int poolGroupIndex() { uint g = poolD.z >> 16; return g == 65535u ? -1 : int(g); }
  int poolSide() { return int((poolD.w >> 1) & 3u) - 1; }
  vec3 poolTurned(vec3 v) {
    vec4 q = uintBitsToFloat(poolB);
    return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
  }
  mat4 poolMatrix() {
    vec3 size = uintBitsToFloat(poolC.xyz);
    return poolBody() * mat4(
      vec4(poolTurned(vec3(size.x, 0.0, 0.0)), 0.0),
      vec4(poolTurned(vec3(0.0, size.y, 0.0)), 0.0),
      vec4(poolTurned(vec3(0.0, 0.0, size.z)), 0.0),
      vec4(uintBitsToFloat(poolA.xyz), 1.0));
  }
  vec3 poolPoint(vec3 p) {
    vec3 onBody = uintBitsToFloat(poolA.xyz) + poolTurned(p * uintBitsToFloat(poolC.xyz));
    return (poolBody() * vec4(onBody, 1.0)).xyz;
  }
  // A direction in the piece, such as a tangent.
  vec3 poolDirection(vec3 v) { return mat3(poolBody()) * poolTurned(v * uintBitsToFloat(poolC.xyz)); }
  vec3 poolNormal(vec3 n) {
    vec3 size = uintBitsToFloat(poolC.xyz);
    // By the other two and not over its own, so that a gap, which has no size, divides by nothing.
    n *= sign(size.x * size.y * size.z);
    return mat3(poolBody()) * poolTurned(n * size.yzx * size.zxy);
  }`;

export const POOL_LINK_GLSL = /* glsl */ `${COMMON}
  float poolRandom() { return uintBitsToFloat(poolD.x); }
  // sinh, exact near 0, where a cable is nearly straight.
  float poolSinh(float x) { return abs(x) < 0.25 ? x * (1.0 + x * x / 6.0 * (1.0 + x * x / 20.0)) : sinh(x); }
  // On the body, a fraction f of the way.
  vec3 poolAlongLink(float f) {
    vec3 a = uintBitsToFloat(poolA.xyz);
    vec4 s = uintBitsToFloat(poolC);
    vec3 p = mix(a, uintBitsToFloat(poolB.xyz), f);
    float g = s.y * (f - 1.0);
    if (s.y != 0.0) p.y = a.y + s.x * poolSinh(s.y * f) * (s.z * poolSinh(g) + s.w * cosh(g));
    return p;
  }
  // A link hangs in one upright plane, so the way out of that plane is the same all along it.
  vec3 poolRound(vec3 p) {
    vec3 t = poolAlongLink(p.x + 0.004) - poolAlongLink(p.x - 0.004);
    // A gap has no length, and nothing to stand its rings across.
    t = dot(t, t) > 0.0 ? normalize(t) : vec3(0.0, 1.0, 0.0);
    vec2 over = uintBitsToFloat(poolB.xz) - uintBitsToFloat(poolA.xz);
    vec3 side = dot(over, over) < 1e-8 ? vec3(1.0, 0.0, 0.0) : normalize(vec3(-over.y, 0.0, over.x));
    return side * p.y + cross(t, side) * p.z;
  }
  mat4 poolMatrix() { return poolBody(); }
  vec3 poolBent(vec3 p) { return poolAlongLink(p.x) + poolRound(p) * uintBitsToFloat(poolB.w); }
  vec3 poolPoint(vec3 p) { return (poolBody() * vec4(poolBent(p), 1.0)).xyz; }
  // The tube's own normal is not asked: across its length it points the way its position does.
  vec3 poolNormal(vec3 n) { return mat3(poolBody()) * poolRound(position); }`;
