/**
 * `rigLink`: what a link may touch, which pairs a rule takes, closures, and
 * what may not change when one is added. Every curve here is the tests' own
 * catenary and every distance is brute force over its samples.
 */
import { describe, expect, it } from "vitest";
import { type Geometry, setPolylineTopology } from "../data/index.js";
import { linkCurve } from "./catenary.js";
import type { Kit, Vec3 } from "./kit.js";
import type { RigLinkRule } from "./linkRules.js";
import {
  bodyCloud,
  type Link,
  type LinkResult,
  PIPES,
  PIPE_RULES,
  type Piece,
  type Quat,
  RODS,
  ROD_RULES,
  type Root,
  type VolumeBox,
  add,
  attach,
  axisQuats,
  boxesOf,
  columnsOf,
  curveBox,
  curveCurve,
  grow,
  hang,
  kitSocket,
  link,
  linkConflicts,
  linkRows,
  norm,
  path,
  pointIn,
  poseOf,
  randomQuat,
  readLinks,
  readPieces,
  rng,
  roots,
  samplesOf,
  shuffleRig,
  shuffled,
  socketOf,
  volumeBox,
  volumeCloud,
  worldSocket,
} from "./rig.testsupport.js";

const linksOf = (r: LinkResult | Geometry, kit: Kit): Link[] => {
  const geo = "rig" in r ? r.rig : r;
  return readLinks(geo, readPieces(geo, kit));
};

/** A small ball with one socket on each side: rigs whose every distance can be worked out by hand. */
const BALLS: Kit = {
  name: "test-balls",
  pieces: [
    {
      id: "ball",
      tags: ["ball"],
      solid: [{ center: [0, 0, 0], size: [0.1, 0.1, 0.1] }],
      sockets: [
        kitSocket.point("px", "x", [0.05, 0, 0], [1, 0, 0], [0, 1, 0]),
        kitSocket.point("nx", "nx", [-0.05, 0, 0], [-1, 0, 0], [0, 1, 0]),
        kitSocket.point("down", "down", [0, -0.05, 0], [0, -1, 0], [0, 0, 1]),
        kitSocket.point("up", "up", [0, 0.05, 0], [0, 1, 0], [0, 0, 1]),
      ],
    },
    {
      id: "wall",
      tags: ["wall"],
      solid: [{ center: [0, 0, 0], size: [0.2, 4, 4] }],
      sockets: [kitSocket.point("s", "wall", [0.1, 0, 0], [1, 0, 0], [0, 1, 0])],
    },
    {
      id: "haze",
      tags: ["haze"],
      solid: [],
      clearance: [{ center: [0, 0, 0], size: [0.2, 4, 4] }],
      sockets: [kitSocket.point("s", "haze", [0.1, 0, 0], [1, 0, 0], [0, 1, 0])],
    },
    {
      id: "plate",
      tags: ["plate"],
      solid: [{ center: [0, 0.5, 0], size: [4, 1, 0.2] }],
      sockets: [kitSocket.rail("face", "face", [-2, 0.5, 0.1], [0, 0, 1], [0, 1, 0], 4)],
    },
    { id: "nub", tags: ["nub"], solid: [{ center: [0, 0, 0.2], size: [0.1, 0.1, 0.4] }], sockets: [kitSocket.point("m", "nub", [0, 0, 0], [0, 0, -1], [0, 1, 0])] },
  ],
};
const balls = (...at: Vec3[]): Geometry => roots(at.map((p, i) => ({ type: "ball", at: p, seed: i })));
const DOWN = { from: { socket: "down" } } as const;
const ballLink = (rule: RigLinkRule, at: Vec3[], seed = 1): Promise<LinkResult> => link({ kit: BALLS, rules: [rule] }, balls(...at), seed);
/** The ends of each link, as the x of the balls. */
const spans = (r: LinkResult): string[] => linksOf(r, BALLS).map((l) => [l.a.pose.p[0], l.b.pose.p[0]].sort((a, b) => a - b).join("-")).sort();
const reasons = (r: LinkResult): string[] => Array.from({ length: r.rejects.pointCount }, (_, i) => r.rejects.attrs.point.require("reason").getString(i));

// ---- the rigs the brute force runs over

interface Scene {
  readonly name: string;
  readonly kit: Kit;
  readonly rig: Geometry;
  readonly volumes: readonly VolumeBox[];
  readonly rules: readonly RigLinkRule[];
  /** What f32 positions this far out can hide. */
  readonly tolerance: number;
}

const CABLES: readonly RigLinkRule[] = [
  { name: "cables", from: { tag: "side" }, distance: [0.8, 5], slack: [0.01, 0.5], radius: 0.025, sameRun: false },
  { name: "braces", kind: "brace", from: { tag: "end" }, distance: [0.4, 4], radius: 0.04 },
  { name: "tight", from: { tag: ["end", "side"] }, at: { every: 0.9 }, distance: [0.3, 6], slack: 0.02, radius: 0.01, pick: "random" },
];
const ROD_LINKS: readonly RigLinkRule[] = [
  { name: "cables", from: { tag: "end" }, distance: [0.4, 5], slack: [0, 0.6], radius: 0.02 },
  { name: "braces", kind: "brace", from: { tag: ["end", "hub"] }, distance: [0.3, 4], radius: 0.03 },
];

async function scene(name: string, seed: number, turned: boolean, at: Vec3, tolerance = 3e-4): Promise<Scene> {
  const r = rng(seed);
  const rods = name.startsWith("rods");
  const kit = rods ? RODS : PIPES;
  const list: Root[] = Array.from({ length: rods ? 6 : 5 }, (_, i) => ({
    type: rods ? "hub" : "straight",
    at: add(at, [(i % 3) * 4 + r(), Math.floor(i / 3) * 3 + r(), r() * 4]) as Vec3,
    rot: turned ? randomQuat(r) : ([0, 0, 0, 1] as Quat),
    seed: i,
  }));
  let rig = (await grow({ kit, rules: (rods ? ROD_RULES : PIPE_RULES).map((x) => ({ ...x, maxDepth: rods ? 4 : 3 })) }, roots(list), seed, false)).rig;
  if (!rods) rig = (await attach({ kit, rules: [{ from: { tag: "side" }, at: { random: 1 }, chance: 0.4, place: [{ piece: "lamp", socket: "mount" }] }] }, rig, seed + 1, false)).rig;
  const volumes: VolumeBox[] = [
    { at: add(at, [3, 1, 2]), size: [1.5, 1.5, 1.5], rot: turned ? randomQuat(r) : undefined, tag: "stage" },
    { at: add(at, [6, 2, 1]), size: [1, 3, 1], rot: turned ? randomQuat(r) : undefined, tag: "mine" },
    { at: add(at, [1, 3, 3]), size: [1, 1, 2], kind: "sweep", body: [0, 9] },
  ];
  return { name, kit, rig, volumes, rules: rods ? ROD_LINKS : CABLES, tolerance };
}

const SCENES: readonly (() => Promise<Scene>)[] = [
  () => scene("pipes square 1", 1, false, [0, 0, 0]),
  () => scene("pipes turned 5", 5, true, [0, 0, 0]),
  () => scene("rods 9", 9, true, [0, 0, 0]),
  // A quarter of a millimetre an ulp out here.
  () => scene("pipes far 12", 12, true, [3000, -500, 2500], 3e-3),
  () => scene("rods far 14", 14, true, [-2000, 700, 3500], 3e-3),
];

describe("nothing is passed through", () => {
  it("every link keeps clear of every box, volume and link along its true curve, and what grows later keeps clear of it", { timeout: 60_000 }, async () => {
    let drawn = 0;
    let grown = 0;
    let hitLinks = 0;
    for (const make of SCENES) {
      const s = await make();
      const r = await link({ kit: s.kit, rules: s.rules, claims: ["mine"] }, { rig: s.rig, volumes: volumeCloud(s.volumes) }, 5);
      const pieces = readPieces(r.rig, s.kit);
      const links = readLinks(r.rig, pieces);
      const o = { volumes: s.volumes, claims: ["mine"], tolerance: s.tolerance };
      expect(linkConflicts(links, pieces, o), s.name).toEqual([]);
      drawn += links.length;
      expect(links.length, s.name).toBeGreaterThan(5);
      for (const l of links) expect(l.a).not.toBe(l.b);

      const more = await grow({ kit: s.kit, rules: s.kit === RODS ? ROD_RULES : PIPE_RULES, maxPieces: 60 }, r.rig, 77);
      const last = s.kit === RODS ? more : await attach({ kit: s.kit, rules: [{ from: { tag: "side" }, at: { random: 2 }, place: [{ piece: "lamp", socket: "mount" }] }] }, more.rig, 78);
      const after = readPieces(last.rig, s.kit);
      grown += after.length - pieces.length;
      // Only the new pieces: the volumes were not given to these passes.
      expect(linkConflicts(readLinks(last.rig, after), after, { tolerance: s.tolerance }), `${s.name}, after`).toEqual([]);
      // A candidate refused for a link does come that near to it.
      const curves = new Map(links.map((l) => [l.id, { l, points: samplesOf(l, 0.01) }]));
      for (const { rejects } of new Set([more, last])) {
        const pts = rejects!.attrs.point;
        const row = (name: string, i: number, n: number): number[] => Array.from(pts.require(name).data.subarray(i * n, i * n + n));
        for (let i = 0; i < rejects!.pointCount; i++) {
          if (pts.require("hitKind").getString(i) !== "link") continue;
          hitLinks++;
          if (hitLinks % 5 !== 0) continue;
          const type = s.kit.pieces.find((t) => t.id === pts.require("pieceType").getString(i))!;
          const { l, points } = curves.get(row("hitId", i, 2).join())!;
          const pose = poseOf(row("P", i, 3) as unknown as Vec3, row("rot", i, 4) as unknown as Quat);
          expect(Math.min(...boxesOf("", type, pose).map((b) => curveBox(points, b.box))), `${s.name} grown reject ${i}`).toBeLessThan(l.radius + 0.0105 + s.tolerance);
        }
      }
    }
    expect(drawn).toBeGreaterThan(120);
    expect(grown).toBeGreaterThan(60);
    expect(hitLinks).toBeGreaterThan(20);
  });

  it("the check can fail: a longer cable, a thicker one, a moved piece and a crossing link are all reported", async () => {
    const s = await SCENES[0]();
    const r = await link({ kit: s.kit, rules: s.rules }, { rig: s.rig, volumes: volumeCloud(s.volumes) }, 5);
    const pieces = readPieces(r.rig, s.kit);
    const links = readLinks(r.rig, pieces);
    const found = (l: readonly Link[], p: readonly Piece[] = pieces): number => linkConflicts(l, p, { volumes: s.volumes }).length;
    expect(found(links)).toBe(0);
    expect(found(links.map((l) => ({ ...l, rest: l.rest * 1.8 })))).toBeGreaterThan(5);
    expect(found(links.map((l) => ({ ...l, radius: l.radius + 0.01 })))).toBeGreaterThan(5);
    expect(found([...links, { ...links[0], id: "again" }])).toBeGreaterThan(0);
    expect(found(links, pieces.map((p) => (p === links[0].a ? { ...p, pose: { ...p.pose, p: add(p.pose.p, [0, 0.05, 0.05]) } } : p)))).toBeGreaterThan(0);
  });

  it("a refusal names what is in the way, and a place left open has nowhere free to go", { timeout: 60_000 }, async () => {
    let judged = 0;
    let openPairs = 0;
    for (const make of SCENES.slice(0, 3)) {
      const s = await make();
      const rods = s.kit === RODS;
      const radius = 0.025;
      const rule: RigLinkRule = { from: { tag: rods ? "end" : "side" }, distance: [0.8, 4], slack: 0.15, radius, tries: 65536 };
      const r = await link({ kit: s.kit, rules: [rule] }, { rig: s.rig, volumes: volumeCloud(s.volumes) }, 5);
      const pieces = readPieces(r.rig, s.kit);
      const byId = new Map(pieces.map((p) => [p.id, p]));
      const links = readLinks(r.rig, pieces);
      const linkById = new Map(links.map((l) => [l.id, l]));
      const tie = (p: Piece, id: string): Vec3 => {
        const socket = socketOf(p.type, id);
        const w = worldSocket(p.pose, socket, (socket.length ?? 0) / 2);
        return add(w.at, w.out, radius);
      };
      // What the solver may add to a cable: how far its chords stray.
      const slop = 0.0105;
      const curveOf = (a: Vec3, b: Vec3): Vec3[] => samplesOf({ kind: "cable", from: a, to: b, rest: norm(add(b, a, -1)) * 1.15 }, 0.01);
      const pts = r.rejects.attrs.point;
      const str = (n: string, i: number): string => pts.require(n).getString(i);
      const id = (n: string, i: number): string => Array.from(pts.require(n).data.subarray(i * 2, i * 2 + 2)).join();
      expect(r.rejects.pointCount).toBeGreaterThan(20);
      for (let i = 0; i < r.rejects.pointCount; i++) {
        if (str("reason", i) === "no pair") {
          expect(id("toId", i)).toBe("0,0");
          continue;
        }
        expect(str("reason", i)).toBe("overlap");
        const [a, b] = [tie(byId.get(id("fromId", i))!, str("fromSocket", i)), tie(byId.get(id("toId", i))!, str("toSocket", i))];
        expect(pts.require("distance").data[i]).toBeCloseTo(norm(add(b, a, -1)), 2);
        expect(norm(add([0, 1, 2].map((k) => pts.require("P").data[i * 3 + k]) as unknown as Vec3, add(a, b).map((v) => v / 2) as unknown as Vec3, -1))).toBeLessThan(2e-3);
        const curve = curveOf(a, b);
        const kind = str("hitKind", i);
        let near = Infinity;
        if (kind === "piece") {
          const p = byId.get(id("hitId", i))!;
          near = Math.min(...boxesOf(p.id, p.type, p.pose).map((x) => curveBox(curve, x.box)));
        } else if (kind === "link") {
          const l = linkById.get(id("hitId", i))!;
          near = curveCurve(curve, samplesOf(l), 1) - l.radius - slop;
        } else {
          near = Math.min(...s.volumes.filter((v) => (v.kind ?? "reserved") === kind).map((v) => curveBox(curve, volumeBox(v))));
        }
        expect(near, `${s.name} reject ${i} ${kind}`).toBeLessThan(radius + slop);
        judged++;
      }
      // Every pair of open places the rule would take, against the finished rig.
      const ends = links.flatMap((l) => [l.from, l.to]);
      const taken = (p: Piece, socket: string): boolean => p.ownSocket === socket || pieces.some((c) => c.parent === p.id && c.parentSocket === socket);
      const places = pieces.flatMap((p) =>
        p.type.sockets.filter((k) => k.tag === (rods ? "end" : "side") && (k.kind === "rail" || !taken(p, k.id))).map((k) => ({ p, at: tie(p, k.id) })));
      const open = places.filter((q) => !ends.some((e) => norm(add(e, q.at, -1)) < 5e-3));
      expect(open.length, s.name).toBe(r.open);
      const boxes = [...pieces.flatMap((p) => boxesOf(p.id, p.type, p.pose).map((b) => b.box)), ...s.volumes.map(volumeBox)];
      const others = links.map((l) => ({ l, points: samplesOf(l, 0.05) }));
      for (let i = 0; i < open.length; i++) {
        for (let j = i + 1; j < open.length; j++) {
          const d = norm(add(open[i].at, open[j].at, -1));
          if (open[i].p === open[j].p || d < 0.801 || d > 3.999) continue;
          const curve = curveOf(open[i].at, open[j].at);
          const free = boxes.every((b) => curveBox(curve, b, 0.1) >= radius - 1e-5) && others.every((o) => curveCurve(curve, o.points, 0.1) >= radius + o.l.radius + slop * 2);
          // Free but for a graze: the solver reads its chords thicker by their stray.
          if (free && boxes.every((b) => curveBox(curve, b, 0.1) >= radius + slop || curveBox(curve.slice(10, -10), b, 0.1) >= radius + slop)) {
            expect.unreachable(`${s.name}: ${open[i].p.id} and ${open[j].p.id} could be joined`);
          }
          openPairs++;
        }
      }
    }
    expect(judged).toBeGreaterThan(300);
    expect(openPairs).toBeGreaterThan(30);
  });
});

// ---- one key at a time

const X = { fn: "component", args: [{ fn: "position" }], index: 0 } as never;
const fn = (name: string, ...args: unknown[]): never => ({ fn: name, args }) as never;
/** Socket to socket along +X, facing, so the pair's outer two are never tried. */
const ACROSS = { from: { socket: "px" }, to: { socket: "nx" }, facing: 80 } as const;
/** `n` pairs of balls a metre apart, ten metres from the next pair along Z, at the x given. */
const pairs = (n: number, x: (i: number) => number = () => 0, gap = 1): Vec3[] =>
  Array.from({ length: n }, (_, i) => [[x(i), 0, i * 10], [x(i) + gap + 0.1, 0, i * 10]] as Vec3[]).flat();

describe("rules", () => {
  it("distance is between the two ties, both bounds included", async () => {
    const at: Vec3[] = [[0, 0, 0], [3, 0, 0], [7.5, 0, 0]];
    expect(spans(await ballLink({ ...DOWN, distance: [3, 3] }, at))).toEqual(["0-3"]);
    expect(spans(await ballLink({ ...DOWN, distance: [4.5, 4.5] }, at))).toEqual(["3-7.5"]);
    expect(spans(await ballLink({ ...DOWN, distance: [7.5, 100] }, at))).toEqual(["0-7.5"]);
    const none = await ballLink({ ...DOWN, distance: [3.01, 4.49] }, at);
    expect(spans(none)).toEqual([]);
    expect(reasons(none)).toEqual(["no pair", "no pair", "no pair"]);
    expect(none.open).toBe(3);
  });

  it("slope is degrees from level, whichever end is up", async () => {
    for (const deg of [0, 20, 60, 90]) {
      for (const side of [1, -1]) {
        const a = (deg * Math.PI) / 180;
        // The two ties are 3 m apart at that angle: each is 0.07 out from its ball.
        const at: Vec3[] = [[0, 0, 0], [0.14 + 3 * Math.cos(a), side * 3 * Math.sin(a), 0]];
        const run = async (slope: [number, number]): Promise<number> => linksOf(await ballLink({ kind: "brace", from: { socket: "px" }, to: { socket: "nx" }, distance: [2.9, 3.1], slope }, at), BALLS).length;
        expect(await run([Math.max(0, deg - 1), Math.min(90, deg + 1)]), `${deg} ${side}`).toBe(1);
        if (deg > 0) expect(await run([0, deg - 1])).toBe(0);
        if (deg < 90) expect(await run([deg + 1, 90])).toBe(0);
      }
    }
  });

  it("facing is the angle between the line and each socket's own out, both ends", async () => {
    // The second ball sits off to the side, so the line leaves px by `deg` and meets nx by the same.
    for (const deg of [0, 10, 35]) {
      const a = (deg * Math.PI) / 180;
      const at: Vec3[] = [[0, 0, 0], [0.14 + 2 * Math.cos(a), 0, 2 * Math.sin(a)]];
      for (const [facing, want] of [[deg + 0.5, 1], [deg - 0.5, 0]]) {
        if (facing < 0) continue;
        const r = await ballLink({ ...ACROSS, kind: "brace", distance: [1, 3], facing }, at);
        expect(linksOf(r, BALLS).length, `${deg} within ${facing}`).toBe(want);
      }
    }
    // One end facing is not enough.
    const turned = roots([{ type: "ball", seed: 0 }, { type: "ball", at: [2, 0, 0], rot: [0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)], seed: 1 }]);
    const rule: RigLinkRule = { from: ACROSS.from, to: ACROSS.to, kind: "brace", distance: [1, 3] };
    expect(linksOf(await link({ kit: BALLS, rules: [rule] }, turned), BALLS)).toHaveLength(1);
    expect(linksOf(await link({ kit: BALLS, rules: [{ ...rule, facing: 30 }] }, turned), BALLS)).toHaveLength(0);
  });

  it("slack is a fraction of the distance: a number, a range drawn between, or a field at the first end; 0.1 when left out", async () => {
    const at = pairs(60, (i) => i / 100);
    const slacks = async (slack?: RigLinkRule["slack"], seed = 1): Promise<number[]> =>
      linksOf(await ballLink({ ...ACROSS, distance: [0.5, 1.5], ...(slack === undefined ? {} : { slack }) }, at, seed), BALLS)
        .sort((a, b) => a.from[0] - b.from[0])
        .map((l) => l.rest / norm(add(l.to, l.from, -1)) - 1);
    for (const v of await slacks()) expect(v).toBeCloseTo(0.1, 5);
    for (const v of await slacks(0.35)) expect(v).toBeCloseTo(0.35, 5);
    for (const v of await slacks(0)) expect(v).toBeCloseTo(0, 5);
    const drawn = await slacks([0.2, 0.6]);
    expect(drawn).toHaveLength(60);
    for (const v of drawn) expect(v > 0.2 - 1e-6 && v < 0.6 + 1e-6).toBe(true);
    // Spread over the range, and the seed's own.
    expect(Math.min(...drawn)).toBeLessThan(0.25);
    expect(Math.max(...drawn)).toBeGreaterThan(0.55);
    expect(Math.abs(drawn.reduce((a, b) => a + b) / 60 - 0.4)).toBeLessThan(0.05);
    expect(await slacks([0.2, 0.6])).toEqual(drawn);
    expect(await slacks([0.2, 0.6], 2)).not.toEqual(drawn);
    const field = await slacks(X);
    // The tie is 0.05 and the radius out from the ball.
    field.forEach((v, i) => expect(v).toBeCloseTo(i / 100 + 0.07, 4));
    // Below 0 there is nothing to hang by, so it is straight.
    for (const v of await slacks(fn("sub", 0, 1))) expect(v).toBeCloseTo(0, 5);
  });

  it("radius sets how far off the socket it is tied, and what is written", async () => {
    for (const radius of [undefined, 0.0005, 0.03, 0.2]) {
      const r = await ballLink({ ...ACROSS, distance: [0.2, 3], ...(radius === undefined ? {} : { radius }) }, [[0, 0, 0], [2, 0, 0]]);
      const [l] = linksOf(r, BALLS);
      const want = radius ?? 0.02;
      expect(l.radius).toBe(Math.fround(want));
      const signed = l.a.pose.p[0] === 0 ? 1 : -1;
      expect(l.anchors[0]).toEqual([Math.fround(signed * (0.05 + want)), 0, 0]);
      expect(l.anchors[1]).toEqual([Math.fround(-signed * (0.05 + want)), 0, 0]);
      expect(l.rest).toBeCloseTo((2 - 0.1 - 2 * want) * 1.1, 5);
    }
  });

  it("perPiece and max cap the links on one piece and in all", async () => {
    // Six balls in a ring a metre or so across, every side of each a place.
    const ring: Vec3[] = Array.from({ length: 6 }, (_, i) => [2 * Math.cos(i), Math.sin(i * 3), 2 * Math.sin(i)]);
    const most = async (rule: Partial<RigLinkRule>): Promise<{ total: number; worst: number; r: LinkResult }> => {
      const r = await ballLink({ kind: "brace", distance: [0.3, 5], tries: 1000, ...rule }, ring);
      const links = linksOf(r, BALLS);
      const count = new Map<string, number>();
      for (const l of links) for (const p of [l.a, l.b]) count.set(p.id, (count.get(p.id) ?? 0) + 1);
      return { total: links.length, worst: Math.max(0, ...count.values()), r };
    };
    const free = await most({});
    expect(free.worst).toBeGreaterThan(2);
    expect((await most({ perPiece: 1 })).worst).toBe(1);
    expect((await most({ perPiece: 2 })).worst).toBe(2);
    expect(free.total).toBeGreaterThan(5);
    const two = await most({ max: 2 });
    expect(two.total).toBe(2);
    expect(reasons(two.r)).toContain("max");
    expect((await most({ max: 0 })).total).toBe(0);
    // Each rule counts its own.
    const both = await link({ kit: BALLS, rules: [1, 2].map(() => ({ kind: "brace", distance: [0.3, 5], max: 2 }) as const) }, balls(...ring));
    expect(linksOf(both, BALLS)).toHaveLength(4);
  });

  it("a place holds one link, whichever rule or pass finds it", async () => {
    const rule: RigLinkRule = { ...DOWN, distance: [0.5, 5] };
    const once = await link({ kit: BALLS, rules: [rule, { ...rule, radius: 0.01 }] }, balls([0, 0, 0], [2, 0, 0], [0, 0, 2]));
    expect(linksOf(once, BALLS)).toHaveLength(1);
    expect(once.open).toBe(2);
    expect(linksOf(await link({ kit: BALLS, rules: [rule] }, once.rig, 9), BALLS)).toHaveLength(1);
  });

  it("sameRun false refuses two ends on one straight stretch", async () => {
    const line = (await grow({ kit: PIPES, rules: [{ from: { socket: "b" }, place: [{ piece: "straight", socket: "a" }], maxDepth: 3 }] }, roots([{ type: "straight" }]))).rig;
    const rule: RigLinkRule = { from: { socket: "under" }, distance: [1, 9], slack: 0.05 };
    expect(linksOf(await link({ kit: PIPES, rules: [rule] }, line), PIPES).length).toBeGreaterThan(0);
    expect(linksOf(await link({ kit: PIPES, rules: [{ ...rule, sameRun: false }] }, line), PIPES)).toHaveLength(0);
    // Round a bend is another stretch.
    const bent = (await grow({ kit: PIPES, rules: [{ from: { piece: "straight", socket: "b" }, place: [{ piece: "bend", socket: "a" }], maxDepth: 1 }, { from: { piece: "bend" }, place: [{ piece: "straight", socket: "a" }] }] }, roots([{ type: "straight" }]))).rig;
    expect(linksOf(await link({ kit: PIPES, rules: [{ ...rule, sameRun: false }] }, bent), PIPES)).toHaveLength(1);
  });

  it("sameRun false knows a stretch grown both ways from its first piece", async () => {
    const line = (await grow({ kit: PIPES, rules: [{ from: { tag: "end" }, place: [{ piece: "straight", socket: "a" }], maxDepth: 1 }] }, roots([{ type: "straight" }]))).rig;
    const pieces = readPieces(line, PIPES);
    expect(pieces).toHaveLength(3);
    // One line of pipe along X, 6 m long.
    for (const p of pieces) expect([p.pose.p[1], p.pose.p[2]].map(Math.abs)).toEqual([0, 0]);
    const r = await link({ kit: PIPES, rules: [{ from: { socket: "under" }, distance: [1, 9], slack: 0.05, sameRun: false }] }, line);
    expect(linksOf(r, PIPES)).toHaveLength(0);
  });

  it("sameRun false does not take what hangs from a stretch for part of it, whichever way it is turned", async () => {
    const hanger = (id: string, up: Vec3): Kit["pieces"][number] => ({
      id,
      tags: [],
      solid: [{ center: [0, -0.2, 0], size: [0.1, 0.4, 0.1] }],
      sockets: [kitSocket.point("top", "top", [0, 0, 0], [0, 1, 0], up), kitSocket.point("tail", "tail", [0, -0.4, 0], [0, -1, 0], [0, 0, 1])],
    });
    const kit: Kit = {
      name: "hangers",
      pieces: [
        { id: "beam", tags: [], solid: [{ center: [2, 0, 0], size: [4, 0.2, 0.2] }], sockets: [kitSocket.rail("under", "under", [0, -0.1, 0], [0, -1, 0], [0, 0, 1], 4)] },
        hanger("turned", [1, 0, 0]),
        // Mounted so that it hangs with the beam's own rotation.
        hanger("square", [0, 0, 1]),
      ],
    };
    for (const piece of ["turned", "square"]) {
      const { rig } = await attach({ kit, rules: [{ from: { tag: "under" }, at: [1, 3], place: [{ piece, socket: "top" }] }] }, roots([{ type: "beam" }]));
      expect(linksOf(await link({ kit, rules: [{ from: { tag: "tail" }, distance: [1, 3], sameRun: false }] }, rig), kit), piece).toHaveLength(1);
    }
  });

  it("sameBody false refuses two ends on one body, and only a cable may join two", async () => {
    const rig = (one: number): Geometry => {
      const geo = balls([0, 0, 0], [2, 0, 0]);
      const body = geo.attrs.point.add("body", "u32", 2, [0, 0]);
      body.setTuple(1, [0, one]);
      return geo;
    };
    const count = async (rule: Partial<RigLinkRule>, one: number): Promise<number> => linksOf(await link({ kit: BALLS, rules: [{ ...ACROSS, distance: [1, 3], ...rule }] }, { rig: rig(one), bodies: one === 0 ? undefined : bodyCloud([[0, one]]) }), BALLS).length;
    expect(await count({}, 0)).toBe(1);
    expect(await count({ sameBody: false }, 0)).toBe(0);
    expect(await count({ sameBody: false }, 7)).toBe(1);
    expect(await count({}, 7)).toBe(1);
    expect(await count({ kind: "brace" }, 7)).toBe(0);
    expect(await count({ kind: "brace" }, 0)).toBe(1);
  });

  it("pick takes the nearest, the farthest or any, and tries bounds how many are tried", async () => {
    const targets: Vec3[] = [[-1, -1, -2], [0.4, -1, -4], [1.5, -1, -6]];
    const rig = (...more: Root[]): Geometry => roots([{ type: "nub", seed: 99 }, ...targets.map((at, i): Root => ({ type: "ball", at, seed: i })), ...more]);
    const base: RigLinkRule = { kind: "brace", from: { piece: "nub" }, to: { socket: "up" }, distance: [0.5, 8] };
    const to = async (rule: Partial<RigLinkRule>, seed = 1, ...more: Root[]): Promise<{ at: number | undefined; r: LinkResult }> => {
      const r = await link({ kit: BALLS, rules: [{ ...base, ...rule }] }, rig(...more), seed);
      return { at: linksOf(r, BALLS)[0]?.b.pose.p[2], r };
    };
    expect((await to({})).at).toBe(-2);
    expect((await to({ pick: "nearest" })).at).toBe(-2);
    expect((await to({ pick: "farthest" })).at).toBe(-6);
    const seen = new Map<number, number>();
    for (let s = 0; s < 90; s++) {
      const { at } = await to({ pick: "random" }, s);
      seen.set(at!, (seen.get(at!) ?? 0) + 1);
    }
    expect([...seen.keys()].sort()).toEqual([-2, -4, -6]);
    for (const n of seen.values()) expect(n).toBeGreaterThan(15);
    // Something halfway to the nearest: it takes a second try.
    const small: Root = { type: "ball", at: [-0.5, -0.47, -1], seed: 6 };
    const blocked = async (tries: number): Promise<{ at: number | undefined; r: LinkResult }> => {
      const r = await link({ kit: BALLS, rules: [{ ...base, distance: [1.5, 8], tries }] }, rig(small), 1);
      return { at: linksOf(r, BALLS)[0]?.b.pose.p[2], r };
    };
    const one = await blocked(1);
    expect(one.at).toBeUndefined();
    expect(reasons(one.r)).toEqual(["overlap", "tries"]);
    expect(one.r.open).toBe(1);
    expect((await blocked(2)).at).toBe(-4);
  });

  it("chance is how likely a place starts one: a number, or a field read there", async () => {
    const at = pairs(500, (i) => i);
    const count = async (chance: RigLinkRule["chance"], seed = 3): Promise<Link[]> => linksOf(await ballLink({ ...ACROSS, distance: [0.5, 1.5], slack: 0.02, chance }, at, seed), BALLS);
    expect(await count(0)).toHaveLength(0);
    expect(await count(1)).toHaveLength(500);
    const some = await count(0.3);
    expect(Math.abs(some.length - 150)).toBeLessThan(40);
    // Raising it keeps every link there was.
    const more = new Set(linkRows(await count(0.6)));
    for (const row of linkRows(some)) expect(more.has(row)).toBe(true);
    const past = await count(fn("gt", X, 249.5));
    expect(past).toHaveLength(250);
    for (const l of past) expect(Math.min(l.from[0], l.to[0])).toBeGreaterThan(249.5);
    // A place no link starts from is not one left open.
    expect((await ballLink({ ...ACROSS, distance: [0.5, 1.5], chance: 0 }, at)).open).toBe(0);
  });

  it("from, to, at and toAt say which places", async () => {
    const line = roots([{ type: "straight" }, { type: "straight", at: [0, 0, 4], seed: 1 }]);
    const run = async (rule: Partial<RigLinkRule>): Promise<{ sockets: string[]; x: number[][] }> => {
      const links = linksOf(await link({ kit: PIPES, rules: [{ from: { piece: "straight", socket: "under" }, distance: [3, 6], slack: 0.02, ...rule }] }, line), PIPES);
      return { sockets: links.map((l) => [l.anchors[0][1] < -0.1 ? "under" : "front", l.anchors[1][1] < -0.1 ? "under" : "front"].join()), x: links.map((l) => [l.from[0], l.to[0]].map((v) => Math.round(v * 100) / 100)) };
    };
    // The rail runs from 0.1 to 1.9; which way along X is its own affair, so the middle is told and ends are mirrored.
    expect((await run({})).x).toEqual([[1, 1]]);
    expect((await run({ at: { every: 0.5 } })).x).toHaveLength(4);
    expect((await run({ at: { count: 3 } })).x).toHaveLength(3);
    expect((await run({ at: { random: 5 } })).x).toHaveLength(5);
    const listed = await run({ at: [0, 1.8, 7] });
    expect(listed.x.map((p) => p.map((v) => Math.round(Math.abs(v - 1) * 100) / 100)).sort()).toEqual([[0.9, 0.9], [0.9, 0.9]]);
    const cross = await run({ from: { socket: "under", pass: "" }, to: { socket: "front" }, distance: [3, 6] });
    // Only the pipe at z = 0 can see the other one's under from its front.
    expect(new Set(cross.sockets.flatMap((s) => s.split(",")))).toEqual(new Set(["under", "front"]));
    const apart = await run({ to: { socket: "front" }, at: [0], toAt: [1.8] });
    expect(apart.x.length).toBeGreaterThan(0);
    await expect(run({ from: { socket: "under", pass: "nobody" } })).resolves.toMatchObject({ x: [] });
  });

  it("name, type and kind are written where the host and rejects read them", async () => {
    const rig = balls([0, 0, 0], [2, 0, 0]);
    const one = async (rule: Partial<RigLinkRule>): Promise<Link> => linksOf(await link({ kit: BALLS, rules: [{ ...ACROSS, distance: [1, 3], ...rule }] }, rig), BALLS)[0];
    expect(await one({})).toMatchObject({ kind: "cable", type: "cable" });
    expect(await one({ kind: "brace" })).toMatchObject({ kind: "brace", type: "brace" });
    expect(await one({ type: "power" })).toMatchObject({ kind: "cable", type: "power" });
    const none = async (name?: string): Promise<string> => (await link({ kit: BALLS, rules: [{ ...ACROSS, distance: [5, 6], name }] }, rig)).rejects.attrs.point.require("rule").getString(0);
    expect(await none("long ones")).toBe("long ones");
    expect(await none()).toBe("rule 0");
  });
});

describe("must", () => {
  const AT: Vec3[] = [[0, 0, 0], [8, 0, 0]];
  const run = async (rule: Partial<RigLinkRule>, more: { must?: never; avoid?: Geometry; at?: Vec3[] } = {}): Promise<{ n: number; why: string[] }> => {
    const r = await link({ kit: BALLS, rules: [{ ...ACROSS, kind: "brace", distance: [1, 40], ...rule }], must: more.must }, { rig: balls(...(more.at ?? AT)), avoid: more.avoid });
    return { n: linksOf(r, BALLS).length, why: [...new Set(reasons(r))].filter((w) => w !== "no pair") };
  };
  const band = (lo: number, hi: number): never => fn("sub", (hi - lo) / 2, fn("abs", fn("sub", X, (hi + lo) / 2)));

  it("inside and outside hold along the whole of a link, on the rule and on the node", async () => {
    expect((await run({ must: [{ rule: "inside", region: band(-1, 9) }] })).n).toBe(1);
    expect(await run({ must: [{ rule: "inside", region: band(-1, 7) }] })).toEqual({ n: 0, why: ["inside"] });
    expect(await run({ must: [{ rule: "outside", region: band(3, 5) }] })).toEqual({ n: 0, why: ["outside"] });
    expect((await run({ must: [{ rule: "outside", region: band(9, 12) }] })).n).toBe(1);
    expect(await run({}, { must: [{ rule: "outside", region: 1 }] as never })).toEqual({ n: 0, why: ["outside"] });
    // The sag counts: straight it is above the floor, hanging it is not.
    const floor = fn("add", { fn: "component", args: [{ fn: "position" }], index: 1 }, 0.5);
    expect((await run({ must: [{ rule: "inside", region: floor }] })).n).toBe(1);
    expect((await run({ kind: "cable", slack: 0.1, must: [{ rule: "inside", region: floor }] })).n).toBe(0);
  });

  it("a long brace does not slip a 1 m band of forbidden ground between its samples", async () => {
    expect(await run({ must: [{ rule: "outside", region: band(16.2, 17.2) }] }, { at: [[0, 0, 0], [30, 0, 0]] })).toEqual({ n: 0, why: ["outside"] });
  });

  it("clearOfPath with a radius counts from the link's surface", async () => {
    for (const radius of [0.02, 0.3]) {
      for (const [z, turned] of [[1.5, false], [1.5, true]] as const) {
        // A path alongside, and one that crosses overhead.
        for (const [gap, want] of [[z - radius - 0.02, 1], [z - radius + 0.02, 0]]) {
          const avoid = turned ? path([4, z, -5], [4, z, 5]) : path([-3, 0, z], [11, 0, z]);
          const r = await run({ radius, must: [{ rule: "clearOfPath", radius: gap }] }, { avoid });
          expect(r.n, `cable ${radius}, path ${turned ? "over" : "beside"} it ${z} away, kept ${gap}`).toBe(want);
          if (want === 0) expect(r.why).toEqual(["clearOfPath"]);
        }
      }
    }
  });

  it("clearOfPath with a section is a box carried along the path", async () => {
    // The path crosses under the brace: 3 wide, 2 high.
    const crossing = (y: number): Geometry => path([4, y, -5], [4, y, 5]);
    const section = { must: [{ rule: "clearOfPath", width: 3, height: 2 }] } as const;
    expect((await run(section, { avoid: crossing(-1.05) })).n).toBe(1);
    expect((await run(section, { avoid: crossing(-0.95) })).n).toBe(0);
    const beside = (z: number): Geometry => path([-3, 0, z], [11, 0, z]);
    expect((await run(section, { avoid: beside(1.55) })).n).toBe(1);
    expect((await run(section, { avoid: beside(1.45) })).n).toBe(0);
    // A cable between the same two hangs into it.
    expect((await run({ ...section, kind: "cable", slack: 0.15 }, { avoid: crossing(-2.2) })).n).toBe(0);
  });

  it("closures are not held to the node's must", async () => {
    const rig = roots([{ type: "straight" }, { type: "straight", at: [2, 0, 0] }]);
    const r = await link({ kit: PIPES, rules: [{ kind: "closure", from: { tag: "end" } }], must: [{ rule: "inside", region: 0 }] }, rig);
    expect(linksOf(r, PIPES)).toHaveLength(1);
  });
});

describe("volumes", () => {
  const run = async (volume: VolumeBox, claims: string[] = [], body?: [number, number]): Promise<LinkResult> => {
    const rig = balls([0, 0, 0], [4, 0, 0]);
    if (body !== undefined) {
      const b = rig.attrs.point.add("body", "u32", 2, [0, 0]);
      b.setTuple(0, body);
      b.setTuple(1, body);
    }
    return link({ kit: BALLS, rules: [{ ...ACROSS, distance: [1, 5], slack: 0.001 }], claims }, { rig, bodies: body && bodyCloud([body]), volumes: volumeCloud([volume]) });
  };
  const box = { at: [2, 0, 0], size: [1, 1, 1] } as const;
  const hit = (r: LinkResult): string => Array.from({ length: r.rejects.pointCount }, (_, i) => r.rejects.attrs.point.require("hitKind").getString(i)).join("");

  it("a reserved box is kept clear unless its tag is claimed", async () => {
    const r = await run({ ...box, tag: "stage" });
    expect([linksOf(r, BALLS).length, hit(r), r.open]).toEqual([0, "reserved", 2]);
    expect(linksOf(await run({ ...box, tag: "stage" }, ["other"]), BALLS)).toHaveLength(0);
    expect(linksOf(await run({ ...box, tag: "stage" }, ["stage"]), BALLS)).toHaveLength(1);
    expect(linksOf(await run({ ...box, at: [2, 0.6, 0] }), BALLS)).toHaveLength(1);
    // Turned a quarter of a right angle, its edge reaches the cable.
    expect(linksOf(await run({ ...box, at: [2, 0.6, 0], rot: [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)] }), BALLS)).toHaveLength(0);
  });

  it("a sweep is kept clear by every body but its own", async () => {
    const sweep: VolumeBox = { ...box, kind: "sweep", body: [0, 7], tag: "stage" };
    const r = await run(sweep, ["stage"]);
    expect([linksOf(r, BALLS).length, hit(r)]).toEqual([0, "sweep"]);
    expect(linksOf(await run(sweep, [], [0, 7]), BALLS)).toHaveLength(1);
    expect(linksOf(await run(sweep, [], [1, 7]), BALLS)).toHaveLength(0);
    // 0,0 names no body.
    expect(linksOf(await run({ ...sweep, body: [0, 0] }), BALLS)).toHaveLength(0);
  });

  it("solids and clearances are both in the way", async () => {
    for (const type of ["wall", "haze"]) {
      const rig = roots([{ type: "ball" }, { type: "ball", at: [4, 0, 0] }, { type, at: [2, 0, 0] }]);
      const r = await link({ kit: BALLS, rules: [{ ...ACROSS, distance: [1, 5] }] }, rig);
      expect(linksOf(r, BALLS), type).toHaveLength(0);
      expect(hit(r)).toBe("piece");
    }
  });
});

describe("the two pieces a link is tied to", () => {
  it("may be touched all along: a brace or a cable lying flat against both", async () => {
    // Two walls side by side, a rail along the middle of each face, 0.5 m of wall under it.
    const rig = roots([{ type: "plate" }, { type: "plate", at: [4, 0, 0] }]);
    const run = async (rule: Partial<RigLinkRule>): Promise<{ links: Link[]; pieces: Piece[]; r: LinkResult }> => {
      const r = await link({ kit: BALLS, rules: [{ from: { tag: "face" }, distance: [1, 5], ...rule }] }, rig);
      const pieces = readPieces(r.rig, BALLS);
      return { links: readLinks(r.rig, pieces), pieces, r };
    };
    expect((await run({ kind: "brace" })).links).toHaveLength(1);
    const cable = await run({ slack: 0.01 });
    // Its true curve lies on both walls and goes into neither.
    const points = samplesOf({ kind: "cable", from: [0, 0.5, 0.12], to: [4, 0.5, 0.12], rest: 4.04 });
    for (const p of cable.pieces) for (const b of boxesOf(p.id, p.type, p.pose)) expect(curveBox(points, b.box)).toBeGreaterThan(0.02 - 1e-9);
    expect(cable.links).toHaveLength(1);
  });

  it("are not entered: a cable that would sag back through its own piece is refused", async () => {
    // Tied on top of two deep walls, it can only hang through them.
    const deep: Kit = { name: "deep", pieces: [{ id: "slab", tags: [], solid: [{ center: [0, -1, 0], size: [2, 2, 1] }], sockets: [kitSocket.point("top", "top", [0, 0, 0], [0, 1, 0], [0, 0, 1])] }] };
    const r = await link({ kit: deep, rules: [{ from: { tag: "top" }, distance: [1, 5], slack: 0.1 }] }, roots([{ type: "slab" }, { type: "slab", at: [3, 0, 0] }]));
    expect(linksOf(r, deep)).toHaveLength(0);
    expect(reasons(r)).toContain("overlap");
  });
});

// ---- closures

describe("closures", () => {
  const CLOSE: RigLinkRule = { kind: "closure", from: { tag: "end" } };
  const socketsTried = (rejects: Geometry, grown: Geometry, kit: Kit, from: number): string[] => {
    const at = (geo: Geometry, i: number): string => `${Array.from(geo.attrs.point.require("parentId").data.subarray(i * 2, i * 2 + 2)).join()} ${geo.attrs.point.require("parentSocket").getString(i)}`;
    expect(kit).toBeDefined();
    return [...Array.from({ length: rejects.pointCount }, (_, i) => at(rejects, i)), ...Array.from({ length: grown.pointCount - from }, (_, i) => at(grown, from + i))];
  };

  it("join sockets that meet and face each other, in every quarter turn and turned freely", async () => {
    const r = rng(4);
    for (const rot of [...axisQuats(), ...Array.from({ length: 20 }, () => randomQuat(r))]) {
      const p: Vec3 = [r() * 100, r() * 100, r() * 100];
      const first = roots([{ type: "straight", at: p, rot }]);
      const pose = readPieces((await grow({ kit: PIPES, rules: [{ from: { tag: "end" }, place: [], else: { piece: "cap", socket: "a" }, maxDepth: 0 }] }, first)).rig, PIPES)[0].pose;
      const rig = roots([{ type: "straight", at: p, rot }, { type: "straight", at: pointIn(pose, [2, 0, 0]), rot, seed: 1 }]);
      const out = await link({ kit: PIPES, rules: [CLOSE] }, rig);
      const [l, ...rest] = linksOf(out, PIPES);
      expect(rest).toEqual([]);
      expect(l).toMatchObject({ kind: "closure", type: "closure", radius: 0 });
      expect(l.rest).toBeLessThan(1e-4);
      expect(norm(add(l.from, l.to, -1))).toBeLessThan(1e-4);
      // The two outer ends are the ones left.
      expect(out.open).toBe(2);
      expect(out.curves.primitiveCount).toBe(0);
    }
  });

  it("do not join sockets that are apart, askew or side by side", async () => {
    const n = async (at: Vec3, deg: number, rule: Partial<RigLinkRule> = {}): Promise<number> => {
      const h = (deg * Math.PI) / 360;
      return linksOf(await link({ kit: PIPES, rules: [{ ...CLOSE, ...rule }] }, roots([{ type: "straight" }, { type: "straight", at, rot: [0, Math.sin(h), 0, Math.cos(h)], seed: 1 }])), PIPES).length;
    };
    expect(await n([2, 0, 0], 0)).toBe(1);
    expect(await n([2.009, 0, 0], 0)).toBe(1);
    expect(await n([2.011, 0, 0], 0)).toBe(0);
    expect(await n([2.05, 0, 0], 0, { distance: [0, 0.06] })).toBe(1);
    expect(await n([2, 0, 0], 0.9)).toBe(1);
    expect(await n([2, 0, 0], 3)).toBe(0);
    // Both looking the same way: b of one on b of the other.
    expect(linksOf(await link({ kit: PIPES, rules: [CLOSE] }, roots([{ type: "straight" }, { type: "tee", at: [1, 0, 0], seed: 1 }])), PIPES)).toHaveLength(0);
  });

  it("close their sockets to every later rule, pass and node, and nothing else", async () => {
    const rig = roots([{ type: "straight" }, { type: "straight", at: [2, 0, 0], seed: 1 }, { type: "straight", at: [2, 3, 0], seed: 2 }]);
    const closed = await link({ kit: PIPES, rules: [CLOSE, CLOSE, { from: { socket: ["a", "b"] }, distance: [0, 20], kind: "brace" }] }, rig);
    const links = linksOf(closed, PIPES);
    expect(links.filter((l) => l.kind === "closure")).toHaveLength(1);
    const joined = new Set(links.filter((l) => l.kind === "closure").flatMap((l) => [`${l.a.id} ${l.anchors[0][0] === 2 ? "b" : "a"}`, `${l.b.id} ${l.anchors[1][0] === 2 ? "b" : "a"}`]));
    expect(joined.size).toBe(2);
    for (const l of links.filter((x) => x.kind === "brace")) for (const [p, a] of [[l.a, l.anchors[0]], [l.b, l.anchors[1]]] as const) expect(joined.has(`${p.id} ${a[0] > 1 ? "b" : "a"}`)).toBe(false);
    const only = await link({ kit: PIPES, rules: [CLOSE] }, rig);
    // Carried through the columns, in another order.
    for (const from of [only.rig, shuffleRig(only.rig, [2, 0, 1], [0])]) {
      for (const run of [grow, attach]) {
        const rules = [{ from: { tag: "end" }, place: [{ piece: "straight", socket: "a" }], ...(run === grow ? { maxDepth: 1 } : {}) }];
        const after = await run({ kit: PIPES, rules }, from);
        const tried = socketsTried(after.rejects!, after.rig, PIPES, 3);
        for (const j of joined) expect(tried).not.toContain(j);
        // Four of the six ends were free; the same without the closure tries all six.
        expect(new Set(tried).size + after.open).toBeGreaterThanOrEqual(4);
        expect(new Set(tried).size).toBe(4);
        const without = await run({ kit: PIPES, rules }, rig);
        expect(new Set(socketsTried(without.rejects!, without.rig, PIPES, 3)).size).toBe(6);
      }
    }
    // What hangs from the rails is as it was.
    const lamps = { kit: PIPES, rules: [{ from: { tag: "side" }, place: [{ piece: "lamp", socket: "mount" }] }] };
    expect(readPieces((await attach(lamps, only.rig)).rig, PIPES).map((p) => p.id)).toEqual(readPieces((await attach(lamps, rig)).rig, PIPES).map((p) => p.id));
  });

  it("closes one of two sockets that share a place, not both", async () => {
    // A corner of no size: both sockets at its middle, one looking along X and one up.
    const corner: Kit = {
      name: "corner",
      pieces: [
        { id: "corner", tags: [], solid: [], sockets: [kitSocket.point("x", "end", [0, 0, 0], [1, 0, 0], [0, 1, 0]), kitSocket.point("y", "end", [0, 0, 0], [0, 1, 0], [0, 0, 1])] },
        { id: "bar", tags: [], solid: [{ center: [0.55, 0, 0], size: [0.9, 0.05, 0.05] }], sockets: [kitSocket.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0])] },
      ],
    };
    const rig = roots([{ type: "corner" }, { type: "bar", seed: 1 }]);
    const params = { kit: corner, rules: [{ from: { socket: "y" }, place: [{ piece: "bar", socket: "a" }], maxDepth: 1 }] };
    expect((await grow(params, rig)).rig.pointCount).toBe(3);
    const closed = await link({ kit: corner, rules: [CLOSE] }, rig);
    expect(linksOf(closed, corner)).toHaveLength(1);
    expect((await grow(params, closed.rig)).rig.pointCount).toBe(3);
  });

  it("joins two sockets of capacity 2 once", async () => {
    const two: Kit = { name: "two", pieces: [{ id: "bar", tags: [], solid: [{ center: [1, 0, 0], size: [2, 0.1, 0.1] }], sockets: [kitSocket.point("a", "end", [0, 0, 0], [-1, 0, 0], [0, 1, 0], { capacity: 2 }), kitSocket.point("b", "end", [2, 0, 0], [1, 0, 0], [0, 1, 0], { capacity: 2 })] }] };
    expect(linksOf(await link({ kit: two, rules: [CLOSE] }, roots([{ type: "bar" }, { type: "bar", at: [2, 0, 0], seed: 1 }])), two)).toHaveLength(1);
  });
});

// ---- what may not change

describe("stability", () => {
  const RULES = CABLES;
  const linked = async (rig: Geometry, volumes: readonly VolumeBox[] = [], seed = 5): Promise<LinkResult> => link({ kit: PIPES, rules: RULES }, { rig, volumes: volumeCloud(volumes) }, seed);
  const bytes = (geo: Geometry): string => {
    const of = (domain: "vertex" | "primitive"): string => geo.attrs[domain].names().sort().map((n) => {
      const a = geo.attrs[domain].require(n);
      const count = domain === "vertex" ? geo.vertexCount : geo.primitiveCount;
      return `${n}:${a.type === "string" ? Array.from({ length: count }, (_, i) => a.getString(i)).join() : Array.from(new Uint8Array(a.data.buffer as ArrayBuffer, a.data.byteOffset, count * a.tupleSize * a.data.BYTES_PER_ELEMENT)).join()}`;
    }).join("|");
    return [columnsOf(geo), of("vertex"), of("primitive"), [...geo.vertexToPoint], [...geo.primVertexStart], [...geo.primVertexCount]].join("#");
  };

  it("one seed is one rig, and another seed another", async () => {
    const s = await SCENES[0]();
    const once = await linked(s.rig, s.volumes);
    expect(bytes((await linked(s.rig, s.volumes)).rig)).toBe(bytes(once.rig));
    // Nor does reading why anything was refused change what is made.
    const quiet = await link({ kit: PIPES, rules: RULES }, { rig: s.rig, volumes: volumeCloud(s.volumes) }, 5, false);
    expect(bytes(quiet.rig)).toBe(bytes(once.rig));
    expect([quiet.open, quiet.rejects.pointCount, quiet.curves.pointCount]).toEqual([once.open, 0, 0]);
    expect(linkRows(linksOf(await linked(s.rig, s.volumes, 6), PIPES)).sort()).not.toEqual(linkRows(linksOf(once, PIPES)).sort());
  });

  it("shuffling points and primitives changes no link, no refusal and nothing grown after", async () => {
    const s = await SCENES[1]();
    const r = rng(8);
    const once = await linked(s.rig, s.volumes);
    const rows = (x: LinkResult): string[] => linkRows(linksOf(x, PIPES)).sort();
    const refused = (geo: Geometry): string[] => {
      const pts = geo.attrs.point;
      const attrs = pts.names().map((n) => pts.require(n));
      return Array.from({ length: geo.pointCount }, (_, i) => attrs.map((a) => (a.type === "string" ? a.getString(i) : a.data.subarray(i * a.tupleSize, (i + 1) * a.tupleSize).join())).join(" ")).sort();
    };
    // Which of several links in the way is named is a test of its own, below.
    const but = (row: string): string => row.replace(/\S+ link/, "link");
    const second: RigLinkRule = { name: "second", from: { tag: "side" }, at: { every: 0.7 }, distance: [0.5, 4], slack: 0.05, radius: 0.015 };
    const twice = await link({ kit: PIPES, rules: [second] }, once.rig, 6);
    expect(linksOf(twice, PIPES).length).toBeGreaterThan(linksOf(once, PIPES).length + 5);
    for (let k = 0; k < 2; k++) {
      const n = s.rig.pointCount;
      const again = await linked(shuffleRig(s.rig, shuffled(n, r), []), s.volumes);
      expect(rows(again)).toEqual(rows(once));
      expect(refused(again.rejects)).toEqual(refused(once.rejects));
      const mixed = shuffleRig(once.rig, shuffled(n, r), shuffled(once.rig.primitiveCount, r));
      const after = await link({ kit: PIPES, rules: [second] }, mixed, 6);
      expect(rows(after)).toEqual(rows(twice));
      expect(refused(after.rejects).map(but)).toEqual(refused(twice.rejects).map(but));
    }
  });

  it("nor does the order of the links on the input decide which one a refusal names", async () => {
    // Two cables cross the way of a third.
    const rig = balls([0, 0, 0], [6, 0, 0], [2, -2, 0], [2, 2, 0], [4, -2, 0], [4, 2, 0]);
    const across = await link({ kit: BALLS, rules: [{ kind: "brace", from: { socket: "up" }, to: { socket: "down" }, distance: [3.8, 3.9], slope: [89, 90] }] }, rig);
    expect(linksOf(across, BALLS)).toHaveLength(2);
    const named = async (order: number[]): Promise<string> => {
      const r = await link({ kit: BALLS, rules: [{ ...ACROSS, kind: "brace", distance: [5, 6] }] }, shuffleRig(across.rig, [0, 1, 2, 3, 4, 5], order), 3);
      const pts = r.rejects.attrs.point;
      const i = reasons(r).indexOf("overlap");
      expect(pts.require("hitKind").getString(i)).toBe("link");
      return pts.require("hitId").data.subarray(i * 2, i * 2 + 2).join();
    };
    expect(await named([1, 0])).toBe(await named([0, 1]));
  });

  it("a pass changes no piece and no link before it, and what grows later carries them all", async () => {
    const s = await SCENES[1]();
    const once = await linked(s.rig, s.volumes);
    expect(columnsOf(once.rig)).toBe(columnsOf(s.rig));
    const n = once.rig.primitiveCount;
    const first = (geo: Geometry): string[] => linkRows(linksOf(geo, PIPES).filter((l) => l.prim < n));
    const before = first(once.rig);
    const twice = await link({ kit: PIPES, rules: [{ from: { tag: "side" }, at: { every: 0.7 }, distance: [0.5, 4], radius: 0.015 }] }, once.rig, 6);
    expect(twice.rig.primitiveCount).toBeGreaterThan(n);
    expect(first(twice.rig)).toEqual(before);
    expect(columnsOf(twice.rig)).toBe(columnsOf(s.rig));
    // The input is not written through.
    expect(first(once.rig)).toEqual(before);
    expect(once.rig.primitiveCount).toBe(n);
    // And `curves` are the second pass's alone.
    expect(twice.curves.primitiveCount).toBe(twice.rig.primitiveCount - n);
    const grown = await grow({ kit: PIPES, rules: PIPE_RULES, maxPieces: 20 }, once.rig, 3);
    expect(grown.rig.pointCount).toBeGreaterThan(once.rig.pointCount);
    expect(linkRows(linksOf(grown.rig, PIPES))).toEqual(before);
    expect(columnsOf(grown.rig, once.rig.pointCount)).toBe(columnsOf(once.rig));
  });

  it("every link has an id of its own", async () => {
    const s = await SCENES[1]();
    const ids = linksOf(await linked(s.rig, s.volumes), PIPES).map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("the caller's own primitives and columns on the rig are kept", async () => {
    const rig = balls([0, 0, 0], [2, 0, 0], [5, 0, 0], [9, 0, 0]);
    setPolylineTopology(rig, [0, 2, 3, 1, 3], [0, 3], [3, 2]);
    const mine = rig.attrs.primitive.add("mine", "i32", 1, -1);
    mine.set(0, 41);
    mine.set(1, 42);
    rig.attrs.vertex.add("w", "f32", 1, 0.5).writable().set([1, 2, 3, 4, 5]);
    rig.attrs.point.add("tint", "f32", 3).writable().fill(0.25);
    rig.attrs.detail.add("note", "string", 1, "hello");
    const r = await link({ kit: BALLS, rules: [{ ...ACROSS, distance: [1, 3] }] }, rig);
    expect(linksOf(r, BALLS)).toHaveLength(2);
    expect([...r.rig.primVertexCount]).toEqual([3, 2, 2, 2]);
    expect([...r.rig.vertexToPoint.slice(0, 5)]).toEqual([0, 2, 3, 1, 3]);
    const first = (a: { data: ArrayLike<number> }, n: number): number[] => Array.from(a.data).slice(0, n);
    expect(first(r.rig.attrs.primitive.require("mine"), 4)).toEqual([41, 42, -1, -1]);
    expect(first(r.rig.attrs.vertex.require("w"), 9)).toEqual([1, 2, 3, 4, 5, 0.5, 0.5, 0.5, 0.5]);
    expect([0, 1].map((q) => r.rig.attrs.primitive.require("linkKind").getString(q))).toEqual(["", ""]);
    expect(first(r.rig.attrs.point.require("tint"), 12)).toEqual(Array(12).fill(0.25));
    expect(r.rig.attrs.detail.require("note").getString(0)).toBe("hello");
    expect(r.rig.attrs.primitive.require("primtype").getString(3)).toBe("polyline");
    // Not taken for links by the next pass, nor lost by it.
    const next = await grow({ kit: BALLS, rules: [{ from: { socket: "down" }, place: [{ piece: "nub", socket: "m" }], maxDepth: 1 }] }, r.rig);
    expect(next.rig.primitiveCount).toBe(4);
    expect(first(next.rig.attrs.primitive.require("mine"), 4)).toEqual([41, 42, -1, -1]);
    expect(rig.primitiveCount).toBe(2);
  });

  it("nothing on the rig is a rig still, with every column", async () => {
    const r = await link({ kit: BALLS, rules: [{ ...ACROSS, distance: [1, 3] }] }, roots([]));
    expect([r.rig.pointCount, r.rig.primitiveCount, r.open]).toEqual([0, 0, 0]);
    expect(r.rig.attrs.primitive.names()).toEqual(expect.arrayContaining(["linkKind", "linkType", "linkId", "restLength", "radius"]));
    expect(r.rig.attrs.vertex.names()).toContain("anchor");
  });
});

describe("curves", () => {
  it("are the links at rest, on the true curve, as long as the cable", async () => {
    for (const s of [await SCENES[0](), await SCENES[2]()]) {
      const r = await link({ kit: s.kit, rules: s.rules }, s.rig, 5);
      const links = linksOf(r, s.kit);
      const { curves: c } = r;
      expect(c.primitiveCount).toBe(links.length);
      const P = c.attrs.point.require("P").data;
      const id = c.attrs.primitive.require("linkId").data;
      const byLink = new Map(links.map((l) => [l.id, l]));
      for (let q = 0; q < c.primitiveCount; q++) {
        const l = byLink.get(`${id[q * 2]},${id[q * 2 + 1]}`)!;
        const points = Array.from({ length: c.primVertexCount[q] }, (_, v): Vec3 => {
          const i = c.vertexToPoint[c.primVertexStart[q] + v];
          expect(c.attrs.point.require("radius").data[i]).toBe(l.radius);
          return [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
        });
        const ref = hang(l.from, l.to, l.kind === "cable" ? l.rest : 0);
        points.forEach((p, i) => expect(norm(add(p, ref.over(i / (points.length - 1)), -1))).toBeLessThan(2e-5 * (1 + l.rest)));
        // A host with the two ends and restLength draws the same.
        const drawn = linkCurve(l.from, l.to, l.kind === "cable" ? l.rest : 0, points.length);
        points.forEach((p, i) => expect(norm(add(p, [drawn[i * 3], drawn[i * 3 + 1], drawn[i * 3 + 2]], -1))).toBeLessThan(1e-4));
        expect(c.attrs.primitive.require("linkKind").getString(q)).toBe(l.kind);
        expect(c.attrs.primitive.require("linkType").getString(q)).toBe(l.type);
        expect(c.attrs.primitive.require("restLength").data[q]).toBe(l.rest);
      }
    }
  });
});

// ---- bad input

describe("errors", () => {
  const rig = balls([0, 0, 0], [2, 0, 0]);
  const ok: RigLinkRule = { ...ACROSS, distance: [1, 3] };
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["no rules", {}, /param "rules" must be a list of at least one rule/],
    ["a misspelt key", { rules: [{ ...ok, distnace: [1, 2] }] }, /rules\[0\] has an unknown key "distnace".*distance/],
    ["an unknown kind", { rules: [{ ...ok, kind: "rope" }] }, /rules\[0\]\.kind must be one of: cable, brace, closure; got "rope"/],
    ["no distance", { rules: [{ from: { tag: "x" } }] }, /rules\[0\] needs a "distance"/],
    ["a distance the wrong way round", { rules: [ok, { ...ok, distance: [3, 1] }] }, /rules\[1\]\.distance must be \[least, most\], got \[3,1\]/],
    ["one distance", { rules: [{ ...ok, distance: 3 }] }, /rules\[0\]\.distance must be \[least, most\]/],
    ["a distance below 0", { rules: [{ ...ok, distance: [-1, 1] }] }, /rules\[0\]\.distance\[0\] must be a number of 0 or more/],
    ["a distance that is NaN", { rules: [{ ...ok, distance: [NaN, 1] }] }, /rules\[0\]\.distance\[0\] must be a number/],
    ["a distance without end", { rules: [{ ...ok, distance: [0, Infinity] }] }, /rules\[0\]\.distance\[1\] must be a number/],
    ["a slope past straight up", { rules: [{ ...ok, slope: [0, 91] }] }, /rules\[0\]\.slope\[1\] must be a number from 0 to 90/],
    ["a facing past behind", { rules: [{ ...ok, facing: 181 }] }, /rules\[0\]\.facing must be a number from 0 to 180/],
    ["slack below 0", { rules: [{ ...ok, slack: -0.1 }] }, /rules\[0\]\.slack must be a number from 0 to 1000000000/],
    ["slack on a brace", { rules: [{ ...ok, kind: "brace", slack: 0.1 }] }, /rules\[0\]\.slack is for cables/],
    ["slack of three numbers", { rules: [{ ...ok, slack: { fn: "position" } }] }, /rules\[0\]\.slack resolved to 3 numbers/],
    ["a field that is none", { rules: [{ ...ok, slack: { fn: "nope" } }] }, /rules\[0\]\.slack is not a field/],
    ["no radius", { rules: [{ ...ok, radius: 0 }] }, /rules\[0\]\.radius must be a number from 0\.0005 to 1000000000/],
    ["perPiece 0", { rules: [{ ...ok, perPiece: 0 }] }, /rules\[0\]\.perPiece must be a number from 1/],
    ["half a link", { rules: [{ ...ok, max: 1.5 }] }, /rules\[0\]\.max must be a whole number/],
    ["no tries", { rules: [{ ...ok, tries: 0 }] }, /rules\[0\]\.tries must be a number from 1/],
    ["a flag that is none", { rules: [{ ...ok, sameRun: "no" }] }, /rules\[0\]\.sameRun must be true or false, got "no"/],
    ["an unknown pick", { rules: [{ ...ok, pick: "best" }] }, /rules\[0\]\.pick must be "nearest", "farthest" or "random", got "best"/],
    ["a chance above 1", { rules: [{ ...ok, chance: 2 }] }, /rules\[0\]\.chance must be a number from 0 to 1/],
    ["a tag nothing has", { rules: [{ ...ok, to: { tag: "dwn" } }] }, /rules\[0\]\.to\.tag names "dwn".*down/],
    ["a type of no name", { rules: [{ ...ok, type: "" }] }, /rules\[0\]\.type must be a name/],
    ["a must about a piece", { rules: [{ ...ok, must: [{ rule: "upright" }] }] }, /rules\[0\]\.must\[0\] is "upright", which is about a piece/],
    ["the same on the node", { rules: [ok], must: [{ rule: "maxRun", tag: "ball", metres: 3 }] }, /must\[0\] is "maxRun"/],
    ["no path to avoid", { rules: [ok], must: [{ rule: "clearOfPath", radius: 1 }] }, /nothing is connected to the "avoid" pin/],
    ["a closure with a slack", { rules: [{ kind: "closure", slack: 0.1 }] }, /rules\[0\]\.slack is not for a closure/],
    ["a brace between bodies", { rules: [{ ...ok, kind: "brace", sameBody: false }] }, /rules\[0\]\.sameBody cannot be false for a brace/],
    ["rail stops both ways", { rules: [{ ...ok, toAt: { every: 1, count: 2 } }] }, /rules\[0\]\.toAt must set exactly one/],
  ];
  for (const [name, params, message] of cases) {
    it(name, async () => {
      const go = link({ kit: BALLS, ...params } as never, rig);
      await expect(go).rejects.toThrow(message);
      await expect(go).rejects.toThrow(/^rigLink: /);
    });
  }

  it("links it cannot read", async () => {
    const made = async (): Promise<Geometry> => (await link({ kit: BALLS, rules: [ok] }, rig)).rig;
    const next = (geo: Geometry): Promise<unknown> => grow({ kit: BALLS, rules: [{ from: { socket: "down" }, place: [{ piece: "nub", socket: "m" }] }] }, geo);
    const kind = await made();
    kind.attrs.primitive.require("linkKind").setString(0, "rope");
    await expect(next(kind)).rejects.toThrow(/^rigGrow: primitive 0 on pin "rig" has linkKind "rope" and 2 vertices.*cable, brace, closure/);
    const anchor = await made();
    anchor.attrs.vertex.require("anchor").setTuple(0, [0, NaN, 0]);
    await expect(next(anchor)).rejects.toThrow(/^rigGrow: link 0 on pin "rig" has an anchor of NaN/);
    const rest = await made();
    rest.attrs.primitive.require("restLength").set(0, -1);
    await expect(next(rest)).rejects.toThrow(/^rigGrow: link 0 on pin "rig" has restLength -1/);
    const lost = await made();
    lost.attrs.primitive.remove("restLength");
    await expect(next(lost)).rejects.toThrow(/^rigGrow: .*no primitive attribute "restLength"; keep every column rigLink wrote/);
  });

  /** Whatever a pass writes, the next has to take. */
  const readable = async (rule: Partial<RigLinkRule>): Promise<number> => {
    const r = await link({ kit: BALLS, rules: [{ ...ok, ...rule }] }, rig);
    const rest = linksOf(r, BALLS).map((l) => l.rest);
    for (const v of rest) expect(Number.isFinite(v), `restLength ${v}`).toBe(true);
    await grow({ kit: BALLS, rules: [{ from: { socket: "down" }, place: [{ piece: "nub", socket: "m" }], maxDepth: 1 }] }, r.rig);
    return rest.length;
  };

  it("a slack or chance field that is not finite is refused where it is", async () => {
    for (const key of ["slack", "chance"]) {
      for (const field of [fn("div", 0, 0), fn("div", 1, 0), fn("sqrt", -1)]) await expect(readable({ [key]: field })).rejects.toThrow(new RegExp(`^rigLink: .*rules\\[0\\]\\.${key}.*(NaN|Infinity)`));
    }
  });

  it("a slack so long the cable leaves the world is refused, not written", async () => {
    // Past 1e9 m no pass reads a rest length; much past this the cook never ends.
    await expect(link({ kit: BALLS, rules: [{ ...ok, slack: 1e12 }] }, rig)).rejects.toThrow(/^rigLink: rules\[0\]\.slack/);
  });

  it("a radius past the edge of the world is refused", async () => {
    // 1e18 never ends; this one only writes nothing, with no word why.
    await expect(link({ kit: BALLS, rules: [{ ...ok, radius: 1e10 }] }, rig)).rejects.toThrow(/^rigLink: rules\[0\]\.radius/);
  });

  it("huge distances cook", async () => {
    expect(await readable({ distance: [0, 1e300] })).toBe(1);
  });
});
