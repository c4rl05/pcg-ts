/**
 * What orbit adds to the globe: a cloud field and the lights of its towns.
 *
 * Both belong to the host, like the sea and the air: neither is content a
 * graph settled, and both are gone long before the camera reaches anything
 * a graph did settle. The clouds are a noise evaluated on the sphere; the
 * lights are the planet level's town list, drawn where the sun is not.
 * Each fades out on the way down (the page drives `setFade`), so the
 * descent never passes through a sheet of cloud and a street never has a
 * glowing dot floating over it.
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  Points,
  ShaderMaterial,
} from "three";
import { Pcg32 } from "pcg-ts";
import { bendDirection, bendMaterial, bendPoint, daylight } from "./bend.js";
import { PLANET_RADIUS } from "./fields.js";

const R = PLANET_RADIUS;

/** Height of the cloud shell above the sea, in world units. */
export const CLOUD_HEIGHT = 750;
/** Radians a second the cloud field turns about the globe: a pixel or so a second from orbit. */
const CLOUD_DRIFT = 0.004;

const CLOUD_GLSL = /* glsl */ `
  uniform float uCloudFade;
  uniform float uCloudTurn;
  float cloudHash( vec3 p ) {
    p = fract( p * 0.3183099 + vec3( 0.71, 0.113, 0.419 ) );
    p *= 17.0;
    return fract( p.x * p.y * p.z * ( p.x + p.y + p.z ) );
  }
  float cloudNoise( vec3 x ) {
    vec3 i = floor( x );
    vec3 f = fract( x );
    f = f * f * ( 3.0 - 2.0 * f );
    return mix(
      mix( mix( cloudHash( i ), cloudHash( i + vec3( 1, 0, 0 ) ), f.x ),
           mix( cloudHash( i + vec3( 0, 1, 0 ) ), cloudHash( i + vec3( 1, 1, 0 ) ), f.x ), f.y ),
      mix( mix( cloudHash( i + vec3( 0, 0, 1 ) ), cloudHash( i + vec3( 1, 0, 1 ) ), f.x ),
           mix( cloudHash( i + vec3( 0, 1, 1 ) ), cloudHash( i + vec3( 1, 1, 1 ) ), f.x ), f.y ),
      f.z );
  }
  float cloudFbm( vec3 p ) {
    float sum = 0.0;
    float amp = 0.5;
    for ( int i = 0; i < 6; i++ ) {
      sum += amp * cloudNoise( p );
      p = p * 2.03 + vec3( 17.3, 5.1, 9.7 );
      amp *= 0.5;
    }
    return sum / 0.984;
  }
`;

/**
 * Cover, in the fragment shader. The noise is sampled at the fragment's
 * place on the unit sphere rather than in the flat map, so the field has
 * no stretch toward the limb, and turned about a fixed axis for the drift.
 * `facing` is how squarely the camera sees the shell at this fragment: it
 * takes the shell away where it is seen edge-on, which is what would
 * otherwise draw a hard ring just outside the planet's limb, and it is
 * negative on the far side of the globe, which is the only thing hiding
 * that half (the material tests no depth).
 */
const CLOUD_ALPHA = /* glsl */ `
  {
    vec3 cn = bendNormal( vFlat );
    vec3 cw = cn * ${(R + CLOUD_HEIGHT).toFixed(1)} - vec3( 0.0, ${R.toFixed(1)}, 0.0 );
    float facing = dot( normalize( cameraPosition - cw ), cn );
    float cs = cos( uCloudTurn );
    float sn = sin( uCloudTurn );
    vec3 q = vec3( cn.x * cs - cn.y * sn, cn.x * sn + cn.y * cs, cn.z ) * 4.2 + vec3( 3.7, 1.9, 8.3 );
    // Bend the lookup by a coarser noise: bands and hooks instead of blobs.
    q += 0.55 * ( vec3( cloudNoise( q * 1.3 + 11.0 ), cloudNoise( q * 1.3 + 23.0 ), cloudNoise( q * 1.3 + 37.0 ) ) - 0.5 );
    float cover = smoothstep( 0.505, 0.69, cloudFbm( q ) );
    diffuseColor.a *= cover * 0.92 * smoothstep( 0.06, 0.4, facing ) * uCloudFade;
  }
`;

export interface Clouds {
  readonly mesh: Mesh;
  /** 0 hides the field, 1 shows it whole. */
  setFade(fade: number): void;
  /** Seconds of drift; leave it at 0 for a still frame. */
  setTime(seconds: number): void;
}

/**
 * The cloud field: `geometry` is any flat sheet wide enough to pass the
 * limb (the page hands it the sea's fan), lifted to the shell's height and
 * wrapped like everything else. It neither writes nor tests depth: the
 * shell is lower than the highest ranges, and a depth test would let every
 * ridge above it cut a comb into the cloud. Drawn after the globe and
 * hidden by its own facing term instead, it has nothing to fight with.
 */
export function createClouds(geometry: BufferGeometry): Clouds {
  const fade = { value: 1 };
  const turn = { value: 0 };
  const material = bendMaterial(
    new MeshBasicMaterial({ color: 0xffffff, transparent: true, depthWrite: false, depthTest: false, fog: false, side: DoubleSide }),
    {
      extend: {
        key: "clouds",
        apply(shader) {
          shader.uniforms["uCloudFade"] = fade;
          shader.uniforms["uCloudTurn"] = turn;
          shader.fragmentShader = shader.fragmentShader
            .replace("#include <clipping_planes_pars_fragment>", "#include <clipping_planes_pars_fragment>\n" + CLOUD_GLSL)
            .replace("#include <color_fragment>", "#include <color_fragment>\n" + CLOUD_ALPHA);
        },
      },
    },
  );
  const mesh = new Mesh(geometry, material);
  mesh.position.y = CLOUD_HEIGHT;
  mesh.frustumCulled = false;
  mesh.renderOrder = 6;
  return {
    mesh,
    setFade(value) {
      fade.value = value;
      mesh.visible = value > 0.002;
    },
    setTime(seconds) {
      turn.value = seconds * CLOUD_DRIFT;
    },
  };
}

/** Lights drawn per town, by its radius: a hamlet gets a couple of dozen, a city a few more. */
function lightsFor(radius: number): number {
  return Math.min(72, Math.max(22, Math.round(radius * 0.12)));
}

export interface TownLights {
  readonly points: Points;
  /** Replace the lights with those of this town list (flat coordinates). */
  set(towns: readonly { readonly x: number; readonly z: number; readonly y: number; readonly r: number }[], seed: number): void;
  /** 0 hides the lights, 1 shows them whole. */
  setFade(fade: number): void;
  /** Device pixels a world unit covers at distance 1: what turns a light's size into a point size. */
  setPixelScale(pixelsPerUnit: number): void;
}

/**
 * The towns after dark. Each town is a small cluster of points scattered
 * inside its radius, denser toward the middle, wrapped on the CPU by the
 * camera's own arithmetic. A light is lit by how far its place on the
 * sphere is turned AWAY from the sun, and hidden once that place has gone
 * round the limb; the points test no depth, because that turn is the whole
 * of what can hide one from this high.
 */
export function createTownLights(): TownLights {
  const material = new ShaderMaterial({
    uniforms: {
      uSunDir: daylight.sun,
      uFade: { value: 1 },
      uPixel: { value: 1 },
    },
    vertexShader: /* glsl */ `
      attribute vec3 aUp;
      attribute vec2 aLight;
      uniform vec3 uSunDir;
      uniform float uFade;
      uniform float uPixel;
      varying float vGlow;
      void main() {
        vec4 mv = modelViewMatrix * vec4( position, 1.0 );
        gl_Position = projectionMatrix * mv;
        float night = 1.0 - smoothstep( -0.16, 0.04, dot( aUp, uSunDir ) );
        float seen = smoothstep( 0.03, 0.22, dot( aUp, normalize( cameraPosition - position ) ) );
        float px = aLight.x * uPixel / max( 1.0, -mv.z );
        gl_PointSize = clamp( px, 2.8, 28.0 );
        vGlow = aLight.y * night * seen * uFade;
      }
    `,
    fragmentShader: /* glsl */ `
      varying float vGlow;
      void main() {
        float d = length( gl_PointCoord - 0.5 ) * 2.0;
        float a = 1.0 - smoothstep( 0.0, 1.0, d );
        gl_FragColor = vec4( vec3( 1.0, 0.74, 0.4 ) * a * a * vGlow, 1.0 );
      }
    `,
    blending: AdditiveBlending,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const points = new Points(new BufferGeometry(), material);
  points.frustumCulled = false;
  points.renderOrder = 5;
  points.visible = false;
  let fade = 1;
  let count = 0;
  const place = bendPoint(0, 0, 0);
  const up = bendDirection(0, 0, 0, 1, 0);
  return {
    points,
    set(towns, seed) {
      let total = 0;
      for (const t of towns) total += lightsFor(t.r);
      const position = new Float32Array(total * 3);
      const ups = new Float32Array(total * 3);
      const light = new Float32Array(total * 2);
      let k = 0;
      for (let i = 0; i < towns.length; i++) {
        const t = towns[i];
        // One stream per town, keyed by its place in the list.
        const rng = new Pcg32(seed, i + 1);
        const n = lightsFor(t.r);
        for (let j = 0; j < n; j++) {
          const angle = rng.nextF32() * Math.PI * 2;
          // Linear in the draw rather than its root: twice the density in
          // the middle half of the radius, thinning to the edge.
          const reach = t.r * rng.nextF32();
          const x = t.x + Math.cos(angle) * reach;
          const z = t.z + Math.sin(angle) * reach;
          bendPoint(x, t.y + 20, z, place);
          bendDirection(x, z, 0, 1, 0, up);
          position.set([place.x, place.y, place.z], k * 3);
          ups.set([up.x, up.y, up.z], k * 3);
          // (size in world units, brightness): a few bright, most dim.
          const bright = rng.nextF32();
          light[k * 2] = t.r * (0.16 + 0.2 * rng.nextF32());
          light[k * 2 + 1] = 0.35 + 0.65 * bright * bright;
          k++;
        }
      }
      points.geometry.dispose();
      const geo = new BufferGeometry();
      geo.setAttribute("position", new BufferAttribute(position, 3));
      geo.setAttribute("aUp", new BufferAttribute(ups, 3));
      geo.setAttribute("aLight", new BufferAttribute(light, 2));
      points.geometry = geo;
      count = total;
      points.visible = count > 0 && fade > 0.002;
    },
    setFade(value) {
      fade = value;
      material.uniforms["uFade"].value = value;
      points.visible = count > 0 && value > 0.002;
    },
    setPixelScale(pixelsPerUnit) {
      material.uniforms["uPixel"].value = pixelsPerUnit;
    },
  };
}
