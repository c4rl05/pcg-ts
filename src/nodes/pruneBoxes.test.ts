/**
 * `pruneBoxes`: the higher-priority piece survives where two boxes overlap.
 *
 * The reference is a brute-force greedy written HERE over a full conflict
 * matrix: no index, no early exit, every pair asked. What "overlap" means is
 * not restated: the matrix is read from boxContact's own `pairs` output, so
 * a pair the two nodes disagree about fails these tests. That boxContact is
 * right about overlap is boxContact.test.ts's subject.
 */
import { describe, expect, it } from "vitest";
import { type Geometry, createPointCloud, createPolyline } from "../data/index.js";
import { pointIdentities } from "../data/identity.js";
import { attribute } from "../fields/index.js";
import { makeGeometryItem } from "../graph/index.js";
import { Pcg32 } from "../random/index.js";
import { boxContact } from "./boxContact.js";
import { pruneBoxes, selfPrune } from "./filtering.js";
import { mergePoints } from "./pointOps.js";
import { firstGeo, permutePoints, pointRecords, runNode, shuffledOrder, snapshotGeometry } from "./nodes.testsupport.js";

interface Piece {
  lo?: number[];
  hi?: number[];
  P?: number[];
  rot?: number[];
  scale?: number[];
  seed?: number;
  rank?: number;
  group?: number;
  grow?: number[];
}

/** A cloud of unit cubes unless a piece says otherwise; seeds are the index. */
function cloud(pieces: readonly Piece[]): Geometry {
  const geo = createPointCloud(pieces.length);
  const pts = geo.attrs.point;
  pts.add("rank", "f32", 1, 0);
  pts.add("group", "i32", 1, -1);
  pts.add("grow", "f32", 3, [0, 0, 0]);
  pieces.forEach((p, i) => {
    pts.require("boundsMin").setTuple(i, p.lo ?? [-0.5, -0.5, -0.5]);
    pts.require("boundsMax").setTuple(i, p.hi ?? [0.5, 0.5, 0.5]);
    pts.require("P").setTuple(i, p.P ?? [0, 0, 0]);
    pts.require("rot").setTuple(i, p.rot ?? [0, 0, 0, 1]);
    pts.require("scale").setTuple(i, p.scale ?? [1, 1, 1]);
    pts.require("seed").setTuple(i, [p.seed ?? i]);
    pts.require("rank").setTuple(i, [p.rank ?? 0]);
    pts.require("group").setTuple(i, [p.group ?? -1 - i]);
    pts.require("grow").setTuple(i, p.grow ?? [0, 0, 0]);
  });
  return geo;
}

type Params = Parameters<typeof runNode<(typeof pruneBoxes)["defaultParams"]>>[1];

async function prune(geo: Geometry, params: Params = {}): Promise<Geometry> {
  return firstGeo((await runNode(pruneBoxes, params, { in: [makeGeometryItem(geo)] })).out);
}

/** The survivors' seeds, in output order: with seeds 0..n-1, their input indices. */
async function survivors(geo: Geometry, params: Params = {}): Promise<number[]> {
  const out = await prune(geo, params);
  return Array.from(out.attrs.point.require("seed").data.subarray(0, out.pointCount));
}

const refusal = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => "cooked",
    (e: unknown) => (e as Error).message,
  );

/**
 * Random boxes of every awkward kind: rotated, mirrored, flattened by a zero
 * scale or a zero extent, sharing one frame on a quarter lattice (so faces
 * are shared exactly), some coincident, and priorities that often tie.
 */
function tangle(n: number, seed: number, extent: number): Geometry {
  const r = new Pcg32(seed);
  const u = (): number => r.nextF32();
  const quarter = (span: number): number => Math.round(u() * span * 4) / 4;
  return cloud(
    Array.from({ length: n }, (_, i): Piece => {
      const shared = u() < 0.35;
      const lo = [0, 1, 2].map(() => (shared ? quarter(extent) - extent / 2 : -0.2 - u()));
      return {
        lo,
        hi: lo.map((v) => v + (u() < 0.08 ? 0 : shared ? 0.25 + quarter(1.5) : 0.4 + 1.5 * u())),
        P: shared ? [1, 2, 3] : [0, 1, 2].map(() => (u() - 0.5) * extent),
        rot: shared ? [0.1, 0.7, -0.2, 0.6] : u() < 0.3 ? [0, 0, 0, 1] : [0, 1, 2, 3].map(() => u() - 0.5),
        scale: shared ? [1, 1.5, 1] : u() < 0.1 ? [1, 0, 1] : [0, 1, 2].map(() => (u() < 0.2 ? -1 : 1) * (0.5 + u())),
        rank: Math.floor(u() * 4),
        group: Math.floor(u() * 12),
        grow: [0, 1, 2].map(() => (u() < 0.3 ? 0 : u() * 0.5 - 0.15)),
        seed: i,
      };
    }),
  );
}

/** Every conflict, both ways round, as boxContact's `pairs` reports them. */
async function conflicts(geo: Geometry, margins: boolean, exclude: boolean): Promise<(i: number, j: number) => boolean> {
  const item = [makeGeometryItem(geo)];
  const out = await runNode(
    boxContact,
    {
      mode: "overlap",
      excludeSelf: true,
      ...(margins ? { margin: attribute("grow", 3) } : {}),
      ...(exclude ? { excludeAttr: "group" } : {}),
    },
    { in: item, targets: item },
  );
  const pairs = firstGeo(out.pairs);
  const q = pairs.attrs.point.require("queryIndex").data;
  const t = pairs.attrs.point.require("targetIndex").data;
  const n = geo.pointCount;
  const hit = new Set<number>();
  for (let k = 0; k < pairs.pointCount; k++) hit.add(q[k] * n + t[k]).add(t[k] * n + q[k]);
  return (i, j) => hit.has(i * n + j);
}

/** Indices best first: rank descending, then identity, then index. */
function ranking(geo: Geometry): number[] {
  const rank = geo.attrs.point.require("rank").data;
  const id = pointIdentities(geo, "test");
  return Array.from({ length: geo.pointCount }, (_, i) => i).sort((a, b) => rank[b] - rank[a] || id[a] - id[b] || a - b);
}

describe("against brute force", () => {
  for (const [name, margins, exclude] of [
    ["boxes as stored", false, false],
    ["per-box margins", true, false],
    ["assemblies", false, true],
    ["margins and assemblies", true, true],
  ] as const) {
    it(`${name}: greedy and localMaximum keep exactly the reference's boxes`, async () => {
      let dropped = 0;
      let disagree = 0;
      for (let s = 1; s <= 25; s++) {
        const geo = tangle(160, s, 6);
        const meets = await conflicts(geo, margins, exclude);
        const order = ranking(geo);
        const greedy: number[] = [];
        for (const i of order) if (!greedy.some((j) => meets(i, j))) greedy.push(i);
        const local = order.filter((i, k) => !order.slice(0, k).some((j) => meets(i, j)));
        const params: Params = {
          priority: attribute("rank"),
          ...(margins ? { margin: attribute("grow", 3) } : {}),
          ...(exclude ? { excludeAttr: "group" } : {}),
        };
        const asc = (a: number, b: number): number => a - b;
        expect(await survivors(geo, params)).toEqual(greedy.slice().sort(asc));
        expect(await survivors(geo, { ...params, mode: "localMaximum" })).toEqual(local.slice().sort(asc));
        dropped += geo.pointCount - greedy.length;
        if (local.length < greedy.length) disagree++;
      }
      // The sets really compete, and the two rules really differ on them.
      expect(dropped).toBeGreaterThan(500);
      expect(disagree).toBe(25);
    });
  }

  it("mixed sizes over three decades", async () => {
    const r = new Pcg32(5);
    const geo = cloud(
      Array.from({ length: 400 }, () => {
        const h = 10 ** (r.nextF32() * 3 - 2);
        return {
          P: [0, 1, 2].map(() => (r.nextF32() - 0.5) * 12),
          rot: [0, 1, 2, 3].map(() => r.nextF32() - 0.5),
          lo: [-h, -h / 5, -h / 2],
          hi: [h, h / 5, h / 2],
          rank: r.nextF32(),
        };
      }),
    );
    const meets = await conflicts(geo, false, false);
    const kept: number[] = [];
    for (const i of ranking(geo)) if (!kept.some((j) => meets(i, j))) kept.push(i);
    expect(kept.length).toBeLessThan(380);
    expect(await survivors(geo, { priority: attribute("rank") })).toEqual(kept.sort((a, b) => a - b));
  });
});

describe("the contest", () => {
  it("is decided by priority, and a dropped box frees the space it wanted", async () => {
    // 0 - 1 - 2 in a row, each overlapping the next: 1 loses to 0, so 2 stays.
    const row = cloud([
      { P: [0, 0, 0], rank: 3 },
      { P: [0.8, 0, 0], rank: 2 },
      { P: [1.6, 0, 0], rank: 1 },
    ]);
    expect(await survivors(row, { priority: attribute("rank") })).toEqual([0, 2]);
    // Local maximum asks only whether a box outranks its neighbours: 2 does not.
    expect(await survivors(row, { priority: attribute("rank"), mode: "localMaximum" })).toEqual([0]);
  });

  it("boxes that only share a face both survive, rotated together or not", async () => {
    const rot = [0.18, 0.36, -0.54, 0.7];
    const cells = [0, 1, 2, 3].map((k) => ({ lo: [k * 0.1, 0, 0], hi: [(k + 1) * 0.1, 1, 1], P: [5, 6, 7], rot }));
    expect(await survivors(cloud(cells))).toEqual([0, 1, 2, 3]);
    expect(await survivors(cloud([{ P: [0, 0, 0] }, { P: [1, 0, 0] }]))).toEqual([0, 1]);
  });

  it("ties break to the lower identity, as selfPrune breaks them, and NaN ranks lowest", async () => {
    for (let s = 0; s < 20; s++) {
      const pair = cloud([{ P: [s, 0, 0] }, { P: [s + 0.3, 0, 0] }]);
      const id = pointIdentities(pair, "test");
      const winner = id[0] < id[1] ? 0 : 1;
      expect(await survivors(pair)).toEqual([winner]);
      const spaced = firstGeo((await runNode(selfPrune, { minDistance: 1 }, { in: [makeGeometryItem(pair)] })).out);
      expect(spaced.attrs.point.require("seed").get(0)).toBe(winner);
      pair.attrs.point.require("rank").setTuple(winner, [NaN]);
      pair.attrs.point.require("rank").setTuple(1 - winner, [-1e30]);
      expect(await survivors(pair, { priority: attribute("rank") })).toEqual([1 - winner]);
    }
  });

  it("does not depend on the order the boxes arrive in", async () => {
    const geo = tangle(300, 9, 7);
    for (const mode of ["greedy", "localMaximum"] as const) {
      const params: Params = { mode, priority: attribute("rank"), margin: attribute("grow", 3) };
      const want = pointRecords(await prune(geo, params)).sort();
      expect(want.length).toBeGreaterThan(20);
      for (const s of [1, 2, 3]) {
        const shuffled = permutePoints(geo, shuffledOrder(300, s));
        expect(pointRecords(await prune(shuffled, params)).sort()).toEqual(want);
      }
    }
  });

  it("a margin claims clearance: the larger of the two decides, in the box's own units", async () => {
    const at = (gap: number, a: Piece = {}, b: Piece = {}): Geometry => cloud([{ ...a, rank: 1 }, { ...b, P: [1 + gap, 0, 0] }]);
    const p: Params = { priority: attribute("rank") };
    expect(await survivors(at(0.25), p)).toEqual([0, 1]);
    expect(await survivors(at(0.25), { ...p, margin: [0.5, 0, 0] })).toEqual([0]);
    expect(await survivors(at(0.25), { ...p, margin: [0, 0.5, 0.5] })).toEqual([0, 1]);
    // Not the sum of the two, and exactly the clearance is enough.
    expect(await survivors(at(0.75), { ...p, margin: [0.5, 0.5, 0.5] })).toEqual([0, 1]);
    expect(await survivors(at(0.5), { ...p, margin: [0.5, 0.5, 0.5] })).toEqual([0, 1]);
    // Either box's own margin is enough, winner's or loser's.
    const grow = { ...p, margin: attribute("grow", 3) };
    expect(await survivors(at(0.25, { grow: [0.5, 0, 0] }), grow)).toEqual([0]);
    expect(await survivors(at(0.25, {}, { grow: [0.5, 0, 0] }), grow)).toEqual([0]);
    // A scale scales it: half of [0.4, 0, 0] no longer reaches 0.25.
    const half = { lo: [-1, -1, -1], hi: [1, 1, 1], scale: [0.5, 0.5, 0.5] };
    expect(await survivors(at(0.25, half, half), { ...p, margin: [0.4, 0, 0] })).toEqual([0, 1]);
    // Negative on both tolerates a shallow overlap.
    expect(await survivors(at(-0.1), p)).toEqual([0]);
    expect(await survivors(at(-0.1), { ...p, margin: -0.2 as never })).toEqual([0, 1]);
  });

  it("flat boxes in one plane never overlap until they claim a margin", async () => {
    const flat = { lo: [-1, -1, 0], hi: [1, 1, 0] };
    const decals = cloud([{ ...flat, rank: 1 }, { ...flat, P: [0.5, 0, 0] }]);
    expect(await survivors(decals, { priority: attribute("rank") })).toEqual([0, 1]);
    expect(await survivors(decals, { priority: attribute("rank"), margin: [0, 0, 0.01] })).toEqual([0]);
  });

  it("after a merge, a layer with no ids shares one and never competes; ids on every layer fix it", async () => {
    const bare = (xs: number[]): Geometry => {
      const g = cloud(xs.map((x) => ({ P: [x, 0, 0] })));
      g.attrs.point.remove("group");
      return g;
    };
    const ids = (g: Geometry, of: (i: number) => number): Geometry => {
      const col = g.attrs.point.add("group", "i32", 1, 0);
      for (let i = 0; i < g.pointCount; i++) col.setTuple(i, [of(i)]);
      return g;
    };
    const merge = async (...layers: Geometry[]): Promise<Geometry> =>
      firstGeo((await runNode(mergePoints, {}, { in: layers.map((g) => makeGeometryItem(g)) })).out);
    const cabinets = (): Geometry => ids(bare([0]), () => 1);
    const signs = [10, 10.2, 10.4];
    expect((await prune(await merge(cabinets(), bare(signs)), { excludeAttr: "group" })).pointCount).toBe(4);
    const fixed = await merge(cabinets(), ids(bare(signs), (i) => -1 - i));
    expect((await prune(fixed, { excludeAttr: "group" })).pointCount).toBe(2);
  });

  it("excludeAttr keeps the parts of one assembly from competing", async () => {
    const parts = cloud([
      { group: 1, rank: 2 },
      { group: 1, rank: 1, P: [0.2, 0, 0] },
      { group: 2, rank: 0, P: [0.4, 0, 0] },
    ]);
    const p: Params = { priority: attribute("rank") };
    expect(await survivors(parts, p)).toEqual([0]);
    expect(await survivors(parts, { ...p, excludeAttr: "group" })).toEqual([0, 1]);
    parts.attrs.point.add("unit", "string", 1, "");
    ["sink", "sink", "pipe"].forEach((s, i) => parts.attrs.point.require("unit").setString(i, s));
    expect(await survivors(parts, { ...p, excludeAttr: "unit" })).toEqual([0, 1]);
  });
});

type Quat = [number, number, number, number];

const unit = (q: Quat): Quat => q.map((v) => v / Math.hypot(...q)) as Quat;

/** `v` turned by unit quaternion `q`, in f64. */
function turn(q: Quat, v: readonly number[]): number[] {
  const [x, y, z, w] = q;
  const t = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
  return [v[0] + w * t[0] + (y * t[2] - z * t[1]), v[1] + w * t[1] + (z * t[0] - x * t[2]), v[2] + w * t[2] + (x * t[1] - y * t[0])];
}

/** Frames a wall may stand in: at the origin, turned, far away, and both. */
const FRAMES: readonly (readonly [string, Quat, number[]])[] = [
  ["at the origin", [0, 0, 0, 1], [0, 0, 0]],
  ["turned 45 degrees", unit([0, 0.3826834323650898, 0, 0.9238795325112867]), [0, 0, 0]],
  ["turned every way", unit([0.2, -0.5, 0.31, 0.7]), [13.7, 2.1, -8.9]],
  ["3,000 units away", [0, 0, 0, 1], [3000.1, 12.3, -2000.7]],
  ["turned, 3,000 units away", unit([0.1, 0.5, -0.2, 0.8]), [3000.1, 12.3, -2000.7]],
];

describe("pieces set side by side", () => {
  it("the reviewer's rows: 200 boxes of 0.3, and 100 boxes of 0.1, all survive", async () => {
    const row = (n: number, w: number): Geometry =>
      cloud(Array.from({ length: n }, (_, i) => ({ P: [i * w, 0, 0], lo: [-w / 2, 0, 0], hi: [w / 2, 1, 1] })));
    expect(await survivors(row(200, 0.3))).toHaveLength(200);
    expect(await survivors(row(100, 0.1))).toHaveLength(100);
    // The case is real: the stored positions overlap by a rounding error.
    const item = [makeGeometryItem(row(200, 0.3))];
    const out = await runNode(boxContact, { mode: "overlap", excludeSelf: true }, { in: item, targets: item });
    expect(firstGeo(out.pairs).pointCount).toBeGreaterThan(50);
  });

  for (const [name, rot, at] of FRAMES) {
    it(`${name}: a row and a block survive whole, scaled or not, and 1 mm of overlap does not`, async () => {
      const block = (w: number, nx: number, ny: number, nz: number, scaled: boolean, deep = 0): Geometry =>
        cloud(
          Array.from({ length: nx * ny * nz }, (_, i): Piece => {
            const cell = [i % nx, Math.floor(i / nx) % ny, Math.floor(i / nx / ny)];
            const h = scaled ? 0.5 : w / 2;
            return {
              P: turn(rot, cell.map((c) => c * w)).map((v, a) => v + at[a]),
              rot,
              lo: [-h - deep, -h, -h],
              hi: [h, h, h],
              scale: scaled ? [w, w, w] : [1, 1, 1],
            };
          }),
        );
      for (const mode of ["greedy", "localMaximum"] as const) {
        for (const scaled of [false, true]) {
          expect(await survivors(block(0.3, 200, 1, 1, scaled), { mode })).toHaveLength(200);
          expect(await survivors(block(0.7, 8, 7, 5, scaled), { mode })).toHaveLength(280);
        }
      }
      expect((await survivors(block(0.3, 200, 1, 1, false, 0.001))).length).toBeLessThan(150);
    });

    it(`${name}: greedy and localMaximum match overlaps decided in whole numbers`, async () => {
      for (let s = 1; s <= 12; s++) {
        const r = new Pcg32(s);
        const int = (n: number): number => Math.floor(r.nextF32() * n);
        // Boxes on a lattice of 0.3: which overlap is integer arithmetic.
        const cells = Array.from({ length: 220 }, () => {
          const lo = [int(14), int(8), int(8)];
          return { lo, hi: lo.map((v) => v + 1 + int(3)) };
        });
        const geo = cloud(
          cells.map((c, i) => ({
            P: turn(rot, c.lo.map((v, k) => ((v + c.hi[k]) / 2) * 0.3)).map((v, a) => v + at[a]),
            rot,
            lo: c.lo.map((v, k) => ((v - c.hi[k]) / 2) * 0.3),
            hi: c.lo.map((v, k) => ((c.hi[k] - v) / 2) * 0.3),
            rank: int(3),
            seed: i,
          })),
        );
        const meets = (i: number, j: number): boolean =>
          [0, 1, 2].every((k) => cells[i].lo[k] < cells[j].hi[k] && cells[j].lo[k] < cells[i].hi[k]);
        const order = ranking(geo);
        const greedy: number[] = [];
        for (const i of order) if (!greedy.some((j) => meets(i, j))) greedy.push(i);
        const local = order.filter((i, k) => !order.slice(0, k).some((j) => meets(i, j)));
        const asc = (a: number, b: number): number => a - b;
        const params: Params = { priority: attribute("rank") };
        expect(await survivors(geo, params)).toEqual(greedy.sort(asc));
        expect(await survivors(geo, { ...params, mode: "localMaximum" })).toEqual(local.sort(asc));
        const shuffled = permutePoints(geo, shuffledOrder(220, s));
        expect((await survivors(shuffled, params)).sort(asc)).toEqual(greedy);
      }
    });
  }

  it("300 flat signs rolled in the plane of a wall turned 30 degrees all survive", async () => {
    for (const at of [[0, 0, 0], [800.3, 4.4, -611.9]]) {
      const r = new Pcg32(30);
      const u = (): number => r.nextF32();
      const wall: Quat = [0, Math.sin(Math.PI / 12), 0, Math.cos(Math.PI / 12)];
      const signs = Array.from({ length: 300 }, (): Piece => {
        const a = u() * Math.PI;
        const [x, y, z, w] = wall;
        // wall * roll about its own normal, z.
        const [s, c] = [Math.sin(a), Math.cos(a)];
        const big = 0.2 + 2 * u() * u();
        return {
          P: turn(wall, [u() * 12, u() * 5, 0]).map((v, k) => v + at[k]),
          rot: [x * c + y * s, y * c - x * s, w * s + z * c, w * c - z * s],
          lo: [-big, -0.3, 0],
          hi: [big, 0.3, 0],
        };
      });
      expect(await survivors(cloud(signs))).toHaveLength(300);
      expect((await survivors(cloud(signs), { margin: [0, 0, 0.01] })).length).toBeLessThan(150);
    }
  });
});

describe("localMaximum across streamed cells", () => {
  /** Cells of `size` on x and z, each pruned with a halo and cropped to its own points. */
  async function cellByCell(geo: Geometry, size: number, halo: number, params: Params): Promise<string[]> {
    const out: string[] = [];
    for (let cx = -12; cx < 12; cx += size) {
      for (let cz = -12; cz < 12; cz += size) {
        const within = (g: Geometry, pad: number): number[] => {
          const d = g.attrs.point.require("P").data;
          const keep: number[] = [];
          for (let i = 0; i < g.pointCount; i++) {
            const x = d[i * 3];
            const z = d[i * 3 + 2];
            if (x >= cx - pad && x < cx + size + pad && z >= cz - pad && z < cz + size + pad) keep.push(i);
          }
          return keep;
        };
        const cell = await prune(permutePoints(geo, within(geo, halo)), params);
        out.push(...pointRecords(permutePoints(cell, within(cell, 0))));
      }
    }
    return out.sort();
  }

  it("gives the whole-region answer from the halo its description states", async () => {
    const r = new Pcg32(77);
    const u = (): number => r.nextF32();
    const pieces = Array.from({ length: 900 }, (): Piece => ({
      // Off-centre boxes: the halo is measured from P, not from the centre.
      lo: [-0.2, 0, -0.2],
      hi: [0.3 + u(), 0.5, 0.3],
      P: [u() * 24 - 12, u(), u() * 24 - 12],
      rot: [0, u() - 0.5, 0, u() - 0.5],
      rank: Math.floor(u() * 3),
    }));
    const geo = cloud(pieces);
    const margin = 0.1;
    // Twice the farthest any grown corner lies from its point.
    const halo = 2 * Math.hypot(1.3 + margin, 0.5 + margin, 0.3 + margin);
    const params: Params = { mode: "localMaximum", priority: attribute("rank"), margin: [margin, margin, margin] };
    const whole = pointRecords(await prune(geo, params)).sort();
    expect(whole.length).toBeGreaterThan(100);
    for (const size of [4, 6, 8]) expect(await cellByCell(geo, size, halo, params)).toEqual(whole);
    // The control: without the halo the seams disagree.
    expect(await cellByCell(geo, 4, 0, params)).not.toEqual(whole);
  });

  it("and judges pieces that abut across a border as the whole region does", async () => {
    const tiles = cloud(
      Array.from({ length: 80 * 12 }, (_, i) => ({
        P: [(i % 80) * 0.3 - 11.9, 0, Math.floor(i / 80) * 0.3 - 1.7],
        lo: [-0.15, 0, -0.15],
        hi: [0.15, 0.3, 0.15],
        // Every fifth tile is wide enough to take its neighbours' room.
        scale: i % 5 === 0 ? [1.7, 1, 1] : [1, 1, 1],
        rank: i % 5 === 0 ? 1 : 0,
      })),
    );
    const params: Params = { mode: "localMaximum", priority: attribute("rank") };
    const whole = pointRecords(await prune(tiles, params)).sort();
    // 192 wide tiles, the two of each four between them they leave, and the 12 at the open end.
    expect(whole).toHaveLength(588);
    for (const size of [2, 3, 4]) expect(await cellByCell(tiles, size, 2 * Math.hypot(0.255, 0.3, 0.15), params)).toEqual(whole);
  });

  it("which greedy cannot: a row of overlapping boxes is one unbounded chain", async () => {
    const row = cloud(Array.from({ length: 25 }, (_, i) => ({ P: [i * 0.8 - 10, 0, 0], rank: -i })));
    const halo = 2 * Math.hypot(0.5, 0.5, 0.5);
    for (const mode of ["greedy", "localMaximum"] as const) {
      const params: Params = { mode, priority: attribute("rank") };
      const whole = pointRecords(await prune(row, params)).sort();
      expect(whole.length).toBe(mode === "greedy" ? 13 : 1);
      const cells = expect(await cellByCell(row, 4, halo, params));
      if (mode === "greedy") cells.not.toEqual(whole);
      else cells.toEqual(whole);
    }
  });
});

describe("what comes out", () => {
  it("survivors keep their order and every attribute", async () => {
    const geo = tangle(80, 3, 4);
    const out = await prune(geo, { priority: attribute("rank") });
    const kept = Array.from(out.attrs.point.require("seed").data.subarray(0, out.pointCount));
    expect(kept.length).toBeLessThan(80);
    expect(kept).toEqual(kept.slice().sort((a, b) => a - b));
    expect(snapshotGeometry(out)).toEqual(snapshotGeometry(permutePoints(geo, kept)));
  });

  it("topology keep preserves the primitives that lose no point", async () => {
    const path = createPolyline([0, 0, 0, 5, 0, 0, 10, 0, 0]);
    const pts = path.attrs.point;
    for (const [name, v] of [["boundsMin", -0.5], ["boundsMax", 0.5]] as const) {
      const a = pts.get(name) ?? pts.add(name, "f32", 3, [0, 0, 0]);
      for (let i = 0; i < 3; i++) a.setTuple(i, [v, v, v]);
    }
    expect((await prune(path)).primitiveCount).toBe(0);
    expect((await prune(path, { topology: "keep" })).primitiveCount).toBe(1);
    expect((await prune(path, { topology: "keep", margin: [6, 0, 0] })).primitiveCount).toBe(0);
  });

  it("points nobody gave boxes are refused, naming setBounds; flat boxes, one point and a margin are not", async () => {
    const dot = { lo: [0, 0, 0], hi: [0, 0, 0] };
    const dots = cloud([dot, { ...dot, P: [0.2, 0, 0] }]);
    expect(await refusal(prune(dots))).toMatch(/pruneBoxes: all 2 points on pin "in" carry a box of zero size.*setBounds/);
    expect(await refusal(prune(dots, { margin: [-1, 0, 0] }))).toMatch(/setBounds/);
    expect(await survivors(dots, { margin: [0.5, 0.5, 0.5] })).toHaveLength(1);
    expect(await survivors(cloud([dot]))).toEqual([0]);
    expect(await survivors(cloud([dot, { lo: [0, 0, 0], hi: [1, 0, 0] }]))).toEqual([0, 1]);
  });

  it("an empty cloud comes out empty, with its columns", async () => {
    for (const mode of ["greedy", "localMaximum"] as const) {
      const out = await prune(cloud([]), { mode, priority: attribute("rank"), margin: attribute("grow", 3), excludeAttr: "group" });
      expect(out.pointCount).toBe(0);
      expect(out.attrs.point.names()).toContain("rank");
    }
  });
});

describe("refusals name the node and the fix", () => {
  it("bad params", async () => {
    const geo = cloud([{}, {}]);
    expect(await refusal(prune(geo, { mode: "best" as never }))).toMatch(/pruneBoxes: mode must be "greedy" or "localMaximum", got "best"/);
    expect(await refusal(prune(geo, { topology: "some" as never }))).toMatch(/pruneBoxes: topology must be "drop" or "keep"/);
    expect(await refusal(prune(geo, { margin: [0, NaN, 0] }))).toMatch(/pruneBoxes.*margin.*finite/s);
    expect(await refusal(prune(geo, { excludeAttr: "gruop" }))).toMatch(/pruneBoxes: point attribute "gruop" not found; did you mean "group"/);
    expect(await refusal(prune(geo, { excludeAttr: "grow" }))).toMatch(/pruneBoxes: "excludeAttr" "grow" has tupleSize 3/);
    expect(await refusal(prune(geo, { priority: attribute("scale", 3) }))).toMatch(/pruneBoxes.*priority/s);
  });

  it("points without a usable box", async () => {
    const bare = cloud([{}]);
    bare.attrs.point.remove("boundsMax");
    expect(await refusal(prune(bare))).toMatch(/pruneBoxes: the input on pin "in" has no "boundsMax".*setBounds/);
    expect(await refusal(prune(cloud([{}, { lo: [1, 0, 0], hi: [0, 1, 1] }])))).toMatch(/pruneBoxes: point 1 on pin "in" has an inside-out box along x/);
  });
});
