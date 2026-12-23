/**
 * The rig nodes: `rigGrow` and `rigAttach`, which are the solver, `rigLink`,
 * which runs cables between what they placed, `rigReserve`, which keeps room
 * free, `rigPorts`, which begins one block of an endless rig, `rigSockets`,
 * which lists what is still open, and `rigPrune`, which takes pieces out.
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
  RigLinkInputs,
  RigLinkOutputs,
  RigLinkParams as RigLinkJson,
  RigPortsInputs,
  RigPortsOutputs,
  RigPortsParams as RigPortsJson,
  RigPruneInputs,
  RigPruneOutputs,
  RigPruneParams as RigPruneJson,
  RigReserveInputs,
  RigReserveOutputs,
  RigReserveParams as RigReserveJson,
  RigSocketsInputs,
  RigSocketsOutputs,
  RigSocketsParams as RigSocketsJson,
} from "../nodes/params.generated.js";
import { isSettled, withoutNegativeZero } from "../graph/paramValue.js";
import { standardNode } from "../nodes/registry.js";
import { createPointCloud } from "../data/index.js";
import { gatherPoints, optionalGeometry, requireGeometry } from "../nodes/util.js";
import { leaves, pieceReachesOut } from "./block.js";
import { type ReadRig, noVolumes, readRig, readVolumes, staticBodies, writeCurves, writeLinkRejects, writeLinks, writePortPoints, writePorts, writeRejects, writeRig, writeVolumes } from "./columns.js";
import { type Kit, type KitRef, kitKey, resolveKitParam } from "./kit.js";
import { type RigLinkMust, type RigLinkRule, compileLinkRules } from "./linkRules.js";
import { type LinkRejects, runLinks } from "./linker.js";
import { Boxes, placeBoxes } from "./boxes.js";
import { FARTHEST } from "./kit.js";
import { type KitTable, SOLID } from "./kitTable.js";
import { matrixFromQuat } from "./pose.js";
import { AvoidPaths } from "./paths.js";
import { type RigPortMust, type RigPortRule, compilePortRules, placePorts, standsInBlock } from "./ports.js";
import { prune } from "./prune.js";
import { type RigReserveRule, pickPieces, portVolumes, reserveByRule, reservePoints } from "./reserve.js";
import { type CompiledMust, PATH_RADIUS, PATH_SECTION, type RigLimit, type RigMust, type RigPlaces, type RigRule, type RigSelector, Reader, compileJoins, compileLimits, compileRules, resolveNumber } from "./rules.js";
import { readSockets, writeSockets } from "./sockets.js";
import { type Rejects, Solver } from "./solver.js";
import type { Volumes } from "./standing.js";

const RULE_FORMAT =
  "Each rule is an object. `from` says which open sockets it answers for: `tag` (the socket's), `socket` (its id), `piece`, `pieceTag` and `pass`, each a name or a list meaning any of them, all of which must hold; the FIRST rule that matches a socket has it. " +
  "`place` lists what it offers: `{ piece, socket, turns?, weight? }`, where `socket` is the offered piece's own point socket that meets the open one, `turns` are degrees about the join (default [0]; each turn is a candidate, quarter turns exact) and `weight` (default 1) is its share of the draw, split over its turns. " +
  "`else` is one option tried when nothing in `place` fits. " +
  "On a RAIL, a line, or a FACE, a rectangle, `at` says where to try: `{ every: metres }` from edge to edge, `{ cells: metres }` the middle of each cell of a grid, `{ count: n }` spread evenly (default 1, the middle), `{ random: n }`, or a list of metres from the rail's start, of [x, y] from the face's corner. On a face `every`, `cells` and `count` take one number for both ways or [along +X, along +Y]. " +
  "`chance` (0 to 1) is how likely a place is used at all; `priority` (higher first) orders a wave; `maxDepth` limits how many joins from the root its pieces may be; `pick` \"best\" takes the heaviest that fits instead of drawing; `shareClearance` lets its pieces' clearances overlap other clearances; `sweep: false` has pieces on a moving body tested where they rest only, not through all their joints allow; `name` is what rejects call it. " +
  "`weight` and `chance` also take a FIELD in its serialized form, read at the open socket: P, rot, seed, depth, along, socketAt (where on the rail or face, x and y; `component` picks one) and socketSize. ";

const MUST_FORMAT =
  "Conditions a piece must meet, as objects: { rule: \"upright\", within: degrees (default 5), axis: the piece's own up (default [0, 1, 0]) }; " +
  "{ rule: \"inside\" or \"outside\", region: a number or a serialized field of P, at?, ahead? }, inside being above 0, sampled at the 8 corners and the centre of the piece's box, so something thinner than a piece can slip between, or only at the points `at` lists, [[x, y, z], ...] in the piece's own space and where it rests, which on a grid is the middle of its cell and costs far less, or, for rigGrow, `ahead` metres out from each point socket growth goes on from; " +
  "{ rule: \"clearOfPath\", radius } or { rule: \"clearOfPath\", width, height }, from the polylines on the `avoid` pin; both this and a region with neither `at` nor `ahead` hold through all of a moving piece's way; " +
  "{ rule: \"minDistance\", tag, distance } from every piece with the tag, origin to origin; " +
  "{ rule: \"maxRun\", tag, metres } of structure since the last piece with the tag, or the root; " +
  "{ rule: \"overhang\", metres } (default 0), the most its box may reach past the ends of the rail or the edges of the face it joins; " +
  "{ rule: \"ahead\", metres, size (default 0.1) }, for rigGrow: room to go on, a cube of `size` whose middle is `metres` out from each point socket growth goes on from being clear of solids, reservations and the block's border, or an open end that may join (`joins`) facing it no farther off. Runs that look ahead seldom end blocked, for less time than `retreat`. ";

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

/** What a pass that places pieces takes: the rig, and which of its sockets to begin from. */
const SOLVER_PINS = [...RIG_PINS, { name: "sockets", kind: "geometry", optional: true }] as const;

const PIN_TEXT =
  "THE RIG is ordinary geometry: one point per piece (pieceType, pieceId, parentId, parentSocket, ownSocket, depth, along, group and the rest), any links kept as polylines, and P and rot the resting pose, so spawnInstances with assetAttr \"pieceType\" draws it. A point on `rig` that names a pieceType and has no pieceId is a piece placed by hand: it becomes a root, its position and seed its identity. " +
  "`bodies` and `volumes` travel with the rig from pass to pass and are optional on the first; `volumes` holds boxes to keep clear. `avoid` takes the polylines `clearOfPath` measures from. " +
  "`sockets` takes points from rigSockets, thinned out or written on by any nodes in between: connected, they are the ONLY places on the incoming pieces this pass begins from, a cloud of 0 points meaning none (no geometry at all reads as unconnected), and `at` is not read for them. The rules still say what goes there, and their `chance` and `weight` fields can read every column added to those points, as can all that grows on from one. " +
  "Nothing overlaps: every candidate's solid boxes are tested against all placed solids and clearances, as oriented boxes, by the test boxContact uses; pieces that join may enter each other by their sockets' `contact` depths. The pieces on the input are taken as they are and not tested against each other. " +
  "WHAT MOVES: a kit's socket may have a `joint` (hinge, slide or ball), and the piece that joins there begins a BODY, which everything grown on it is part of; `bodies` lists them, parents first, with their joints, and `bodyIndex` on a piece is its row there. The rig is placed at rest, joint value 0, and kept clear of itself through everything the joints allow: a piece refused for that has the reason \"sweep\", often because its joint has no `keepOut`, the metres round the pivot where it may meet what carries it. The host moves it afterwards, with RigMotion from pcg-ts/rig. " +
  "AN ENDLESS RIG is solved a block at a time: rigPorts begins each, and puts the block itself on `volumes`. Every pass that reads it there keeps all it places inside, moving parts and cables included, and refuses the rest with the reason \"block\". " +
  "Ids hash WHERE a piece is, not when it was placed, so the order of the input points changes no piece. `rejects`, built only when read, holds a point per refused candidate with its `rule`, the `reason` and the piece it hit: read it to learn why nothing grew somewhere. ";

interface Settings {
  readonly node: string;
  readonly grows: boolean;
  readonly joins: readonly string[];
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
/** What `rigLink` takes. */
export type RigLinkParams = Omit<RigLinkJson, "kit" | "rules" | "must"> & {
  kit: string | KitRef | Kit;
  rules: readonly RigLinkRule[];
  must: readonly RigLinkMust[];
};
/** What `rigPorts` takes. */
export type RigPortsParams = Omit<RigPortsJson, "kit" | "rules" | "must"> & {
  kit: string | KitRef | Kit;
  rules: readonly RigPortRule[];
  must: readonly RigPortMust[];
};
/** What `rigReserve` takes. */
export type RigReserveParams = Omit<RigReserveJson, "kit" | "rules"> & { kit: string | KitRef | Kit; rules: readonly RigReserveRule[] };
/** What `rigSockets` takes. */
export type RigSocketsParams = Omit<RigSocketsJson, "kit" | "from" | "at"> & { kit: string | KitRef | Kit; from: RigSelector; at: RigPlaces };
/** What `rigPrune` takes. */
export type RigPruneParams = Omit<RigPruneJson, "kit" | "from"> & { kit: string | KitRef | Kit; from: Pick<RigSelector, "piece" | "pieceTag" | "pass"> };

interface SharedParams extends Readonly<TypedJson> {
  readonly claims: readonly string[];
  readonly maxPieces: number;
  readonly pass: string;
}

/** The paths on the `avoid` pin, when a rule keeps clear of them. */
function readPaths(node: string, inputs: Record<string, DataCollection>, rules: readonly { readonly must: readonly CompiledMust[] }[]): AvoidPaths | undefined {
  let reach = -1;
  for (const r of rules) {
    for (const m of r.must) {
      if (m.code === PATH_RADIUS) reach = Math.max(reach, m.a);
      // The farthest corner of the section, carried past the segment's ends.
      if (m.code === PATH_SECTION) reach = Math.max(reach, 2 * m.halfW + m.halfH);
    }
  }
  if (reach < 0) return undefined;
  const avoid = optionalGeometry(inputs, "avoid", node);
  if (avoid === undefined) {
    throw new Error(`${node}: a rule has "clearOfPath", but nothing is connected to the "avoid" pin; connect the path (a polyline) there, or drop the condition`);
  }
  const paths = new AvoidPaths(node, avoid, reach);
  if (paths.segments === 0 && avoid.pointCount > 0) {
    throw new Error(`${node}: the geometry on pin "avoid" is points with no polylines, so there is no path to keep clear of; make one with pointsToPath`);
  }
  return paths;
}

/** Bodies and volumes a pass did not change go on as the items they came as, so what reads only them stays cached. */
const through = (inputs: Record<string, DataCollection>, pin: "bodies" | "volumes", empty: () => ReturnType<typeof staticBodies>): DataCollection =>
  (inputs[pin] ?? []).length > 0 ? inputs[pin] : [makeGeometryItem(empty())];

/**
 * Refuse a rig that is not the block's: begun by `rigPorts` with no block to
 * keep it in, or begun in another, or with pieces placed by hand that reach out,
 * which `rigPorts` leaves out and nothing after it was asked.
 */
function holdToBlock(node: string, rig: ReadRig, volumes: Volumes): void {
  const { block } = volumes;
  const { pieces: s, table: t, adopted } = rig;
  const boxes = new Boxes(Math.max(1, t.maxBoxes));
  for (let p = 0; p < adopted.length; p++) {
    if (s.parent[p] >= 0 || s.parentHi[p] !== 0 || s.parentLo[p] !== 0) continue;
    const name = `point ${p} on pin "rig" ("${t.types[s.type[p]].id}")`;
    // Only a port's piece is a root that was joined by a socket.
    const port = adopted[p] === 0 && s.ownSocket[p] >= 0;
    if (block === undefined) {
      if (!port) continue;
      throw new Error(`${node}: ${name} stands at a port of a block, but pin "volumes" carries no block, so what grows here could stand in what the next block grows; connect \`volumes\` from node to node all the way from rigPorts, and filter no "block" point out of it`);
    }
    if (port) {
      const at = [0, 1, 2].map((a) => s.P[p * 3 + a] + [0, 3, 6].reduce((d, k, q) => d + t.socketAt[s.ownSocket[p] * 3 + q] * s.rows[p * 9 + k + a], 0));
      if (![0, 1, 2].some((a) => leaves(block, a, at[a], at[a]))) continue;
      throw new Error(`${node}: ${name} stands at a port of another block than the one pin "volumes" carries; connect \`rig\` and \`volumes\` from the same node`);
    }
    if (adopted[p] === 0) continue;
    placeBoxes(t, boxes, 0, s.type[p], s.P, p * 3, s.rows, p * 9);
    if (!pieceReachesOut(block, t, s.type[p], boxes, s.P, p * 3, s.rows, p * 9)) continue;
    throw new Error(
      `${node}: ${name}, placed by hand, reaches out of the block that pin "volumes" carries, so it could stand in what the next block grows; ` +
        "connect the pieces placed by hand to the `rig` pin of rigPorts, which leaves such a piece out",
    );
  }
}

/** The way out of what `cellBox.chained` says. */
const unchained = (what: string): string =>
  `put rigPorts before it and connect \`volumes\` from node to node, from rigPorts to this node with only rig nodes between, which keeps everything it places inside the cell's own box, or cook the whole rig in one unpartitioned level or graph and hand its ${what} to the streamed level`;

const compiledRules = new WeakMap<object, { node: string; must: unknown; table: KitTable; rules: unknown }>();

/** A node's rules, read once for as long as the graph holds the same ones, however many blocks it cooks. */
function compiled<R>(node: string, params: { rules: unknown; must: unknown }, table: KitTable, make: (rules: unknown, must: unknown) => R): R {
  const { rules, must } = params;
  const lasts = isSettled(rules) && isSettled(must);
  const had = lasts ? compiledRules.get(rules) : undefined;
  if (had !== undefined && had.node === node && had.must === must && had.table === table) return had.rules as R;
  const out = make(withoutNegativeZero(rules), withoutNegativeZero(must));
  if (lasts) compiledRules.set(rules, { node, must, table, rules: out });
  return out;
}

function solve(args: NodeExecuteArgs<SharedParams>, set: Settings): NodeOutputs & { waves: DataCollection } {
  const { inputs, params, seed, readOutputs, checkCancelled } = args;
  const { node } = set;
  const src = requireGeometry(inputs, "rig", node);
  const kit = resolveKitParam(params.kit, node);
  const given = optionalGeometry(inputs, "bodies", node);
  const rig = readRig(node, src, given, kit, params.pass);
  const rules = compiled(node, params, rig.table, (rules, must) => compileRules(node, rules, must, rig.table, kitKey(kit), set.grows));
  const volumes = readVolumes(node, optionalGeometry(inputs, "volumes", node), params.claims, rig.bodies);

  holdToBlock(node, rig, volumes);
  const paths = readPaths(node, inputs, rules);
  const listed = optionalGeometry(inputs, "sockets", node);

  const explain = readOutputs === undefined || readOutputs.has("rejects");
  const rejects: Rejects | undefined = explain
    ? { P: [], rot: [], type: [], parent: [], socket: [], at: [], rule: [], reason: [], hit: [], wave: [], dropped: 0 }
    : undefined;
  const placed = rig.pieces.count;
  const known = rig.bodies.count;
  const linked = rig.links.count;
  const result = new Solver(rig.pieces, {
    node,
    seed,
    table: rig.table,
    rules,
    limits: compileLimits(node, params.limits, rig.table, kitKey(kit)),
    volumes,
    bodies: rig.bodies,
    paths,
    links: rig.links,
    joins: compileJoins(node, set.joins, rig.table, kitKey(kit)),
    sockets: listed === undefined ? undefined : readSockets(node, listed, rig),
    grows: set.grows,
    maxPieces: params.maxPieces,
    maxWaves: set.maxWaves,
    maxRetreats: set.maxRetreats,
    maxRetreatsTotal: set.maxRetreatsTotal,
    passOf: rig.pass,
    rejects,
    checkCancelled,
  }).run();

  const out = writeRig(node, src, given, rig, placed, known, params.pass);
  return {
    rig: [makeGeometryItem(rig.links.count === linked ? out.rig : writeLinks(node, out.rig, rig, linked, out.row))],
    bodies: out.bodies === undefined ? through(inputs, "bodies", staticBodies) : [makeGeometryItem(out.bodies)],
    volumes: through(inputs, "volumes", noVolumes),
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
    "SPEED: a field in a rule is evaluated once a wave over the whole wave, so its cost is per wave and not per candidate, and one long line, whose waves hold a single socket, pays it once a piece. Growth depends on everything grown before it, so cooked cell by cell in a streamed level it needs rigPorts before it, with `volumes` connected on from node to node: it then keeps inside its own cell. Without that, cook it whole.",
  inputs: SOLVER_PINS,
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
    joins: {
      type: "stringList",
      default: [],
      description:
        "Tags of sockets whose open ends may meet, so that runs join up instead of stopping at each other. Where two such point sockets, each holding one piece and on one body, come face to face, they are recorded as a closure, as rigLink makes them, and nothing more is offered to either; a piece that would reach another's open end is tried before one that would not, whatever the weights. One whose solids would enter the piece it reaches, by the depth a socket's `contact` allows, still counts as overlapping. A retreat that takes one of the two away opens the other again. Default none.",
    },
    pass: pass("grow"),
  },
  cellBox: {
    pin: "volumes",
    role: "carrier",
    chained:
      "grows a structure one piece at a time, each placed clear of every piece before it, so a piece in one cell depends on pieces any distance away and no halo width reproduces the answer an unstreamed cook gives; " + unchained("pieces"),
  },
  execute: (args) =>
    solve(args, {
      node: "rigGrow",
      joins: args.params.joins,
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
    "Joins ONE generation of pieces to the open sockets of a rig: lamps under a truss, panels over a wall, caps on loose ends. What it places opens nothing in this node; for pieces that go on growing, use rigGrow, whose rules these are. " +
    PIN_TEXT +
    "`group` numbers the rows it makes, on from the numbers already in the rig, a row being the pieces along one side of one straight stretch however many sections that is, and `groupIndex` counts along each, or line by line up a face. `open` counts the places a rule answered for that were left empty, those a neighbour covers included, and `converged` is 0 only when maxPieces stopped it. " +
    "Each piece depends on those placed before it, so cooked cell by cell in a streamed level it needs rigPorts before it, with `volumes` connected on from node to node: it then keeps inside its own cell. Without that, cook it whole.",
  inputs: SOLVER_PINS,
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
        "`must` lists conditions, as the node's own `must` does; `retreat` belongs to rigGrow. Example, a lamp each metre under every truss that lies level: [{ \"from\": { \"tag\": \"chord\" }, \"at\": { \"every\": 1 }, \"place\": [{ \"piece\": \"lamp\", \"socket\": \"clamp\" }], \"must\": [{ \"rule\": \"upright\" }] }]. CLADDING is a face whose `at` is `{ cells: metres }` and panels that are whole cells across, each joined by a socket at the middle of one of its cells, with \"overhang\" in `must`: with a panel of one cell among them, every cell that is open is covered. At least one rule is required.",
    },
    must: MUST,
    limits: LIMITS,
    claims: CLAIMS,
    maxPieces: MAX_PIECES,
    pass: pass("attach"),
  },
  cellBox: {
    pin: "volumes",
    role: "carrier",
    chained:
      "places pieces one at a time, each clear of every piece before it and counted against limits that span the whole rig, so a piece in one cell depends on pieces any distance away and no halo width reproduces the answer an unstreamed cook gives; " + unchained("pieces"),
  },
  execute: (args) => {
    const { waves: _, ...out } = solve(args, { node: "rigAttach", joins: [], grows: false, maxWaves: 1, maxRetreats: 0, maxRetreatsTotal: 0 });
    return out;
  },
});

const LINK_FORMAT =
  "Each rule is an object. `from` says which sockets a link may start at (`tag`, `socket`, `piece`, `pieceTag`, `pass`, each a name or a list meaning any of them, all of which must hold) and `to` where it may end, by default the same; on rails and faces, `at` and `toAt` list the places, as in rigGrow. A place holds one link, and only sockets still open are used. " +
  "`distance` [least, most] is the metres between the two ends, and is required but for a closure. " +
  "`kind` is \"cable\" (default), which hangs; \"brace\", which is straight; or \"closure\", which draws nothing and records that two point sockets facing each other already meet, so nothing else is offered them. `type` names it for the host in `linkType`. " +
  "`slack` is how much longer than the distance a cable is, as a fraction: a number (default 0.1), [least, most] to draw between, or a field read at the first end. `radius` is in metres (default 0.02). " +
  "`slope` [least, most] is degrees from level, and `facing` the most degrees between the line and each socket's own out. `perPiece` and `max` cap the links on one piece and in all; `sameRun` false refuses two ends on one straight stretch, `sameBody` false two on one moving body. A brace or a closure needs both its ends on one body; a cable may run between two, and must then be long enough for the farthest apart they can get, or it is refused as \"stretch\". `sweep: true` keeps the room for every way such a cable can hang, and not only for how it hangs at rest. " +
  "`pick` tries the \"nearest\" pair first (default), the \"farthest\", or in \"random\" order; `tries` (default 16) is how many pairs a place may try. `chance` (0 to 1, or a field) is how likely a link starts from a place at all; `must` adds conditions; `name` is what rejects call it. ";

/** Join pieces that already stand with cables, braces and closures. */
export const rigLink = standardNode<RigLinkParams, RigLinkInputs, RigLinkOutputs>({
  type: "rigLink",
  category: "rig",
  description:
    "Runs links between pairs of pieces of a rig: cables that sag, straight braces, and closures that record a loop. Each place a rule picks tries the places in reach until a link fits, and every link keeps clear of all solids, clearances, reserved volumes and other links, tested along the curve it hangs in at rest; the passes after it keep clear of the links in turn. It may touch the two pieces it is tied to, and not enter them. " +
    "A LINK is a two-ended polyline on the rig's own points, kept beside the pieces: `anchor` on each vertex is where it is tied, in that piece's space, and on the primitive are linkKind, linkType, linkId, restLength and radius. The sag is not stored, because the ends may move: linkCurve in pcg-ts/rig gives a host the same curve from two ends and restLength. `curves`, built only when read, holds this node's links as polylines at rest, ready for sweepProfile. " +
    "Filters on a rig drop its links unless their `topology` is \"keep\", and mergePoints always does. " +
    "`rejects`, built only when read, has a point per refused pair with its `rule`, `reason` and what it hit; `open` counts the places a link could start from that were left without one. " +
    "Each link depends on those before it, so cooked cell by cell in a streamed level it needs rigPorts before it, with `volumes` connected on from node to node: it then keeps inside its own cell. Without that, cook it whole.",
  inputs: RIG_PINS,
  outputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry" },
    { name: "volumes", kind: "geometry" },
    { name: "curves", kind: "geometry", onDemand: true },
    { name: "rejects", kind: "geometry", onDemand: true },
    { name: "open", kind: "value" },
  ],
  params: {
    kit: KIT,
    rules: {
      type: "json",
      default: [],
      description:
        LINK_FORMAT +
        'Rules run in turn, each seeing the links of the ones before. Example, cables slung between the undersides of trusses: [{ "from": { "tag": "under" }, "at": { "every": 1 }, "distance": [2, 8], "slack": [0.05, 0.2], "sameRun": false, "perPiece": 1 }]. At least one rule is required.',
    },
    must: {
      type: "json",
      default: [],
      description:
        'Conditions every link must meet along its whole length: { rule: "inside" or "outside", region: a number or a serialized field of P }, inside being above 0 and read every 0.25 m; { rule: "clearOfPath", radius } or { rule: "clearOfPath", width, height }, from the polylines on the `avoid` pin. A rule\'s own `must` adds to them. Closures, which draw nothing, are not held to these.',
    },
    claims: CLAIMS,
  },
  cellBox: {
    pin: "volumes",
    role: "carrier",
    chained:
      "hangs links one at a time, each clear of every piece and every link before it and counted against caps that span the whole rig, so a link in one cell depends on pieces and links any distance away and no halo width reproduces the answer an unstreamed cook gives; " + unchained("pieces and curves"),
  },
  execute: ({ inputs, params, seed, readOutputs, checkCancelled }) => {
    const node = "rigLink";
    const src = requireGeometry(inputs, "rig", node);
    const kit = resolveKitParam(params.kit, node);
    const rig = readRig(node, src, optionalGeometry(inputs, "bodies", node), kit, "");
    const rules = compiled(node, params, rig.table, (rules, must) => compileLinkRules(node, rules, must, rig.table, kitKey(kit)));
    const volumes = readVolumes(node, optionalGeometry(inputs, "volumes", node), params.claims, rig.bodies);
    holdToBlock(node, rig, volumes);
    const reads = (pin: string): boolean => readOutputs === undefined || readOutputs.has(pin);
    const rejects: LinkRejects | undefined = reads("rejects")
      ? { P: [], from: [], to: [], fromSocket: [], toSocket: [], distance: [], rule: [], reason: [], hit: [], dropped: 0 }
      : undefined;
    const first = rig.links.count;
    const open = runLinks({ node, seed, rig, rules, volumes, paths: readPaths(node, inputs, rules), rejects, checkCancelled });
    return {
      rig: [makeGeometryItem(writeLinks(node, src, rig, first))],
      bodies: through(inputs, "bodies", staticBodies),
      volumes: through(inputs, "volumes", noVolumes),
      curves: reads("curves") ? [makeGeometryItem(writeCurves(rig, first))] : [],
      rejects: rejects === undefined ? [] : [makeGeometryItem(writeLinkRejects(rejects, rig, volumes, rules.map((r) => r.name)))],
      open: [makeValueItem(open)],
    };
  },
});

/** Keep room free: boxes later passes must stay out of. */
export const rigReserve = standardNode<RigReserveParams, RigReserveInputs, RigReserveOutputs>({
  type: "rigReserve",
  category: "rig",
  description:
    "Reserves room that later rig passes keep clear of: a stage, a doorway, a screen, the space in front of each lamp. The rig goes through unchanged, and the boxes join those on `volumes`, which has to be connected on to the next pass for them to count. " +
    "Boxes come from two places. Each point on `in` reserves its own bounds, turned and scaled as the point is. Each of `rules` fixes a box to every piece it picks, in the piece's own space, and the box belongs to that piece's body. " +
    "A later pass may not put a solid or a link in a reserved box unless its `claims` names the box's tag; clearances may enter one. What stands there already is left as it is. ",
  inputs: [
    { name: "rig", kind: "geometry", optional: true },
    { name: "bodies", kind: "geometry", optional: true },
    { name: "volumes", kind: "geometry", optional: true },
    { name: "in", kind: "geometry", optional: true },
  ],
  outputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry" },
    { name: "volumes", kind: "geometry" },
  ],
  params: {
    tag: {
      type: "string",
      default: "reserved",
      description: "The tag of the boxes reserved here, which a later pass names in `claims` to build inside them. A rule's own `tag` replaces it.",
    },
    rules: {
      type: "json",
      default: [],
      description:
        'Boxes fixed to pieces, as a list of { from?, box, tag? }: `from` picks pieces by `piece`, `pieceTag` and `pass` (each a name or a list, all of which must hold; every piece when absent), and `box` is { center, size, out?, up? } in the piece\'s own space. Example, 2 m kept free in front of every lamp: [{ "from": { "pieceTag": "light" }, "box": { "center": [0, 0, 1], "size": [0.5, 0.5, 2] } }]. Needs `kit` and the `rig` pin.',
    },
    kit: { ...KIT, description: "The kit the pieces on `rig` are from, as the other rig nodes take it. Needed only when there are `rules`." },
  },
  cellBox: { pin: "volumes", role: "carrier" },
  execute: ({ inputs, params }) => {
    const node = "rigReserve";
    const src = optionalGeometry(inputs, "rig", node);
    const given = optionalGeometry(inputs, "volumes", node);
    const points = optionalGeometry(inputs, "in", node);
    const rules = withoutNegativeZero(params.rules) as unknown;
    if (!Array.isArray(rules)) throw new Error(`${node}: param "rules" must be a list, got ${JSON.stringify(rules)}`);
    const added = points === undefined ? [] : reservePoints(node, points, params.tag);
    if (rules.length > 0) {
      if (src === undefined) throw new Error(`${node}: \`rules\` fix boxes to pieces, but nothing is connected to the "rig" pin; connect the rig, or reserve points on "in"`);
      const kit = resolveKitParam(params.kit, node);
      added.push(...reserveByRule(node, rules, readRig(node, src, optionalGeometry(inputs, "bodies", node), kit, ""), kitKey(kit), params.tag));
    }
    return {
      rig: inputs.rig ?? [],
      bodies: through(inputs, "bodies", staticBodies),
      volumes: added.length === 0 ? through(inputs, "volumes", noVolumes) : [makeGeometryItem(writeVolumes(node, given, added))],
    };
  },
});

/** Begin one block of an endless rig: the pieces at its borders, and the block that keeps the rest inside. */
export const rigPorts = standardNode<RigPortsParams, RigPortsInputs, RigPortsOutputs>({
  type: "rigPorts",
  category: "rig",
  description:
    "Begins ONE BLOCK of an endless rig. It decides where structures cross the six faces of the block, stands a piece at each crossing for growth to start from, and holds every pass after it inside the block. Blocks solved alone, in any order, on any worker, then fit together: a structure that reaches a border goes on across it. " +
    "A PORT is a place on a face, decided from nothing but where the face is, `seed` and fields read at the border, so the blocks on its two sides agree on it without asking. Each side stands the same piece there, joined at the border by the same socket, facing the other's; its remaining sockets are open, for rigGrow. Ports stand far enough from the edges of a face that no piece on one face can meet a piece on the next: a face too small for that has none, and a rule with no place on any face is an error. The two pieces of a port may stand in each other by the `contact` of their socket and no deeper. " +
    "In a streamed level bind `boundsMin` and `boundsMax` to the cell's `min` and `max`, not to its halo's: an \"xz\" level has no height, so set the y of both yourself and leave \"y\" out of `faces`. Give every block the same `seed`: the cell context's `levelSeed`, not its `seed`. " +
    "CONNECT `volumes` on through every rig node after this one. It carries the block, and a pass that is given the ports' pieces without it is refused. With it, a level that declares a `halo` accepts rigGrow, rigAttach and rigLink. " +
    "Pieces placed by hand come in on `rig`. One that would reach out of the block, or into a piece at a port, is left out and counted by `dropped`. " +
    "WHAT IT CANNOT DO: a rule sees its own block only, so a limit counts per block and `minDistance` looks no farther than the border. `depth` and `along` start from 0 at each port, on both sides, so a pattern driven by them turns round at every border: drive it by world position instead, and give a noise in a rule a seed written out, as one taken from the node differs from block to block. What crosses stands still, so nothing that moves reaches from one block into the next. A cable crosses by a port of its own: a small piece with a socket to tie to, which each side ties its half to.",
  inputs: [
    { name: "rig", kind: "geometry", optional: true },
    { name: "avoid", kind: "geometry", optional: true },
  ],
  outputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry" },
    { name: "volumes", kind: "geometry" },
    { name: "ports", kind: "geometry", onDemand: true },
    { name: "dropped", kind: "value" },
  ],
  params: {
    kit: KIT,
    boundsMin: { type: "vec3", default: [0, 0, 0], description: "The block's lower corner in the world, in metres. Blocks that meet must agree on the whole face between them, its four edges and not only where it is." },
    boundsMax: { type: "vec3", default: [24, 24, 24], description: "The block's upper corner. It must be at least twice as far from `boundsMin` each way as the pieces at its ports reach in." },
    seed: { type: "u32", default: 0, description: "What the ports are drawn from, in place of the graph's seed. It has to be the same in every block, so bind it to the cell context's `levelSeed` or leave it, never to the cell's own `seed`." },
    rules: {
      type: "json",
      default: [],
      description:
        "What crosses, as a list of rules taken in turn on each face. `place` lists the pieces as rigGrow's rules do, `{ piece, socket, turns?, weight? }`, where `socket` is the point socket that stands on the border, looking out, and `turns` go about the way across, from up being the world's +Y, or +Z on the faces across y. " +
        "`faces` is \"x\", \"y\", \"z\" or a list, the axes it may cross along (default all). `at` says where on a face to try, as on any face socket: `{ random: n }` (default 1), `{ cells: metres }`, `{ every: metres }`, `{ count: n }` or a list; grids are laid from the corner of the block, so blocks a whole number of cells long share one grid, and pieces that are whole cells long stay on it. " +
        "`max` is the most ports the rule makes on a face, or [least, most] to draw between, `spacing` the least metres from one of its ports to any other on the face, `chance` how likely a place is used, `name` what the `ports` output calls it. `chance` and `weight` take a field too, read at the border: P, rot, seed, socketAt and socketSize. `must` lists conditions, as the node's own does. " +
        'Example, up to three trusses through every upright face: [{ "faces": ["x", "z"], "at": { "cells": 2 }, "max": [1, 3], "place": [{ "piece": "section", "socket": "a" }] }]. At least one rule is required.',
    },
    must: {
      type: "json",
      default: [],
      description:
        "Conditions the pieces on BOTH sides of a port must meet, for every rule: { rule: \"upright\", within, axis }, { rule: \"inside\" or \"outside\", region } and { rule: \"clearOfPath\", radius or width and height }, as rigGrow takes them. Conditions about other pieces are refused, because the block across the border could not check them.",
    },
    pass: pass("ports"),
  },
  cellBox: { pin: "volumes", role: "source" },
  execute: ({ inputs, params, readOutputs }) => {
    const node = "rigPorts";
    const src = optionalGeometry(inputs, "rig", node) ?? createPointCloud(0);
    const kit = resolveKitParam(params.kit, node);
    const rig = readRig(node, src, undefined, kit, params.pass);
    const { pieces: s, table: t } = rig;
    const block = { lo: params.boundsMin, hi: params.boundsMax };
    for (let a = 0; a < 3; a++) {
      const [lo, hi] = [block.lo[a], block.hi[a]];
      if (!(Math.abs(lo) <= FARTHEST && Math.abs(hi) <= FARTHEST && hi > lo)) {
        throw new Error(`${node}: the block goes from ${lo} to ${hi} along ${"xyz"[a]}; boundsMax must be above boundsMin on every axis, and both within ${FARTHEST} of 0`);
      }
    }
    const grown = rig.adopted.indexOf(0);
    if (grown >= 0) {
      throw new Error(`${node}: point ${grown} on pin "rig" ("${t.types[s.type[grown]].id}") was placed by another rig node; the ports come first, so that nothing stands in their way. Put rigPorts before every other rig node, and connect only pieces placed by hand to it`);
    }
    if (rig.links.count > 0) {
      throw new Error(`${node}: the geometry on pin "rig" has links; the ports come first, so that nothing hangs in their way. Put rigPorts before every other rig node, and connect only pieces placed by hand to it`);
    }
    const rules = compiled(node, params, t, (rules, must) => compilePortRules(node, rules, must, t, kitKey(kit)));
    const own = new Boxes(16);
    const { ports, intrusions } = placePorts({ node, seed: params.seed, table: t, rules, block, paths: readPaths(node, inputs, rules) }, own);
    const beyond = new Boxes(Math.max(1, intrusions.length));
    for (const { P, rot, half } of intrusions) {
      const i = beyond.push();
      beyond.centre.set(P, i * 3);
      beyond.half.set(half, i * 3);
      matrixFromQuat(beyond.axes, i * 9, rot[0], rot[1], rot[2], rot[3]);
      beyond.aligned[i] = 0;
      beyond.kind[i] = SOLID;
    }
    const scratch = new Boxes(Math.max(1, t.maxBoxes));
    const kept: number[] = [];
    for (let p = 0; p < s.count; p++) if (standsInBlock(t, block, s.type[p], s.P, p, s.rows, own, beyond, scratch)) kept.push(p);
    const dropped = s.count - kept.length;
    const stays = dropped === 0 ? src : gatherPoints(src, kept);
    const out = writePorts(node, stays, dropped === 0 ? rig : readRig(node, stays, undefined, kit, params.pass), ports, params.pass);
    return {
      rig: [makeGeometryItem(out)],
      bodies: [makeGeometryItem(staticBodies())],
      volumes: [makeGeometryItem(writeVolumes(node, undefined, portVolumes(block, intrusions, "port")))],
      ports: readOutputs === undefined || readOutputs.has("ports") ? [makeGeometryItem(writePortPoints(ports, t, rules.map((r) => r.name)))] : [],
      dropped: [makeValueItem(dropped)],
    };
  },
});

/** List the open sockets of a rig as points. */
export const rigSockets = standardNode<RigSocketsParams, RigSocketsInputs, RigSocketsOutputs>({
  type: "rigSockets",
  category: "rig",
  description:
    "Lists the OPEN SOCKETS of a rig as points, one for each place something could still be joined, so that ordinary nodes can say where the next pass builds: keep the ones a noise picks, every third, the nearest to a target, or write a number on each. Connect what is left to the `sockets` pin of rigAttach or rigGrow, which then begins from those places only. " +
    "Each point stands at the socket, its rot looking out along +Z with +Y up, and carries pieceId, pieceType, socket, socketTag, socketAt (metres along a rail or a face), socketSlot, socketSize, the piece's pass, group and groupIndex, and depth and along as a rule's fields read them there. `seed` differs from place to place and depends on nothing but where it is. " +
    "TO WEIGHT rather than choose, write an attribute on the points and read it in the rule: `chance` or an option's `weight` as { \"fn\": \"attribute\", \"name\": \"heat\" }. " +
    "pieceId, socket, socketAt and socketSlot are what names a place: keep them, and drop, reorder and merge the points as you like. Moving a point moves nothing. A place on a rail or a face that has no room left, by its spacing or capacity, is not listed; whether a piece would overlap something there is for the pass to find out.",
  inputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry", optional: true },
  ],
  outputs: [{ name: "sockets", kind: "geometry" }],
  params: {
    kit: KIT,
    from: {
      type: "json",
      default: {},
      description:
        'Which sockets, as a rule\'s `from` says it: { tag?, socket?, piece?, pieceTag?, pass? }, each a name or a list meaning any of them, all of which must hold. Default every open one. Example: { "tag": "chord", "pass": "mains" }.',
    },
    at: {
      type: "json",
      default: { count: 1 },
      description:
        "Where on rails and faces, as a rule's `at` says it: { every: metres }, { cells: metres }, { count: n }, { random: n } or a list. Default { count: 1 }, the middle. A point socket has one place for each piece it can hold, and does not read this.",
    },
  },
  execute: ({ inputs, params, seed }) => {
    const node = "rigSockets";
    const src = requireGeometry(inputs, "rig", node);
    const kit = resolveKitParam(params.kit, node);
    const rig = readRig(node, src, optionalGeometry(inputs, "bodies", node), kit, "");
    const read = new Reader(node, rig.table, kitKey(kit));
    const pick = read.selector(params.from, "from");
    return { sockets: [makeGeometryItem(writeSockets(rig, src, pick, read.places(withoutNegativeZero(params.at), "at", ...read.wide(pick.match)), seed))] };
  },
});

/** Take pieces out of a rig, with all that depends on them. */
export const rigPrune = standardNode<RigPruneParams, RigPruneInputs, RigPruneOutputs>({
  type: "rigPrune",
  category: "rig",
  description:
    "Removes pieces from a rig together with everything that depended on them: what grew from them, the cables, braces and closures tied to anything removed, the bodies no piece is left on, and the volumes that moved with those. Use this and not a point filter, which leaves pieces hanging from nothing and by default drops every link. " +
    "WHAT A CLOSURE HOLDS STAYS. A part that is cut off, but that a closure joins to a part that stays, is kept whole and hangs from there: the closure becomes an ordinary join, and parentId, parentSocket, ownSocket, socketAt, socketSlot, depth and along are written again for that part. Every other piece keeps its columns, pieceId, group and groupIndex included, so numbering has gaps where pieces went; only bodyIndex is numbered again, to match `bodies`. " +
    "The sockets the removed pieces were joined to are open again, so a later rigGrow or rigAttach can build there. " +
    "A box that rigReserve fixed to a piece that does not move does not go with it: put rigPrune before rigReserve. " +
    "In an endless rig, what a block prunes at a port the block across the border does not hear of: leave the pass that rigPorts writes alone, or both sides must choose alike.",
  inputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry", optional: true },
    { name: "volumes", kind: "geometry", optional: true },
  ],
  outputs: [
    { name: "rig", kind: "geometry" },
    { name: "bodies", kind: "geometry" },
    { name: "volumes", kind: "geometry" },
    { name: "removed", kind: "value" },
  ],
  params: {
    kit: KIT,
    from: {
      type: "json",
      default: {},
      description:
        'Which pieces to remove, as rigReserve picks them: { piece?, pieceTag?, pass? }, each a name or a list meaning any of them, all of which must hold. Default every piece `where` allows. Example: { "piece": "lamp" }.',
    },
    where: {
      type: "f32",
      default: 1,
      acceptsField: true,
      description:
        "Of the pieces `from` picks, those to remove: where this is above 0. A field is read on the rig's points, so it can use P, along, depth, group or any column written upstream. Default 1, all of them; with neither param set nothing says what to remove, which is an error.",
    },
  },
  cellBox: { pin: "volumes", role: "carrier" },
  execute: ({ inputs, params, seed }) => {
    const node = "rigPrune";
    const src = requireGeometry(inputs, "rig", node);
    const kit = resolveKitParam(params.kit, node);
    const given = optionalGeometry(inputs, "bodies", node);
    const volumes = optionalGeometry(inputs, "volumes", node);
    const rig = readRig(node, src, given, kit, "");
    const picks = pickPieces(new Reader(node, rig.table, kitKey(kit)), params.from, "from", rig);
    if (params.where === 1 && Object.keys(params.from).length === 0) {
      throw new Error(`${node}: neither \`from\` nor \`where\` is set, which would remove the whole rig; set \`from\` to pick pieces, such as { "piece": "lamp" }, or \`where\` to a field that is above 0 on those to remove`);
    }
    const where = resolveNumber(src, params.where, seed, node, "where", "piece");
    const doomed = Uint8Array.from({ length: src.pointCount }, (_, p) => (where[p] > 0 && picks(p) ? 1 : 0));
    const out = doomed.includes(1) ? prune(node, src, given, volumes, rig, doomed) : undefined;
    return {
      rig: out === undefined ? inputs.rig : [makeGeometryItem(out.rig)],
      bodies: out?.bodies === undefined ? through(inputs, "bodies", staticBodies) : [makeGeometryItem(out.bodies)],
      volumes: out?.volumes === undefined ? through(inputs, "volumes", noVolumes) : [makeGeometryItem(out.volumes)],
      removed: [makeValueItem(out?.removed ?? 0)],
    };
  },
});
