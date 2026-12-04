/**
 * The wrap: a flat map drawn as a sphere, in the vertex shader.
 *
 * Every graph in this demo works in a flat map (`fields.ts` says why).
 * This module is the one place that map becomes a globe: an azimuthal
 * equidistant projection about the flat origin, applied to every vertex
 * the page draws — terrain, ocean, a door — and to the camera, by the same
 * arithmetic. A point at flat distance r from the origin and height y
 * lands r along a great circle of a sphere of radius R whose top is the
 * origin, lifted y along that sphere's normal.
 *
 * It is applied at EVERY altitude rather than faded in above some height,
 * which is what makes the descent seamless: there is no altitude at which
 * the picture changes projection. Over the roofs the wrap across a town is
 * a metre or two of sag and the horizon is still, visibly, a curve.
 *
 * The form below is written for precision, not brevity. The naive
 * `(R + y) * n - R * up` subtracts two numbers of size R to get one of
 * size y, and at R = 30000 an f32 keeps about 3 mm of that — enough for a
 * door to shimmer against its wall. `y * cos - 2R * sin^2(th / 2)` is the
 * same value with the cancellation done on paper.
 *
 * WHERE ONE LEVEL HANDS OVER TO THE NEXT is also settled here, because it
 * is a property of how a level is drawn and not of what it holds. See
 * `Hole`.
 */
import { Vector3, type Material, type WebGLProgramParametersWithUniforms } from "three";
import { PLANET_RADIUS } from "./fields.js";

const R = PLANET_RADIUS;

/** Toward the sun, on the flat map: the scene's light, and the side the atlas lights its canopy from. */
export const SUN_DIRECTION = new Vector3(0.55, 0.62, 0.56).normalize();

/**
 * The disc a finer level has arrived in, in flat coordinates. A level reads
 * two of these. Its own is where the level BELOW it has arrived (`hole`):
 * the level stops drawing there. Its parent's is where IT has arrived
 * (`cover`): the level draws nowhere else, so a cell that sticks out past
 * the disc never shows its straight edge. The two meet across a ring `ring`
 * wide just inside `radius`: the finer level dissolves in across the ring
 * while the coarser one keeps drawing under it, and only inside the ring
 * does the coarser one stop.
 */
export interface Hole {
  readonly center: { value: { x: number; y: number } };
  readonly radius: { value: number };
  readonly ring: { value: number };
}

/** A disc that is closed: nothing has arrived anywhere. */
export function makeHole(): Hole {
  return { center: { value: { x: 0, y: 0 } }, radius: { value: 0 }, ring: { value: 0 } };
}

export interface BendOptions {
  /** Stop drawing inside this disc's ring: the finer level draws there. */
  readonly hole?: Hole;
  /** Draw only inside this disc, dissolving in across its ring: where this level has arrived. */
  readonly cover?: Hole;
  /**
   * How the ring is crossed. A surface (the default) fades per fragment,
   * through alpha, so its material must be transparent. An instance layer
   * (`whole`) is decided per INSTANCE in the vertex shader, from a hash of
   * the instance's own flat position: a tree is there or it is not, never
   * half of one. The two levels stand their forests on different points,
   * so across the ring one thins out as the other fills in.
   */
  readonly whole?: boolean;
  /** Sink the surface by this many world units, so a finer level laid over it wins the depth test. */
  readonly sink?: number;
  /**
   * Further sink, in world units, where the finer level has arrived. Under
   * the ring the coarse surface is still drawn, and a coarse triangle can
   * stand above the fine ground it approximates by more than `sink`; this
   * keeps it under. Needs `hole`.
   */
  readonly ringSink?: number;
  /** Shade with the sphere's own normal rather than the mesh's (the ocean). */
  readonly sphereNormal?: boolean;
  /**
   * A further edit of the shader text, applied after the wrap's own. `key`
   * names it in the program cache, so two materials that differ only in
   * their extension do not share a program.
   */
  readonly extend?: {
    readonly key: string;
    apply(shader: WebGLProgramParametersWithUniforms): void;
  };
}

/**
 * Day and night, shared by every wrapped material. The lights in the scene
 * shade the FLAT map, so by themselves they light the whole globe alike;
 * from high up, a fragment's light is scaled by how far its place on the
 * sphere is turned toward `sun`. `amount` is how much of that applies: 1
 * from orbit, 0 near the ground, where the lighting is the scene's alone
 * (the page sets it from the camera's altitude every frame).
 */
export const daylight = {
  sun: { value: new Vector3(0, 1, 0) },
  amount: { value: 0 },
};

/**
 * GLSL for the day factor at a flat position: 0 in full night, 1 in full
 * day, with a soft terminator between. The sphere's normal is rebuilt from
 * the flat coordinate by the wrap's own arithmetic, and `bendCarry` takes
 * any flat direction through the same rotation. Fragment-stage text; it
 * needs `uSunDir` declared before it.
 */
export const DAY_GLSL = /* glsl */ `
  vec3 bendNormal( vec2 flatXZ ) {
    float r = length( flatXZ );
    vec2 u = r > 1e-4 ? flatXZ / r : vec2( 1.0, 0.0 );
    float t = r / ${R.toFixed(1)};
    return vec3( u.x * sin( t ), cos( t ), u.y * sin( t ) );
  }
  float bendDay( vec2 flatXZ ) {
    return smoothstep( -0.12, 0.1, dot( bendNormal( flatXZ ), uSunDir ) );
  }
  vec3 bendCarry( vec2 flatXZ, vec3 d ) {
    float r = length( flatXZ );
    vec2 u = r > 1e-4 ? flatXZ / r : vec2( 1.0, 0.0 );
    float t = r / ${R.toFixed(1)};
    float s = sin( t );
    float c = cos( t );
    float radial = d.x * u.x + d.z * u.y;
    float around = -d.x * u.y + d.z * u.x;
    return vec3(
      radial * u.x * c + d.y * u.x * s - around * u.y,
      -radial * s + d.y * c,
      radial * u.y * c + d.y * u.y * s + around * u.x );
  }
`;

/**
 * GLSL for how far a finer level has arrived at distance `d` from a disc's
 * centre: 1 inside the ring, 0 at the radius and beyond, and 0 everywhere
 * while the disc is closed. `bendDice` is one draw in [0, 1) per flat
 * position, the same in every material. Either stage.
 */
export const ARRIVE_GLSL = /* glsl */ `
  float bendArrive( float d, float radius, float ring ) {
    if ( radius <= 0.0 ) return 0.0;
    return 1.0 - smoothstep( radius - max( ring, 0.001 ), radius, d );
  }
  float bendDice( vec2 p ) {
    vec3 q = fract( vec3( p.xyx ) * 0.1031 );
    q += dot( q, q.yzx + 33.33 );
    return fract( ( q.x + q.y ) * q.z );
  }
`;

/** What is left of a surface's light in full night: a little, and blue. */
const NIGHT_TINT = "vec3( 0.022, 0.034, 0.066 )";

const VERTEX = /* glsl */ `
  vec4 mvPosition = vec4( transformed, 1.0 );
  #ifdef USE_INSTANCING
    mvPosition = instanceMatrix * mvPosition;
  #endif
  vec4 flatW = modelMatrix * mvPosition;
  float bendSunk = uSink;
  #ifdef BEND_RING_SINK
    bendSunk += uRingSink * ( uHoleRadius <= 0.0 ? 0.0
      : 1.0 - smoothstep( uHoleRadius, uHoleRadius + max( uHoleRing, 0.001 ), distance( flatW.xz, uHoleCenter ) ) );
  #endif
  // Sunk, but never from above the sea to below it: a shore that went
  // under would hand its pixels to the water while the finer level is
  // still fading in over it.
  flatW.y = flatW.y > 0.0 ? max( flatW.y - bendSunk, min( flatW.y, 0.35 ) ) : flatW.y - bendSunk;
  vFlat = flatW.xz;
  float bendR = length( flatW.xz );
  vec2 bendU = bendR > 1e-4 ? flatW.xz / bendR : vec2( 1.0, 0.0 );
  float bendT = bendR / ${R.toFixed(1)};
  float bendS = sin( bendT );
  float bendC = cos( bendT );
  float bendH = sin( bendT * 0.5 );
  float bendOut = ( ${R.toFixed(1)} + flatW.y ) * bendS;
  vec3 bent = vec3(
    bendU.x * bendOut,
    flatW.y * bendC - ${(2 * R).toFixed(1)} * bendH * bendH,
    bendU.y * bendOut
  );
  mvPosition = viewMatrix * vec4( bent, 1.0 );
  gl_Position = projectionMatrix * mvPosition;
  #ifdef BEND_WHOLE
    {
      #ifdef USE_INSTANCING
        vec2 bendAnchor = ( modelMatrix * instanceMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xz;
      #else
        vec2 bendAnchor = flatW.xz;
      #endif
      float bendRoll = bendDice( bendAnchor );
      bool bendGone = false;
      #ifdef BEND_COVER
        bendGone = bendGone || bendRoll >= bendArrive( distance( bendAnchor, uCoverCenter ), uCoverRadius, uCoverRing );
      #endif
      #ifdef BEND_HOLE
        bendGone = bendGone || bendRoll < bendArrive( distance( bendAnchor, uHoleCenter ), uHoleRadius, uHoleRing );
      #endif
      // Outside the clip volume, every vertex of the instance: no fragment.
      if ( bendGone ) gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
    }
  #endif
  #ifdef BEND_SPHERE_NORMAL
    #ifndef FLAT_SHADED
      vNormal = normalize( ( viewMatrix * vec4( bendU.x * bendS, bendC, bendU.y * bendS, 0.0 ) ).xyz );
    #endif
  #endif
`;

/**
 * Make a material draw through the wrap. Mutates and returns it; call once
 * per material, before it first renders.
 */
export function bendMaterial<M extends Material>(material: M, opts: BendOptions = {}): M {
  const hole = opts.hole;
  const cover = opts.cover;
  const whole = opts.whole === true;
  const sink = { value: opts.sink ?? 0 };
  const ringSink = { value: opts.ringSink ?? 0 };
  const defines: Record<string, unknown> = { ...material.defines };
  if (opts.sphereNormal === true) defines["BEND_SPHERE_NORMAL"] = "";
  if (hole !== undefined) defines["BEND_HOLE"] = "";
  if (cover !== undefined) defines["BEND_COVER"] = "";
  if (whole) defines["BEND_WHOLE"] = "";
  if (hole !== undefined && opts.ringSink !== undefined) defines["BEND_RING_SINK"] = "";
  material.defines = defines;
  const discs =
    (hole !== undefined ? "uniform vec2 uHoleCenter;\nuniform float uHoleRadius;\nuniform float uHoleRing;\n" : "") +
    (cover !== undefined ? "uniform vec2 uCoverCenter;\nuniform float uCoverRadius;\nuniform float uCoverRing;\n" : "") +
    ARRIVE_GLSL;
  material.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms) => {
    shader.uniforms["uSink"] = sink;
    shader.uniforms["uRingSink"] = ringSink;
    shader.uniforms["uSunDir"] = daylight.sun;
    shader.uniforms["uNight"] = daylight.amount;
    if (hole !== undefined) {
      shader.uniforms["uHoleCenter"] = hole.center;
      shader.uniforms["uHoleRadius"] = hole.radius;
      shader.uniforms["uHoleRing"] = hole.ring;
    }
    if (cover !== undefined) {
      shader.uniforms["uCoverCenter"] = cover.center;
      shader.uniforms["uCoverRadius"] = cover.radius;
      shader.uniforms["uCoverRing"] = cover.ring;
    }
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform float uSink;\nuniform float uRingSink;\nvarying vec2 vFlat;\n" + discs,
      )
      .replace("#include <project_vertex>", VERTEX)
      // Shadows are looked up at the WRAPPED position, the one the shadow
      // pass (drawn through this same wrap) wrote depth for.
      .replace(
        "#include <worldpos_vertex>",
        "#if defined( USE_ENVMAP ) || defined( DISTANCE ) || defined ( USE_SHADOWMAP ) || defined ( USE_TRANSMISSION ) || NUM_SPOT_LIGHT_COORDS > 0\n" +
          "  vec4 worldPosition = vec4( bent, 1.0 );\n#endif",
      );
    // A surface crosses the ring per fragment; an instance layer already
    // settled it per instance, in the vertex shader.
    const surface = whole
      ? ""
      : (hole !== undefined
          ? "if ( uHoleRadius > 0.0 && distance( vFlat, uHoleCenter ) < uHoleRadius - uHoleRing ) discard;\n"
          : "") +
        (cover !== undefined
          ? "float bendCover = bendArrive( distance( vFlat, uCoverCenter ), uCoverRadius, uCoverRing );\n" +
            "if ( bendCover < 0.004 ) discard;\n"
          : "");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec2 vFlat;\nuniform vec3 uSunDir;\nuniform float uNight;\n" + DAY_GLSL + discs,
      )
      .replace("#include <clipping_planes_fragment>", "#include <clipping_planes_fragment>\n" + surface)
      .replace(
        "#include <color_fragment>",
        "#include <color_fragment>\n" + (!whole && cover !== undefined ? "diffuseColor.a *= bendCover;\n" : ""),
      )
      // Night, on the lit materials (a depth material has no such line).
      .replace(
        "#include <opaque_fragment>",
        `outgoingLight *= mix( vec3( 1.0 ), mix( ${NIGHT_TINT}, vec3( 1.0 ), bendDay( vFlat ) ), uNight );\n` +
          "#include <opaque_fragment>",
      );
    opts.extend?.apply(shader);
  };
  // One program per distinct shader text. The defines are part of three's
  // own key; this names the text edits they do not show.
  material.customProgramCacheKey = () =>
    `bend:${hole !== undefined ? "hole" : ""}:${cover !== undefined ? "cover" : ""}:${whole ? "whole" : "surface"}:${opts.extend?.key ?? ""}`;
  return material;
}

/** The wrapped position of a flat point: the shader's arithmetic, for the camera. */
export function bendPoint(x: number, y: number, z: number, out = new Vector3()): Vector3 {
  const r = Math.hypot(x, z);
  const ux = r > 1e-6 ? x / r : 1;
  const uz = r > 1e-6 ? z / r : 0;
  const t = r / R;
  const half = Math.sin(t / 2);
  const outward = (R + y) * Math.sin(t);
  return out.set(ux * outward, y * Math.cos(t) - 2 * R * half * half, uz * outward);
}

/** A flat direction carried through the wrap's rotation at flat position (x, z). */
export function bendDirection(
  x: number,
  z: number,
  dx: number,
  dy: number,
  dz: number,
  out = new Vector3(),
): Vector3 {
  const r = Math.hypot(x, z);
  const ux = r > 1e-6 ? x / r : 1;
  const uz = r > 1e-6 ? z / r : 0;
  const t = r / R;
  const s = Math.sin(t);
  const c = Math.cos(t);
  const radial = dx * ux + dz * uz;
  const around = -dx * uz + dz * ux;
  return out.set(
    radial * ux * c + dy * ux * s - around * uz,
    -radial * s + dy * c,
    radial * uz * c + dy * uz * s + around * ux,
  );
}
