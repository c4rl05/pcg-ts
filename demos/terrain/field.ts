/**
 * The landscape, as one density field.
 *
 * WHAT THIS FILE IS. Everything the terrain demo draws comes out of the
 * expression below: the far silhouette, the near rock, the colour painted
 * onto both, and every question the dressing asks of the ground ("is there
 * rock above me", "is there a wall beside me", "how far can a vine hang").
 * It is written as TEXT in the field grammar and parsed to the same JSON
 * tree a saved graph holds, for two reasons that are the same reason:
 *
 *   - an AUTHORED spec is what a worker can be sent and what the WGSL
 *     compiler accepts without `acceptDerivedSpecs`, so one definition
 *     cooks on the pool's CPUs (the contour) and on the GPU device (the
 *     paint and the site probes);
 *   - it is a function of POSITION and nothing else, so it can be
 *     instantiated at `position() + offset` as many times as a rule needs.
 *     `terrainText(shape, pos, tag)` takes the position expression for exactly
 *     that, and the probes in `levels.ts` are this text at a moved point.
 *
 * THE VALUE IS A DENSITY IN ROUGHLY METRES: positive inside rock, negative
 * in air, and near the surface about as large as the distance to it. That
 * is a design constraint rather than an accident — the cell filter, the
 * ambient-occlusion probes and the vine-length probes all read the number
 * as a distance, so every term is scaled to keep its slope near 1.
 *
 * HOW A HEIGHTMAP GETS OVERHANGS. A heightfield density is `h(x, z) - y`,
 * and no amount of noise in `h` makes it fold over. The fold comes from
 * evaluating `h` at a horizontal position that depends on HEIGHT: a warp
 * `(x, z) -> (x + wx(x, y, z), z + wz(x, y, z))`. On flat ground the warp
 * moves the sample to a place with the same height and nothing happens; on
 * a cliff it slides the face in and out as y changes, so the face leans,
 * bulges and undercuts. The strata term is the same trick with a function
 * of y alone: beds that stand proud and beds that are eaten back.
 *
 * Renderer-free: no three import, so a Node script can evaluate it.
 */
import { fieldFromJson, parseFieldText, type Field, type FieldSpec } from "pcg-ts";

/** Sea level, in world units. The water plane and every shore rule read it. */
export const SEA = 48;
/** Above this the field is air whatever else it says: a lid under the far cell's top. */
export const CEIL = 244;
/**
 * Spacing of the arch lattice. An arch is a hoop of rock standing in the
 * shallows: the field repeats one every this many metres and the coastal
 * mask keeps the few that fall just off a shore. They are AUTHORED, and
 * said to be — the tunnels make caves, and a cave only reads as an arch
 * where it happens to pierce something thin, which is too rare to promise.
 */
export const ARCH_PERIOD = 230;
/**
 * One more hoop, at a fixed place: the arch the opening fly-through passes
 * under, standing in the sound west of the cave headland. It is the same
 * expression as the lattice's, turned to face the approach and exempt from
 * the coastal mask. Under another seed it is wherever that seed's coast
 * leaves it — in open water, or built into a hill.
 */
export const HERO_ARCH: readonly [number, number] = [-380, -270];
/** Height of one terrace, and so of one cliff. */
export const TERRACE = 24;

/** What the panel can change about the shape. */
export interface TerrainShape {
  readonly seed: number;
  /** Horizontal warp amplitude in metres: 0 stands the cliffs upright. Caves and arches are separate. */
  readonly overhang: number;
  /** Tunnel radius in noise units: 0 closes every cave. The hoops standing in the shallows stay. */
  readonly caves: number;
}

export const DEFAULT_SHAPE: TerrainShape = { seed: 7, overhang: 11, caves: 0.21 };

/**
 * How much of the shape a ring's lattice can hold.
 *
 * A ledge two metres thick, contoured on a four-metre lattice, does not
 * come out thinner: it comes out as a row of disconnected flakes hanging
 * in the air. So the coarser rings are not handed the same field and left
 * to alias it — they are handed a field with the features they cannot
 * resolve taken out. `mid` halves the warp and drops the strata ripple and
 * the roughness; `far` is the plain heightfield with its stacks.
 */
export type Detail = "full" | "mid" | "far";

const n = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(5).replace(/0+$/, ""));

/**
 * The density at `pos` (a tuple-3 expression in the text grammar).
 *
 * One `let`, read top to bottom; each binding is evaluated once per
 * element however many later bindings read it.
 */
export function terrainText(
  shape: TerrainShape,
  pos = "position()",
  tag = "",
  detail: Detail = "full",
): string {
  // Every binding carries the tag, so the same expression can be instantiated
  // several times inside one outer `let` (a `let` may not re-bind a name).
  const q = `t${tag}_`;
  const s = (k: number): number => ((shape.seed * 7919 + k * 104729) >>> 0) % 16777216;
  const seabed = SEA - 20;
  const w = shape.overhang;
  const fine = detail === "full";
  const amp = detail === "full" ? w : detail === "mid" ? w * 0.5 : 0;
  const ripple = fine ? w * 0.16 : 0;
  const warped = amp > 0;
  return `let({
    ${q}p: ${pos},
    ${q}x: component(${q}p, 0),
    ${q}y: component(${q}p, 1),
    ${q}z: component(${q}p, 2),
    ${
      warped
        ? `${q}wp: vec(${q}x, ${q}y * 1.6, ${q}z),
    ${q}wa: simplexNoise({ frequency: 0.017, seed: ${s(3)}, position: ${q}wp }),
    ${q}wb: simplexNoise({ frequency: 0.017, seed: ${s(4)}, position: ${q}wp }),
    ${q}sx: ${q}x + ${n(amp)} * ${q}wa + ${n(ripple)} * sin(${q}y * 0.52 + 2.2 * sin(${q}y * 0.11)),
    ${q}sz: ${q}z + ${n(amp)} * ${q}wb + ${n(ripple)} * sin(${q}y * 0.39 + 1.7 + 2.6 * sin(${q}y * 0.07)),`
        : `${q}sx: ${q}x + 0,
    ${q}sz: ${q}z + 0,`
    }
    ${q}f: vec(${q}sx, 0, ${q}sz),
    ${q}cont: fbm(simplexNoise, { octaves: 4, frequency: 0.0011, seed: ${s(0)}, position: ${q}f }),
    ${q}land: smoothstep(-0.12, 0.3, ${q}cont),
    ${q}rid: 1 - abs(fbm(simplexNoise, { octaves: 3, frequency: 0.0034, seed: ${s(1)}, position: ${q}f })),
    ${q}hill: fbm(simplexNoise, { octaves: 2, frequency: 0.007, seed: ${s(2)}, position: ${q}f }),
    ${q}plate: smoothstep(-0.55, 0.75, fbm(simplexNoise, { octaves: 2, frequency: 0.0017, seed: ${s(12)}, position: ${q}f })),
    ${q}raw: ${q}land * (16 + 100 * ${q}plate * ${q}land + 24 * ${q}rid * ${q}rid + 7 * ${q}hill),
    ${q}st: ${q}raw / ${TERRACE},
    ${q}terr: (floor(${q}st) + smoothstep(0.84, 0.96, fract(${q}st))) * ${TERRACE},
    ${q}mesa: smoothstep(-0.35, 0.15, simplexNoise({ frequency: 0.0021, seed: ${s(5)}, position: ${q}f })),
    ${q}h: ${seabed} + lerp(${q}raw, ${q}terr, ${q}mesa * 0.92) - 175 * (1 - smoothstep(-0.55, -0.2, ${q}cont)),
    ${q}d0: (${q}h - ${q}y) * 0.72,
    ${q}f1: simplexNoise({ frequency: 0.0115, seed: ${s(6)}, position: vec(${q}sx, 0, ${q}sz) }),
    ${q}top: ${SEA + 20} + 30 * simplexNoise({ frequency: 0.0045, seed: ${s(10)}, position: vec(${q}x, 0, ${q}z) }),
    ${q}shore: smoothstep(-0.36, -0.22, ${q}cont) * (1 - smoothstep(-0.13, -0.07, ${q}cont)),
    ${q}stack: min((${q}f1 - 0.56) * 48 - (${q}y - ${SEA}) * 0.16, ${q}top - ${q}y),
    ${q}d1s: max(${q}d0, lerp(-60, ${q}stack, ${q}shore)),
    ${
      detail !== "far"
        ? `${q}ax: mod(${q}sx + 110, ${ARCH_PERIOD}) - ${ARCH_PERIOD / 2},
    ${q}az: mod(${q}sz + 70, ${ARCH_PERIOD}) - ${ARCH_PERIOD / 2},
    ${q}ay: ${q}y - ${SEA - 3},
    ${q}hoop: sqrt(${q}ax * ${q}ax + ${q}ay * ${q}ay) - 20,
    ${q}arch: 6 - sqrt(${q}hoop * ${q}hoop + ${q}az * ${q}az),
    ${q}surf: smoothstep(-0.3, -0.21, ${q}cont) * (1 - smoothstep(-0.12, -0.05, ${q}cont)),
    ${q}hx: ${q}sx - ${HERO_ARCH[0]},
    ${q}hz: ${q}sz - ${HERO_ARCH[1]},
    ${q}hhoop: sqrt(${q}hz * ${q}hz + ${q}ay * ${q}ay) - 27,
    ${q}hero: 6.5 - sqrt(${q}hhoop * ${q}hhoop + ${q}hx * ${q}hx),
    ${q}d1: max(max(${q}d1s, lerp(-60, ${q}arch, ${q}surf)), ${q}hero),`
        : `${q}d1: ${q}d1s + 0,`
    }
    ${
      detail !== "far"
        ? `${q}tp: vec(${q}x, ${q}y * 2.3, ${q}z),
    ${q}ta: simplexNoise({ frequency: 0.0105, seed: ${s(7)}, position: ${q}tp }),
    ${q}tb: simplexNoise({ frequency: 0.0105, seed: ${s(8)}, position: ${q}tp }),
    ${q}zone: smoothstep(${SEA - 11}, ${SEA - 2}, ${q}y) * (1 - smoothstep(${SEA + 30}, ${SEA + 54}, ${q}y)),
    ${q}karst: smoothstep(-0.05, 0.35, simplexNoise({ frequency: 0.0028, seed: ${s(9)}, position: vec(${q}x, 0, ${q}z) })),
    ${q}d2: min(${q}d1, (sqrt(${q}ta * ${q}ta + ${q}tb * ${q}tb) - ${n(shape.caves)} * ${q}zone * ${q}karst) * 46)${
      fine ? ` + 1.0 * fbm(simplexNoise, { octaves: 2, frequency: 0.05, seed: ${s(11)}, position: ${q}p })` : " + 0"
    }`
        : `${q}d2: ${q}d1 + 0`
    }
  }, min(${q}d2, ${CEIL} - ${q}y))`;
}

/**
 * The ground height at `(x, z)`: the same height function the density is
 * built on, with the warp off. It is the far-detail expression cut short
 * at its `h` binding, so there is one definition of the land and this is a
 * view of it. The outer rings place their trees with it, because a pooled
 * level has no mesh to sample that it could afford to.
 */
export function heightText(shape: TerrainShape, x: string, z: string, tag: string): string {
  const q = `t${tag}_`;
  const full = terrainText(shape, `vec(${x}, 0, ${z})`, tag, "far");
  const cut = full.indexOf(`${q}d0:`);
  const head = full.slice(0, cut).trimEnd().replace(/,$/, "");
  // `y` is bound by the head and read only past the cut; the grammar
  // refuses an unread binding, so it is read here for nothing.
  return `${head} }, ${q}h + 0 * ${q}y)`;
}

/** The parsed tree for `terrainText`: what a graph param and a patch carry. */
export function terrainSpec(shape: TerrainShape, pos?: string): FieldSpec {
  return parseFieldText(terrainText(shape, pos));
}

/** The density as a live field, for the host's own probes (camera, cell filter). */
export function terrainField(shape: TerrainShape): Field<1> {
  return fieldFromJson(terrainSpec(shape)) as Field<1>;
}
