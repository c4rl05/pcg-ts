import { describe, expect, it } from "vitest";
import { serializeGraph } from "../nodes/index.js";
import { rigGrow } from "../rig/index.js";
import { makeValueItem } from "./data.js";
import { Graph } from "./graph.js";
import { copyParamValue, frozenParamValue, isSettled, sameParamValue, settledHash, settledJson, withoutNegativeZero } from "./paramValue.js";

const nested = () => ({ name: "k", pieces: [{ at: [0, 1, 2], tags: ["a"] }], on: true, none: null });

describe("param values of any depth", () => {
  it("copies all the way down", () => {
    const v = nested();
    const c = copyParamValue(v) as unknown as ReturnType<typeof nested>;
    expect(c).toEqual(v);
    c.pieces[0].at[0] = 9;
    expect(v.pieces[0].at[0]).toBe(0);
  });

  it("freezes a copy and leaves the original writable", () => {
    const v = nested();
    const f = frozenParamValue(v) as unknown as ReturnType<typeof nested>;
    expect(Object.isFrozen(f.pieces[0].at)).toBe(true);
    expect(Object.isFrozen(v.pieces[0].at)).toBe(false);
  });

  it("compares by value, ignoring key order", () => {
    expect(sameParamValue(nested(), nested())).toBe(true);
    expect(sameParamValue({ a: 1, b: [2] }, { b: [2], a: 1 })).toBe(true);
    const other = nested();
    other.pieces[0].at[2] = 3;
    expect(sameParamValue(nested(), other)).toBe(false);
    expect(sameParamValue({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameParamValue({ a: undefined }, { b: undefined })).toBe(false);
    expect(sameParamValue([1], { 0: 1 })).toBe(false);
    expect(sameParamValue(null, {})).toBe(false);
  });

  it("passes an instance on by reference, and takes an object with no prototype as plain", () => {
    class Live {
      at = [-0];
    }
    const live = new Live();
    const held = { live } as never;
    expect((copyParamValue(held) as unknown as { live: Live }).live).toBe(live);
    expect((frozenParamValue(held) as unknown as { live: Live }).live).toBe(live);
    expect((withoutNegativeZero(held) as { live: Live }).live).toBe(live);
    expect(Object.isFrozen(live)).toBe(false);
    expect(settledJson(live)).toBe(live);
    const bare = Object.assign(Object.create(null) as object, { at: [-0] });
    expect(Object.is((settledJson(bare) as { at: number[] }).at[0], 0)).toBe(true);
  });

  it("keeps live data items the objects they are", () => {
    const item = makeValueItem(3);
    expect((copyParamValue([item] as never) as unknown[])[0]).toBe(item);
    expect((frozenParamValue([item] as never) as unknown[])[0]).toBe(item);
  });

  it("settles a json value once, and hashes it once", () => {
    const v = { at: [-0, 1] };
    const own = settledJson(v) as typeof v;
    expect(own).not.toBe(v);
    expect(Object.is(own.at[0], 0)).toBe(true);
    expect(Object.isFrozen(own.at)).toBe(true);
    expect([isSettled(v), isSettled(own)]).toEqual([false, true]);
    expect(settledJson(own)).toBe(own);
    let made = 0;
    const make = (): string => `h${made++}`;
    expect([settledHash(own, make), settledHash(own, make), made]).toEqual(["h0", "h0", 1]);
    expect([settledHash(v, make), settledHash(v, make)]).toEqual(["h1", "h2"]);
  });

  it("keeps a graph's json param out of reach of the object it was set from", () => {
    const g = new Graph();
    const rules = [{ from: { tag: "end" }, place: [{ piece: "a", socket: "b" }] }];
    const node = g.add(rigGrow, { rules: rules as never });
    rules[0].from.tag = "other";
    const tag = (): string => (serializeGraph(g).nodes[0].params?.rules as unknown as typeof rules)[0].from.tag;
    expect(tag()).toBe("end");
    // What is written out is the caller's own again, to edit as they like.
    const out = serializeGraph(g).nodes[0].params?.rules as unknown as typeof rules;
    out[0].from.tag = "mine";
    expect(tag()).toBe("end");
    g.setParam(node, "rules", rules as never);
    expect(tag()).toBe("other");
  });

  it("turns -0 into 0 at any depth and touches nothing else", () => {
    const out = withoutNegativeZero({ a: [-0, 1], b: { c: -0 }, s: "x" }) as { a: number[]; b: { c: number }; s: string };
    expect(Object.is(out.a[0], 0)).toBe(true);
    expect(Object.is(out.b.c, 0)).toBe(true);
    expect(out).toEqual({ a: [0, 1], b: { c: 0 }, s: "x" });
  });
});
