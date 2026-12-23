/**
 * RULES, as they are written and as the solver reads them.
 *
 * A rule says what may join a socket: which sockets it answers for (`from`),
 * what it offers there (`place`), and what must hold (`must`). It is JSON,
 * so a saved graph carries it whole. {@link compileRules} checks all of it
 * before anything is placed and turns every name into an index, so no string
 * is compared per candidate.
 */
import { suggestNames } from "../diagnostics/didYouMean.js";
import type { JsonValue } from "../diagnostics/index.js";
import { type Field, isField } from "../fields/index.js";
import { fieldFromJson, unboundParamNamesOf } from "../fields/fieldJson.js";
import type { FieldSpec } from "../fields/spec.js";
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
  /** The field is above 0 (inside) or not above 0 (outside) at the 8 corners and the centre of the piece's box. */
  | { readonly rule: "inside" | "outside"; readonly region: RuleNumber }
  /** No solid nearer than `radius` to the paths on the node's `avoid` pin, or inside a `width` by `height` section carried along them. */
  | { readonly rule: "clearOfPath"; readonly radius?: number; readonly width?: number; readonly height?: number }
  /** At least `distance` metres, origin to origin, from every piece with the tag. */
  | { readonly rule: "minDistance"; readonly tag: string; readonly distance: number }
  /** At most `metres` of structure since the last piece with the tag, or since the root. */
  | { readonly rule: "maxRun"; readonly tag: string; readonly metres: number };

/** Where along a rail a rule tries: spaced evenly, a number spread evenly, a number at random, or listed (metres). */
export type RailPlaces =
  | { readonly every: number }
  | { readonly count: number }
  | { readonly random: number }
  | readonly number[];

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
  /** Rails only. Default { count: 1 }, the middle. */
  readonly at?: RailPlaces;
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
export type MustCode = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface CompiledMust {
  readonly code: MustCode;
  /** The name `rejects` reports. */
  readonly label: string;
  /** Param path, for errors a field raises when it is evaluated. */
  readonly where: string;
  readonly axis: readonly number[];
  /** cos of the angle, radius, distance or metres. */
  readonly a: number;
  /** Half width and half height of a path's section. */
  readonly halfW: number;
  readonly halfH: number;
  readonly tag: number;
  readonly region: number | Field;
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
  /** Candidates of `place`; index `count` is the `else`, when there is one. */
  readonly count: number;
  readonly hasElse: boolean;
  /** Per option: its weight and how many turns share it. */
  readonly weights: readonly (number | Field)[];
  readonly shares: Float64Array;
  readonly weightWhere: readonly string[];
  readonly at: RailPlaces;
  /** Cheapest first. */
  readonly must: readonly CompiledMust[];
  readonly hasRegion: boolean;
}

export interface CompiledLimit {
  /** 1 per type the limit counts. */
  readonly counts: Uint8Array;
  readonly max: number;
  readonly byCost: boolean;
  readonly label: string;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Which table sockets a selector picks, before the piece's pass is known. */
export interface CompiledSelector {
  readonly match: Uint8Array;
  readonly passes: readonly string[] | undefined;
}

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
      throw this.fail(where, `must be a number ${most === Infinity ? `of ${least} or more` : `from ${least} to ${most}`}, got ${JSON.stringify(v)}`);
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
    if (!match.includes(1)) throw this.fail(where, "matches no socket of any piece in the kit, so the rule can never run");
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
    if (table.socketRail[socket] === 1) {
      throw this.fail(`${where}.socket`, `is "${o.socket}", a rail of piece "${String(o.piece)}"; a piece joins by a point socket of its own`);
    }
    const turns = o.turns === undefined ? [0] : o.turns;
    if (!Array.isArray(turns) || turns.length === 0 || !turns.every((t) => typeof t === "number" && Number.isFinite(t))) {
      throw this.fail(`${where}.turns`, `must be a list of degrees, got ${JSON.stringify(turns)}`);
    }
    return { type, socket, turns: turns as number[], weight: o.weight === undefined ? 1 : this.numeric(o.weight, `${where}.weight`, 0) };
  }

  must(v: unknown, where: string): CompiledMust {
    const rule = isObject(v) ? v.rule : undefined;
    const base = { where, axis: [0, 1, 0], a: 0, halfW: 0, halfH: 0, tag: -1, region: 1 as number | Field };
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
        const o = this.object(v, where, ["rule", "region"]);
        return { ...base, code: rule === "inside" ? INSIDE : OUTSIDE, label: rule, region: this.numeric(o.region, `${where}.region`, -Infinity) };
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
      default: {
        const known = ["upright", "inside", "outside", "clearOfPath", "minDistance", "maxRun"];
        throw this.fail(where, `must have a "rule" from: ${known.join(", ")}; got ${JSON.stringify(rule)}`);
      }
    }
  }

  musts(v: unknown, where: string): CompiledMust[] {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw this.fail(where, `must be a list, got ${JSON.stringify(v)}`);
    return v.map((m, i) => this.must(m, `${where}[${i}]`));
  }

  places(v: unknown, where: string): RailPlaces {
    if (v === undefined) return { count: 1 };
    if (Array.isArray(v)) {
      if (v.length === 0) throw this.fail(where, "is an empty list, which places nothing");
      return v.map((p, i) => this.number(p, `${where}[${i}]`, 0));
    }
    const o = this.object(v, where, ["every", "count", "random"]);
    if (Object.keys(o).length !== 1) throw this.fail(where, 'must set exactly one of "every", "count" and "random"');
    if (o.every !== undefined) return { every: this.number(o.every, `${where}.every`, 0.001) };
    if (o.count !== undefined) return { count: this.whole(o.count, `${where}.count`, 1, 65536) };
    return { random: this.whole(o.random, `${where}.random`, 1, 65536) };
  }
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
    if (!grows && retreat > 0) throw read.fail(`${where}.retreat`, "has nothing to undo: this node places one generation. Use rigGrow, or leave the socket open");
    if (o.pick !== undefined && o.pick !== "weighted" && o.pick !== "best") throw read.fail(`${where}.pick`, `must be "weighted" or "best", got ${JSON.stringify(o.pick)}`);
    for (const key of ["shareClearance", "sweep"]) {
      if (o[key] !== undefined && typeof o[key] !== "boolean") throw read.fail(`${where}.${key}`, "must be true or false");
    }
    if (o.name !== undefined && typeof o.name !== "string") throw read.fail(`${where}.name`, "must be a string");
    const must = [...sharedMust, ...read.musts(o.must, `${where}.must`)];
    // Cheapest first; a refusal is a refusal whichever test gives it.
    const cost = [0, 2, 2, 3, 4, 3, 1];
    must.sort((x, y) => cost[x.code] - cost[y.code]);
    if (o.priority !== undefined && !(typeof o.priority === "number" && Number.isFinite(o.priority))) {
      throw read.fail(`${where}.priority`, `must be a number, got ${JSON.stringify(o.priority)}`);
    }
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
      candSin: Float64Array.from(cands, (c) => sinCosDeg(c.turn).sin),
      candCos: Float64Array.from(cands, (c) => sinCosDeg(c.turn).cos),
      candOption: Int32Array.from(cands, (c) => c.option),
      count,
      hasElse: other !== undefined,
      weights: options.map((op) => op.weight),
      shares: Float64Array.from(options, (op) => op.turns.length),
      weightWhere: options.map((_, i) => `${where}.place[${i}].weight`),
      at: read.places(o.at, `${where}.at`),
      must,
      hasRegion: must.some((m) => m.code === INSIDE || m.code === OUTSIDE),
    };
  });
}

/** Whether a rule evaluates anything per socket, so its waves are worth batching. */
export function readsFields(rule: CompiledRule): boolean {
  return isField(rule.chance) || rule.weights.some((w) => isField(w));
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
