/**
 * A city with no edge: fly over it, then come down to the pavement.
 *
 * WHAT THIS PAGE IS FOR. Every other streamed demo here scatters things
 * on a ground. This one BUILDS: three levels, each reading the one above
 * it, cut a superblock into streets, the streets' blocks into lots, a lot
 * into a building, the building into storeys and bays and a window in
 * each bay. Nothing is picked from a kit. The readout says how much of it
 * is standing at this moment.
 *
 * THE HOST'S SHARE is small on purpose: a sky, a sun, one painted
 * material for everything the graph meshes (the graph writes the
 * colours), and a pane shader that reads the per-window `glow` channel
 * the graph spawns its windows with, so that the hour of day can light
 * them without a recook. The graph settles what is there; the page owns
 * the clock.
 */
import {
  BackSide,
  BoxGeometry,
  BufferGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  Float32BufferAttribute,
  Fog,
  Group,
  HemisphereLight,
  InstancedMesh,
  Material,
  Mesh,
  MeshStandardMaterial,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  AdditiveBlending,
  CanvasTexture,
  CylinderGeometry,
  IcosahedronGeometry,
  MeshBasicMaterial,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Vector2,
  Vector3,
  type Object3D,
  WebGLRenderer,
  NoToneMapping,
} from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { World, serializeGraph, type CellCoord, type CellOutputs, type Graph } from "pcg-ts";
import { WorldThreeBinding, type AssetMap } from "pcg-ts/three";
import { createOverlay } from "../../shared/overlay.js";
import { attachGraphPanel } from "../../shared/graph/panel.js";
import { attachWordmark } from "../../shared/wordmark.js";
import { DEFAULT_REACH, makeBlockLevel, makeDistrictLevel } from "./levels.js";
import { CELL, HOME_SEED, riverRow } from "./plan.js";
import { makeStreetLevel } from "./street.js";

const query = new URLSearchParams(location.search);
const STILL = query.has("still");

/** Per-frame cook budget, ms; and a larger first bite so the opening view is not empty. */
const BUDGET_MS = 9;
const FIRST_BUDGET_MS = 60;
const MAX_COOKS_PER_UPDATE = 4;

// --- renderer -----------------------------------------------------------

const renderer = new WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = NoToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new Scene();
const camera = new PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.5, 12000);
scene.fog = new Fog(0x000000, 300, 1400);
const fog = scene.fog as Fog;

const hemi = new HemisphereLight(0xffffff, 0x444444, 1);
scene.add(hemi);
const sun = new DirectionalLight(0xffffff, 1);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.bias = -0.0006;
sun.shadow.normalBias = 0.06;
scene.add(sun);
scene.add(sun.target);

/** The sky: a gradient dome that follows the camera. */
const skyMaterial = new ShaderMaterial({
  side: BackSide,
  depthWrite: false,
  fog: false,
  uniforms: {
    uHorizon: { value: new Color() },
    uZenith: { value: new Color() },
    uSunDir: { value: new Vector3(0, 1, 0) },
    uSunGlow: { value: new Color() },
  },
  vertexShader: /* glsl */ `
    varying vec3 vDir;
    void main() {
      vDir = normalize(position);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    uniform vec3 uHorizon; uniform vec3 uZenith; uniform vec3 uSunDir; uniform vec3 uSunGlow;
    varying vec3 vDir;
    void main() {
      vec3 d = normalize(vDir);
      float h = clamp(d.y, 0.0, 1.0);
      vec3 col = mix(uHorizon, uZenith, pow(smoothstep(0.0, 1.0, h), 0.5));
      float s = max(dot(d, normalize(uSunDir)), 0.0);
      col += uSunGlow * (pow(s, 12.0) * 0.12 * smoothstep(0.0, 0.25, d.y) + pow(s, 220.0) * 2.0);
      gl_FragColor = vec4(col, 1.0);
      #include <colorspace_fragment>
    }`,
});
const sky = new Mesh(new SphereGeometry(10000, 32, 16), skyMaterial);
sky.frustumCulled = false;
sky.renderOrder = -1;
scene.add(sky);

/** The water every bridge crosses: one plane under the ground, following the camera. */
const waterMaterial = new MeshStandardMaterial({ color: 0x1b3a4a, roughness: 0.32, metalness: 0.1 });
const water = new Mesh(new PlaneGeometry(30000, 30000), waterMaterial);
water.rotation.x = -Math.PI / 2;
water.position.y = -2.2;
scene.add(water);

// --- materials and assets ---------------------------------------------

/** Everything the graph meshes: its colours are the graph's. */
const painted = new MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0 });

/**
 * A FACADE IS AVERAGED OVER THE PIXEL, NOT SAMPLED AT ITS CENTRE. It is a
 * grid, and a grid sampled once a pixel turns to moiré as soon as its bars
 * are thinner than one. So the grids of the two window shaders are overlaps
 * of lengths: how much of this pixel's footprint is glass, and whose lamp is
 * behind it. Doors and shopfronts are few and large, and keep plain edges.
 */
const FOOTPRINT = /* glsl */ `
  // How far a coordinate runs across one pixel.
  float span(float x) { return max(length(vec2(dFdx(x), dFdy(x))), 1e-3); }
  // The length that [a, b] and [lo, hi] share.
  float overlap(float a, float b, float lo, float hi) { return max(0.0, min(b, hi) - max(a, lo)); }
  // The share of a footprint w wide about x that the bars [lo, hi] of every unit cell cover.
  // Past half a cell a pixel the bars cannot be drawn at all, only their mean.
  float bars(float x, float w, float lo, float hi) {
    float a = x - 0.5 * w; float b = x + 0.5 * w;
    float ia = floor(a) * (hi - lo) + clamp(fract(a) - lo, 0.0, hi - lo);
    float ib = floor(b) * (hi - lo) + clamp(fract(b) - lo, 0.0, hi - lo);
    return mix(clamp((ib - ia) / w, 0.0, 1.0), hi - lo, smoothstep(0.35, 0.65, w));
  }
  // Of the glass a footprint sees, the share that belongs to the cell after the one it begins in.
  float spill(float x, float w, float lo, float hi) {
    float a = x - 0.5 * w; a -= floor(a);
    float g0 = overlap(a, a + w, lo, hi); float g1 = overlap(a, a + w, 1.0 + lo, 1.0 + hi);
    return g1 / max(g0 + g1, 1e-5);
  }
  // The lit share of a footprint, going over to how many windows are lit at all once many share a pixel.
  float litShare(float lit, float expected, float w) { return mix(lit, clamp(expected, 0.0, 1.0), smoothstep(1.5, 4.0, w)); }
  // Mixed as the screen mixes the samples of a pixel: after the colours are encoded, not before.
  vec3 blend(vec3 a, vec3 b, float t) {
    return pow(mix(pow(max(a, 0.0), vec3(1.0 / 2.2)), pow(max(b, 0.0), vec3(1.0 / 2.2)), t), vec3(2.2));
  }
`;

/**
 * The long view's walls. A far superblock carries no panes, so its
 * material draws the grid a pane would have made: storeys by height, bays
 * along whichever way the wall runs, anchored to the world. How much of a
 * wall is glass is the graph's, in `uv`. The glass takes no light, as the
 * near panes take none, so a far tower is the colour of a near one; it is
 * lit by neighbourhood at night, on the same clock as the real windows.
 */
const distantState = { night: { value: 0 }, glass: { value: new Color() }, frame: { value: new Color() } };
const distant = new MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0 });
distant.onBeforeCompile = (shader) => {
  shader.uniforms["uCityNight"] = distantState.night;
  shader.uniforms["uCityGlass"] = distantState.glass;
  shader.uniforms["uCityFrame"] = distantState.frame;
  shader.vertexShader = shader.vertexShader
    .replace("#include <common>", "#include <common>\nvarying vec3 vCityPos; varying vec3 vCityN; varying vec2 vCityPane;")
    .replace("#include <begin_vertex>", "#include <begin_vertex>\nvCityPos = (modelMatrix * vec4(transformed, 1.0)).xyz; vCityN = normal; vCityPane = uv;");
  shader.fragmentShader = shader.fragmentShader
    .replace(
      "#include <common>",
      /* glsl */ `#include <common>
      varying vec3 vCityPos; varying vec3 vCityN; varying vec2 vCityPane;
      uniform float uCityNight; uniform vec3 uCityGlass; uniform vec3 uCityFrame;
      ${FOOTPRINT}
      float cityHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      // How often 0.45 of one draw and 0.55 of another come to less than c.
      float bothUnder(float c) {
        c = clamp(c, 0.0, 1.0);
        return c < 0.45 ? c * c / 0.495 : c < 0.55 ? (c - 0.225) / 0.55 : 1.0 - (1.0 - c) * (1.0 - c) / 0.495;
      }`,
    )
    .replace(
      "#include <opaque_fragment>",
      /* glsl */ `#include <opaque_fragment>
      vec2 at = vec2((abs(vCityN.x) > 0.5 ? vCityPos.z : vCityPos.x) / 3.0, vCityPos.y / 3.6);
      vec2 cityW = vec2(span(at.x), span(at.y));
      // A factor and not a branch: a derivative taken under one is wrong along its edge.
      float glazed = step(0.01, vCityPane.x) * step(abs(vCityN.y), 0.5) * step(4.5, vCityPos.y);
      bool ribbon = vCityPane.x > 0.99;
      vec2 lo = vec2(0.5, 0.55) - 0.5 * vCityPane; vec2 hi = lo + vCityPane;
      float cover = bars(at.x, cityW.x, lo.x, hi.x) * bars(at.y, cityW.y, lo.y, hi.y);
      // The near panes' own hours, by the same two hashes of the same ground.
      float district = cityHash(floor(vCityPos.xz / 70.0));
      float building = cityHash(floor(vCityPos.xz / 23.0) + 17.0);
      float chance = uCityNight * 0.6 * (0.35 + 0.75 * district + 0.5 * building * building);
      // The four windows a pixel can touch, each by its share of the glass.
      vec2 first = floor(at - 0.5 * cityW);
      vec2 over = vec2(spill(at.x, cityW.x, lo.x, hi.x), spill(at.y, cityW.y, lo.y, hi.y));
      float lit = 0.0; float rows = 0.0;
      for (int j = 0; j < 2; j++) {
        float row = first.y + float(j);
        float rowPart = j == 0 ? 1.0 - over.y : over.y;
        float plate = cityHash(vec2(row, building * 91.0));
        rows += rowPart * (ribbon ? clamp((chance - 0.55 * plate) / 0.45, 0.0, 1.0) : chance);
        for (int i = 0; i < 2; i++) {
          float r = cityHash(vec2(first.x + float(i), row) + floor(vCityPos.xz / 23.0));
          lit += step(ribbon ? mix(r, plate, 0.55) : r, chance) * rowPart * (i == 0 ? 1.0 - over.x : over.x);
        }
      }
      float all = ribbon ? bothUnder(chance) : chance;
      float on = litShare(lit, mix(rows, all, smoothstep(1.5, 4.0, cityW.y)), max(cityW.x, cityW.y)) * step(0.05, uCityNight);
      vec3 lamp = mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.84, 0.56), cityHash(floor(at).yx + 3.0)) * 0.74;
      vec3 pane = blend(blend(uCityGlass, lamp, on), uCityFrame, ribbon ? 0.0 : 0.24);
      gl_FragColor.rgb = blend(gl_FragColor.rgb, pane, cover * glazed);`,
    );
};

/** Uniforms every pane material shares BY VALUE: copied into each clone every frame. */
const paneState = {
  night: 0,
  sky: new Color(),
  fogColor: new Color(),
  fogNear: 300,
  fogFar: 1400,
  ambient: new Color(),
};

function makePaneMaterial(alongX: boolean): ShaderMaterial {
  return new ShaderMaterial({
    side: DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    defines: alongX ? { ALONG_X: "" } : {},
    uniforms: {
      uNight: { value: 0 },
      uSky: { value: new Color() },
      uFogColor: { value: new Color() },
      uFogNear: { value: 300 },
      uFogFar: { value: 1400 },
      uAmbient: { value: new Color() },
    },
    vertexShader: /* glsl */ `
      attribute vec3 glow;
      // FLAT: a hash amplifies the last bit of whatever it is fed, and an
      // interpolated constant is only constant to about that bit.
      flat varying vec3 vGlow; flat varying vec2 vSize;
      varying vec2 vUv; varying vec3 vWorld; varying float vDepth;
      void main() {
        vGlow = glow;
        vUv = uv;
        mat4 im = instanceMatrix;
        #ifdef ALONG_X
          vSize = vec2(length(im[0].xyz), length(im[1].xyz));
        #else
          vSize = vec2(length(im[2].xyz), length(im[1].xyz));
        #endif
        vec4 wp = modelMatrix * im * vec4(position, 1.0);
        vWorld = wp.xyz;
        vec4 mv = viewMatrix * wp;
        vDepth = -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uNight; uniform vec3 uSky; uniform vec3 uFogColor; uniform vec3 uAmbient;
      uniform float uFogNear; uniform float uFogFar;
      flat varying vec3 vGlow; flat varying vec2 vSize;
      varying vec2 vUv; varying vec3 vWorld; varying float vDepth;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      ${FOOTPRINT}
      void main() {
        float kind = vGlow.z;
        // An edge pixel is shaded at its centre, which can be off the pane.
        vec2 m = clamp(vUv, 0.0, 1.0) * vSize;
        vec2 w = vec2(span(vUv.x), span(vUv.y)) * vSize;
        // This pixel's footprint on the pane, and its size.
        vec2 a = max(m - 0.5 * w, vec2(0.0)); vec2 b = min(m + 0.5 * w, vSize);
        vec2 ab = max(b - a, vec2(1e-5));
        // How much of a cell of this pane one pixel takes in.
        float tiny = max(w.x / vSize.x, w.y / vSize.y);
        float share = -1.0;
        vec3 bay = vec3(-1.0);
        #ifdef ALONG_X
          float along = vWorld.x / 1.6;
        #else
          float along = vWorld.z / 1.6;
        #endif
        float alongW = span(along);
        float r = floor(vGlow.x * 1024.0) / 1024.0;
        float lamp = floor(vGlow.y * 1024.0) / 1024.0;
        float frame = 0.0;
        vec3 frameColor = vec3(0.78, 0.76, 0.72);
        float chance = 0.7;
        if (kind > 0.5 && kind < 1.5) {
          // A curtain wall: one ribbon per storey, glazed in world-anchored bays.
          tiny = alongW;
          frame = bars(along, tiny, 0.0, 0.07);
          // Offices light in runs: a whole floor plate, or a few bays of one.
          float plate = hash(vec2(floor(vWorld.y / 3.0), r * 91.0));
          share = 0.55 * plate;
          // The two bays a pixel can touch, each by its share of the glass; the larger share names the lamp.
          float c = floor(along - 0.5 * tiny);
          bay = vec3(mix(hash(vec2(c, r * 57.0)), plate, 0.55), mix(hash(vec2(c + 1.0, r * 57.0)), plate, 0.55), spill(along, tiny, 0.07, 1.0));
          lamp = hash(vec2(floor((c + step(0.5, bay.z)) / 3.0), plate * 13.0));
          frameColor = vec3(0.16, 0.17, 0.19);
          chance = 0.62;
        } else if (kind > 3.5) {
          // The way in: glazed double doors under a transom, lit before anything else.
          vec2 e = min(m, vSize - m);
          frame = step(min(e.x, e.y), 0.1);
          frame = max(frame, step(abs(m.x - vSize.x * 0.5), 0.05));
          frame = max(frame, step(abs(m.y - 2.5), 0.06));
          frameColor = vec3(0.1, 0.1, 0.11);
          chance = 3.0;
        } else if (kind > 2.5) {
          // A front door: a painted leaf under a fanlight.
          float top = step(vSize.y - 0.42, m.y);
          vec2 e = min(m, vSize - m);
          frame = max(step(min(e.x, e.y), 0.07), 1.0 - top);
          vec3 leaf = mix(vec3(0.12, 0.2, 0.16), vec3(0.45, 0.1, 0.08), step(0.5, lamp));
          leaf = mix(leaf, vec3(0.1, 0.14, 0.3), step(0.8, lamp));
          frameColor = mix(leaf * 1.6, vec3(0.8), step(min(e.x, e.y), 0.07)) * (0.85 + 0.15 * step(abs(m.x - vSize.x * 0.5), vSize.x * 0.3));
          chance = 1.2;
        } else if (kind > 1.5) {
          // A shopfront: a heavy frame, lit before anything else is.
          vec2 e = min(m, vSize - m);
          frame = step(min(e.x, e.y), 0.14);
          frame = max(frame, step(fract(m.x / (vSize.x / max(1.0, floor(vSize.x / 1.7)))), 0.035));
          frameColor = vec3(0.12, 0.12, 0.13);
          chance = 1.35;
        } else {
          // A punched window: frame, one mullion, one transom.
          float mx = vSize.x * 0.5; float my = vSize.y * 0.62;
          float gx = overlap(a.x, b.x, 0.08, mx - 0.03) + overlap(a.x, b.x, mx + 0.03, vSize.x - 0.08);
          float gy = overlap(a.y, b.y, 0.08, my - 0.025) + overlap(a.y, b.y, my + 0.025, vSize.y - 0.08);
          frame = 1.0 - gx * gy / (ab.x * ab.y);
          chance = 0.6;
        }
        // Whole neighbourhoods keep different hours and different lamps.
        float district = hash(floor(vWorld.xz / 70.0));
        float building = hash(floor(vWorld.xz / 23.0) + 17.0);
        if (kind < 1.5) chance *= 0.35 + 0.75 * district + 0.5 * building * building;
        lamp = fract(lamp * 0.6 + building * 0.4);
        float odds = uNight * chance;
        float lit = bay.x < 0.0 ? step(r, odds) : mix(step(bay.x, odds), step(bay.y, odds), bay.z);
        float on = litShare(lit, share < 0.0 ? odds : (odds - share) / 0.45, tiny) * step(0.05, uNight);
        vec3 warm = mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.84, 0.56), lamp);
        warm = mix(warm, vec3(0.62, 0.8, 1.0), step(0.88, lamp));
        float bright = 0.8 + 0.35 * fract(lamp * 7.3);
        // Unlit glass mirrors the sky, darker toward the sill.
        // Each pane its own tone, and the sky in the upper part of it: by day that is what says glass.
        float tone = 0.75 + 0.5 * hash(vec2(floor(vWorld.y / 3.6), floor((vWorld.x + vWorld.z) / 9.0)));
        vec3 glass = mix(vec3(0.03, 0.07, 0.1) * tone, uSky * 0.95, (0.16 + 0.5 * vUv.y * vUv.y) * (1.0 - 0.6 * uNight));
        float depth = 0.75 + 0.25 * vUv.y;
        if (kind > 1.5 && (kind < 2.5 || kind > 3.5)) {
          // A shop keeps its own lamps, as bright and as warm as the graph
          // drew them, and is lit from its ceiling.
          warm = mix(mix(vec3(1.0, 0.56, 0.26), vec3(1.0, 0.92, 0.8), vGlow.y), vec3(0.66, 0.84, 1.0), step(0.86, vGlow.y));
          bright = 0.5 + 0.6 * fract(vGlow.x * 17.0);
          depth = 0.45 + 0.6 * vUv.y;
        }
        vec3 col = blend(glass, warm * bright * depth, on);
        col = blend(col, frameColor * uAmbient, frame);
        float fogF = smoothstep(uFogNear, uFogFar, vDepth);
        col = mix(col, uFogColor, fogF);
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }`,
  });
}

/** A unit quad standing in the plane x = 0, u running along z. */
function quadFacingX(): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute([0, -0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 0, 0.5, -0.5], 3));
  g.setAttribute("normal", new Float32BufferAttribute([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0], 3));
  g.setAttribute("uv", new Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}

/** Paint every vertex of a geometry one colour, shaded darker toward its foot. */
function paintGeometry(g: BufferGeometry, color: number, shade = 0): BufferGeometry {
  const flat = g.index ? g.toNonIndexed() : g;
  flat.deleteAttribute("uv");
  flat.computeVertexNormals();
  flat.computeBoundingBox();
  const lo = flat.boundingBox!.min.y;
  const span = Math.max(1e-6, flat.boundingBox!.max.y - lo);
  const position = flat.getAttribute("position");
  const c = new Color(color);
  const colors = new Float32Array(position.count * 3);
  for (let i = 0; i < position.count; i++) {
    const k = 1 - shade * (1 - (position.getY(i) - lo) / span);
    colors[i * 3] = c.r * k;
    colors[i * 3 + 1] = c.g * k;
    colors[i * 3 + 2] = c.b * k;
  }
  flat.setAttribute("color", new Float32BufferAttribute(colors, 3));
  return flat;
}

/** A street tree: a trunk and a faceted crown, 6 m tall at scale 1. */
function treeGeometry(): BufferGeometry {
  const trunk = paintGeometry(new CylinderGeometry(0.13, 0.19, 2.6, 6).translate(0, 1.3, 0), 0x4a3a2c);
  const crown = paintGeometry(new IcosahedronGeometry(1, 1).scale(2.05, 1.9, 2.05).translate(0, 4.1, 0), 0x6f9a48, 0.4);
  const lobe = paintGeometry(new IcosahedronGeometry(1, 0).scale(1.3, 1.1, 1.3).translate(0.9, 3.2, 0.5), 0x628c40, 0.3);
  return mergeGeometries([trunk, crown, lobe]);
}

/** A street lamp: the post stands at the origin and the arm reaches along +x. */
function lampGeometry(): BufferGeometry {
  const post = paintGeometry(new CylinderGeometry(0.06, 0.1, 7, 6).translate(0, 3.5, 0), 0x2a2c30);
  const arm = paintGeometry(new BoxGeometry(1.75, 0.07, 0.07).translate(0.85, 6.96, 0), 0x2a2c30);
  const head = paintGeometry(new BoxGeometry(0.6, 0.1, 0.26).translate(1.5, 6.9, 0), 0x34363a);
  return mergeGeometries([post, arm, head]);
}

/** The pool of light under a lamp: a soft disc, drawn additively. */
function poolTexture(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.25, "rgba(255,255,255,0.55)");
  gradient.addColorStop(0.6, "rgba(255,255,255,0.14)");
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 128, 128);
  return new CanvasTexture(canvas);
}

/** Lamp heads and the light they throw: both follow the hour, through these two colours. */
const lampHeadColor = new Color();
const lampPoolColor = new Color();

/** A car: its nose toward +x, its wheels on the ground. Body white, so the instance colour is its paint. */
function carGeometry(): BufferGeometry {
  const wheels = paintGeometry(new BoxGeometry(3.5, 0.34, 1.7).translate(0, 0.17, 0), 0x0b0b0c);
  const body = paintGeometry(new BoxGeometry(4.3, 0.6, 1.78).translate(0, 0.56, 0), 0xffffff);
  const cabin = paintGeometry(new BoxGeometry(2.2, 0.5, 1.6).translate(-0.25, 1.11, 0), 0x2a2e34);
  return mergeGeometries([wheels, body, cabin]);
}

/** Its lamps: two white ahead, two red behind. */
function carLampGeometry(): BufferGeometry {
  const lamp = (x: number, z: number, color: number): BufferGeometry =>
    paintGeometry(new BoxGeometry(0.06, 0.14, 0.34).translate(x, 0.62, z), color);
  return mergeGeometries([lamp(2.17, 0.58, 0xfff4d8), lamp(2.17, -0.58, 0xfff4d8), lamp(-2.17, 0.6, 0xff2a1a), lamp(-2.17, -0.6, 0xff2a1a)]);
}

/**
 * How far each axis' traffic has driven, modulo a superblock: [east-west,
 * north-south]. One uniform object, shared by every drive material.
 */
const driveUniform = { value: new Vector2() };
const carLampColor = new Color();

/**
 * Make a material's instances drive: each is moved along its own nose by
 * the distance its axis has travelled, wrapped at the superblock's end.
 * The graph settled where it starts (`drive.y`) and which axis it is on
 * (`drive.x`, 2 for a parked car); only the clock is the page's.
 */
function withDrive<T extends Material>(mat: T): T {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms["uDrive"] = driveUniform;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute vec2 drive;\nuniform vec2 uDrive;")
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\n{ float d = drive.x > 1.5 ? 0.0 : drive.x > 0.5 ? uDrive.y : uDrive.x; transformed.x += mod(drive.y + d, 320.0) - drive.y; }",
      );
  };
  mat.customProgramCacheKey = () => "city-drive";
  mat.userData["flat"] = true;
  mat.userData["drive"] = true;
  return mat;
}

const unitBox = new BoxGeometry(1, 1, 1);
const markMaterial = new MeshStandardMaterial({ roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
markMaterial.userData["flat"] = true;
/** Facade relief: lit and shadowed like the wall it is on, but too fine to cast into a shadow map. */
const trimMaterial = new MeshStandardMaterial({ roughness: 0.85 });
trimMaterial.userData["flat"] = true;
trimMaterial.userData["shaded"] = true;
const lampHeadMaterial = new MeshBasicMaterial({ color: 0xffffff });
lampHeadMaterial.userData["flat"] = true;
lampHeadMaterial.userData["lampHead"] = true;
const lampPoolMaterial = new MeshBasicMaterial({
  map: poolTexture(),
  transparent: true,
  blending: AdditiveBlending,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -3,
  polygonOffsetUnits: -6,
});
lampPoolMaterial.userData["flat"] = true;
lampPoolMaterial.userData["lampPool"] = true;
const assets: AssetMap = {
  paneZ: { geometry: new PlaneGeometry(1, 1), material: makePaneMaterial(true) },
  paneX: { geometry: quadFacingX(), material: makePaneMaterial(false) },
  box: { geometry: unitBox, material: new MeshStandardMaterial({ roughness: 0.82 }) },
  trim: { geometry: unitBox, material: trimMaterial },
  car: { geometry: carGeometry(), material: new MeshStandardMaterial() },
  carLamps: { geometry: carLampGeometry(), material: new MeshBasicMaterial() },
  mark: { geometry: new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), material: markMaterial },
  tree: { geometry: treeGeometry(), material: new MeshStandardMaterial({ vertexColors: true, roughness: 0.95, flatShading: true }) },
  lamp: { geometry: lampGeometry(), material: new MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.3 }) },
  lampGlow: { geometry: new BoxGeometry(0.5, 0.05, 0.2).translate(1.5, 6.83, 0), material: lampHeadMaterial },
  lampPool: { geometry: new PlaneGeometry(17, 17).rotateX(-Math.PI / 2).translate(1.5, 0.04, 0), material: lampPoolMaterial },
};

// --- overlay ------------------------------------------------------------

const overlay = createOverlay({
  title: "City",
  info:
    "A city with no edge, built rather than scattered. Three levels read one another: districts settle " +
    "character and the major roads, each superblock cuts its own streets, blocks, lots and buildings, " +
    "and the street level adds what you only see from the pavement. Every window is a rule's product.",
});
const setCells = overlay.addStat("Cells live");
const setFar = overlay.addStat("Far superblocks");
const setBuildings = overlay.addStat("Buildings");
const setWindows = overlay.addStat("Windows");
const setInstances = overlay.addStat("Instances");
const setTris = overlay.addStat("Triangles drawn");
const setNodes = overlay.addStat("Nodes cooked");
const setPending = overlay.addStat("Pending cells");
const setCook = overlay.addStat("Cook / cell");

// --- world --------------------------------------------------------------

/** Every mass of a `masses` output as a world box. Masses are axis-aligned by construction. */
function solidBoxes(outputs: CellOutputs): Float32Array {
  const out: number[] = [];
  for (const item of outputs["masses"] ?? []) {
    if (item.kind !== "geometry") continue;
    const p = item.geo.attrs.point.get("P");
    const lo = item.geo.attrs.point.get("boundsMin");
    const hi = item.geo.attrs.point.get("boundsMax");
    if (p === undefined || lo === undefined || hi === undefined) continue;
    for (let i = 0; i < item.geo.pointCount; i++) {
      for (let k = 0; k < 3; k++) out.push((p.data[i * 3 + k] as number) + (lo.data[i * 3 + k] as number));
      for (let k = 0; k < 3; k++) out.push((p.data[i * 3 + k] as number) + (hi.data[i * 3 + k] as number));
    }
  }
  return new Float32Array(out);
}

/** The box containing a point, grown by `pad`, as [array, offset]; undefined in open air. */
function boxAt(r: Rig, x: number, y: number, z: number, pad: number): [Float32Array, number] | undefined {
  for (const boxes of r.solid.values()) {
    for (let i = 0; i < boxes.length; i += 6) {
      if (
        x > (boxes[i] as number) - pad &&
        x < (boxes[i + 3] as number) + pad &&
        z > (boxes[i + 2] as number) - pad &&
        z < (boxes[i + 5] as number) + pad &&
        y > (boxes[i + 1] as number) - pad &&
        y < (boxes[i + 4] as number) + pad
      ) {
        return [boxes, i];
      }
    }
  }
  return undefined;
}

/** Nothing is flown through: a camera inside a mass leaves by its nearest face. */
function pushOut(r: Rig): void {
  const pad = 1.3;
  for (let pass = 0; pass < 3; pass++) {
    const hit = boxAt(r, camera.position.x, camera.position.y, camera.position.z, pad);
    if (hit === undefined) return;
    const [b, i] = hit;
    const { x, y, z } = camera.position;
    const exits: [number, () => void][] = [
      [x - ((b[i] as number) - pad), () => (camera.position.x = (b[i] as number) - pad)],
      [(b[i + 3] as number) + pad - x, () => (camera.position.x = (b[i + 3] as number) + pad)],
      [z - ((b[i + 2] as number) - pad), () => (camera.position.z = (b[i + 2] as number) - pad)],
      [(b[i + 5] as number) + pad - z, () => (camera.position.z = (b[i + 5] as number) + pad)],
      [(b[i + 4] as number) + pad - y, () => (camera.position.y = (b[i + 4] as number) + pad)],
    ];
    exits.sort((a, c) => a[0] - c[0]);
    (exits[0] as [number, () => void])[1]();
  }
}

/**
 * A named view is authored against one seed. On any other, whatever
 * stands in its first 16 metres is climbed over, so no view opens on a
 * wall.
 */
function clearView(r: Rig): void {
  for (let attempt = 0; attempt < 14; attempt++) {
    let blocked: [Float32Array, number] | undefined;
    for (let t = 0; t <= 16 && blocked === undefined; t += 2) {
      blocked = boxAt(r, camera.position.x + forward.x * t, camera.position.y + forward.y * t, camera.position.z + forward.z * t, 0.5);
    }
    if (blocked === undefined) return;
    camera.position.y = (blocked[0][blocked[1] + 4] as number) + 5;
  }
}

interface CellTally {
  buildings: number;
  windows: number;
  instances: number;
  materials: Material[];
  /** Materials this page minted for the cell, and so disposes with it. */
  owned: Material[];
}

interface Rig {
  /** The long view: the same superblocks, massing only, out to FAR. */
  readonly farWorld: World;
  readonly farGroup: Group;
  readonly farBinding: WorldThreeBinding;
  /** Each far superblock's group, by coordinate: hidden while the near one is live. */
  readonly farCells: Map<string, Object3D>;
  readonly nearLive: Set<string>;
  /** Every live mass as [x0, y0, z0, x1, y1, z1], per superblock: what the camera cannot enter. */
  readonly solid: Map<string, Float32Array>;
  readonly world: World;
  readonly group: Group;
  readonly binding: WorldThreeBinding;
  readonly abort: AbortController;
  readonly tallies: Map<string, CellTally>;
  readonly cellsByLevel: Map<string, number>;
  /**
   * An update of this rig's own world is in flight. On the rig and not on
   * the page: a rebuild retires a rig mid-update, and what that update does
   * when it lands must not speak for the one that replaced it.
   */
  updating: boolean;
  farUpdating: boolean;
  /** Far superblocks still to cook, and how the ones so far went. */
  farPending: number;
  farCookMs: number;
  farCooked: number;
  /** Nothing is left to cook for where the camera stands. */
  settled: boolean;
  disposed: boolean;
}

let rig: Rig | undefined;
let seed = Number(query.get("seed") ?? HOME_SEED);
/** How far the superblock level builds: the dial between a wider skyline and a lighter page. */
let reach = Number(query.get("reach") ?? DEFAULT_REACH);
/** How far the massing-only long view builds. */
const far = Number(query.get("far") ?? 3600);
let nodesCooked = 0;
let cookMs = 0;
let cookCount = 0;
let lastCookMs = 0;
const nodeCounts = new Map<string, number>();

/** Nodes in a graph, counting the bodies of its composite nodes. */
function countNodes(graph: Graph): number {
  let n = 0;
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const v of value) walk(v);
    } else if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (Array.isArray(record["nodes"])) n += (record["nodes"] as unknown[]).length;
      for (const key of Object.keys(record)) walk(record[key]);
    }
  };
  walk(serializeGraph(graph));
  return n;
}

function refreshCounts(r: Rig): void {
  let buildings = 0;
  let windows = 0;
  let instances = 0;
  for (const t of r.tallies.values()) {
    buildings += t.buildings;
    windows += t.windows;
    instances += t.instances;
  }
  const cells = [...r.cellsByLevel.entries()].map(([name, n]) => `${n} ${name}`).join(" · ");
  setCells(cells);
  setBuildings(buildings.toLocaleString());
  setWindows(windows.toLocaleString());
  setInstances(instances.toLocaleString());
  setNodes(nodesCooked.toLocaleString());
}

/** Buildings in a `masses` output: the masses that stand on the ground. */
function countBuildings(outputs: CellOutputs): number {
  let n = 0;
  for (const item of outputs["masses"] ?? []) {
    if (item.kind !== "geometry") continue;
    // A mass's box is about its own foot, so the height of that foot is in P.
    const p = item.geo.attrs.point.get("P");
    if (p === undefined) continue;
    for (let i = 0; i < item.geo.pointCount; i++) if ((p.data[i * 3 + 1] as number) < 1) n++;
  }
  return n;
}

function buildWorld(): void {
  if (rig) {
    rig.disposed = true;
    rig.abort.abort();
    for (const t of rig.tallies.values()) for (const mat of t.owned) mat.dispose();
    rig.binding.dispose();
    rig.farBinding.dispose();
    scene.remove(rig.group);
    scene.remove(rig.farGroup);
  }
  const group = new Group();
  scene.add(group);
  const owned: Material[] = [];
  const binding = new WorldThreeBinding({
    group,
    assets,
    meshes: true,
    meshMaterial: painted,
    // Driving instances need a material of their own making; this page owns and disposes them.
    materialFor: (batch) => {
      if (batch.assetId !== "car" && batch.assetId !== "carLamps") return undefined;
      const mat =
        batch.assetId === "car"
          ? withDrive(new MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.35 }))
          : withDrive(new MeshBasicMaterial({ vertexColors: true }));
      owned.push(mat);
      return mat;
    },
  });
  const farGroup = new Group();
  scene.add(farGroup);
  const farBinding = new WorldThreeBinding({ group: farGroup, assets, meshes: true, meshMaterial: distant });
  const farCells = new Map<string, Object3D>();
  const nearLive = new Set<string>();
  const solid = new Map<string, Float32Array>();
  const districts = makeDistrictLevel(seed, reach);
  const blocks = makeBlockLevel(seed, reach);
  applyHour();
  const street = makeStreetLevel();
  const built = [districts, blocks, street];
  nodeCounts.clear();
  for (const b of built) nodeCounts.set(b.level.name, countNodes(b.graph));
  panel.set([
    { name: "Districts", graph: districts.graph },
    { name: "Blocks", graph: blocks.graph },
    { name: "Street", graph: street.graph },
  ]);
  nodesCooked = 0;
  cookMs = 0;
  setFar(0);
  cookCount = 0;

  const next: Rig = {
    farWorld: undefined as unknown as World,
    farGroup,
    farBinding,
    farCells,
    nearLive,
    solid,
    world: undefined as unknown as World,
    group,
    binding,
    abort: new AbortController(),
    tallies: new Map(),
    cellsByLevel: new Map(built.map((b) => [b.level.name, 0])),
    updating: false,
    farUpdating: false,
    farPending: 1,
    farCookMs: 0,
    farCooked: 0,
    settled: false,
    disposed: false,
  };
  (next as { world: World }).world = new World({
    seed,
    levels: built.map((b) => b.level),
    onCellReady: (level: string, coord: CellCoord, outputs: CellOutputs) => {
      if (next.disposed) return;
      binding.cellReady(level, coord, outputs);
      const tally: CellTally = { buildings: countBuildings(outputs), windows: 0, instances: 0, materials: [], owned: owned.splice(0) };
      if (level === "blocks") {
        const at = coord.join(",");
        nearLive.add(at);
        const farCell = farCells.get(at);
        if (farCell) farCell.visible = false;
        solid.set(at, solidBoxes(outputs));
      }
      // The binding adds one group per cell, last, also when it replaces one.
      group.children[group.children.length - 1]?.traverse((o) => {
        if (o instanceof InstancedMesh) {
          const mat = o.material as Material;
          if (mat instanceof ShaderMaterial) {
            tally.windows += o.count;
            tally.materials.push(mat);
          } else if (mat.userData["drive"] === true) {
            // A driving instance leaves the place its matrix says it is.
            o.frustumCulled = false;
            o.receiveShadow = mat instanceof MeshStandardMaterial;
            if (mat instanceof MeshBasicMaterial) tally.materials.push(mat);
          } else if (mat.userData["flat"] === true) {
            if (mat.userData["lampHead"] === true || mat.userData["lampPool"] === true) tally.materials.push(mat);
            if (mat.userData["lampPool"] === true) o.renderOrder = 2;
            if (mat.userData["shaded"] === true) o.receiveShadow = true;
          } else {
            o.castShadow = true;
            o.receiveShadow = true;
          }
          tally.instances += o.count;
        } else if (o instanceof Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      const key = `${level}:${coord.join(",")}`;
      if (!next.tallies.has(key)) next.cellsByLevel.set(level, (next.cellsByLevel.get(level) ?? 0) + 1);
      next.tallies.set(key, tally);
      nodesCooked += nodeCounts.get(level) ?? 0;
      refreshCounts(next);
    },
    onCellEvicted: (level: string, coord: CellCoord) => {
      if (next.disposed) return;
      binding.cellEvicted(level, coord);
      const key = `${level}:${coord.join(",")}`;
      for (const mat of next.tallies.get(key)?.owned ?? []) mat.dispose();
      if (level === "blocks") {
        const at = coord.join(",");
        nearLive.delete(at);
        solid.delete(at);
        const farCell = farCells.get(at);
        if (farCell) farCell.visible = true;
      }
      if (next.tallies.delete(key)) next.cellsByLevel.set(level, (next.cellsByLevel.get(level) ?? 1) - 1);
      refreshCounts(next);
    },
  });
  (next as { farWorld: World }).farWorld = new World({
    seed,
    levels: [makeDistrictLevel(seed, far).level, makeBlockLevel(seed, far, true).level],
    // The default cap is sized for a near field; the long view is several hundred superblocks.
    maxCellsPerLevel: 4096,
    onCellReady: (level: string, coord: CellCoord, outputs: CellOutputs) => {
      if (next.disposed || level !== "blocks") return;
      farBinding.cellReady(level, coord, outputs);
      const cell = farGroup.children[farGroup.children.length - 1];
      if (cell === undefined) return;
      const at = coord.join(",");
      farCells.set(at, cell);
      cell.visible = !nearLive.has(at);
      setFar(farCells.size.toLocaleString());
    },
    onCellEvicted: (level: string, coord: CellCoord) => {
      if (next.disposed || level !== "blocks") return;
      farBinding.cellEvicted(level, coord);
      farCells.delete(coord.join(","));
      setFar(farCells.size.toLocaleString());
    },
  });
  rig = next;
  void runUpdate(next, FIRST_BUDGET_MS);
}

async function runUpdate(r: Rig, budgetMs: number): Promise<void> {
  r.updating = true;
  const began = performance.now();
  try {
    const stats = await r.world.update([camera.position.x, camera.position.y, camera.position.z], {
      budgetMs,
      maxCooksPerUpdate: MAX_COOKS_PER_UPDATE,
      signal: r.abort.signal,
    });
    if (r.disposed) return;
    setPending(stats.pending);
    if (stats.cooked.length > 0) {
      lastCookMs = (performance.now() - began) / stats.cooked.length;
      cookMs += performance.now() - began;
      cookCount += stats.cooked.length;
      setCook(`${lastCookMs.toFixed(0)} ms last · ${(cookMs / cookCount).toFixed(0)} ms mean`);
    }
    r.settled = stats.pending === 0 && r.farPending === 0 && (r.cellsByLevel.get("blocks") ?? 0) > 0;
  } catch (err) {
    // An aborted update is how a rebuild retires the old world; anything
    // else is a real failure and is worth hearing about.
    if (!r.abort.signal.aborted) console.error(err);
  } finally {
    r.updating = false;
  }
}

async function runFar(r: Rig): Promise<void> {
  r.farUpdating = true;
  try {
    const stats = await r.farWorld.update([camera.position.x, camera.position.y, camera.position.z], {
      // A long view still filling in is worth more of the frame than one keeping up.
      budgetMs: r.farCooked < 220 ? 55 : r.farPending > 40 ? 24 : 6,
      maxCooksPerUpdate: 12,
      signal: r.abort.signal,
    });
    r.farPending = stats.pending;
    r.farCookMs += stats.elapsedMs;
    r.farCooked += stats.cooked.length;
  } catch (err) {
    if (!r.abort.signal.aborted) console.error(err);
  } finally {
    r.farUpdating = false;
  }
}

// --- hour of day ----------------------------------------------------------

/** 0 is noon, 0.62 dusk, 1 deep night. */
let hour = Number(query.get("hour") ?? 0.72);

interface Mood {
  readonly at: number;
  readonly horizon: number;
  readonly zenith: number;
  readonly sun: number;
  readonly sunPower: number;
  readonly sunElevation: number;
  readonly skyLight: number;
  readonly groundLight: number;
  readonly ambient: number;
  readonly glow: number;
  readonly exposure: number;
}

const MOODS: readonly Mood[] = [
  { at: 0, horizon: 0xc3d6e8, zenith: 0x3f78c0, sun: 0xfff1d8, sunPower: 4.2, sunElevation: 48, skyLight: 0xb4cdf0, groundLight: 0x6e6658, ambient: 0.78, glow: 0xfff0d0, exposure: 0.92 },
  { at: 0.45, horizon: 0xf0cda6, zenith: 0x4a6fa8, sun: 0xffc98a, sunPower: 3.6, sunElevation: 20, skyLight: 0xaab8d8, groundLight: 0x6a5648, ambient: 0.7, glow: 0xffb060, exposure: 0.95 },
  { at: 0.62, horizon: 0xe9a777, zenith: 0x2f4478, sun: 0xffa868, sunPower: 2.7, sunElevation: 11, skyLight: 0x8f9bc6, groundLight: 0x6c5a52, ambient: 0.95, glow: 0xff8a40, exposure: 1.05 },
  { at: 0.8, horizon: 0x7a5670, zenith: 0x141d44, sun: 0x8c9cd2, sunPower: 0.7, sunElevation: 26, skyLight: 0x56628e, groundLight: 0x2c2a36, ambient: 0.7, glow: 0x3a2848, exposure: 1.15 },
  { at: 1, horizon: 0x222a48, zenith: 0x060912, sun: 0x7f96d8, sunPower: 0.55, sunElevation: 42, skyLight: 0x3a4670, groundLight: 0x16161f, ambient: 0.6, glow: 0x141c30, exposure: 1.2 },
];

const colorA = new Color();
const colorB = new Color();
function mixColor(out: Color, a: number, b: number, t: number): Color {
  return out.copy(colorA.set(a)).lerp(colorB.set(b), t);
}

/** Where the sun stands, as a unit vector; azimuth fixed, elevation by the hour. */
const sunDir = new Vector3();

/**
 * Night haze belongs to the street. From the air it is thinned with
 * height, so the lit core is still there from 700 m.
 */
function thinFog(): void {
  const low = 1 - Math.min(1, Math.max(0, (camera.position.y - 120) / 480));
  const haze = paneState.night * low;
  fog.near = far * 0.62 - 1800 * haze;
  fog.far = (far - 260) * (1 - 0.35 * haze);
}

function applyHour(): void {
  let i = 0;
  while (i < MOODS.length - 2 && hour > (MOODS[i + 1] as Mood).at) i++;
  const a = MOODS[i] as Mood;
  const b = MOODS[i + 1] as Mood;
  const t = Math.min(1, Math.max(0, (hour - a.at) / (b.at - a.at)));
  const lerp = (x: number, y: number): number => x + (y - x) * t;

  mixColor(skyMaterial.uniforms["uHorizon"]!.value as Color, a.horizon, b.horizon, t);
  mixColor(skyMaterial.uniforms["uZenith"]!.value as Color, a.zenith, b.zenith, t);
  mixColor(skyMaterial.uniforms["uSunGlow"]!.value as Color, a.glow, b.glow, t);
  // The haze IS the horizon: a far roof fades into exactly the sky behind it.
  mixColor(fog.color, a.horizon, b.horizon, t);
  mixColor(sun.color, a.sun, b.sun, t);
  const exposure = lerp(a.exposure, b.exposure);
  sun.intensity = lerp(a.sunPower, b.sunPower) * exposure * 0.8;
  mixColor(hemi.color, a.skyLight, b.skyLight, t);
  mixColor(hemi.groundColor, a.groundLight, b.groundLight, t);
  hemi.intensity = lerp(a.ambient, b.ambient) * 1.25 * exposure;

  const elevation = (lerp(a.sunElevation, b.sunElevation) * Math.PI) / 180;
  const azimuth = (218 * Math.PI) / 180;
  sunDir.set(Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.cos(azimuth));
  (skyMaterial.uniforms["uSunDir"]!.value as Vector3).copy(sunDir);

  paneState.night = Math.min(1, Math.max(0, (hour - 0.4) / 0.5));
  // Clear air by day, so the city is there from altitude; haze by night.
  thinFog();
  carLampColor.setRGB(0.5 + 2.6 * paneState.night, 0.5 + 2.6 * paneState.night, 0.5 + 2.6 * paneState.night);
  paneState.sky.copy(skyMaterial.uniforms["uHorizon"]!.value as Color).lerp(skyMaterial.uniforms["uZenith"]!.value as Color, 0.5);
  paneState.fogColor.copy(fog.color);
  distantState.night.value = paneState.night;
  // What a near pane's glass and frame come to, taken over the whole pane.
  distantState.glass.value.setRGB(0.03, 0.07, 0.1).lerp(paneState.sky, 0.33 * (1 - 0.6 * paneState.night));
  const level = 0.85 - 0.5 * paneState.night;
  paneState.ambient.setRGB(level, level, level).lerp(sun.color, 0.15);
  distantState.frame.value.setRGB(0.78, 0.76, 0.72).multiply(paneState.ambient);
  // Lamps come on with the windows.
  const lampOn = Math.min(1, Math.max(0, (hour - 0.5) / 0.15));
  lampHeadColor.setRGB(0.25 + 3.2 * lampOn, 0.26 + 2.4 * lampOn, 0.28 + 1.3 * lampOn);
  lampPoolColor.setRGB(0.34 * lampOn, 0.25 * lampOn, 0.12 * lampOn);
  waterMaterial.color.setRGB(0.03, 0.09, 0.13).lerp(skyMaterial.uniforms["uZenith"]!.value as Color, 0.45);
}

/** Copy the shared pane state into every live pane material. */
function pushPaneState(r: Rig): void {
  for (const tally of r.tallies.values()) {
    for (const mat of tally.materials) {
      if (mat instanceof MeshBasicMaterial) {
        mat.color.copy(
          mat.userData["drive"] === true ? carLampColor : mat.userData["lampPool"] === true ? lampPoolColor : lampHeadColor,
        );
        continue;
      }
      const u = (mat as ShaderMaterial).uniforms;
      u["uNight"]!.value = paneState.night;
      (u["uSky"]!.value as Color).copy(paneState.sky);
      (u["uFogColor"]!.value as Color).copy(paneState.fogColor);
      (u["uAmbient"]!.value as Color).copy(paneState.ambient);
      u["uFogNear"]!.value = fog.near;
      u["uFogFar"]!.value = fog.far;
    }
  }
}

// --- camera -------------------------------------------------------------

interface View {
  readonly position: readonly [number, number, number];
  readonly heading: number;
  readonly pitch: number;
  /** This view is of the river, so it stands wherever the seed put that. */
  readonly river?: true;
}

/** Named viewpoints, for `?cam=` and the panel. Heading 0 looks along +x. */
const VIEWS: Record<string, View> = {
  descent: { position: [-1780, 600, -1320], heading: 0.64, pitch: -0.6 },
  skyline: { position: [-560, 300, -420], heading: 0.62, pitch: -0.36 },
  avenue: { position: [-250, 34, 0], heading: 0, pitch: -0.12 },
  midrise: { position: [-760, 26, 0], heading: 0.05, pitch: -0.1 },
  river: { position: [-520, 210, 520], heading: 0.55, pitch: -0.42, river: true },
  bridge: { position: [-12.5, 2.4, 742], heading: 2.35, pitch: -0.04, river: true },
  industry: { position: [900, 60, 300], heading: 0.5, pitch: -0.3 },
  park: { position: [14, 9, 990], heading: 0.8, pitch: -0.1 },
  houses: { position: [-1209, 1.7, 9.4], heading: 0.2, pitch: 0.08 },
  terrace: { position: [-700, 1.7, 11.5], heading: 0.25, pitch: 0.1 },
  pavement: { position: [-49.8, 1.75, 16.1], heading: 0.17, pitch: 0.1 },
  rooftops: { position: [360, 62, -560], heading: 1.2, pitch: -0.18 },
};

let heading = 0;
let pitch = 0;
let flying = !STILL && query.get("glide") !== "0";
let speed = 26;
const keys = new Set<string>();

/** Frames left in which the view still climbs over whatever blocks it. */
let clearFrames = 0;

function setView(name: string): void {
  const v = VIEWS[name] ?? (VIEWS["skyline"] as View);
  clearFrames = 4;
  const bank = v.river ? (riverRow(seed) - riverRow(HOME_SEED)) * CELL : 0;
  camera.position.set(v.position[0], v.position[1], v.position[2] + bank);
  heading = v.heading;
  pitch = v.pitch;
}

addEventListener("keydown", (e) => keys.add(e.key.toLowerCase()));
addEventListener("keyup", (e) => keys.delete(e.key.toLowerCase()));
let dragging = false;
renderer.domElement.addEventListener("pointerdown", (e) => {
  dragging = true;
  renderer.domElement.setPointerCapture(e.pointerId);
});
renderer.domElement.addEventListener("pointerup", () => (dragging = false));
renderer.domElement.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  heading += e.movementX * 0.0032;
  pitch = Math.max(-1.45, Math.min(1.2, pitch - e.movementY * 0.0032));
});
addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

const forward = new Vector3();

function stepCamera(dt: number): void {
  const fwd = (keys.has("w") || keys.has("arrowup") ? 1 : 0) - (keys.has("s") || keys.has("arrowdown") ? 1 : 0);
  const strafe = (keys.has("d") ? 1 : 0) - (keys.has("a") ? 1 : 0);
  const turn = (keys.has("arrowright") ? 1 : 0) - (keys.has("arrowleft") ? 1 : 0);
  const lift = (keys.has("e") || keys.has(" ") ? 1 : 0) - (keys.has("q") ? 1 : 0);
  heading += turn * 0.9 * dt;
  forward.set(Math.cos(heading) * Math.cos(pitch), Math.sin(pitch), Math.sin(heading) * Math.cos(pitch));
  // Slower near the ground: a walking pace on the pavement, a glide above the roofs.
  const pace = speed * Math.min(4, Math.max(0.12, camera.position.y / 40)) * (keys.has("shift") ? 3 : 1);
  const manual = fwd !== 0 || strafe !== 0 || lift !== 0;
  if (manual) {
    camera.position.addScaledVector(forward, fwd * pace * dt);
    camera.position.x += -Math.sin(heading) * strafe * pace * dt;
    camera.position.z += Math.cos(heading) * strafe * pace * dt;
    camera.position.y += lift * pace * dt;
  } else if (flying && revealed) {
    // The glide carries on its heading, and comes down out of the sky to roof height.
    camera.position.x += Math.cos(heading) * pace * 0.5 * dt;
    camera.position.z += Math.sin(heading) * pace * 0.5 * dt;
    if (camera.position.y > 300) {
      camera.position.y = Math.max(300, camera.position.y - 42 * dt);
      pitch += (-0.3 - pitch) * Math.min(1, dt * 0.3);
    }
  }
  camera.position.y = Math.max(1.2, camera.position.y);
  thinFog();
  if (rig) pushOut(rig);
  camera.lookAt(camera.position.x + forward.x, camera.position.y + forward.y, camera.position.z + forward.z);

  // Depth range follows the height: a hand's width at the pavement, metres aloft.
  camera.near = Math.min(4, Math.max(0.15, camera.position.y * 0.02));
  camera.updateProjectionMatrix();
  sky.position.copy(camera.position);
  water.position.x = camera.position.x;
  water.position.z = camera.position.z;

  // The shadow map covers what the camera is near, coarser the higher it flies.
  const extent = Math.min(900, Math.max(90, camera.position.y * 2.2 + 60));
  const focus = sun.target.position;
  focus.set(camera.position.x + forward.x * extent * 0.6, 0, camera.position.z + forward.z * extent * 0.6);
  const texel = (extent * 2) / sun.shadow.mapSize.x;
  focus.x = Math.round(focus.x / texel) * texel;
  focus.z = Math.round(focus.z / texel) * texel;
  sun.position.copy(focus).addScaledVector(sunDir, 1500);
  const cam = sun.shadow.camera;
  if (cam.right !== extent) {
    cam.left = -extent;
    cam.right = extent;
    cam.top = extent;
    cam.bottom = -extent;
    cam.near = 100;
    cam.far = 3200;
    cam.updateProjectionMatrix();
  }
}

// --- panel --------------------------------------------------------------

overlay.addSeed(seed, (value) => {
  seed = value;
  buildWorld();
});
overlay.addSlider(
  "Hour",
  { min: 0, max: 1, step: 0.01, value: hour, format: (v) => (v < 0.3 ? "day" : v < 0.55 ? "afternoon" : v < 0.72 ? "dusk" : v < 0.9 ? "evening" : "night") },
  (v) => {
    hour = v;
    applyHour();
  },
);
overlay.addSelect(
  "View",
  Object.keys(VIEWS).map((value) => ({ value, label: value })),
  query.get("cam") ?? (STILL ? "skyline" : "descent"),
  (value) => setView(value),
);
overlay.addSlider(
  "Reach",
  { min: 600, max: 2000, step: 100, value: reach, format: (v) => `${v} m` },
  (v) => {
    reach = v;
    buildWorld();
  },
);
overlay.addCheckbox("Glide", flying, (on) => {
  flying = on;
});
overlay.addSlider("Speed", { min: 4, max: 80, step: 2, value: speed, format: (v) => `${v} m/s` }, (v) => {
  speed = v;
});
overlay.addNote(
  "W A S D to move, Q and E to sink and climb, drag to look, Shift to hurry. Speed scales with height, " +
    "so it is a walk on the pavement and a glide over the roofs.",
);
const graphSlot = overlay.addSlot();
const panel = attachGraphPanel([], { into: graphSlot, title: "City" });
attachWordmark();

// --- run ------------------------------------------------------------------

setView(query.get("cam") ?? (STILL ? "skyline" : "descent"));
// `?at=x,y,z,heading,pitch` puts the camera anywhere, for a capture no named view covers.
const at = (query.get("at") ?? "").split(",").map(Number);
if (at.length === 5 && at.every(Number.isFinite)) {
  camera.position.set(at[0] as number, at[1] as number, at[2] as number);
  heading = at[3] as number;
  pitch = at[4] as number;
  clearFrames = 0;
}
applyHour();
buildWorld();

/** Distance an axis has driven by time `t`: 160 m per 11 s green in every 30 s, eased, modulo a superblock. */
function driven(t: number): number {
  const cycle = Math.floor(t / 30);
  const u = Math.min(1, Math.max(0, (t - cycle * 30) / 11));
  return ((((cycle + u * u * (3 - 2 * u)) * 160) % 320) + 320) % 320;
}

/**
 * The opening is held behind the page's own background until the long
 * view has a horizon, then faded in; the glide starts with it. The panel
 * waits folded to its title while the glide plays, and opens on a click.
 */
let revealed = STILL || query.has("at") || query.has("cam");
const canvas = renderer.domElement;
if (!revealed) {
  canvas.style.opacity = "0";
  canvas.style.transition = "opacity 0.9s ease";
  overlay.el.style.maxHeight = "46px";
  overlay.el.style.overflow = "hidden";
  overlay.el.style.cursor = "pointer";
  overlay.el.title = "Show the panel";
  overlay.el.addEventListener(
    "click",
    () => {
      overlay.el.style.maxHeight = "";
      overlay.el.style.overflow = "";
      overlay.el.style.cursor = "";
      overlay.el.title = "";
    },
    { once: true },
  );
}
const openedAt = performance.now();

let last = performance.now();
let settledFrames = 0;
renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  stepCamera(dt);
  const r = rig;
  if (r && !revealed && (r.farCells.size >= 300 || r.farPending === 0 || now - openedAt > 12000)) {
    revealed = true;
    canvas.style.opacity = "1";
  }
  if (r) {
    pushPaneState(r);
    if (!r.updating) void runUpdate(r, BUDGET_MS);
    if (!r.farUpdating) void runFar(r);
    if (r.settled && clearFrames > 0) {
      clearFrames--;
      clearView(r);
      pushOut(r);
    }
  }
  // Each axis drives half a superblock on its green, then stands for the other's.
  if (!STILL) {
    const t = now / 1000;
    driveUniform.value.set(driven(t), driven(t - 15));
  }
  renderer.render(scene, camera);
  setTris(renderer.info.render.triangles.toLocaleString());
  if (r?.settled === true && clearFrames === 0 && document.body.dataset["ready"] !== "1" && ++settledFrames > 2) {
    document.body.dataset["ready"] = "1";
  }
});

/** What a capture script reads instead of scraping the panel. */
(window as unknown as { pcgCity: unknown }).pcgCity = {
  stats: () => ({
    cells: rig ? Object.fromEntries(rig.cellsByLevel) : {},
    farCells: rig ? rig.farCells.size : 0,
    farCookMs: rig && rig.farCooked > 0 ? rig.farCookMs / rig.farCooked : 0,
    position: camera.position.toArray(),
    triangles: renderer.info.render.triangles,
    calls: renderer.info.render.calls,
    nodesCooked,
    meanCookMs: cookCount > 0 ? cookMs / cookCount : 0,
    cookCount,
  }),
};
