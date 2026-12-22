/**
 * Copying and comparing param values of any depth. A json param holds
 * nested lists and objects, so a one-level copy would share the caller's,
 * and a one-level compare would call two equal ones different.
 */
import type { ParamValue } from "./params.js";

/** A detached copy: nothing in it is shared with the original. */
export function copyParamValue(v: ParamValue): ParamValue {
  if (Array.isArray(v)) return v.map((e) => copyParamValue(e as ParamValue)) as ParamValue;
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, copyParamValue(e as ParamValue)])) as ParamValue;
  }
  return v;
}

/** A detached copy frozen all the way down. */
export function frozenParamValue(v: ParamValue): ParamValue {
  if (Array.isArray(v)) return Object.freeze(v.map((e) => frozenParamValue(e as ParamValue))) as ParamValue;
  if (typeof v === "object" && v !== null) {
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
  const plain = (o: object): boolean => Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null;
  // A live Field is an instance: the same one or a different one.
  if (!plain(a) || !plain(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameParamValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/**
 * A json param's value with every -0 as 0. JSON has one zero, so a node that
 * takes a json param reads it through this and a graph cooks the same bytes
 * before a save and after it. A kit computed from half sizes and signs is
 * full of -0, and refusing it over a sign nobody wrote would help no one.
 */
export function withoutNegativeZero(v: unknown): unknown {
  if (v === 0) return 0;
  if (Array.isArray(v)) return v.map(withoutNegativeZero);
  if (typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, withoutNegativeZero(e)]));
  }
  return v;
}
