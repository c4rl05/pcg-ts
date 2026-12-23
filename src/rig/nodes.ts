/**
 * The rig nodes: `rigGrow` and `rigAttach`, which are the solver, `rigLink`,
 * which runs cables between what they placed, and `rigReserve`, which keeps
 * room free.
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
  RigReserveInputs,
  RigReserveOutputs,
  RigReserveParams as RigReserveJson,
} from "../nodes/params.generated.js";
import { withoutNegativeZero } from "../graph/paramValue.js";
import { standardNode } from "../nodes/registry.js";
import { optionalGeometry, requireGeometry } from "../nodes/util.js";
import { noVolumes, readRig, readVolumes, staticBodies, writeCurves, writeLinkRejects, writeLinks, writeRejects, writeRig, writeVolumes } from "./columns.js";
import { type Kit, type KitRef, kitKey, resolveKitParam } from "./kit.js";
import { type RigLinkMust, type RigLinkRule, compileLinkRules } from "./linkRules.js";
import { type LinkRejects, runLinks } from "./linker.js";
import { AvoidPaths } from "./paths.js";
import { type RigReserveRule, reserveByRule, reservePoints } from "./reserve.js";
import { type CompiledMust, PATH_RADIUS, PATH_SECTION, type RigLimit, type RigMust, type RigRule, compileLimits, compileRules } from "./rules.js";
import { type Rejects, Solver } from "./solver.js";

const RULE_FORMAT =
  "Each rule is an object. `from` says which open sockets it answers for: `tag` (the socket's), `socket` (its id), `piece`, `pieceTag` and `pass`, each a name or a list meaning any of them, all of which must hold; the FIRST rule that matches a socket has it. " +
  "`place` lists what it offers: `{ piece, socket, turns?, weight? }`, where `socket` is the offered piece's own point socket that meets the open one, `turns` are degrees about the join (default [0]; each turn is a candidate, quarter turns exact) and `weight` (default 1) is its share of the draw, split over its turns. " +
  "`else` is one option tried when nothing in `place` fits. " +
  "On a RAIL, a line, or a FACE, a rectangle, `at` says where to try: `{ every: metres }` from edge to edge, `{ cells: metres }` the middle of each cell of a grid, `{ count: n }` spread evenly (default 1, the middle), `{ random: n }`, or a list of metres from the rail's start, of [x, y] from the face's corner. On a face `every`, `cells` and `count` take one number for both ways or [along +X, along +Y]. " +
  "`chance` (0 to 1) is how likely a place is used at all; `priority` (higher first) orders a wave; `maxDepth` limits how many joins from the root its pieces may be; `pick` \"best\" takes the heaviest that fits instead of drawing; `shareClearance` lets its pieces' clearances overlap other clearances; `sweep: false` has pieces on a moving body tested where they rest only, not through all their joints allow; `name` is what rejects call it. " +
  "`weight` and `chance` also take a FIELD in its serialized form, read at the open socket: P, rot, seed, depth, along, socketAt (where on the rail or face, x and y; `component` picks one) and socketSize. ";

const MUST_FORMAT =
  "Conditions a piece must meet, as objects: { rule: \"upright\", within: degrees (default 5), axis: the piece's own up (default [0, 1, 0]) }; " +
  "{ rule: \"inside\" or \"outside\", region: a number or a serialized field of P }, inside being above 0, sampled at the 8 corners and the centre of the piece's box, so something thinner than a piece can slip between; " +
  "{ rule: \"clearOfPath\", radius } or { rule: \"clearOfPath\", width, height }, from the polylines on the `avoid` pin; both this and the regions hold through all of a moving piece's way; " +
  "{ rule: \"minDistance\", tag, distance } from every piece with the tag, origin to origin; " +
  "{ rule: \"maxRun\", tag, metres } of structure since the last piece with the tag, or the root; " +
  "{ rule: \"overhang\", metres } (default 0), the most its box may reach past the ends of the rail or the edges of the face it joins. ";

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
  "WHAT MOVES: a kit's socket may have a `joint` (hinge, slide or ball), and the piece that joins there begins a BODY, which everything grown on it is part of; `bodies` lists them, parents first, with their joints, and `bodyIndex` on a piece is its row there. The rig is placed at rest, joint value 0, and kept clear of itself through everything the joints allow: a piece refused for that has the reason \"sweep\", often because its joint has no `keepOut`, the metres round the pivot where it may meet what carries it. The host moves it afterwards, with RigMotion from pcg-ts/rig. " +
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
/** What `rigLink` takes. */
export type RigLinkParams = Omit<RigLinkJson, "kit" | "rules" | "must"> & {
  kit: string | KitRef | Kit;
  rules: readonly RigLinkRule[];
  must: readonly RigLinkMust[];
};
/** What `rigReserve` takes. */
export type RigReserveParams = Omit<RigReserveJson, "kit" | "rules"> & { kit: string | KitRef | Kit; rules: readonly RigReserveRule[] };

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

function solve(args: NodeExecuteArgs<SharedParams>, set: Settings): NodeOutputs & { waves: DataCollection } {
  const { inputs, params, seed, readOutputs, checkCancelled } = args;
  const { node } = set;
  const src = requireGeometry(inputs, "rig", node);
  const kit = resolveKitParam(params.kit, node);
  const given = optionalGeometry(inputs, "bodies", node);
  const rig = readRig(node, src, given, kit, params.pass);
  const rules = compileRules(node, withoutNegativeZero(params.rules), withoutNegativeZero(params.must), rig.table, kitKey(kit), set.grows);
  const volumes = readVolumes(node, optionalGeometry(inputs, "volumes", node), params.claims, rig.bodies);

  const paths = readPaths(node, inputs, rules);

  const explain = readOutputs === undefined || readOutputs.has("rejects");
  const rejects: Rejects | undefined = explain
    ? { P: [], rot: [], type: [], parent: [], socket: [], at: [], rule: [], reason: [], hit: [], wave: [], dropped: 0 }
    : undefined;
  const placed = rig.pieces.count;
  const known = rig.bodies.count;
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
    rig: [makeGeometryItem(out.rig)],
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
    "Joins ONE generation of pieces to the open sockets of a rig: lamps under a truss, panels over a wall, caps on loose ends. What it places opens nothing in this node; for pieces that go on growing, use rigGrow, whose rules these are. " +
    PIN_TEXT +
    "`group` numbers the rows it makes, on from the numbers already in the rig, a row being the pieces along one side of one straight stretch however many sections that is, and `groupIndex` counts along each, or line by line up a face. `open` counts the places a rule answered for that were left empty, those a neighbour covers included, and `converged` is 0 only when maxPieces stopped it. " +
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
        "`must` lists conditions, as the node's own `must` does; `retreat` belongs to rigGrow. Example, a lamp each metre under every truss that lies level: [{ \"from\": { \"tag\": \"chord\" }, \"at\": { \"every\": 1 }, \"place\": [{ \"piece\": \"lamp\", \"socket\": \"clamp\" }], \"must\": [{ \"rule\": \"upright\" }] }]. CLADDING is a face whose `at` is `{ cells: metres }` and panels that are whole cells across, each joined by a socket at the middle of one of its cells, with \"overhang\" in `must`: with a panel of one cell among them, every cell that is open is covered. At least one rule is required.",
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
    "Each link depends on those before it, so this node cannot be cooked cell by cell in a streamed level: cook it whole.",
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
  execute: ({ inputs, params, seed, readOutputs, checkCancelled }) => {
    const node = "rigLink";
    const src = requireGeometry(inputs, "rig", node);
    const kit = resolveKitParam(params.kit, node);
    const rig = readRig(node, src, optionalGeometry(inputs, "bodies", node), kit, "");
    const rules = compileLinkRules(node, withoutNegativeZero(params.rules), withoutNegativeZero(params.must), rig.table, kitKey(kit));
    const volumes = readVolumes(node, optionalGeometry(inputs, "volumes", node), params.claims, rig.bodies);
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
