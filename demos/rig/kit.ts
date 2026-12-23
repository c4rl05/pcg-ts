/**
 * The kit: eleven pieces, as boxes and sockets, and two joints.
 *
 * Metres, Y up. A piece lies along its own X, so a socket at one end faces
 * -X and at the other +X, and every socket's `up` is the piece's own +Y
 * where it can be. This is all the solver knows of a truss: what it looks
 * like is `pieces.ts`, on the other side of the graph.
 */
import type { Kit, Socket, Vec3 } from "pcg-ts/rig";

/** A truss is this wide and high, over its tubes. */
export const TRUSS = 0.36;
export const HALF = TRUSS / 2;
export const SECTION_LENGTH = 2;
export const JOINER_LENGTH = 0.7;
/** From a corner's middle to the end of either arm. */
export const CORNER_ARM = 0.35;
export const CLAMP_LENGTH = 0.35;
export const FOOT_HEIGHT = 2;
/** The four-sided screen in the middle of the hall: how wide each side is, and how high. */
export const SCREEN = { width: 3.2, height: 1.8 } as const;
/** From the truss a swinging bar hangs under to the pin it swings on, and from the pin to the bar. */
export const BRACKET_LENGTH = 0.3;
export const POLE_LENGTH = 0.85;
/** Down a lamp's axis, from its clamp to its lens. */
export const HEAD_LENGTH = 0.56;

/** How far a pole swings and a bar turns, either way, in degrees. */
export const SWING = 12;
export const TURN = 28;

const UP: Vec3 = [0, 1, 0];
const end = (id: string, tag: string, x: number): Socket => ({
  id,
  kind: "point",
  tag,
  frame: { at: [x, 0, 0], out: [x < 0 ? -1 : 1, 0, 0], up: UP },
});

/** The four long faces of a section, each a rail a lamp or a branch can sit anywhere along. */
function sides(): Socket[] {
  const margin = 0.15;
  const length = SECTION_LENGTH - 2 * margin;
  const start = -SECTION_LENGTH / 2 + margin;
  // A rail runs along up x out, so each `up` is the one that makes that +X.
  const rail = (id: string, out: Vec3, up: Vec3): Socket => ({
    id,
    kind: "rail",
    tag: "side",
    frame: { at: [start, out[1] * HALF, out[2] * HALF], out, up },
    length,
    spacing: 0.45,
  });
  return [
    rail("over", [0, 1, 0], [0, 0, -1]),
    rail("under", [0, -1, 0], [0, 0, 1]),
    rail("front", [0, 0, 1], [0, 1, 0]),
    rail("back", [0, 0, -1], [0, -1, 0]),
  ];
}

/** A corner turning to its own +Z or -Z. Two pieces, not one turned over, so both can be level the same way up. */
function corner(id: string, side: 1 | -1): Kit["pieces"][number] {
  const arm = CORNER_ARM - HALF;
  return {
    id,
    tags: ["truss"],
    solid: [
      { center: [-arm / 2, 0, 0], size: [CORNER_ARM + HALF, TRUSS, TRUSS] },
      { center: [0, 0, side * (HALF + arm / 2)], size: [TRUSS, TRUSS, arm] },
    ],
    sockets: [
      end("a", "joint", -CORNER_ARM),
      { id: "b", kind: "point", tag: "joint", frame: { at: [0, 0, side * CORNER_ARM], out: [0, 0, side], up: UP } },
    ],
  };
}

export const KIT: Kit = {
  name: "stage-truss",
  pieces: [
    {
      id: "foot",
      tags: ["truss"],
      solid: [
        { center: [0, 0.03, 0], size: [1, 0.06, 1] },
        { center: [0, FOOT_HEIGHT / 2 + 0.03, 0], size: [TRUSS, FOOT_HEIGHT - 0.06, TRUSS] },
      ],
      sockets: [{ id: "top", kind: "point", tag: "end", frame: { at: [0, FOOT_HEIGHT, 0], out: [0, 1, 0], up: [0, 0, 1] } }],
    },
    {
      id: "section",
      tags: ["truss"],
      solid: [{ center: [0, 0, 0], size: [SECTION_LENGTH, TRUSS, TRUSS] }],
      sockets: [end("a", "end", -SECTION_LENGTH / 2), end("b", "end", SECTION_LENGTH / 2), ...sides()],
    },
    {
      id: "joiner",
      tags: ["truss"],
      solid: [{ center: [0, 0, 0], size: [JOINER_LENGTH, TRUSS, TRUSS] }],
      sockets: [end("a", "joint", -JOINER_LENGTH / 2), end("b", "joint", JOINER_LENGTH / 2)],
    },
    corner("cornerLeft", 1),
    corner("cornerRight", -1),
    {
      id: "clamp",
      tags: ["truss"],
      solid: [{ center: [CLAMP_LENGTH / 2, 0, 0], size: [CLAMP_LENGTH, TRUSS, TRUSS] }],
      sockets: [end("base", "base", -0), end("b", "joint", CLAMP_LENGTH)].map((s) =>
        s.id === "base" ? { ...s, frame: { ...s.frame, out: [-1, 0, 0] as const } } : s,
      ),
    },
    {
      id: "screen",
      tags: ["screen"],
      solid: [{ center: [0, 0, 0], size: [SCREEN.width, SCREEN.height, SCREEN.width] }],
      // An eye at each corner of its top, for a wire to lift it by.
      sockets: [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, z], i) => {
        const inset = SCREEN.width / 2 - 0.15;
        return { id: `eye${i}`, kind: "point", tag: "eye", frame: { at: [x * inset, SCREEN.height / 2, z * inset], out: [0, 1, 0], up: [0, 0, 1] } };
      }),
    },
    // What swings: a bracket on the truss, a pole that swings from it, and a
    // bar on the pole that turns. Each joint belongs to the socket it moves at,
    // its axis in that socket's frame: +Z is out of it, +Y its `up`.
    {
      id: "bracket",
      tags: ["swing"],
      solid: [{ center: [BRACKET_LENGTH / 2, 0, 0], size: [BRACKET_LENGTH, 0.1, 0.1] }],
      sockets: [
        { id: "hang", kind: "point", tag: "hang", frame: { at: [0, 0, 0], out: [-1, 0, 0], up: UP } },
        {
          id: "pin",
          kind: "point",
          tag: "pin",
          frame: { at: [BRACKET_LENGTH, 0, 0], out: [1, 0, 0], up: UP },
          // About the length of the truss it hangs from, so the bar swings across it.
          joint: { type: "hinge", axis: [1, 0, 0], min: -SWING, max: SWING, keepOut: 0.12 },
        },
      ],
    },
    {
      id: "pole",
      tags: ["swing"],
      solid: [{ center: [POLE_LENGTH / 2, 0, 0], size: [POLE_LENGTH, 0.08, 0.08] }],
      sockets: [
        { id: "top", kind: "point", tag: "top", frame: { at: [0, 0, 0], out: [-1, 0, 0], up: UP } },
        {
          id: "foot",
          kind: "point",
          tag: "turn",
          frame: { at: [POLE_LENGTH, 0, 0], out: [1, 0, 0], up: UP },
          joint: { type: "hinge", axis: [0, 0, 1], min: -TURN, max: TURN, keepOut: 0.12 },
        },
      ],
    },
    {
      id: "bar",
      tags: ["truss"],
      solid: [{ center: [0, 0, 0], size: [SECTION_LENGTH, TRUSS, TRUSS] }],
      sockets: [{ id: "mount", kind: "point", tag: "mount", frame: { at: [0, HALF, 0], out: [0, 1, 0], up: [0, 0, 1] } }, ...sides()],
    },
    {
      id: "head",
      tags: ["light"],
      solid: [
        { center: [0.06, 0, 0], size: [0.12, 0.3, 0.33] },
        { center: [0.34, 0, 0], size: [0.44, 0.23, 0.39] },
      ],
      // The room it needs to turn in, which no other lamp or truss may enter.
      clearance: [{ center: [0.38, 0, 0], size: [0.5, 0.52, 0.52] }],
      sockets: [{ id: "mount", kind: "point", tag: "mount", frame: { at: [0, 0, 0], out: [-1, 0, 0], up: UP } }],
    },
  ],
};
