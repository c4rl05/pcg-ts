import { describe, expect, it } from "vitest";
import { copyParamValue, frozenParamValue, sameParamValue, withoutNegativeZero } from "./paramValue.js";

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

  it("turns -0 into 0 at any depth and touches nothing else", () => {
    const out = withoutNegativeZero({ a: [-0, 1], b: { c: -0 }, s: "x" }) as { a: number[]; b: { c: number }; s: string };
    expect(Object.is(out.a[0], 0)).toBe(true);
    expect(Object.is(out.b.c, 0)).toBe(true);
    expect(out).toEqual({ a: [0, 1], b: { c: 0 }, s: "x" });
  });
});
