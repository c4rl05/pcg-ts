/** Kits: registering, hashing and citing them, and what every refusal says. */
import { describe, expect, it } from "vitest";
import { type Kit, getKit, kitKey, listKits, prepareKit, registerKit, resolveKitParam } from "./kit.js";
import type { RigRule } from "./rules.js";
import { PIPES, attach, grow, path, readPieces, roots, volumeCloud } from "./rig.testsupport.js";

const named = (name: string, over: (k: { name: string; pieces: Record<string, unknown>[] }) => void = () => {}): Kit => {
  const kit = structuredClone(PIPES) as unknown as { name: string; pieces: Record<string, unknown>[] };
  kit.name = name;
  over(kit);
  return kit as unknown as Kit;
};

describe("a kit", () => {
  it("is copied, frozen and found by its name", () => {
    const mine = named("kit-a");
    const entry = registerKit(mine);
    (mine.pieces[0] as { id: string }).id = "changed";
    expect(entry.kit.pieces[0].id).toBe("straight");
    expect(() => ((entry.kit.pieces[0].tags as string[])[0] = "x")).toThrow();
    expect(() => ((entry.kit.pieces[0].sockets[0].frame.at as unknown as number[])[0] = 3)).toThrow();
    expect(getKit("kit-a")).toBe(entry);
    expect(getKit({ name: "kit-a", hash: entry.hash })).toBe(entry);
    expect(getKit(kitKey(entry))).toBe(entry);
    expect(listKits()).toContain("kit-a");
  });

  it("registers twice as the same record, and refuses other content under its name", () => {
    const entry = registerKit(named("kit-b"));
    expect(registerKit(named("kit-b"))).toBe(entry);
    expect(() => registerKit(named("kit-b", (k) => (k.pieces[0].cost = 9)))).toThrow(/"kit-b".*already registered with other content.*new name/);
    expect(getKit("kit-b")).toBe(entry);
  });

  it("hashes its content: not its name or the order of its keys, but every number in it", () => {
    const { hash } = prepareKit(PIPES);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(prepareKit(named("other")).hash).toBe(hash);
    const backwards = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(backwards) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, backwards(x)])) : v;
    expect(prepareKit(backwards(PIPES)).hash).toBe(hash);
    const edits: ((k: { pieces: any[] }) => void)[] = [
      (k) => (k.pieces[0].id = "z"),
      (k) => (k.pieces[0].tags = ["pipes"]),
      (k) => (k.pieces[0].solid[0].size[0] = 2.0000001),
      (k) => (k.pieces[0].solid[0].center[1] = 1e-9),
      (k) => (k.pieces[0].sockets[2].spacing = 0.31),
      (k) => (k.pieces[0].sockets[2].length = 1.81),
      (k) => (k.pieces[0].sockets[0].contact = 0.01),
      (k) => (k.pieces[0].sockets[0].capacity = 2),
      (k) => (k.pieces[5].clearance = []),
      (k) => (k.pieces[1].cost = 3.5),
      (k) => k.pieces.reverse(),
    ];
    const hashes = new Set([hash, ...edits.map((e) => prepareKit(named("other", e as never)).hash)]);
    expect(hashes.size).toBe(edits.length + 1);
  });

  it("is refused under a hash it does not have, or a name nothing has", () => {
    registerKit(named("kit-cited"));
    expect(() => getKit({ name: "kit-cited", hash: "0123456789abcdef" })).toThrow(/kit-cited.*0123456789abcdef.*changed/s);
    expect(() => getKit("kit-citd")).toThrow(/"kit-citd" is not registered.*kit-cited.*registerKit/s);
    expect(() => resolveKitParam("", "rigGrow")).toThrow(/^rigGrow: param "kit" must be/);
    // A whole kit is prepared once if nothing in it can change, and only then.
    const size = [2, 1, 1];
    const loose = Object.freeze({ name: "loose", pieces: [{ id: "a", tags: [], solid: [{ center: [0, 0, 0], size }], sockets: [] }] });
    const before = resolveKitParam(loose, "rigGrow");
    size[0] = 3;
    expect(resolveKitParam(loose, "rigGrow").hash).not.toBe(before.hash);
    const freeze = (v: unknown): void => void (typeof v === "object" && v !== null && (Object.values(v).forEach(freeze), Object.freeze(v)));
    freeze(loose);
    expect(resolveKitParam(loose, "rigGrow")).toBe(resolveKitParam(loose, "rigGrow"));
    expect(() => resolveKitParam({ nam: "x" }, "rigGrow")).toThrow(/^rigGrow: param "kit"/);
  });

  it("does the same whether named, cited or written into the param", async () => {
    const entry = registerKit(named("kit-c"));
    const rules: RigRule[] = [{ from: { tag: "end" }, maxDepth: 3, place: [{ piece: "straight", socket: "a" }] }];
    const start = roots([{ type: "straight" }]);
    const shapes = async (kit: unknown) => readPieces((await grow({ kit, rules }, start)).rig, entry.kit);
    const want = await shapes("kit-c");
    expect(want).toHaveLength(7);
    expect(await shapes({ name: "kit-c", hash: entry.hash })).toEqual(want);
    expect(await shapes(named("kit-c"))).toEqual(want);
  });

  it("two kits meet in one rig: a pass of the second sees the boxes of the first", async () => {
    registerKit(named("kit-first"));
    const first = await grow({ kit: "kit-first", rules: [{ from: { socket: "b" }, maxDepth: 2, place: [{ piece: "straight", socket: "a" }] }] }, roots([{ type: "straight" }]));
    const second = await attach({ kit: PIPES, rules: [{ from: { tag: "side" }, place: [{ piece: "lamp", socket: "mount" }] }] }, first.rig);
    const kits = second.rig.attrs.point.require("kit");
    expect(Array.from({ length: 9 }, (_, i) => kits.getString(i).split("@")[0])).toEqual([...Array(3).fill("kit-first"), ...Array(6).fill("test-pipes")]);
    // The far end is still open to it, and what is there is still in the way.
    const more = await grow({ kit: PIPES, rules: [{ from: { tag: "end" }, maxDepth: 3, place: [{ piece: "straight", socket: "a" }] }] }, second.rig, 2);
    expect(more.rig.pointCount).toBe(9 + 4);
  });
});

describe("a kit is refused with the piece, the key and the fix", () => {
  const piece = (over: Record<string, unknown>): unknown => ({ name: "bad", pieces: [{ id: "p", tags: [], solid: [], sockets: [], ...over }] });
  const socket = (over: Record<string, unknown>): unknown =>
    piece({ sockets: [{ id: "s", kind: "point", tag: "t", frame: { at: [0, 0, 0], out: [0, 0, 1], up: [0, 1, 0] }, ...over }] });
  const cases: [string, unknown, RegExp][] = [
    ["no name", { pieces: [] }, /needs a name/],
    ["a name with @", { name: "a@b", pieces: [] }, /"@"/],
    ["no pieces", { name: "bad", pieces: [] }, /at least one piece/],
    ["a misspelt key", piece({ clearence: [] }), /"p".*"clearence".*clearance/],
    ["two pieces of one id", { name: "bad", pieces: [{ id: "p", tags: [], solid: [], sockets: [] }, { id: "p", tags: [], solid: [], sockets: [] }] }, /two pieces are named "p"/],
    ["a stretch", piece({ stretch: { axis: 0, min: 1, max: 2 } }), /"p".*not supported yet/],
    ["a flat box", piece({ solid: [{ center: [0, 0, 0], size: [1, 0, 1] }] }), /"p" solid 0 size must be above 0/],
    ["half a turned box", piece({ solid: [{ center: [0, 0, 0], size: [1, 1, 1], out: [1, 0, 0] }] }), /needs both/],
    ["a skewed frame", socket({ frame: { at: [0, 0, 0], out: [0, 0, 1], up: [0, 1, 1] } }), /"p" socket "s".*not square/],
    ["a direction of nothing", socket({ frame: { at: [0, 0, 0], out: [0, 0, 0], up: [0, 1, 0] } }), /no direction/],
    ["a kind of socket there is none of", socket({ kind: "edge" }), /kind must be one of: point, rail, face; got "edge"/],
    ["a face with no size", socket({ kind: "face" }), /needs a size \[along \+X, along \+Y\], both above 0/],
    ["a face with one side", socket({ kind: "face", size: [2] }), /both above 0 and at most 1000000000, got \[2\]/],
    ["a face with no height", socket({ kind: "face", size: [2, 0] }), /both above 0 and at most 1000000000, got \[2,0\]/],
    ["a face with a length", socket({ kind: "face", size: [2, 1], length: 2 }), /"length" belongs to a rail; a face has a size/],
    ["a rail with a size", socket({ kind: "rail", length: 1, size: [2, 1] }), /"size" belongs to a face; a rail has a length/],
    ["a joint of no known type", socket({ joint: { type: "weld", axis: [1, 0, 0], min: 0, max: 0 } }), /"p" socket "s" joint type must be one of: hinge, slide, ball; got "weld"/],
    ["a joint with no axis", socket({ joint: { type: "hinge", min: 0, max: 0 } }), /joint axis must be three finite numbers/],
    ["a hinge with no limits", socket({ joint: { type: "hinge", axis: [1, 0, 0] } }), /joint min must be degrees from -180 to 0, got undefined/],
    ["limits that leave out the pose it is placed in", socket({ joint: { type: "slide", axis: [1, 0, 0], min: 1, max: 2 } }), /joint min must be metres.*0 is the pose the piece is placed in/],
    ["more than a full turn", socket({ joint: { type: "hinge", axis: [1, 0, 0], min: 0, max: 270 } }), /joint max must be degrees from 0 to 180/],
    ["a hinge that swings", socket({ joint: { type: "hinge", axis: [1, 0, 0], min: 0, max: 1, swing: 5 } }), /"swing" belongs to a ball/],
    ["a ball that does not", socket({ joint: { type: "ball", axis: [1, 0, 0] } }), /is a ball and needs a swing/],
    ["a misspelt joint key", socket({ joint: { type: "hinge", axis: [1, 0, 0], min: 0, max: 1, keepout: 1 } }), /unknown key "keepout".*keepOut/],
    ["a rail with no length", socket({ kind: "rail" }), /needs a length above 0/],
    ["a point with a spacing", socket({ spacing: 1 }), /"spacing" belongs to a rail or a face/],
    ["no capacity", socket({ capacity: 0 }), /capacity must be a whole number from 1/],
    ["a negative contact", socket({ contact: -1 }), /contact must be a number of 0 or more/],
    ["no tag", socket({ tag: "" }), /needs a tag/],
    ["a cost that is not finite", piece({ cost: NaN }), /cost must be a number/],
  ];
  for (const [name, kit, message] of cases) it(name, () => expect(() => prepareKit(kit)).toThrow(message));
});

describe("a node refuses, naming itself, the place and the way out", () => {
  const ok: RigRule = { from: { tag: "end" }, place: [{ piece: "straight", socket: "a" }] };
  const rule = (over: Record<string, unknown>): RigRule[] => [{ ...ok, ...over } as RigRule];
  const start = roots([{ type: "straight" }]);
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["no rules", { rules: [] }, /^rigGrow: param "rules" must be a list of at least one rule/],
    ["a misspelt rule key", { rules: rule({ prority: 1 }) }, /rules\[0\] has an unknown key "prority".*priority/],
    ["a piece the kit lacks", { rules: rule({ place: [{ piece: "strait", socket: "a" }] }) }, /rules\[0\]\.place\[0\]\.piece names "strait".*straight/],
    ["a socket the piece lacks", { rules: rule({ place: [{ piece: "straight", socket: "z" }] }) }, /rules\[0\]\.place\[0\]\.socket names "z".*a, b/],
    ["joining by a rail", { rules: rule({ place: [{ piece: "straight", socket: "under" }] }) }, /a rail of piece "straight".*point socket/],
    ["a tag nothing has", { rules: rule({ from: { tag: "ends" } }) }, /rules\[0\]\.from\.tag names "ends".*end/],
    ["conditions no socket meets", { rules: rule({ from: { tag: "side", piece: "cap" } }) }, /matches no socket/],
    ["offering nothing", { rules: rule({ place: [] }) }, /offers nothing/],
    ["an else with turns", { rules: rule({ else: { piece: "cap", socket: "a", turns: [0, 90] } }) }, /else\.turns must be one turn/],
    ["a chance above 1", { rules: rule({ chance: 1.2 }) }, /rules\[0\]\.chance must be a number from 0 to 1/],
    ["a weight below 0", { rules: rule({ place: [{ piece: "straight", socket: "a", weight: -1 }] }) }, /weight must be a number of 0 or more/],
    ["a field that is none", { rules: rule({ chance: { fn: "nope" } }) }, /rules\[0\]\.chance is not a field/],
    ["a graph param in a field", { rules: rule({ chance: { fn: "param", name: "k" } }) }, /reads the graph param "k"/],
    ["a field of three numbers", { rules: rule({ chance: { fn: "position" } }) }, /rules\[0\]\.chance resolved to 3 numbers/],
    ["two ways along a rail", { rules: rule({ at: { every: 1, count: 2 } }) }, /exactly one of "every", "cells", "count" and "random"/],
    ["an unknown must", { rules: rule({ must: [{ rule: "level" }] }) }, /must\[0\] must have a "rule" from: upright/],
    ["a path with nothing to avoid", { rules: rule({ must: [{ rule: "clearOfPath", radius: 1 }] }) }, /nothing is connected to the "avoid" pin/],
    ["a limit with no such tag", { rules: [ok], limits: [{ tag: "pip", max: 1 }] }, /limits\[0\]\.tag names "pip".*pipe/],
    ["a limit with no max", { rules: [ok], limits: [{ tag: "pipe" }] }, /limits\[0\]\.max must be a number/],
  ];
  for (const [name, params, message] of cases) {
    it(name, async () => {
      const go = grow({ kit: PIPES, ...params } as never, start);
      await expect(go).rejects.toThrow(message);
      await expect(go).rejects.toThrow(/^rigGrow: /);
    });
  }
  it("retreat on rigAttach", async () => {
    await expect(attach({ kit: PIPES, rules: rule({ retreat: 2 }) }, start)).rejects.toThrow(/^rigAttach: rules\[0\]\.retreat.*rigGrow/);
  });
  it("points where a path should be", async () => {
    await expect(grow({ kit: PIPES, rules: rule({ must: [{ rule: "clearOfPath", radius: 1 }] }) }, { rig: start, avoid: roots([{ type: "x" }]) })).rejects.toThrow(/"avoid" is points with no polylines/);
    await expect(grow({ kit: PIPES, rules: rule({ must: [{ rule: "clearOfPath", radius: 1 }] }) }, { rig: start, avoid: path([0, 50, 0], [1, 50, 0]) })).resolves.toBeDefined();
  });
  it("a rig it cannot read", async () => {
    const go = (rig: ReturnType<typeof roots>) => grow({ kit: PIPES, rules: [{ ...ok, maxDepth: 1 }] }, rig);
    await expect(go(roots([{ type: "strait" }]))).rejects.toThrow(/point 0 on pin "rig" has pieceType "strait".*straight/);
    await expect(go(roots([{ type: "straight" }, { type: "cap" }]))).rejects.toThrow(/points 0 and 1.*same piece.*different positions or seeds/);
    await expect(go(roots([{ type: "straight", rot: [0, 0, 0, 0] }]))).rejects.toThrow(/point 0.*"rot" that is no rotation/);
    await expect(go(roots([{ type: "straight", at: [NaN, 0, 0] }]))).rejects.toThrow(/point 0.*not finite/);
    const big = roots([{ type: "straight" }]);
    big.attrs.point.require("scale").setTuple(0, [2, 1, 1]);
    await expect(go(big)).rejects.toThrow(/point 0.*scale other than 1/);
    const typed = roots([{ type: "straight" }]);
    typed.attrs.point.add("depth", "f32", 1);
    await expect(go(typed)).rejects.toThrow(/"depth" on pin "rig" is f32 x1.*i32 x1/);
  });
  it("a volume of no known kind", async () => {
    const volumes = volumeCloud([{ at: [0, 0, 0], size: [1, 1, 1] }]);
    volumes.attrs.point.require("kind").setString(0, "solid");
    await expect(grow({ kit: PIPES, rules: [ok] }, { rig: start, volumes })).rejects.toThrow(/point 0 on pin "volumes" has kind "solid".*"reserved", "sweep" or "block"/);
  });
});
