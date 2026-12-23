/**
 * What the pieces look like. The solver works on `kit.ts`' boxes and knows
 * nothing of this; the only agreement is that each drawing stays inside its
 * piece's boxes and lines up with its sockets.
 */
import { BoxGeometry, BufferGeometry, CylinderGeometry, Matrix4, PlaneGeometry, Quaternion, Vector3 } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { BRACKET_LENGTH, CLAMP_LENGTH, CORNER_ARM, FOOT_HEIGHT, HALF, HEAD_LENGTH, JOINER_LENGTH, POLE_LENGTH, SCREEN, SECTION_LENGTH } from "./kit.js";

const CHORD = 0.024;
const WEB = 0.011;
/** Chord centres sit this far from the truss' axis, so the tubes' outsides meet the box. */
const OFF = HALF - CHORD;

type P3 = readonly [number, number, number];

function tube(a: P3, b: P3, radius: number, sides: number): BufferGeometry {
  const from = new Vector3(...a);
  const along = new Vector3(...b).sub(from);
  const length = along.length();
  const g = new CylinderGeometry(radius, radius, length, sides, 1, true);
  const turn = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), along.divideScalar(length));
  g.applyMatrix4(new Matrix4().compose(from.addScaledVector(along, length / 2), turn, new Vector3(1, 1, 1)));
  return g;
}

const box = (size: P3, at: P3): BufferGeometry => new BoxGeometry(...size).translate(...at);

export function merge(parts: BufferGeometry[]): BufferGeometry {
  const g = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return g;
}

/** Four chords along X and a zigzag web on each face, with a plate at each end. */
export function truss(x0: number, x1: number, bays: number, plates: readonly number[]): BufferGeometry[] {
  const parts: BufferGeometry[] = [];
  const corners: readonly (readonly [number, number])[] = [[OFF, OFF], [OFF, -OFF], [-OFF, -OFF], [-OFF, OFF]];
  for (const [y, z] of corners) parts.push(tube([x0, y, z], [x1, y, z], CHORD, 8));
  const step = (x1 - x0) / bays;
  for (let f = 0; f < 4; f++) {
    const p = corners[f]!;
    const q = corners[(f + 1) % 4]!;
    for (let k = 0; k < bays; k++) {
      const [a, b] = (k + f) % 2 === 0 ? [p, q] : [q, p];
      parts.push(tube([x0 + k * step, a[0], a[1]], [x0 + (k + 1) * step, b[0], b[1]], WEB, 5));
    }
  }
  // The end frames: four short bars, so the open lattice stays open.
  for (const x of plates) {
    for (let f = 0; f < 4; f++) {
      const p = corners[f]!;
      const q = corners[(f + 1) % 4]!;
      parts.push(tube([x, p[0], p[1]], [x, q[0], q[1]], WEB * 1.6, 6));
    }
  }
  return parts;
}

const PLATE = 0.02;

function corner(side: 1 | -1): BufferGeometry {
  const arm = truss(HALF, CORNER_ARM, 1, [CORNER_ARM - PLATE]);
  const turned = arm.map((g) => g.clone().rotateY(side > 0 ? -Math.PI / 2 : Math.PI / 2));
  const straight = arm.map((g) => g.rotateY(Math.PI));
  const cube = truss(-HALF, HALF, 1, [-OFF, OFF]);
  return merge([...turned, ...straight, ...cube]);
}

/** The drawing of every piece, by its id in the kit. */
export function pieceGeometries(): Record<string, BufferGeometry> {
  const h = SECTION_LENGTH / 2;
  const j = JOINER_LENGTH / 2;
  const mast = truss(0.06, FOOT_HEIGHT, 5, [0.09, FOOT_HEIGHT - PLATE]).map((g) => g.rotateZ(Math.PI / 2));
  return {
    foot: merge([box([1, 0.06, 1], [0, 0.03, 0]).toNonIndexed(), ...mast.map((g) => g.toNonIndexed())]),
    section: merge(truss(-h, h, 5, [-h + PLATE, h - PLATE])),
    joiner: merge(truss(-j, j, 2, [-j + PLATE, j - PLATE])),
    cornerLeft: corner(1),
    cornerRight: corner(-1),
    clamp: merge(truss(0, CLAMP_LENGTH, 1, [PLATE, CLAMP_LENGTH - PLATE])),
    // A frame of truss-coloured bars; the lit faces are `screenGeometry`.
    screen: merge(
      [-1, 1].flatMap((y) => {
        const [w, at] = [SCREEN.width, (SCREEN.height / 2 - 0.05) * y];
        const bar = w / 2 - 0.05;
        return [
          box([w, 0.1, 0.1], [0, at, bar]),
          box([w, 0.1, 0.1], [0, at, -bar]),
          box([0.1, 0.1, w - 0.2], [bar, at, 0]),
          box([0.1, 0.1, w - 0.2], [-bar, at, 0]),
        ];
      }),
    ),
    bar: merge(truss(-h, h, 5, [-h + PLATE, h - PLATE])),
    bracket: merge([
      box([0.03, 0.1, 0.1], [0.015, 0, 0]),
      box([BRACKET_LENGTH - 0.03, 0.05, 0.05], [BRACKET_LENGTH / 2, 0, 0]),
      // The pin, along the axis the pole swings about.
      new CylinderGeometry(0.035, 0.035, 0.1, 14).rotateX(Math.PI / 2).translate(BRACKET_LENGTH - 0.035, 0, 0),
    ]),
    pole: merge([
      new CylinderGeometry(0.024, 0.024, POLE_LENGTH, 12).rotateZ(-Math.PI / 2).translate(POLE_LENGTH / 2, 0, 0),
      new CylinderGeometry(0.04, 0.04, 0.08, 14).rotateZ(-Math.PI / 2).translate(POLE_LENGTH - 0.04, 0, 0),
    ]),
    head: merge([
      // Base box, the two yoke arms, and the barrel between them.
      box([0.11, 0.26, 0.29], [0.055, 0, 0]),
      box([0.24, 0.07, 0.035], [0.22, 0, 0.17]),
      box([0.24, 0.07, 0.035], [0.22, 0, -0.17]),
      new CylinderGeometry(0.095, 0.11, 0.36, 16).rotateZ(-Math.PI / 2).translate(HEAD_LENGTH - 0.18, 0, 0),
    ]),
  };
}

/** The four lit faces of the screen, their v running up and their u going once round all four. */
export function screenGeometry(): BufferGeometry {
  const w = SCREEN.width - 0.06;
  const h = SCREEN.height - 0.2;
  return merge(
    [0, 1, 2, 3].map((side) => {
      const face = new PlaneGeometry(w, h).translate(0, 0, w / 2);
      const uv = face.getAttribute("uv");
      for (let i = 0; i < uv.count; i++) uv.setX(i, (uv.getX(i) + side) / 4);
      return face.rotateY((side * Math.PI) / 2);
    }),
  );
}

/** The lens, a disc on the end of the barrel facing out along +X. */
export function lensGeometry(): BufferGeometry {
  return new CylinderGeometry(0.085, 0.085, 0.006, 20).rotateZ(-Math.PI / 2).translate(HEAD_LENGTH + 0.004, 0, 0);
}

/** A beam: an open cone from the lens, one unit long, scaled in the shader. */
export function beamGeometry(): BufferGeometry {
  const g = new CylinderGeometry(1, 0.14, 1, 24, 1, true);
  // Its narrow end at the origin, opening along +X.
  return g.translate(0, 0.5, 0).rotateZ(-Math.PI / 2);
}

/** What the lens and the beam are filled with, whatever vertex shader places them. */
export const LENS_FRAGMENT = /* glsl */ `in vec3 vColour; layout(location = 0) out vec4 frag; void main() { frag = vec4(min(vColour, 1.0), 1.0); }`;
export const BEAM_FRAGMENT = /* glsl */ `
  in vec3 vColour;
  in float vAlong;
  in vec3 vNormalView;
  in vec3 vView;
  layout(location = 0) out vec4 frag;
  void main() {
    float facing = abs(dot(normalize(vNormalView), normalize(vView)));
    float fade = pow(1.0 - vAlong, 2.2) * smoothstep(0.3, 2.5, -vView.z);
    frag = vec4(vColour * facing * facing * fade * 0.2, 1.0);
  }`;

/** A cable before it is bent: x is how far along it, 0 to 1, and y, z a unit circle. The shader does the rest. */
export function cableGeometry(sides = 6, steps = 40): BufferGeometry {
  return new CylinderGeometry(1, 1, 1, sides, steps, true).translate(0, 0.5, 0).rotateZ(-Math.PI / 2);
}
