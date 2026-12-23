/**
 * What the pieces look like. The solver knows only `kit.ts`' boxes; each
 * drawing stays inside its piece's box.
 */
import { BoxGeometry, type BufferGeometry } from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { Vec3 } from "pcg-ts/rig";
import { BLOCKS, CELL, type PanelId, PANELS, panelBox, KIT } from "./kit.js";

const box = (size: Vec3, at: Vec3): BufferGeometry => new BoxGeometry(size[0], size[1], size[2]).translate(at[0], at[1], at[2]);
const slab = (size: Vec3, at: Vec3): BufferGeometry =>
  new RoundedBoxGeometry(size[0], size[1], size[2], 1, Math.min(0.014, size[0] / 4, size[1] / 4, size[2] / 4)).translate(at[0], at[1], at[2]);

function merge(parts: BufferGeometry[]): BufferGeometry {
  const flat = parts.map((p) => (p.index === null ? p : p.toNonIndexed()));
  const g = mergeGeometries(flat);
  for (const p of [...parts, ...flat]) p.dispose();
  return g;
}

/** Four bars round the edge of a box, as deep as it is. */
function rim(size: Vec3, at: Vec3, bar: number): BufferGeometry[] {
  const [w, h, d] = size;
  return [
    box([w, bar, d], [at[0], at[1] + (h - bar) / 2, at[2]]),
    box([w, bar, d], [at[0], at[1] - (h - bar) / 2, at[2]]),
    box([bar, h - 2 * bar, d], [at[0] - (w - bar) / 2, at[1], at[2]]),
    box([bar, h - 2 * bar, d], [at[0] + (w - bar) / 2, at[1], at[2]]),
  ];
}

const solidOf = (id: string): { size: Vec3; center: Vec3 } => {
  const s = KIT.pieces.find((p) => p.id === id)!.solid[0]!;
  return { size: s.size as Vec3, center: s.center as Vec3 };
};

export type Look = "wall" | "panel" | "metal" | "glass" | "door" | "plant";

/** Every piece as one or two drawings, each with the look it takes. */
export function pieceParts(): Record<string, readonly { readonly look: Look; readonly geometry: BufferGeometry }[]> {
  const out: Record<string, { look: Look; geometry: BufferGeometry }[]> = {};
  for (const [id, cells] of Object.entries(BLOCKS)) out[id] = [{ look: "wall", geometry: box(cells.map((c) => c * CELL) as unknown as Vec3, [0, 0, 0]) }];
  for (const id of Object.keys(PANELS) as PanelId[]) {
    const { size, center } = panelBox(id);
    if (id === "window") {
      out[id] = [
        { look: "metal", geometry: merge(rim(size, center, 0.045)) },
        { look: "glass", geometry: box([size[0] - 0.09, size[1] - 0.09, 0.02], [center[0], center[1], 0.03]) },
      ];
    } else out[id] = [{ look: "panel", geometry: slab(size, center) }];
  }
  const frame = solidOf("frame");
  // The opening behind the door is dark: its back plate is the wall's own look.
  out["frame"] = [
    { look: "metal", geometry: merge(rim(frame.size, frame.center, 0.06)) },
    { look: "wall", geometry: box([frame.size[0] - 0.12, frame.size[1] - 0.12, 0.02], [frame.center[0], frame.center[1], 0.015]) },
  ];
  const door = solidOf("door");
  out["door"] = [{ look: "door", geometry: slab(door.size, door.center) }];
  const { size, center } = solidOf("plant");
  const parts = [box([size[0], size[1] * 0.82, size[2]], [center[0], size[1] * 0.41, center[2]])];
  // Louvres along both long sides' tops, inside the box.
  for (let i = 0; i < 6; i++) parts.push(box([size[0] * 0.86, size[1] * 0.16, size[2] / 14], [center[0], size[1] * 0.9, center[2] + ((i - 2.5) / 6) * size[2] * 0.9]));
  out["plant"] = [{ look: "plant", geometry: merge(parts) }];
  return out;
}
