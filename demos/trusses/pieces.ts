/** What the pieces of this page's own look like; the rest are the rig demo's drawings. */
import { type BufferGeometry, PlaneGeometry } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { CORNER_ARM, HALF, TRUSS } from "../rig/kit.js";
import { merge, pieceGeometries, truss } from "../rig/pieces.js";
import { HALF_SECTION, KIT } from "./kit.js";

/** The drawing of every piece in the kit, by its id. */
export function drawings(): Record<string, BufferGeometry> {
  const all = pieceGeometries();
  const PLATE = 0.02;
  // No plate at the border: the two halves read as one section there.
  all.half = merge(truss(0, HALF_SECTION, 3, [HALF_SECTION - PLATE]));
  all.tie = all.half;
  const arm = (): BufferGeometry[] => truss(HALF, CORNER_ARM, 1, [CORNER_ARM - PLATE]);
  all.hub = merge([
    ...truss(-HALF, HALF, 1, [-HALF + 0.024, HALF - 0.024]),
    ...arm(),
    ...arm().map((g) => g.rotateY(Math.PI)),
    ...arm().map((g) => g.rotateY(Math.PI / 2)),
    ...arm().map((g) => g.rotateY(-Math.PI / 2)),
    ...arm().map((g) => g.rotateZ(Math.PI / 2)),
    ...arm().map((g) => g.rotateZ(-Math.PI / 2)),
  ]);
  const used = new Set(KIT.pieces.map((p) => p.id));
  for (const [id, g] of Object.entries(all)) {
    if (used.has(id)) continue;
    g.dispose();
    delete all[id];
  }
  return all;
}

/** The marker of a port: a square frame round the truss, lying in the border. It faces +Z, as a port does. */
export function portGeometry(): BufferGeometry {
  const [inner, bar] = [TRUSS / 2 + 0.12, 0.09];
  const mid = inner + bar / 2;
  const sides = [0, 1, 2, 3].map((i) => new PlaneGeometry(2 * inner + 2 * bar, bar).translate(0, mid, 0).rotateZ((i * Math.PI) / 2));
  const g = mergeGeometries(sides);
  for (const s of sides) s.dispose();
  return g;
}
