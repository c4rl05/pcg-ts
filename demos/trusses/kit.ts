/**
 * The kit: the rig demo's section, joiner, corners and lamp, its bar on a
 * pole that swings, and three pieces of this page's own.
 *
 * THE LATTICE IS WHAT LETS RUNS MEET. A run of truss is a section, a joint, a
 * section, a joint. The joint is 0.7 m whether it is a joiner or a corner, and
 * the middle of either is 0.35 m from both sections it holds. So the middles
 * of joints are 2 + 0.7 = 2.7 m apart whichever way a run turns, and every
 * joint of every run stands on one cubic lattice of 2.7 m: `PITCH`. Two runs
 * that come face to face then meet exactly, and `rigLink` can close them.
 *
 * THE BLOCK IS CHOSEN FROM IT. A border cuts a section in the middle, so the
 * joints nearest to it are half a pitch away on either side, and a block a
 * whole number of pitches long holds whole cells of the lattice. Eight of
 * them is 21.6 m. The ports are tried with `at: { cells: PITCH }`, the middle
 * of each cell of a face, which is where the lattice's lines cross it. No line
 * of the lattice lies in a border, so a run beside one stands as near to it as
 * to the next run, and the spacing does not change where two blocks meet.
 */
import { type Kit, type Socket, type Vec3, registerKit } from "pcg-ts/rig";
import { CORNER_ARM, HALF, JOINER_LENGTH, KIT as RIG_KIT, SECTION_LENGTH, TRUSS } from "../rig/kit.js";

export const PITCH = SECTION_LENGTH + JOINER_LENGTH;
export const CELLS = 8;
export const BLOCK = CELLS * PITCH;
/** What a border leaves of a section, on each side. */
export const HALF_SECTION = SECTION_LENGTH / 2;

/**
 * What a section's solid is short of its sockets, at each end. The last section
 * between two runs has to fit a gap of exactly its own length, and poses are
 * stored as f32: without a millimetre to spare, about half of them came out
 * a rounding error too long and were refused as an overlap.
 */
const PLAY = 0.001;

const KEPT = ["joiner", "cornerLeft", "cornerRight", "bracket", "pole", "bar", "head"];
const kept = RIG_KIT.pieces.filter((p) => KEPT.includes(p.id));
const section = {
  ...RIG_KIT.pieces.find((p) => p.id === "section")!,
  solid: [{ center: [0, 0, 0] as Vec3, size: [SECTION_LENGTH - 2 * PLAY, TRUSS, TRUSS] as Vec3 }],
};

const out = (axis: number, side: 1 | -1): Vec3 => [0, 1, 2].map((a) => (a === axis ? side : 0)) as unknown as Vec3;

/** Half a section: the piece at a port. Its `border` end is where the block ends, and the next block's begins. */
const halfSection = (id: string, tag: string): Kit["pieces"][number] => ({
  id,
  tags: ["truss"],
  solid: [{ center: [HALF_SECTION / 2, 0, 0], size: [HALF_SECTION - 2 * PLAY, TRUSS, TRUSS] }],
  sockets: [
    { id: "border", kind: "point", tag: "border", frame: { at: [0, 0, 0], out: [-1, 0, 0], up: [0, 1, 0] } },
    { id: "b", kind: "point", tag, frame: { at: [HALF_SECTION, 0, 0], out: [1, 0, 0], up: [0, 1, 0] } },
  ],
});
/** For a trunk, which grows on from it at once. */
const half = halfSection("half", "end");
/** For a branch that crosses. It looks the same, and waits for the trunk it is to meet. */
const tie = halfSection("tie", "tie");

/** The arms of a hub that a run going through it does not use. */
const spur = (id: string, axis: 1 | 2, side: 1 | -1): Socket => ({
  id,
  kind: "point",
  tag: "spur",
  frame: { at: out(axis, side).map((c) => c * CORNER_ARM) as unknown as Vec3, out: out(axis, side), up: axis === 1 ? [0, 0, 1] : [0, 1, 0] },
});

/** A joint with six ways out. As long as a joiner, so it stands in one's place. */
const hub: Kit["pieces"][number] = {
  id: "hub",
  tags: ["truss"],
  solid: [
    { center: [0, 0, 0], size: [JOINER_LENGTH, TRUSS, TRUSS] },
    ...([1, 2] as const).flatMap((axis) =>
      ([1, -1] as const).map((side) => ({
        center: out(axis, side).map((c) => (c * (HALF + CORNER_ARM)) / 2) as unknown as Vec3,
        size: [0, 1, 2].map((a) => (a === axis ? CORNER_ARM - HALF : TRUSS)) as unknown as Vec3,
      })),
    ),
  ],
  sockets: [
    { id: "a", kind: "point", tag: "joint", frame: { at: [-CORNER_ARM, 0, 0], out: [-1, 0, 0], up: [0, 1, 0] } },
    { id: "b", kind: "point", tag: "joint", frame: { at: [CORNER_ARM, 0, 0], out: [1, 0, 0], up: [0, 1, 0] } },
    spur("top", 1, 1),
    spur("bottom", 1, -1),
    spur("front", 2, 1),
    spur("back", 2, -1),
  ],
};

export const KIT: Kit = { name: "endless-truss", pieces: [section, ...kept, half, tie, hub] };
// By name in the graph: a kit written into it would be sent, hashed and checked again by every pass of every block.
registerKit(KIT);
