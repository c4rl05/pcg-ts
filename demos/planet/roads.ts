/**
 * The roads between towns, from high up.
 *
 * The planet level settles them (`planRoads` in `levels.ts`) and publishes
 * the result as `roads`: a bare cloud of samples no more than 40 u apart,
 * each carrying `seg` = (its x, its z, the run's unit direction x, z) and
 * `step`, the length of road it stands for. From the district level down
 * the graphs lay those samples as slabs. Above it a road is 7 u of a mesh
 * whose vertices are 62 to 1000 u apart, which no vertex colour can hold:
 * painted there it was a grey scar up to 450 u wide.
 *
 * So the page draws the SAME SAMPLES as a ribbon: one quad per sample,
 * along its direction and `step` long, widened in the vertex shader to
 * whichever is larger of the road's real width and two pixels. Nothing
 * about where a road runs is decided here. The ribbon tests no depth (the
 * coarse meshes under it are approximations of the ground it was laid
 * on, and would cut it into dashes), so it hides itself round the limb by
 * the same facing term the clouds use, and it dissolves where the
 * district level, which lays its own, has arrived.
 */
import { BufferAttribute, BufferGeometry, DoubleSide, Mesh, MeshBasicMaterial } from "three";
import { bendMaterial, type Hole } from "./bend.js";
import { PLANET_RADIUS, ROAD_COLOR } from "./fields.js";

const R = PLANET_RADIUS;

/** One road sample, in flat coordinates, with the ground height under it. */
export interface RoadSample {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly tx: number;
  readonly tz: number;
  readonly step: number;
}

export interface Roads {
  readonly mesh: Mesh;
  set(samples: readonly RoadSample[]): void;
  /** 0 hides the ribbon, 1 shows it whole. */
  setFade(fade: number): void;
  /** Width of the ribbon in world units. */
  setWidth(width: number): void;
}

/** `region` is the disc the district level has arrived in: the ribbon stops there. */
export function createRoads(region: Hole): Roads {
  const fade = { value: 0 };
  const width = { value: 7 };
  const material = bendMaterial(
    new MeshBasicMaterial({
      color: 0xffffff,
      side: DoubleSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }),
    {
      extend: {
        key: "roads",
        apply(shader) {
          shader.uniforms["uRoadFade"] = fade;
          shader.uniforms["uRoadWidth"] = width;
          shader.uniforms["uRegionCenter"] = region.center;
          shader.uniforms["uRegionRadius"] = region.radius;
          shader.uniforms["uRegionRing"] = region.ring;
          shader.vertexShader = shader.vertexShader
            .replace("#include <common>", "#include <common>\nattribute vec3 aAcross;\nuniform float uRoadWidth;")
            .replace("#include <begin_vertex>", "vec3 transformed = position + aAcross * ( uRoadWidth * 0.5 );");
          shader.fragmentShader = shader.fragmentShader
            .replace(
              "#include <clipping_planes_pars_fragment>",
              "#include <clipping_planes_pars_fragment>\nuniform float uRoadFade;\nuniform vec2 uRegionCenter;\nuniform float uRegionRadius;\nuniform float uRegionRing;",
            )
            .replace(
              "#include <color_fragment>",
              /* glsl */ `#include <color_fragment>
              {
                vec3 rn = bendNormal( vFlat );
                vec3 rw = rn * ${R.toFixed(1)} - vec3( 0.0, ${R.toFixed(1)}, 0.0 );
                float facing = dot( normalize( cameraPosition - rw ), rn );
                // The road's one colour, as the sun leaves it on the ground:
                // this material is unlit, and drawn at full value a road
                // is a white wire across the map.
                diffuseColor.rgb = vec3( ${ROAD_COLOR.map((c) => (c * 0.74).toFixed(3)).join(", ")} );
                diffuseColor.a *= uRoadFade * smoothstep( 0.02, 0.2, facing )
                  * ( 1.0 - bendArrive( distance( vFlat, uRegionCenter ), uRegionRadius, uRegionRing ) );
              }`,
            );
        },
      },
    },
  );
  const mesh = new Mesh(new BufferGeometry(), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 4.5;
  mesh.visible = false;
  let count = 0;
  let shown = 0;
  return {
    mesh,
    set(samples) {
      const n = samples.length;
      const position = new Float32Array(n * 12);
      const across = new Float32Array(n * 12);
      const index = new Uint32Array(n * 6);
      for (let i = 0; i < n; i++) {
        const s = samples[i];
        const half = s.step / 2;
        // Corners: behind-left, behind-right, ahead-left, ahead-right.
        for (let c = 0; c < 4; c++) {
          const along = c < 2 ? -half : half;
          const side = c % 2 === 0 ? -1 : 1;
          const o = (i * 4 + c) * 3;
          position[o] = s.x + s.tx * along;
          position[o + 1] = s.y;
          position[o + 2] = s.z + s.tz * along;
          across[o] = s.tz * side;
          across[o + 1] = 0;
          across[o + 2] = -s.tx * side;
        }
        index.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 2, i * 4 + 1, i * 4 + 3], i * 6);
      }
      mesh.geometry.dispose();
      const geo = new BufferGeometry();
      geo.setAttribute("position", new BufferAttribute(position, 3));
      geo.setAttribute("aAcross", new BufferAttribute(across, 3));
      geo.setIndex(new BufferAttribute(index, 1));
      mesh.geometry = geo;
      count = n;
      mesh.visible = count > 0 && shown > 0.002;
    },
    setFade(value) {
      shown = value;
      fade.value = value;
      mesh.visible = count > 0 && value > 0.002;
    },
    setWidth(value) {
      width.value = value;
    },
  };
}
