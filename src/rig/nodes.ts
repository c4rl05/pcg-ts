/**
 * `rigGrow` and `rigAttach`: the solver as two graph nodes.
 *
 * One node per PASS rather than one node holding a list of them. A pass takes
 * a rig and returns a bigger one, so a later pass cannot move what an earlier
 * one placed, and turning a knob on it re-cooks it alone: both fall out of the
 * graph's own memo.
 */
import { type DataCollection, type NodeExecuteArgs, type NodeOutputs, type ParamSchema, makeGeometryItem, makeValueItem } from "../graph/index.js";
import type {
  RigAttachInputs,
  RigAttachOutputs,
  RigAttachParams as RigAttachJson,
  RigGrowInputs,
  RigGrowOutputs,
  RigGrowParams as RigGrowJson,
} from "../nodes/params.generated.js";
import { withoutNegativeZero } from "../graph/paramValue.js";
import { standardNode } from "../nodes/registry.js";
import { optionalGeometry, requireGeometry } from "../nodes/util.js";
import { noVolumes, readRig, readVolumes, staticBodies, writeRejects, writeRig } from "./columns.js";
import { type Kit, type KitRef, kitKey, resolveKitParam } from "./kit.js";
import { AvoidPaths } from "./paths.js";
import { PATH_RADIUS, PATH_SECTION, type RigLimit, type RigMust, type RigRule, compileLimits, compileRules } from "./rules.js";
import { type Rejects, Solver } from "./solver.js";

const RULE_FORMAT =
  "Each rule is an object. `from` says which open sockets it answers for: `tag` (the socket's), `socket` (its id), `piece`, `pieceTag` and `pass`, each a name or a list meaning any of them, all of which must hold; the FIRST rule that matches a socket has it. " +
  "`place` lists what it offers: `{ piece, socket, turns?, weight? }`, where `socket` is the offered piece's own point socket that meets the open one, `turns` are degrees about the join (default [0]; each turn is a candidate, quarter turns exact) and `weight` (default 1) is its share of the draw, split over its turns. " +
  "`else` is one option tried when nothing in `place` fits. " +
  "On a RAIL, `at` says where to try: `{ every: metres }`, `{ count: n }` spread evenly (default 1, the middle), `{ random: n }`, or a list of metres from the rail's start. " +
  "`chance` (0 to 1) is how likely a place is used at all; `priority` (higher first) orders a wave; `maxDepth` limits how many joins from the root its pieces may be; `pick` \"best\" takes the heaviest that fits instead of drawing; `shareClearance` lets its pieces' clearances overlap other clearances; `name` is what rejects call it. " +
  "`weight` and `chance` also take a FIELD in its serialized form, read at the open socket: P, rot, seed, depth, along and socketAt. ";

const MUST_FORMAT =
  "Conditions a piece must meet, as objects: { rule: \"upright\", within: degrees (default 5), axis: the piece's own up (default [0, 1, 0]) }; " +
  "{ rule: \"inside\" or \"outside\", region: a number or a serialized field of P }, inside being above 0, sampled at the 8 corners and the centre of the piece's box, so something thinner than a piece can slip between; " +
  "{ rule: \"clearOfPath\", radius } or { rule: \"clearOfPath\", width, height }, from the polylines on the `avoid` pin; " +
  "{ rule: \"minDistance\", tag, distance } from every piece with the tag, origin to origin; " +
  "{ rule: \"maxRun\", tag, metres } of structure since the last piece with the tag, or the root. ";

const KIT: ParamSchema = {
  type: "json",
  default: "",
  description:
    'The kit the rules place pieces from: the name of one registered with registerKit, { "name", "hash" } to refuse any other version of it, or a whole kit written here, { "name", "pieces" }, which makes the graph self-contained. A name must be registered in every worker that cooks the graph too. Required.',
};

const MUST: ParamSchema = {
  type: "json",
  default: [],
  description: MUST_FORMAT + "These hold for every rule of the node; a rule's own `must` adds to them. That no piece may overlap another is always checked and is not written here.",
};

const LIMITS: ParamSchema = {
  type: "json",
  default: [],
  description:
    'Budgets, checked as each piece is placed: a list of { tag?, max, by? }. It counts the pieces with that tag (every piece when there is no tag), the ones already in the rig included; `by` is "count" (default) or "cost", the sum of the pieces\' own cost.',
};

const CLAIMS: ParamSchema = {
  type: "stringList",
  default: [],
  description: 'Tags of reserved volumes on the `volumes` pin this pass may build inside. Every other reserved volume is kept clear. Default none.',
};

const MAX_PIECES: ParamSchema = {
  type: "i32",
  default: 20000,
  min: 1,
  max: 1048576,
  description: "The most pieces this pass may place. Reaching it stops the pass and `converged` reports 0; it is the guard on rules that never end, so use `limits` for a budget you mean.",
};

const pass = (value: string): ParamSchema => ({
  type: "string",
  default: value,
  description: "What the pieces placed here carry in their `pass` column, so later rules (`from.pass`), filters and the host can tell one pass from another.",
});

const RIG_PINS = [
  { name: "rig", kind: "geometry" },
  { name: "bodies", kind: "geometry", optional: true },
  { name: "volumes", kind: "geometry", optional: true },
  { name: "avoid", kind: "geometry", optional: true },
] as const;

const PIN_TEXT =
  "THE RIG is ordinary geometry: one point per piece (pieceType, pieceId, parentId, parentSocket, ownSocket, depth, along, group and the rest), any links kept as polylines, and P and rot the resting pose, so spawnInstances with assetAttr \"pieceType\" draws it. A point on `rig` that names a pieceType and has no pieceId is a piece placed by hand: it becomes a root, its position and seed its identity. " +
  "`bodies` and `volumes` travel with the rig from pass to pass and are optional on the first; `volumes` holds boxes to keep clear. `avoid` takes the polylines `clearOfPath` measures from. " +
  "Nothing overlaps: every candidate's solid boxes are tested against all placed solids and clearances, as oriented boxes, by the test boxContact uses; pieces that join may enter each other by their sockets' `contact` depths. The pieces on the input are taken as they are and not tested against each other. " +
  "Ids hash WHERE a piece is, not when it was placed, so the order of the input points changes no piece. `rejects`, built only when read, holds a point per refused candidate with its `rule`, the `reason` and the piece it hit: read it to learn why nothing grew somewhere. ";

interface Settings {
  readonly node: string;
  readonly grows: boolean;
  readonly maxWaves: number;
  readonly maxRetreats: number;
  readonly maxRetreatsTotal: number;
}

/** The json params as the types they hold, so a rule written in TypeScript is checked where it is written. */
interface TypedJson {
  kit: string | KitRef | Kit;
  rules: readonly RigRule[];
  must: readonly RigMust[];
  limits: readonly RigLimit[];
}
type Typed<P> = Omit<P, keyof TypedJson> & TypedJson;

/** What `rigGrow` takes. Each param is documented in the node reference. */
export type RigGrowParams = Typed<RigGrowJson>;
/** What `rigAttach` takes. */
export type RigAttachParams = Typed<RigAttachJson>;

interface SharedParams extends Readonly<TypedJson> {
  readonly claims: readonly string[];
  readonly maxPieces: number;
  readonly pass: string;
}

function solve(args: NodeExecuteArgs<SharedParams>, set: Settings): NodeOutputs & { waves: DataCollection } {
  const { inputs, params, seed, readOutputs, checkCancelled } = args;
  const { node } = set;
  const src = requireGeometry(inputs, "rig", node);
  const kit = resolveKitParam(params.kit, node);
  const rig = readRig(node, src, kit, params.pass);
  const rules = compileRules(node, withoutNegativeZero(params.rules), withoutNegativeZero(params.must), rig.table, kitKey(kit), set.grows);
  const volumes = readVolumes(node, optionalGeometry(inputs, "volumes", node), params.claims);

  let reach = -1;
  for (const r of rules) {
    for (const m of r.must) {
      if (m.code === PATH_RADIUS) reach = Math.max(reach, m.a);
      // The farthest corner of the section, carried past the segment's ends.
      if (m.code === PATH_SECTION) reach = Math.max(reach, 2 * m.halfW + m.halfH);
    }
  }
  const avoid = optionalGeometry(inputs, "avoid", node);
  if (reach >= 0 && avoid === undefined) {
    throw new Error(`${node}: a rule has "clearOfPath", but nothing is connected to the "avoid" pin; connect the path (a polyline) there, or drop the condition`);
  }
  const paths = reach >= 0 ? new AvoidPaths(node, avoid!, reach) : undefined;
  if (paths !== undefined && paths.segments === 0 && avoid!.pointCount > 0) {
    throw new Error(`${node}: the geometry on pin "avoid" is points with no polylines, so there is no path to keep clear of; make one with pointsToPath`);
  }

  const explain = readOutputs === undefined || readOutputs.has("rejects");
  const rejects: Rejects | undefined = explain
    ? { P: [], rot: [], type: [], parent: [], socket: [], at: [], rule: [], reason: [], hit: [], wave: [], dropped: 0 }
    : undefined;
  const placed = rig.pieces.count;
  const result = new Solver(rig.pieces, {
    node,
    seed,
    table: rig.table,
    rules,
    limits: compileLimits(node, params.limits, rig.table, kitKey(kit)),
    volumes,
    paths,
    grows: set.grows,
    maxPieces: params.maxPieces,
    maxWaves: set.maxWaves,
    maxRetreats: set.maxRetreats,
    maxRetreatsTotal: set.maxRetreatsTotal,
    passOf: rig.pass,
    rejects,
    checkCancelled,
  }).run();

  // Bodies and volumes this pass did not change go on as the items they came
  // as, so what reads only them stays cached.
  const through = (pin: "bodies" | "volumes", empty: () => ReturnType<typeof staticBodies>): DataCollection =>
    (inputs[pin] ?? []).length > 0 ? inputs[pin] : [makeGeometryItem(empty())];
  return {
    rig: [makeGeometryItem(writeRig(node, src, rig, placed, params.pass))],
    bodies: through("bodies", staticBodies),
    volumes: through("volumes", noVolumes),
    rejects: rejects === undefined ? [] : [makeGeometryItem(writeRejects(rejects, rig, volumes, rules))],
    open: [makeValueItem(result.open)],
    waves: [makeValueItem(result.waves)],
    converged: [makeValueItem(result.converged ? 1 : 0)],
  };
}

/** Grow a rig: pieces joined to open sockets, wave after wave, until nothing more fits. */
export const rigGrow = standardNode<RigGrowParams, RigGrowInputs, RigGrowOutputs>({
  type: "rigGrow",
  category: "rig",
  description:
    "Grows a structure out of the pieces on `rig`: each open socket is offered pieces by the rules, one that fits is joined there, and its own sockets open in turn, until nothing more fits. This is the node for pipes, trusses, scaffolds and branches; for one layer onto what exists (lamps along a truss), use rigAttach. " +
    "Growth runs in WAVES: every socket open when a wave starts is decided in it, by priority and then by id, each seeing all that was placed before it; what a wave opens waits for the next. " +
    PIN_TEXT +
    "WHEN NOTHING FITS a socket takes the rule's `else`, or stays open, or, with `retreat: n`, the last n pieces of that branch are undone and grown another way, which is how a pipe finds its way out of a corner. `converged` is 1 when growth ended by itself, and 0 when maxPieces, maxWaves or a retreat bound stopped it or a retreating branch ran out of ways; `open` counts the places a rule answered for that were left empty, `waves` the waves run. " +
    "SPEED: a field in a rule is evaluated once a wave over the whole wave, so its cost is per wave and not per candidate, and one long line, whose waves hold a single socket, pays it once a piece. Growth depends on everything grown before it, so this node cannot be cooked cell by cell in a streamed level: cook it whole.",
  inputs: RIG_PINS,
  outputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry" },
    { name: "volumes", kind: "geometry" },
    { name: "rejects", kind: "geometry", onDemand: true },
    { name: "open", kind: "value" },
    { name: "waves", kind: "value" },
    { name: "converged", kind: "value" },
  ],
  params: {
    kit: KIT,
    rules: {
      type: "json",
      default: [],
      description:
        RULE_FORMAT +
        "`retreat` (default 0) is how many pieces back to undo when nothing fits: 1 tries every way on in turn, and more leaves a long dead end sooner but can step over the only exit. `must` lists conditions, as the node's own `must` does. Example: [{ \"from\": { \"tag\": \"end\" }, \"place\": [{ \"piece\": \"section\", \"socket\": \"a\", \"weight\": 6 }, { \"piece\": \"corner\", \"socket\": \"a\", \"turns\": [0, 90, 180, 270], \"weight\": 2 }], \"maxDepth\": 40 }]. At least one rule is required.",
    },
    must: MUST,
    limits: LIMITS,
    claims: CLAIMS,
    maxPieces: MAX_PIECES,
    maxWaves: {
      type: "i32",
      default: 10000,
      min: 1,
      max: 1048576,
      description: "The most waves to run, which bounds how many joins long a branch can get. Reaching it ends growth and `converged` reports 0.",
    },
    maxRetreats: {
      type: "i32",
      default: 32,
      min: 0,
      max: 1048576,
      description: "The most retreats one branch may make, a branch being all that grew from one socket of an input piece. A branch that reaches it keeps what it has, and `converged` reports 0. A branch with no more room spends every one of them before it stops, so this is the price of each dead end: in a crowded hall 16 filled as much as 1024 did, and only a long way out of a narrow place needs more.",
    },
    maxRetreatsTotal: {
      type: "i32",
      default: 10000,
      min: 0,
      max: 1048576,
      description: "The most retreats of the whole cook, over every branch. Reaching it ends retreating, not growth, and `converged` reports 0.",
    },
    pass: pass("grow"),
  },
  execute: (args) =>
    solve(args, {
      node: "rigGrow",
      grows: true,
      maxWaves: args.params.maxWaves,
      maxRetreats: args.params.maxRetreats,
      maxRetreatsTotal: args.params.maxRetreatsTotal,
    }),
});

/** Join one generation of pieces to a rig's open sockets. */
export const rigAttach = standardNode<RigAttachParams, RigAttachInputs, RigAttachOutputs>({
  type: "rigAttach",
  category: "rig",
  description:
    "Joins ONE generation of pieces to the open sockets of a rig: lamps under a truss, brackets on a wall, caps on loose ends. What it places opens nothing in this node; for pieces that go on growing, use rigGrow, whose rules these are. " +
    PIN_TEXT +
    "`group` numbers the rows it makes, on from the numbers already in the rig, a row being the pieces along one side of one straight stretch however many sections that is, and `groupIndex` counts along each. `open` counts the places a rule answered for that were left empty, and `converged` is 0 only when maxPieces stopped it. " +
    "Each piece depends on those placed before it, so this node cannot be cooked cell by cell in a streamed level: cook it whole.",
  inputs: RIG_PINS,
  outputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry" },
    { name: "volumes", kind: "geometry" },
    { name: "rejects", kind: "geometry", onDemand: true },
    { name: "open", kind: "value" },
    { name: "converged", kind: "value" },
  ],
  params: {
    kit: KIT,
    rules: {
      type: "json",
      default: [],
      description:
        RULE_FORMAT +
        "`must` lists conditions, as the node's own `must` does; `retreat` belongs to rigGrow. Example, a lamp each metre under every truss that lies level: [{ \"from\": { \"tag\": \"chord\" }, \"at\": { \"every\": 1 }, \"place\": [{ \"piece\": \"lamp\", \"socket\": \"clamp\" }], \"must\": [{ \"rule\": \"upright\" }] }]. At least one rule is required.",
    },
    must: MUST,
    limits: LIMITS,
    claims: CLAIMS,
    maxPieces: MAX_PIECES,
    pass: pass("attach"),
  },
  execute: (args) => {
    const { waves: _, ...out } = solve(args, { node: "rigAttach", grows: false, maxWaves: 1, maxRetreats: 0, maxRetreatsTotal: 0 });
    return out;
  },
});
