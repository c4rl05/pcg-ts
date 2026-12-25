/**
 * Copying and comparing param values of any depth. A json param holds
 * nested lists and objects, so a one-level copy would share the caller's,
 * and a one-level compare would call two equal ones different.
 */
import type { DataItem } from "./data.js";
import type { ParamValue } from "./params.js";

const immutableArrays = new WeakSet<object>();

/**
 * Copy a flat parameter array into an immutable snapshot. Repeated CPU
 * cooks can reuse its signature without comparing every element. Pass a
 * new snapshot to graph.setParam to change it. The original stays writable.
 */
export function immutableParamArray<T extends number | string | boolean>(
  values: readonly T[],
): readonly T[] {
  if (immutableArrays.has(values)) return values;
  const copy = Array.from(values);
  for (const item of copy) {
    if (typeof item !== "number" && typeof item !== "string" && typeof item !== "boolean") {
      throw new TypeError("immutableParamArray expects numbers, strings or booleans");
    }
  }
  immutableArrays.add(copy);
  return Object.freeze(copy);
}

export function isImmutableParamArray(value: object): boolean {
  return immutableArrays.has(value);
}

export function isDataItemValue(v: object): v is DataItem {
  const it = v as { kind?: unknown; rev?: unknown };
  return (
    (it.kind === "geometry" || it.kind === "value" || it.kind === "instances") &&
    typeof it.rev === "number"
  );
}

/**
 * Whether an object is one JSON could have written. An instance, such as a
 * live Field, is passed on by reference and equals only itself: a copy of its
 * own properties would be a different thing with the same names on it.
 */
const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** A detached copy: nothing in it is shared with the original but live data items, which are known by which object they are. */
export function copyParamValue(v: ParamValue): ParamValue {
  if (Array.isArray(v)) return v.map((e) => copyParamValue(e as ParamValue)) as ParamValue;
  if (isPlain(v) && !isDataItemValue(v)) return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, copyParamValue(e as ParamValue)])) as ParamValue;
  return v;
}

/** The same copy, frozen all the way down to those items. */
export function frozenParamValue(v: ParamValue): ParamValue {
  if (Array.isArray(v)) return Object.freeze(v.map((e) => frozenParamValue(e as ParamValue))) as ParamValue;
  if (isPlain(v) && !isDataItemValue(v)) {
    return Object.freeze(Object.fromEntries(Object.entries(v).map(([k, e]) => [k, frozenParamValue(e as ParamValue)]))) as ParamValue;
  }
  return v;
}

/** Value equality; the order of an object's keys does not count. */
export function sameParamValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameParamValue(v, b[i]));
  }
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameParamValue(a[k], b[k]))
  );
}

/**
 * A json param's value with every -0 as 0. JSON has one zero, so a node that
 * takes a json param reads it through this and a graph cooks the same bytes
 * before a save and after it. A kit computed from half sizes and signs is
 * full of -0, and refusing it over a sign nobody wrote would help no one.
 */
export function withoutNegativeZero(v: unknown): unknown {
  if (isSettled(v)) return v;
  if (v === 0) return 0;
  if (Array.isArray(v)) return v.map(withoutNegativeZero);
  if (isPlain(v)) return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, withoutNegativeZero(e)]));
  return v;
}

/** The json values a graph holds as its own: detached, frozen, every -0 as 0, each with its hash once one was asked for. */
const settled = new WeakMap<object, { hash?: string }>();

export const isSettled = (v: unknown): v is object => typeof v === "object" && v !== null && settled.has(v);

/** A json param's value as a graph keeps it: nobody can change it, so what is worked out from it holds for as long as it does. */
export function settledJson(v: unknown): unknown {
  if ((!Array.isArray(v) && !isPlain(v)) || settled.has(v)) return v;
  const own = frozenParamValue(withoutNegativeZero(v) as ParamValue) as object;
  settled.set(own, {});
  return own;
}

/** `make(v)`, worked out once for a value a graph holds as its own. */
export function settledHash(v: object, make: () => string): string {
  const entry = settled.get(v);
  if (entry === undefined) return make();
  return (entry.hash ??= make());
}
