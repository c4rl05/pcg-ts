/**
 * What the host adds to the graph's output: rings, rock grain, sky, water.
 *
 * THE RINGS ARE THE ANSWER TO THE SEAM BETWEEN LEVELS. Three rings of land
 * are drawn — dress (2 m lattice), mid (4 m), far (8 m) — and their
 * surfaces do not agree: a coarser lattice puts the same cliff a metre or
 * two somewhere else. Drawing both would z-fight, and cutting one off where
 * the other's cells happen to end would leave a jagged staircase of cubes
 * and a crack. So every land fragment is tested against a SPHERE round the
 * camera instead of against its cell: a ring keeps the fragments between
 * its inner and outer radius, the next ring out keeps the ones beyond, and
 * both use the same per-pixel dither over the same width on the boundary, so
 * across that band each pixel is drawn by one of the two — a stippled
 * cross-fade from land to land. The width belongs to the BOUNDARY, not to the
 * ring: two rings that dither over different widths leave pixels neither
 * draws, and the sky or the sea shows through them as dots. The outer ring
 * also starts `LAP` early, because the overhangs put the two surfaces many
 * metres apart and one line of sight meets them at different distances. The radii are uniforms
 * the page drives from what has actually cooked, so a ring never opens
 * onto cells that are still pending.
 *
 * THE GRAIN IS DECORATION and says so: the graph paints colour per vertex
 * at the lattice's resolution, and a 2 m lattice cannot carry the texture
 * of rock. A value noise in the fragment shader, read at the world
 * position, breaks up the albedo and tilts the normal. It adds no form.
 */
import {
  BackSide,
  Color,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  ShaderMaterial,
  SphereGeometry,
  Vector3,
  type Material,
} from "three";

/** One ring's radii, as uniform objects every material of that ring shares. */
export interface Ring {
  readonly inner: { value: number };
  readonly outer: { value: number };
  /** Width of the dithered hand-over at each of the two radii. */
  readonly innerBand: { value: number };
  readonly outerBand: { value: number };
}

export const makeRing = (inner: number, outer: number, innerBand: number, outerBand: number): Ring => ({
  inner: { value: inner },
  outer: { value: outer },
  innerBand: { value: innerBand },
  outerBand: { value: outerBand },
});

/** How far inside the finer ring the coarser one's LAND already draws, in metres; its trees do not, or there would be two forests. */
const LAP = 18;

/** The camera position every ring measures from. */
export const ringCamera = { value: new Vector3() };

const NOISE = /* glsl */ `
float tHash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float tNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(tHash(i), tHash(i + vec3(1, 0, 0)), f.x), mix(tHash(i + vec3(0, 1, 0)), tHash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(tHash(i + vec3(0, 0, 1)), tHash(i + vec3(1, 0, 1)), f.x), mix(tHash(i + vec3(0, 1, 1)), tHash(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}
float tGrain(vec3 p) {
  // Beds: stretched along the horizontal, so the grain runs with the strata.
  return 0.5 * tNoise(p * vec3(0.35, 1.5, 0.35)) + 0.3 * tNoise(p * 1.3 + 9.1) + 0.2 * tNoise(p * vec3(2.6, 5.0, 2.6) + 3.7);
}
float tGrit(vec3 p) {
  return 0.55 * tNoise(p * 8.0 + 1.7) + 0.45 * tNoise(p * 21.0 + 5.3);
}
`;

/**
 * Give `material` the ring test, and optionally the rock grain.
 *
 * Patched per material instance, because three does not copy
 * `onBeforeCompile` through `clone()`; the cache key makes every patched
 * instance share one compiled program.
 */
export function patchRing(material: Material, ring: Ring, grain = false): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms["uRingCam"] = ringCamera;
    shader.uniforms["uRingInner"] = ring.inner;
    shader.uniforms["uRingOuter"] = ring.outer;
    shader.uniforms["uRingInnerBand"] = ring.innerBand;
    shader.uniforms["uRingOuterBand"] = ring.outerBand;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vRingPos;\nuniform vec3 uRingCam;")
      .replace(
        "#include <project_vertex>",
        `#include <project_vertex>
        vec4 ringWorld = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          ringWorld = instanceMatrix * ringWorld;
          // An instance whose root is within nine metres of the camera is
          // not drawn at all: a trunk through the lens is not scenery.
          vec3 ringRoot = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          if (distance(ringRoot.xz, uRingCam.xz) < 9.0 && abs(ringRoot.y - uRingCam.y) < 20.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        #endif
        vRingPos = (modelMatrix * ringWorld).xyz;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying vec3 vRingPos;
        uniform vec3 uRingCam;
        uniform float uRingInner;
        uniform float uRingOuter;
        uniform float uRingInnerBand;
        uniform float uRingOuterBand;
        ${grain ? NOISE : ""}`,
      )
      .replace(
        "#include <clipping_planes_fragment>",
        `#include <clipping_planes_fragment>
        float ringDist = distance(vRingPos, uRingCam);
        float ringDither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        if (uRingInner > 0.0 && ringDist + (ringDither - 0.5) * uRingInnerBand < uRingInner - ${(grain ? LAP : 0).toFixed(1)}) discard;
        if (ringDist + (ringDither - 0.5) * uRingOuterBand >= uRingOuter) discard;`,
      );
    if (grain) {
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <color_fragment>",
          `#include <color_fragment>
          float grainFade = (1.0 - smoothstep(45.0, 260.0, ringDist)) * (1.0 - smoothstep(0.06, 0.3, length(fwidth(vRingPos))));
          float grainHere = tGrain(vRingPos);
          // Up close the beds are wider than the view and read as a smear,
          // so a finer grit comes in while its own grains are wider than a
          // pixel.
          float gritFade = 1.0 - smoothstep(0.01, 0.06, length(fwidth(vRingPos)));
          float gritHere = tGrit(vRingPos);
          // The face's own normal, from the surface itself: beds are drawn
          // on walls and fade out on anything a person could stand on.
          vec3 faceN = normalize(cross(dFdx(vRingPos), dFdy(vRingPos)));
          float wall = 1.0 - smoothstep(0.45, 0.8, abs(faceN.y));
          float bedLine = sin((vRingPos.y + 2.2 * tNoise(vRingPos * vec3(0.05, 0.3, 0.05))) * 5.2) * 0.7 + sin(vRingPos.y * 11.0 + 5.0 * grainHere) * 0.3;
          float bedMask = smoothstep(0.3, 0.75, bedLine) * wall * (1.0 - smoothstep(30.0, 170.0, ringDist)) * (1.0 - smoothstep(0.03, 0.12, abs(fwidth(vRingPos.y))));
          diffuseColor.rgb *= (1.0 + (grainHere - 0.5) * 0.7 * grainFade + (gritHere - 0.5) * 0.45 * gritFade) * (1.0 - 0.34 * bedMask);`,
        )
        .replace(
          "#include <normal_fragment_maps>",
          `#include <normal_fragment_maps>
          {
            float e = 0.07;
            vec3 grad = vec3(
              tGrain(vRingPos + vec3(e, 0.0, 0.0)) - grainHere,
              tGrain(vRingPos + vec3(0.0, e, 0.0)) - grainHere,
              tGrain(vRingPos + vec3(0.0, 0.0, e)) - grainHere) / e;
            if (gritFade > 0.0) {
              float g = 0.02;
              grad += 0.16 * gritFade * vec3(
                tGrit(vRingPos + vec3(g, 0.0, 0.0)) - gritHere,
                tGrit(vRingPos + vec3(0.0, g, 0.0)) - gritHere,
                tGrit(vRingPos + vec3(0.0, 0.0, g)) - gritHere) / g;
            }
            vec3 rough = normalize(normal - (mat3(viewMatrix) * grad) * 0.3 * grainFade);
            // A bump may not turn a face that looks away from the sun back
            // into it: the shadow map has nothing to say there, and the sun
            // would show through a cave wall as flecks.
            #if NUM_DIR_LIGHTS > 0
              vec3 toSun = directionalLights[0].direction;
              rough -= toSun * max(0.0, dot(rough, toSun) - 1.8 * max(0.0, dot(normal, toSun)));
            #endif
            normal = normalize(rough);
          }`,
        );
    }
  };
  material.customProgramCacheKey = () => (grain ? "terrain-ring-grain" : "terrain-ring");
}

/** The land material for one ring: vertex colour from the graph, grain from here. */
export function landMaterial(ring: Ring): MeshStandardMaterial {
  // SMOOTH, on the normal the graph wrote. The contour's triangles are
  // tetrahedra slices — slivers and fans — and shading each one flat draws
  // the lattice across every cliff as a sawtooth. `smoothNormals` in the
  // graph averages them across an 80 degree crease, so a ledge keeps its
  // lip and a face reads as one face.
  const m = new MeshStandardMaterial({ vertexColors: true, roughness: 0.94, metalness: 0 });
  patchRing(m, ring, true);
  return m;
}

export interface Sky {
  readonly dome: Mesh;
  readonly water: Mesh;
  /** The deep seabed: what shows through the water where the land drops out of the world. */
  readonly seabed: Mesh;
  /** Keep both centred on the viewer, so neither has an edge to reach. */
  follow(position: Vector3): void;
}

export function createSky(opts: {
  readonly sun: Vector3;
  readonly horizon: number;
  readonly zenith: number;
  readonly seaLevel: number;
}): Sky {
  const dome = new Mesh(
    new SphereGeometry(5000, 32, 16),
    new ShaderMaterial({
      side: BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uSun: { value: opts.sun.clone().normalize() },
        uHorizon: { value: new Color(opts.horizon) },
        uZenith: { value: new Color(opts.zenith) },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vDir;
        uniform vec3 uSun;
        uniform vec3 uHorizon;
        uniform vec3 uZenith;
        void main() {
          vec3 d = normalize(vDir);
          float up = pow(smoothstep(0.0, 0.8, d.y), 0.55);
          vec3 col = mix(uHorizon, uZenith, up);
          float s = max(dot(d, uSun), 0.0);
          col += vec3(1.0, 0.82, 0.6) * (pow(s, 900.0) * 6.0 + pow(s, 14.0) * 0.32 + pow(s, 3.0) * 0.1);
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    }),
  );
  dome.frustumCulled = false;
  dome.renderOrder = -10;

  const water = new Mesh(
    new PlaneGeometry(9000, 9000).rotateX(-Math.PI / 2),
    new MeshStandardMaterial({
      color: 0x14505c,
      roughness: 0.5,
      metalness: 0.0,
      transparent: true,
      opacity: 0.84,
    }),
  );
  water.position.y = opts.seaLevel;
  water.renderOrder = 5;

  // No level has a cube below y = 0, and the sea floor goes on down past it,
  // so the land ends there. One plane closes it for nothing to cook: forty-odd
  // metres under water it is a colour, not a shape.
  const seabed = new Mesh(
    new PlaneGeometry(9000, 9000).rotateX(-Math.PI / 2),
    new MeshStandardMaterial({ color: 0x1c2b26, roughness: 1, metalness: 0 }),
  );
  seabed.position.y = 0.5;

  return {
    dome,
    water,
    seabed,
    follow(position) {
      dome.position.copy(position);
      water.position.x = position.x;
      water.position.z = position.z;
      seabed.position.x = position.x;
      seabed.position.z = position.z;
    },
  };
}
