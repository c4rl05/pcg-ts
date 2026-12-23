/** The rules of `rigLink`, as they are written and as the linker reads them. */
import type { Field } from "../fields/index.js";
import type { KitTable } from "./kitTable.js";
import { FARTHEST as WORLD } from "./kit.js";
import { BRACE, CABLE, CLOSURE, LINK_KINDS, type LinkCode } from "./links.js";
import { sinCosDeg } from "./pose.js";
import { type CompiledMust, type CompiledSelector, INSIDE, OUTSIDE, PATH_RADIUS, PATH_SECTION, type CompiledPlaces, type RigPlaces, Reader, type RigMust, type RigSelector, type RuleNumber } from "./rules.js";

/** One way to join pieces that already stand. */
export type RigLinkRule = {
  /** What errors and `rejects` call it. */
  readonly name?: string;
  /** "cable" (default) hangs with slack, "brace" is straight, "closure" records that two sockets already meet. */
  readonly kind?: "cable" | "brace" | "closure";
  /** Written to `linkType`, for the host to draw by. Default: the kind. */
  readonly type?: string;
  /** Sockets a link starts from. */
  readonly from?: RigSelector;
  /** Sockets it may end on. Default: the ones it starts from. */
  readonly to?: RigSelector;
  /** Rails and faces only: where on one a link may be tied. Default { count: 1 }, the middle. */
  readonly at?: RigPlaces;
  /** The same for `to`. Default: `at`. */
  readonly toAt?: RigPlaces;
  /** Least and most metres between the two ends. Required but for a closure, whose default is [0, 0.01]. */
  readonly distance?: readonly [number, number];
  /** The straight line between the ends leaves each socket within this many degrees of its `out`. */
  readonly facing?: number;
  /** Least and most degrees between that line and level, 0 to 90. */
  readonly slope?: readonly [number, number];
  /** Cables: how much longer than the distance, as a fraction; a pair is drawn between. Default 0.1. A field is read at the first end. */
  readonly slack?: RuleNumber | readonly [number, number];
  /** Metres. Default 0.02. */
  readonly radius?: number;
  /** The most links of this rule that may end on one piece. Default: no limit past one a place. */
  readonly perPiece?: number;
  /** The most links this rule may make. */
  readonly max?: number;
  /** Whether both ends may be on one straight stretch of pieces. Default true. */
  readonly sameRun?: boolean;
  /** Whether both ends may be on one body. Default true. A brace and a closure are rigid, so theirs must be. */
  readonly sameBody?: boolean;
  /**
   * Cables: keep the room free that it may hang in wherever the joints put its
   * ends, instead of only where it hangs at rest. Default false.
   */
  readonly sweep?: boolean;
  /** Which pair to try first. Default "nearest". */
  readonly pick?: "nearest" | "farthest" | "random";
  /** How many pairs to try from one place before leaving it. Default 16. */
  readonly tries?: number;
  /** Chance from 0 to 1 that a link starts from a place at all. Default 1. */
  readonly chance?: RuleNumber;
  readonly must?: readonly RigLinkMust[];
};

/** The conditions a link can meet: those that read where it runs. */
export type RigLinkMust = Extract<RigMust, { rule: "inside" | "outside" } | { rule: "clearOfPath" }>;

export const NEAREST = 0;
export const FARTHEST = 1;
export const RANDOM = 2;

export interface CompiledLinkRule {
  readonly name: string;
  readonly where: string;
  readonly kind: LinkCode;
  readonly type: string;
  readonly from: CompiledSelector;
  /** Undefined: the same places as `from`. */
  readonly to: CompiledSelector | undefined;
  readonly at: CompiledPlaces;
  readonly toAt: CompiledPlaces;
  readonly least: number;
  readonly most: number;
  /** Cosine of `facing`, or -2 for no condition. */
  readonly facing: number;
  /** Sines of `slope`. */
  readonly slopeLeast: number;
  readonly slopeMost: number;
  readonly slack: number | Field;
  readonly slackMost: number;
  readonly radius: number;
  readonly perPiece: number;
  readonly max: number;
  readonly sameRun: boolean;
  readonly sameBody: boolean;
  readonly sweep: boolean;
  readonly pick: 0 | 1 | 2;
  readonly tries: number;
  readonly chance: number | Field;
  readonly must: readonly CompiledMust[];
}

const KEYS = [
  "name", "kind", "type", "from", "to", "at", "toAt", "distance", "facing", "slope", "slack", "radius", "perPiece", "max", "sameRun", "sameBody", "sweep", "pick", "tries", "chance", "must",
];
/** What only means something for a link that is drawn. */
const NOT_FOR_CLOSURE = ["facing", "slope", "slack", "radius", "must"];

/** Check and flatten the rules of `rigLink`. */
export function compileLinkRules(node: string, rules: unknown, shared: unknown, table: KitTable, kit: string): CompiledLinkRule[] {
  const read = new Reader(node, table, kit);
  if (!Array.isArray(rules) || rules.length === 0) {
    throw read.fail('param "rules"', 'must be a list of at least one rule, such as [{ "from": { "tag": "side" }, "distance": [2, 8], "slack": 0.1 }]');
  }
  const musts = (v: unknown, where: string): CompiledMust[] =>
    read.musts(v, where).map((m) => {
      if (m.ahead > 0) throw read.fail(`${m.where}.ahead`, "looks ahead of a piece, and a link is no piece; it is read all along");
      if (m.at.length > 0) throw read.fail(`${m.where}.at`, "is in a piece's own space, and a link is no piece; it is read all along");
      if (m.code === INSIDE || m.code === OUTSIDE || m.code === PATH_RADIUS || m.code === PATH_SECTION) return m;
      throw read.fail(m.where, `is "${m.label}", which is about a piece; a link takes "inside", "outside" and "clearOfPath", and "slope" or "facing" for the way it runs`);
    });
  const sharedMust = musts(shared, "must");
  const flag = (v: unknown, where: string, byDefault: boolean): boolean => {
    if (v === undefined) return byDefault;
    if (typeof v !== "boolean") throw read.fail(where, `must be true or false, got ${JSON.stringify(v)}`);
    return v;
  };
  const range = (v: unknown, where: string, most = Infinity): readonly [number, number] => {
    if (!Array.isArray(v) || v.length !== 2) throw read.fail(where, `must be [least, most], got ${JSON.stringify(v)}`);
    const lo = read.number(v[0], `${where}[0]`, 0, most);
    const hi = read.number(v[1], `${where}[1]`, 0, most);
    if (hi < lo) throw read.fail(where, `must be [least, most], got ${JSON.stringify(v)}`);
    return [lo, hi];
  };
  return rules.map((raw, r) => {
    const where = `rules[${r}]`;
    const o = read.object(raw, where, KEYS);
    const kindName = o.kind === undefined ? "cable" : o.kind;
    const kind = (LINK_KINDS as readonly unknown[]).indexOf(kindName) as LinkCode;
    if ((kind as number) < 0) throw read.fail(`${where}.kind`, `must be one of: ${LINK_KINDS.join(", ")}; got ${JSON.stringify(o.kind)}`);
    if (kind === CLOSURE) {
      for (const k of NOT_FOR_CLOSURE) if (o[k] !== undefined) throw read.fail(`${where}.${k}`, "is not for a closure, which joins two sockets that already meet and draws nothing");
    }
    if (kind === BRACE && o.slack !== undefined) throw read.fail(`${where}.slack`, 'is for cables; a brace is straight. Use kind "cable", or drop it');
    if (kind !== CABLE && o.sameBody === false) throw read.fail(`${where}.sameBody`, `cannot be false for a ${LINK_KINDS[kind]}: it is rigid, and would lock two moving bodies together. Use a cable`);
    if (kind !== CABLE && o.sweep !== undefined) throw read.fail(`${where}.sweep`, `is for cables; a ${LINK_KINDS[kind]} moves with the one body it is on. Drop it`);
    if (o.distance === undefined && kind !== CLOSURE) throw read.fail(where, 'needs a "distance": [least, most] metres between the two ends');
    const [least, most] = o.distance === undefined ? [0, 0.01] : range(o.distance, `${where}.distance`);
    const slope = o.slope === undefined ? undefined : range(o.slope, `${where}.slope`, 90);
    let slack: number | Field = kind === CABLE ? 0.1 : 0;
    let slackMost = slack;
    if (Array.isArray(o.slack)) [slack, slackMost] = range(o.slack, `${where}.slack`, WORLD);
    else if (o.slack !== undefined) {
      slack = read.numeric(o.slack, `${where}.slack`, 0, WORLD);
      if (typeof slack === "number") slackMost = slack;
    }
    if (o.type !== undefined && (typeof o.type !== "string" || o.type === "")) throw read.fail(`${where}.type`, "must be a name");
    if (o.name !== undefined && typeof o.name !== "string") throw read.fail(`${where}.name`, "must be a string");
    const pick = o.pick === undefined ? NEAREST : ["nearest", "farthest", "random"].indexOf(o.pick as string);
    if (pick < 0) throw read.fail(`${where}.pick`, `must be "nearest", "farthest" or "random", got ${JSON.stringify(o.pick)}`);
    const from = read.selector(o.from, `${where}.from`);
    const to = o.to === undefined ? undefined : read.selector(o.to, `${where}.to`);
    const at = read.places(o.at, `${where}.at`, ...read.wide(from.match));
    return {
      name: (o.name as string | undefined) ?? `rule ${r}`,
      where,
      kind,
      type: (o.type as string | undefined) ?? LINK_KINDS[kind],
      from,
      to,
      at,
      toAt: o.toAt === undefined && to === undefined ? at : read.places(o.toAt ?? o.at, `${where}.${o.toAt === undefined ? "at" : "toAt"}`, ...read.wide((to ?? from).match)),
      least,
      most,
      facing: o.facing === undefined ? -2 : sinCosDeg(read.number(o.facing, `${where}.facing`, 0, 180)).cos,
      slopeLeast: slope === undefined ? 0 : sinCosDeg(slope[0]).sin,
      slopeMost: slope === undefined ? 1 : sinCosDeg(slope[1]).sin,
      slack,
      slackMost,
      // Half a millimetre at least: thinner is under what the test can tell from touching.
      radius: kind === CLOSURE ? 0 : o.radius === undefined ? 0.02 : read.number(o.radius, `${where}.radius`, 0.0005, WORLD),
      perPiece: o.perPiece === undefined ? Infinity : read.whole(o.perPiece, `${where}.perPiece`, 1, 2 ** 30),
      max: o.max === undefined ? Infinity : read.whole(o.max, `${where}.max`, 0, 2 ** 30),
      sameRun: flag(o.sameRun, `${where}.sameRun`, true),
      sameBody: flag(o.sameBody, `${where}.sameBody`, true),
      sweep: flag(o.sweep, `${where}.sweep`, false),
      pick: pick as 0 | 1 | 2,
      tries: o.tries === undefined ? 16 : read.whole(o.tries, `${where}.tries`, 1, 65536),
      chance: o.chance === undefined ? 1 : read.numeric(o.chance, `${where}.chance`, 0, 1),
      must: [...(kind === CLOSURE ? [] : sharedMust), ...musts(o.must, `${where}.must`)],
    };
  });
}
