/**
 * The kit: blocks to build with, and what covers them.
 *
 * Everything is in cells of one size. A block's six sides are FACE sockets, so
 * a piece can join anywhere on one, and its own sizes are an even number of
 * cells, so one block set on another keeps to the lines of the grid. A panel
 * is whole cells across and joins by the middle of one of its cells, so it
 * stays on the grid whichever way it is turned.
 */
import type { Kit, Socket, Vec3 } from "pcg-ts/rig";

export const CELL = 0.6;
/** How far a panel stands off the wall, and the gap left round it. */
export const THICK = 0.08;
export const GAP = 0.02;
/** A hatch: its frame against the wall, then the door hinged at the top of the frame. */
export const FRAME = 0.1;
export const DOOR = 0.05;
export const OPEN = 68;

type Pieces = Kit["pieces"];
type Three = readonly [number, number, number];

/** Blocks, in cells: how wide, high and deep. */
export const BLOCKS = {
  hall: [18, 10, 14],
  tower: [8, 16, 8],
  bar: [18, 6, 8],
  cube: [8, 8, 8],
  pod: [4, 4, 4],
} as const satisfies Record<string, Three>;

const UP: Vec3 = [0, 1, 0];
const OUTWARD: Vec3 = [0, 0, -1];

const SIDES: readonly (readonly [string, string, Vec3, Vec3])[] = [
  ["right", "wall", [1, 0, 0], UP],
  ["left", "wall", [-1, 0, 0], UP],
  ["front", "wall", [0, 0, 1], UP],
  ["back", "wall", [0, 0, -1], UP],
  ["top", "roof", UP, [0, 0, -1]],
  ["bottom", "under", [0, -1, 0], [0, 0, 1]],
];

function block(id: string, cells: Three): Pieces[number] {
  const size = cells.map((c) => c * CELL) as unknown as Vec3;
  const across = (a: Vec3): number => Math.abs(a[0] * size[0] + a[1] * size[1] + a[2] * size[2]);
  const faces = SIDES.map(([side, tag, out, up]): Socket => {
    // A face's corner is its lower left one seen from outside: half its size back along its +X and its `up`.
    const x: Vec3 = [up[1] * out[2] - up[2] * out[1], up[2] * out[0] - up[0] * out[2], up[0] * out[1] - up[1] * out[0]];
    const at = [0, 1, 2].map((k) => ((out[k]! - up[k]! - x[k]!) * size[k]!) / 2) as unknown as Vec3;
    return { id: side, kind: "face", tag, frame: { at, out, up }, size: [across(x), across(up)] };
  });
  return {
    id,
    tags: ["block"],
    solid: [{ center: [0, 0, 0], size }],
    sockets: [
      ...faces,
      { id: "foot", kind: "point", tag: "foot", frame: { at: [0, -size[1] / 2, 0], out: [0, -1, 0], up: [0, 0, 1] } },
      { id: "flank", kind: "point", tag: "flank", frame: { at: [0, 0, -size[2] / 2], out: OUTWARD, up: UP } },
    ],
  };
}

/** Where a panel some cells across has its middle, from the middle of its lower left cell. */
export const middle = (w: number, h: number): readonly [number, number] => [((w - 1) * CELL) / 2, ((h - 1) * CELL) / 2];

/** Panels, in cells. `trim` is cut from the right side and the top, for the angle where two walls meet. */
export const PANELS = {
  broad: { w: 3, h: 2, trim: [0, 0] },
  square: { w: 2, h: 2, trim: [0, 0] },
  window: { w: 2, h: 1, trim: [0, 0] },
  strip: { w: 2, h: 1, trim: [0, 0] },
  tile: { w: 1, h: 1, trim: [0, 0] },
  tuck: { w: 1, h: 1, trim: [1, 0] },
  nook: { w: 1, h: 1, trim: [1, 1] },
} as const;
export type PanelId = keyof typeof PANELS;

/** The size of a panel's body and its middle, off the wall along +Z. */
export function panelBox(id: PanelId): { size: Vec3; center: Vec3 } {
  const { w, h, trim } = PANELS[id];
  const cut = [trim[0] * THICK, trim[1] * THICK] as const;
  const [x, y] = middle(w, h);
  return { size: [w * CELL - GAP - cut[0], h * CELL - GAP - cut[1], THICK - 0.004], center: [x - cut[0] / 2, y - cut[1] / 2, THICK / 2] };
}

const back: Socket = { id: "back", kind: "point", tag: "back", frame: { at: [0, 0, 0], out: OUTWARD, up: UP } };
const hatchSize = 2 * CELL - GAP;
const hatchMiddle = middle(2, 2);

export const KIT: Kit = {
  name: "cladding",
  pieces: [
    ...Object.entries(BLOCKS).map(([id, cells]) => block(id, cells)),
    ...(Object.keys(PANELS) as PanelId[]).map((id) => ({ id, tags: ["panel"], solid: [panelBox(id)], sockets: [back] })),
    {
      id: "frame",
      tags: ["hatch"],
      solid: [{ center: [...hatchMiddle, FRAME / 2], size: [hatchSize, hatchSize, FRAME - 0.004] }],
      sockets: [
        back,
        {
          id: "hinge",
          kind: "point",
          tag: "hinge",
          frame: { at: [hatchMiddle[0], hatchMiddle[1] + hatchSize / 2 - 0.02, FRAME], out: [0, 0, 1], up: UP },
          // The door hangs down from here, so a turn below 0 about the way across lifts it off the wall.
          joint: { type: "hinge", axis: [1, 0, 0], min: -OPEN, max: 0, keepOut: 0.05 },
        },
      ],
    },
    {
      id: "door",
      tags: ["hatch"],
      solid: [{ center: [0, -(hatchSize - 0.06) / 2 - 0.01, 0.008 + DOOR / 2], size: [hatchSize - 0.04, hatchSize - 0.06, DOOR] }],
      sockets: [{ id: "hinge", kind: "point", tag: "door", frame: { at: [0, 0, 0], out: OUTWARD, up: UP } }],
    },
    {
      id: "plant",
      tags: ["plant"],
      solid: [{ center: [0, 0.55, 0], size: [2 * CELL, 1.1, 3 * CELL] }],
      sockets: [{ id: "foot", kind: "point", tag: "foot", frame: { at: [0, 0, 0], out: [0, -1, 0], up: [0, 0, 1] } }],
    },
  ],
};
