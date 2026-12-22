/** What a rig says at its edges: rows across passes, twins, and paths that are not paths. */
import { describe, expect, it } from "vitest";
import type { Kit, Socket } from "./kit.js";
import { attach, path, roots } from "./rig.testsupport.js";

const mount: Socket = { id: "m", kind: "point", tag: "m", frame: { at: [0, 0, 0], out: [0, 1, 0], up: [0, 0, 1] } };
const KIT: Kit = {
  name: "edges",
  pieces: [
    {
      id: "beam",
      tags: ["beam"],
      solid: [{ center: [0, 0, 0], size: [4, 0.2, 0.2] }],
      sockets: [
        { id: "under", kind: "rail", tag: "under", frame: { at: [-1.5, -0.1, 0], out: [0, -1, 0], up: [0, 0, 1] }, length: 3, capacity: 2 },
        { id: "front", kind: "rail", tag: "front", frame: { at: [-1.5, 0, 0.1], out: [0, 0, 1], up: [0, 1, 0] }, length: 3 },
      ],
    },
    { id: "lamp", tags: [], solid: [{ center: [0, -0.1, 0], size: [0.1, 0.2, 0.1] }], sockets: [mount] },
  ],
};
const lamps = (tag: string, count: number) => ({ kit: KIT, rules: [{ from: { tag }, at: { count }, place: [{ piece: "lamp", socket: "m" }] }] });
const beam = () => roots([{ type: "beam" }]);

describe("a rig at its edges", () => {
  it("numbers rows on from the passes before, so one number is one row", async () => {
    const one = await attach(lamps("under", 2), beam());
    const two = await attach(lamps("front", 3), one.rig);
    const group = [...two.rig.attrs.point.require("group").data.slice(0, 6)];
    const index = [...two.rig.attrs.point.require("groupIndex").data.slice(0, 6)];
    expect(group).toEqual([-1, 0, 0, 1, 1, 1]);
    // Each row is counted along its rail, whatever order it was placed in.
    expect(index.slice(1, 3).sort()).toEqual([0, 1]);
    expect(index.slice(3).sort()).toEqual([0, 1, 2]);
  });

  it("says a rail is full, not crowded, when its capacity is what stopped it", async () => {
    const out = await attach(lamps("under", 3), beam());
    expect(out.rig.pointCount).toBe(3);
    const reason = out.rejects!.attrs.point.require("reason");
    expect(out.rejects!.pointCount).toBe(1);
    expect(reason.getString(0)).toBe("capacity");
  });

  it("knows two pieces placed by hand on one spot as twins, 0 and -0 alike", async () => {
    const twins = roots([{ type: "beam", at: [0, 0, 0] }, { type: "beam", at: [-0, 0, 0] }]);
    await expect(attach(lamps("under", 1), twins)).rejects.toThrow(/points 0 and 1 on pin "rig" are the same piece/);
  });

  it("refuses a path with a position that is not finite, and one too far out", async () => {
    const params = { ...lamps("under", 1), must: [{ rule: "clearOfPath" as const, radius: 1 }] };
    await expect(attach(params, { rig: beam(), avoid: path([0, 5, 0], [NaN, 5, 0]) })).rejects.toThrow(/point 1 on pin "avoid" is at a position that is not finite/);
    await expect(attach(params, { rig: beam(), avoid: path([0, 5, 0], [1e12, 5, 0]) })).rejects.toThrow(/point 1 on pin "avoid".*farther than/);
  });
});
