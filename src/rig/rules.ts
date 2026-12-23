/**
 * RULES, as they are written and as the solver reads them.
 *
 * A rule says what may join a socket: which sockets it answers for (`from`),
 * what it offers there (`place`), and what must hold (`must`). It is JSON,
 * so a saved graph carries it whole. {@link compileRules} checks all of it
 * before anything is placed and turns every name into an index, so no string
 * is compared per candidate.
 */
import type { Geometry } from "../data/index.js";
import { suggestNames } from "../diagnostics/didYouMean.js";
import { type Field, type FieldLike, isField } from "../fields/index.js";
import { fieldFromJson, unboundParamNamesOf } from "../fields/fieldJson.js";
import type { FieldSpec } from "../fields/spec.js";
import { resolveOn } from "../nodes/util.js";
import { isObject } from "./kit.js";
import { type KitTable, typeOf } from "./kitTable.js";
import { sinCosDeg } from "./pose.js";

/** A number, or a field expression in its serialized form. */
export type RuleNumber = number | FieldSpec;

/** One thing a rule offers a socket: this piece, joined by that socket of its own. */
export type RigOption = {
  readonly piece: string;
  /** The offered piece's own socket that meets the open one. A point socket. */
  readonly socket: string;
  /** Turns about the join's axis, in degrees, each a candidate. Default [0]. Quarter turns are exact. */
  readonly turns?: readonly number[];
  /** Its share of the choice, split evenly over its turns. Default 1; 0 is never chosen. A field is read at the socket. */
  readonly weight?: RuleNumber;
};

/** Something every piece the rule places must satisfy. */
export type RigMust =
  /** The piece's own `axis` (default +Y) within `within` degrees of the world's up (default 5). */
  | { readonly rule: "upright"; readonly within?: number; readonly axis?: readonly [number, number, number] }
  /**
   * The field is above 0 (inside) or not above 0 (outside) at the 8 corners and the centre of the piece's box,
   * or only at the points listed in `at`, in the piece's own space: one, the middle of its cell, does on a grid.
   * Or, with `ahead`, that many metres out from each point socket growth goes on from, the piece at rest: where the next would lead.
   */
  | { readonly rule: "inside" | "outside"; readonly region: RuleNumber; readonly at?: readonly (readonly [number, number, number])[]; readonly ahead?: number }
  /**
   * Room to go on: nothing solid or reserved, and nothing past the border of a block, in a cube of `size` metres
   * (default 0.1) whose middle is `metres` out from each point socket growth goes on from. Clearances are not asked. An open end that faces the
   * socket no farther off than that, and may join it, is room too. rigGrow only.
   */
  | { readonly rule: "ahead"; readonly metres: number; readonly size?: number }
  /** No solid nearer than `radius` to the paths on the node's `avoid` pin, or inside a `width` by `height` section carried along them. */
  | { readonly rule: "clearOfPath"; readonly radius?: number; readonly width?: number; readonly height?: number }
  /** At least `distance` metres, origin to origin, from every piece with the tag. */
  | { readonly rule: "minDistance"; readonly tag: string; readonly distance: number }
  /** At most `metres` of structure since the last piece with the tag, or since the root. */
  | { readonly rule: "maxRun"; readonly tag: string; readonly metres: number }
  /** The piece's box reaches at most `metres` (default 0) past the ends of the rail, or the edges of the face, it joins. */
  | { readonly rule: "overhang"; readonly metres?: number };

/** One number for both ways of a face, or [along +X, along +Y]. A rail reads the first. */
export type PerWay = number | readonly [number, number];

/**
 * Where on a rail or a face a rule tries: spaced evenly from edge to edge; the
 * middle of each cell of a grid; a number spread evenly; a number at random;
 * or listed, in metres from the socket's `at`, as numbers for a rail and
 * [x, y] for a face.
 */
export type RigPlaces =
  | { readonly every: PerWay }
  | { readonly cells: PerWay }
  | { readonly count: PerWay }
  | { readonly random: number }
  | readonly number[]
  | readonly (readonly [number, number])[];

/** Which sockets: every condition given must hold, and a list means any of them. */
export type RigSelector = {
  readonly tag?: string | readonly string[];
  readonly socket?: string | readonly string[];
  readonly piece?: string | readonly string[];
  readonly pieceTag?: string | readonly string[];
  /** The `pass` of the piece the socket is on. */
  readonly pass?: string | readonly string[];
};

/** One rule. The first rule whose `from` matches a socket has it. */
export type RigRule = {
  /** What errors and `rejects` call it. */
  readonly name?: string;
  /** Which sockets it answers for. */
  readonly from?: RigSelector;
  readonly place: readonly RigOption[];
  /** Tried when nothing in `place` fits. */
  readonly else?: RigOption;
  /** Rails and faces only. Default { count: 1 }, the middle. */
  readonly at?: RigPlaces;
  /** Chance from 0 to 1 that a place is used at all. Default 1. */
  readonly chance?: RuleNumber;
  /** Higher goes first within a wave. Default 0. */
  readonly priority?: number;
  /** Answers only for pieces that would be at most this many joins from the root. */
  readonly maxDepth?: number;
  /** When nothing fits, how many pieces back to undo and try another way. Default 0: leave the socket open. */
  readonly retreat?: number;
  /** "weighted" (default) draws by weight; "best" takes the heaviest that fits. */
  readonly pick?: "weighted" | "best";
  readonly must?: readonly RigMust[];
  /** Whether its pieces' clearances may overlap other clearances. Default false. */
  readonly shareClearance?: boolean;
  /** False: what it places on a moving body is kept clear at rest only, and may meet things as it moves. Default true. */
  readonly sweep?: boolean;
};

/** A budget over the whole rig, counted as pieces are placed. */
export type RigLimit = {
  /** Pieces it counts: those with this tag, or every piece when absent. */
  readonly tag?: string;
  readonly max: number;
  /** "count" (default), or "cost": the sum of the pieces' `cost`. */
  readonly by?: "count" | "cost";
};

export const UPRIGHT = 0;
export const INSIDE = 1;
export const OUTSIDE = 2;
export const PATH_RADIUS = 3;
export const PATH_SECTION = 4;
export const MIN_DISTANCE = 5;
export const MAX_RUN = 6;
export const OVERHANG = 7;
export const AHEAD = 8;
export type MustCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface CompiledMust {
  readonly code: MustCode;
  /** The name `rejects` reports. */
  readonly label: string;
  /** Param path, for errors a field raises when it is evaluated. */
  readonly where: string;
  readonly axis: readonly number[];
  /** cos of the angle, radius, distance or metres. */
  readonly a: number;
  /** Metres out from the sockets growth goes on from that a region is read at, or 0. */
  readonly ahead: number;
  /** Half width and half height of a path's section. */
  readonly halfW: number;
  readonly halfH: number;
  readonly tag: number;
  readonly region: number | Field;
  /** Where a region is read, three numbers a point in the piece's own space; none for its box. */
  readonly at: readonly number[];
  /** For a region in a rule: the first condition of the rule that reads the same points. */
  readonly set: number;
}

export const LIST = 0;
export const EVERY = 1;
export const CELLS = 2;
export const COUNT = 3;
export const RANDOM = 4;

/** `at`, as the solver reads it. */
export interface CompiledPlaces {
  readonly mode: 0 | 1 | 2 | 3 | 4;
  /** Metres or how many, along +X and along +Y. */
  readonly x: number;
  readonly y: number;
  /** For LIST: x and y, two numbers a place. */
  readonly list: readonly number[];
  /** Node and param path, for an error when there are too many. */
  readonly where: string;
}

export interface CompiledRule {
  readonly name: string;
  readonly where: string;
  /** 1 per table socket this rule answers for, before depth and pass. */
  readonly match: Uint8Array;
  readonly passes: readonly string[] | undefined;
  readonly maxDepth: number;
  readonly priority: number;
  readonly retreat: number;
  readonly best: boolean;
  readonly shareClearance: boolean;
  readonly sweeps: boolean;
  readonly chance: number | Field;
  /** Candidate columns: one per (option, turn), the `else` last. */
  readonly candType: Int32Array;
  readonly candSocket: Int32Array;
  readonly candSin: Float64Array;
  readonly candCos: Float64Array;
  readonly candOption: Int32Array;
  /** How far the piece's box reaches from the join along the open socket's +X and +Y: least and most of each, 4 a candidate. */
  readonly candSpan: Float64Array;
  /** Candidates of `place`; index `count` is the `else`, when there is one. */
  readonly count: number;
  readonly hasElse: boolean;
  /** Per option: its weight and how many turns share it. */
  readonly weights: readonly (number | Field)[];
  readonly shares: Float64Array;
  readonly weightWhere: readonly string[];
  readonly at: CompiledPlaces;
  /** Cheapest first. */
  readonly must: readonly CompiledMust[];
  readonly hasRegion: boolean;
  /** The farthest any socket of a candidate is from the join. */
  readonly reach: number;
}

export interface CompiledLimit {
  /** 1 per type the limit counts. */
  readonly counts: Uint8Array;
  readonly max: number;
  readonly byCost: boolean;
  readonly label: string;
}

/** A number or a field at every point of `geo`, refused when it is more than one number per `thing`. */
export function resolveNumber(geo: Geometry, value: FieldLike, seed: number, node: string, where: string, thing: string): ArrayLike<number> {
  const col = resolveOn(geo, "point", value, seed, node, where);
  if (col.tupleSize !== 1) throw new Error(`${node}: ${where} resolved to ${col.tupleSize} numbers per ${thing}; it must be one, which \`component\` picks out of several`);
  return col.data;
}

/** Which table sockets a selector picks, before the piece's pass is known. */
export interface CompiledSelector {
  readonly match: Uint8Array;
  readonly passes: readonly string[] | undefined;
}

/** Fields already parsed, by their text: a block cooks the same rules as the one before it, and parsing them took longer than solving it. */
const parsed = new Map<string, Field>();
const MOST_PARSED = 512;

/** The checks of one node's rule params, each error opened by the node and the place in the param. */
export class Reader {
  constructor(
    private readonly node: string,
    private readonly table: KitTable,
    private readonly kit: string,
  ) {}

  fail(where: string, message: string): Error {
    return new Error(`${this.node}: ${where} ${message}`);
  }

  object(v: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
    if (!isObject(v)) throw this.fail(where, `must be an object, got ${JSON.stringify(v)}`);
    for (const k of Object.keys(v)) {
      if (!keys.includes(k)) {
        throw this.fail(where, `has an unknown key "${k}"; ${suggestNames(k, keys).clause}known keys: ${keys.join(", ")}`);
      }
    }
    return v;
  }

  number(v: unknown, where: string, least: number, most = Infinity): number {
    if (typeof v !== "number" || !Number.isFinite(v) || v < least || v > most) {
      throw this.fail(where, `must be a number ${most === Infinity ? `of ${least} or more` : `from ${least} to ${most}`}, got ${typeof v === "number" ? v : JSON.stringify(v)}`);
    }
    return v;
  }

  whole(v: unknown, where: string, least: number, most: number): number {
    const n = this.number(v, where, least, most);
    if (!Number.isInteger(n)) throw this.fail(where, `must be a whole number, got ${n}`);
    return n;
  }

  /** A number or a serialized field. */
  numeric(v: unknown, where: string, least: number, most = Infinity): number | Field {
    if (!isObject(v)) return this.number(v, where, least, most);
    const spec = v as unknown as FieldSpec;
    const text = JSON.stringify(v);
    const known = parsed.get(text);
    if (known !== undefined) return known;
    let field: Field;
    try {
      field = fieldFromJson(spec);
    } catch (err) {
      throw this.fail(where, `is not a field: ${err instanceof Error ? err.message : String(err)}`);
    }
    const unbound = unboundParamNamesOf(spec);
    if (unbound.length > 0) {
      throw this.fail(where, `reads the graph param "${unbound[0]}", and a field inside a rule is not bound to graph params; write the number in the rule`);
    }
    if (parsed.size >= MOST_PARSED) parsed.clear();
    parsed.set(text, field);
    return field;
  }

  names(v: unknown, where: string, known: readonly string[] | undefined): readonly string[] | undefined {
    if (v === undefined) return undefined;
    const list = typeof v === "string" ? [v] : v;
    if (!Array.isArray(list) || list.length === 0 || !list.every((s) => typeof s === "string")) {
      throw this.fail(where, `must be a name or a list of names, got ${JSON.stringify(v)}`);
    }
    if (known !== undefined) for (const s of list as string[]) if (!known.includes(s)) throw this.unknown(where, s, known);
    return list as string[];
  }

  unknown(where: string, name: string, known: readonly string[]): Error {
    return this.fail(where, `names "${name}", which nothing here has; ${suggestNames(name, known).clause}known: ${[...new Set(known)].join(", ") || "none"}`);
  }

  /** A number above 0. */
  positive(v: unknown, where: string): number {
    const n = this.number(v, where, 0);
    if (n === 0 || n > 1e6) throw this.fail(where, `must be above 0 and at most 1000000, got ${n}`);
    return n;
  }

  tag(v: unknown, where: string): number {
    const { tags } = this.table;
    if (typeof v !== "string" || !tags.includes(v)) throw this.unknown(where, String(v), tags);
    return tags.indexOf(v);
  }

  selector(v: unknown, where: string): CompiledSelector {
    const { table } = this;
    const from = v === undefined ? {} : this.object(v, where, ["tag", "socket", "piece", "pieceTag", "pass"]);
    const tag = this.names(from.tag, `${where}.tag`, table.socketTag);
    const socket = this.names(from.socket, `${where}.socket`, table.socketId);
    const piece = this.names(from.piece, `${where}.piece`, table.types.map((t) => t.id));
    const pieceTag = this.names(from.pieceTag, `${where}.pieceTag`, table.tags);
    const match = Uint8Array.from(table.socketId, (_, s) => {
      const type = table.types[table.socketType[s]];
      const hit =
        (tag === undefined || tag.includes(table.socketTag[s])) &&
        (socket === undefined || socket.includes(table.socketId[s])) &&
        (piece === undefined || piece.includes(type.id)) &&
        (pieceTag === undefined || pieceTag.some((g) => type.tags.includes(g)));
      return hit ? 1 : 0;
    });
    if (!match.includes(1)) throw this.fail(where, "matches no socket of any piece in the kit, so it can never pick one");
    return { match, passes: this.names(from.pass, `${where}.pass`, undefined) };
  }

  option(v: unknown, where: string): { type: number; socket: number; turns: readonly number[]; weight: number | Field } {
    const o = this.object(v, where, ["piece", "socket", "turns", "weight"]);
    const { table, kit } = this;
    const type = typeof o.piece === "string" ? typeOf(table, kit, o.piece) : -1;
    if (type < 0) {
      throw this.unknown(`${where}.piece`, String(o.piece), table.types.filter((_, t) => table.typeKit[t] === kit).map((t) => t.id));
    }
    const ids = table.types[type].sockets.map((s) => s.id);
    if (typeof o.socket !== "string" || !ids.includes(o.socket)) throw this.unknown(`${where}.socket`, String(o.socket), ids);
    const socket = table.socketStart[type] + ids.indexOf(o.socket);
    if (table.socketWide[socket] === 1) {
      throw this.fail(`${where}.socket`, `is "${o.socket}", a ${table.types[type].sockets[ids.indexOf(o.socket)].kind} of piece "${String(o.piece)}"; a piece joins by a point socket of its own`);
    }
    const turns = o.turns === undefined ? [0] : o.turns;
    if (!Array.isArray(turns) || turns.length === 0 || !turns.every((t) => typeof t === "number" && Number.isFinite(t))) {
      throw this.fail(`${where}.turns`, `must be a list of degrees, got ${JSON.stringify(turns)}`);
    }
    return { type, socket, turns: turns as number[], weight: o.weight === undefined ? 1 : this.numeric(o.weight, `${where}.weight`, 0) };
  }

  must(v: unknown, where: string): CompiledMust {
    const rule = isObject(v) ? v.rule : undefined;
    const base = { where, axis: [0, 1, 0], a: 0, halfW: 0, halfH: 0, tag: -1, region: 1 as number | Field, at: [] as readonly number[], ahead: 0, set: 0 };
    switch (rule) {
      case "upright": {
        const o = this.object(v, where, ["rule", "within", "axis"]);
        const axis = o.axis === undefined ? [0, 1, 0] : (o.axis as number[]);
        const len = Array.isArray(axis) && axis.length === 3 ? Math.sqrt(axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]) : NaN;
        if (!(len > 1e-9)) throw this.fail(`${where}.axis`, `must be a direction [x, y, z], got ${JSON.stringify(o.axis)}`);
        const within = o.within === undefined ? 5 : this.number(o.within, `${where}.within`, 0, 180);
        return { ...base, code: UPRIGHT, label: rule, axis: axis.map((c) => c / len), a: sinCosDeg(within).cos };
      }
      case "inside":
      case "outside": {
        const o = this.object(v, where, ["rule", "region", "at", "ahead"]);
        const at = o.at === undefined ? [] : o.at;
        if (!Array.isArray(at) || (o.at !== undefined && at.length === 0) || !at.every((p) => Array.isArray(p) && p.length === 3 && p.every((c) => typeof c === "number" && Number.isFinite(c)))) {
          throw this.fail(`${where}.at`, `must be a list of points [x, y, z] in the piece's own space, such as [[0, 0, 0]]; got ${JSON.stringify(o.at)}`);
        }
        if (o.ahead !== undefined && o.at !== undefined) throw this.fail(where, 'sets both "at" and "ahead"; choose one, or write two conditions');
        return { ...base, ahead: o.ahead === undefined ? 0 : this.positive(o.ahead, `${where}.ahead`), code: rule === "inside" ? INSIDE : OUTSIDE, label: rule, region: this.numeric(o.region, `${where}.region`, -Infinity), at: (at as number[][]).flat() };
      }
      case "clearOfPath": {
        const o = this.object(v, where, ["rule", "radius", "width", "height"]);
        if (o.radius !== undefined) {
          if (o.width !== undefined || o.height !== undefined) throw this.fail(where, 'sets both "radius" and a "width" by "height" section; choose one');
          return { ...base, code: PATH_RADIUS, label: rule, a: this.number(o.radius, `${where}.radius`, 0) };
        }
        return {
          ...base,
          code: PATH_SECTION,
          label: rule,
          halfW: this.number(o.width, `${where}.width`, 0) / 2,
          halfH: this.number(o.height, `${where}.height`, 0) / 2,
        };
      }
      case "minDistance": {
        const o = this.object(v, where, ["rule", "tag", "distance"]);
        return { ...base, code: MIN_DISTANCE, label: rule, tag: this.tag(o.tag, `${where}.tag`), a: this.number(o.distance, `${where}.distance`, 0) };
      }
      case "maxRun": {
        const o = this.object(v, where, ["rule", "tag", "metres"]);
        return { ...base, code: MAX_RUN, label: rule, tag: this.tag(o.tag, `${where}.tag`), a: this.number(o.metres, `${where}.metres`, 0) };
      }
      case "overhang": {
        const o = this.object(v, where, ["rule", "metres"]);
        return { ...base, code: OVERHANG, label: rule, a: o.metres === undefined ? 0 : this.number(o.metres, `${where}.metres`, 0) };
      }
      case "ahead": {
        const o = this.object(v, where, ["rule", "metres", "size"]);
        return { ...base, code: AHEAD, label: rule, a: this.positive(o.metres, `${where}.metres`), halfW: o.size === undefined ? 0.05 : this.positive(o.size, `${where}.size`) / 2 };
      }
      default: {
        const known = ["upright", "inside", "outside", "clearOfPath", "minDistance", "maxRun", "overhang", "ahead"];
        throw this.fail(where, `must have a "rule" from: ${known.join(", ")}; got ${JSON.stringify(rule)}`);
      }
    }
  }

  musts(v: unknown, where: string): CompiledMust[] {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw this.fail(where, `must be a list, got ${JSON.stringify(v)}`);
    return v.map((m, i) => this.must(m, `${where}[${i}]`));
  }

  /** Whether any socket in `match` is a face, and whether any is a rail. */
  wide(match: Uint8Array): [faces: boolean, rails: boolean] {
    const { socketSize: size, socketWide: wide } = this.table;
    return [match.some((m, j) => m === 1 && size[j * 2 + 1] > 0), match.some((m, j) => m === 1 && wide[j] === 1 && size[j * 2 + 1] === 0)];
  }

  /** `at`, for sockets some of which are faces, or rails. */
  places(v: unknown, where: string, faces: boolean, rails: boolean): CompiledPlaces {
    const base = { list: [], where: `${this.node}: ${where}` };
    if (v === undefined) return { ...base, mode: COUNT, x: 1, y: 1 };
    if (Array.isArray(v)) {
      if (v.length === 0) throw this.fail(where, "is an empty list, which places nothing");
      const list = v.flatMap((p, i) => {
        if (Array.isArray(p) && p.length === 2) {
          if (rails) throw this.fail(`${where}[${i}]`, `is [x, y], a place on a face, and the rule also answers for rails, whose places are plain metres; give each its own rule`);
          return p.map((c, k) => this.number(c, `${where}[${i}][${k}]`, 0));
        }
        if (faces) throw this.fail(`${where}[${i}]`, `must be [x, y], metres from the corner of the face, got ${JSON.stringify(p)}; a plain number is a place on a rail`);
        return [this.number(p, `${where}[${i}]`, 0), 0];
      });
      return { ...base, mode: LIST, x: 0, y: 0, list };
    }
    const o = this.object(v, where, ["every", "cells", "count", "random"]);
    if (Object.values(o).filter((n) => n !== undefined).length !== 1) throw this.fail(where, 'must set exactly one of "every", "cells", "count" and "random"');
    const ways = (key: string, read: (n: unknown, at: string) => number): { x: number; y: number } => {
      const at = `${where}.${key}`;
      const n = o[key];
      if (!Array.isArray(n)) return { x: read(n, at), y: read(n, at) };
      if (n.length !== 2) throw this.fail(at, `must be a number, or [along +X, along +Y], got ${JSON.stringify(n)}`);
      return { x: read(n[0], `${at}[0]`), y: read(n[1], `${at}[1]`) };
    };
    const metres = (n: unknown, at: string): number => this.number(n, at, 0.001);
    const whole = (n: unknown, at: string): number => this.whole(n, at, 1, 65536);
    if (o.every !== undefined) return { ...base, mode: EVERY, ...ways("every", metres) };
    if (o.cells !== undefined) return { ...base, mode: CELLS, ...ways("cells", metres) };
    if (o.count !== undefined) return { ...base, mode: COUNT, ...ways("count", whole) };
    return { ...base, mode: RANDOM, x: whole(o.random, `${where}.random`), y: 1 };
  }
}

/** The corners of a type's box, joined by `socket` at a turn, along the open socket's +X and +Y: least and most of each. */
function spanOf(t: KitTable, type: number, socket: number, sin: number, cos: number): number[] {
  const span = [Infinity, -Infinity, Infinity, -Infinity];
  const S = t.socketRows;
  const s = socket * 9;
  for (let q = 0; q < 8; q++) {
    const d = [0, 1, 2].map((k) => t.bounds[type * 6 + ((q >> k) & 1) * 3 + k] - t.socketAt[socket * 3 + k]);
    // Along the piece's own socket, which looks back at the open one, its up turned from the open one's.
    const x = d[0] * S[s] + d[1] * S[s + 1] + d[2] * S[s + 2];
    const y = d[0] * S[s + 3] + d[1] * S[s + 4] + d[2] * S[s + 5];
    const at = [-cos * x - sin * y, cos * y - sin * x];
    for (let a = 0; a < 2; a++) {
      span[a * 2] = Math.min(span[a * 2], at[a]);
      span[a * 2 + 1] = Math.max(span[a * 2 + 1], at[a]);
    }
  }
  return span;
}

const RULE_KEYS = ["name", "from", "place", "else", "at", "chance", "priority", "maxDepth", "retreat", "pick", "must", "shareClearance", "sweep"];

/** Check and flatten a node's rules. `kit` is the node's own, which its `place` names are read in. */
export function compileRules(
  node: string,
  rules: unknown,
  shared: unknown,
  table: KitTable,
  kit: string,
  grows: boolean,
): CompiledRule[] {
  const read = new Reader(node, table, kit);
  if (!Array.isArray(rules) || rules.length === 0) {
    throw read.fail('param "rules"', 'must be a list of at least one rule, such as [{ "from": { "tag": "end" }, "place": [{ "piece": "section", "socket": "a" }] }]');
  }
  const sharedMust = read.musts(shared, "must");
  return rules.map((raw, r) => {
    const where = `rules[${r}]`;
    const o = read.object(raw, where, RULE_KEYS);
    const { match, passes } = read.selector(o.from, `${where}.from`);

    if (!Array.isArray(o.place)) throw read.fail(`${where}.place`, `must be a list of options, got ${JSON.stringify(o.place)}`);
    if (o.place.length === 0 && o.else === undefined) throw read.fail(where, 'offers nothing: "place" is empty and there is no "else"');
    const options = o.place.map((p, i) => read.option(p, `${where}.place[${i}]`));
    const other = o.else === undefined ? undefined : read.option(o.else, `${where}.else`);
    const cands: { type: number; socket: number; turn: number; option: number }[] = [];
    options.forEach((op, i) => op.turns.forEach((turn) => cands.push({ type: op.type, socket: op.socket, turn, option: i })));
    const count = cands.length;
    // One turn: an `else` is a single fallback, not a second round of choices.
    if (other !== undefined) {
      if (other.turns.length > 1) throw read.fail(`${where}.else.turns`, "must be one turn: an else is a single fallback");
      cands.push({ type: other.type, socket: other.socket, turn: other.turns[0], option: -1 });
    }
    const retreat = o.retreat === undefined ? 0 : read.whole(o.retreat, `${where}.retreat`, 0, 4096);
    const must = [...sharedMust, ...read.musts(o.must, `${where}.must`)];
    if (!grows) {
      const on = must.find((m) => m.code === AHEAD || m.ahead > 0);
      if (on !== undefined) throw read.fail(on.where, "looks ahead of a piece to what would grow on it, and this node places one generation. It is for rigGrow");
    }
    if (!grows && retreat > 0) throw read.fail(`${where}.retreat`, "has nothing to undo: this node places one generation. Use rigGrow, or leave the socket open");
    if (o.pick !== undefined && o.pick !== "weighted" && o.pick !== "best") throw read.fail(`${where}.pick`, `must be "weighted" or "best", got ${JSON.stringify(o.pick)}`);
    for (const key of ["shareClearance", "sweep"]) {
      if (o[key] !== undefined && typeof o[key] !== "boolean") throw read.fail(`${where}.${key}`, "must be true or false");
    }
    if (o.name !== undefined && typeof o.name !== "string") throw read.fail(`${where}.name`, "must be a string");
    // Cheapest first; a refusal is a refusal whichever test gives it.
    const cost = [0, 2, 2, 3, 4, 3, 1, 0, 1.5];
    must.sort((x, y) => cost[x.code] - cost[y.code]);
    const points = must.map((m) => (m.code === INSIDE || m.code === OUTSIDE ? `at ${m.at.join()} ahead ${m.ahead}` : ""));
    if (o.priority !== undefined && !(typeof o.priority === "number" && Number.isFinite(o.priority))) {
      throw read.fail(`${where}.priority`, `must be a number, got ${JSON.stringify(o.priority)}`);
    }
    const turned = cands.map((c) => sinCosDeg(c.turn));
    return {
      name: (o.name as string | undefined) ?? `rule ${r}`,
      where,
      match,
      passes,
      maxDepth: o.maxDepth === undefined ? Infinity : read.whole(o.maxDepth, `${where}.maxDepth`, 0, 2 ** 30),
      priority: (o.priority as number | undefined) ?? 0,
      retreat,
      best: o.pick === "best",
      shareClearance: o.shareClearance === true,
      sweeps: o.sweep !== false,
      chance: o.chance === undefined ? 1 : read.numeric(o.chance, `${where}.chance`, 0, 1),
      candType: Int32Array.from(cands, (c) => c.type),
      candSocket: Int32Array.from(cands, (c) => c.socket),
      candSin: Float64Array.from(turned, (c) => c.sin),
      candCos: Float64Array.from(turned, (c) => c.cos),
      candOption: Int32Array.from(cands, (c) => c.option),
      candSpan: Float64Array.from(cands.flatMap((c, i) => spanOf(table, c.type, c.socket, turned[i].sin, turned[i].cos))),
      count,
      hasElse: other !== undefined,
      weights: options.map((op) => op.weight),
      shares: Float64Array.from(options, (op) => op.turns.length),
      weightWhere: options.map((_, i) => `${where}.place[${i}].weight`),
      at: read.places(o.at, `${where}.at`, ...read.wide(match)),
      must: must.map((m, i) => ({ ...m, set: points.indexOf(points[i]) })),
      reach: Math.max(0, ...cands.map((c) => table.socketReach[c.socket])),
      hasRegion: must.some((m) => m.code === INSIDE || m.code === OUTSIDE),
    };
  });
}

/** Whether a rule's chance or a weight of it is a field, to be read at every place it answers for. */
export function readsFields(rule: { readonly chance: number | Field; readonly weights: readonly (number | Field)[] }): boolean {
  return isField(rule.chance) || rule.weights.some((w) => isField(w));
}

/** 1 per table socket whose open ends may meet: point sockets that hold one piece, with one of these tags. Undefined for no tags. */
export function compileJoins(node: string, joins: readonly string[], table: KitTable, kit: string): Uint8Array | undefined {
  if (joins.length === 0) return undefined;
  const tags = new Reader(node, table, kit).names(joins, 'param "joins"', table.socketTag)!;
  return Uint8Array.from(table.socketTag, (tag, j) => (table.socketWide[j] === 0 && table.socketCapacity[j] === 1 && tags.includes(tag) ? 1 : 0));
}

/** Check and flatten a node's `limits`. */
export function compileLimits(node: string, limits: unknown, table: KitTable, kit: string): CompiledLimit[] {
  const read = new Reader(node, table, kit);
  if (!Array.isArray(limits)) throw read.fail('param "limits"', `must be a list, got ${JSON.stringify(limits)}`);
  return limits.map((raw, i) => {
    const where = `limits[${i}]`;
    const o = read.object(raw, where, ["tag", "max", "by"]);
    if (o.by !== undefined && o.by !== "count" && o.by !== "cost") throw read.fail(`${where}.by`, `must be "count" or "cost", got ${JSON.stringify(o.by)}`);
    const tag = o.tag === undefined ? -1 : read.tag(o.tag, `${where}.tag`);
    const ng = table.tags.length;
    return {
      counts: Uint8Array.from(table.types, (_, t) => (tag < 0 ? 1 : table.typeTag[t * ng + tag])),
      max: read.number(o.max, `${where}.max`, 0),
      byCost: o.by === "cost",
      label: o.tag === undefined ? "limit" : `limit ${o.tag as string}`,
    };
  });
}
