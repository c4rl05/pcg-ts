import type { RaycastScope, raycastScope } from "../data/transferMapping.js";
import type { GpuFieldResolver } from "../fields/index.js";
import type { DataCollection } from "./data.js";
import type { Tripwire } from "./tripwire.js";

/** What a pin carries; `any` is a wildcard compatible with every other kind. */
export type PinKind = "geometry" | "value" | "instances" | "any";

/**
 * One input or output pin of a node definition.
 *
 * `N` is the pin's name as a type. It defaults to `string`, which is what a
 * def typed `NodeDef<P>`, a subgraph def and anything built from runtime
 * data carry; the standard nodes narrow it to their generated pin-name unions so
 * `Graph.connect` can refuse a misspelled pin at compile time.
 */
export interface PinDef<N extends string = string> {
  readonly name: N;
  readonly kind: PinKind;
  /**
   * Input pins only: accept multiple connections; their collections are
   * concatenated in connection order.
   */
  readonly multi?: boolean;
  /**
   * Input pins only: the node cooks with this pin unconnected — it falls
   * back to params, or an empty multi pin is a slot to fill later. Absent
   * means REQUIRED: leaving the pin unconnected throws at cook, and
   * `diagnoseGraph` reports it as `required-pin-unconnected` before any
   * cook runs. Required is the default because it is the common case and
   * because a missing flag must fail loudly rather than pass silently.
   *
   * A wrapper (`subgraphNode`, `forEachNode`, `repeatUntilNode`) decides it
   * for each exposed input from its body: required exactly when leaving
   * that pin alone open starves a required pin inside (followed through
   * nested wrappers and zero-iteration loops; see `analyzeStarvation`).
   * `forEachNode` marks its iterated pin optional: an unconnected iterated
   * pin plans zero iterations and cooks to empty outputs.
   */
  readonly optional?: boolean;
  /**
   * Output pins only: the node builds this output ONLY WHEN SOMETHING READS
   * IT, so an unread side output costs nothing. "Reads" is decided from the
   * graph's wiring, never from one cook's selection: the pin is read when a
   * connection leaves it (to any node, in this cook's selection or not) or
   * a graph output is declared on it — the same conservative test the
   * executor already applies to a resident run's terminal geometry. A
   * `pcg inspect --node <id> --pin <pin>` declares a temporary output, so an
   * inspected pin is always built.
   *
   * The executor hands the node the read subset as
   * {@link NodeExecuteArgs.readOutputs} and folds it into the node's memo
   * key, so wiring a consumer onto the pin later recooks the node instead
   * of serving the empty collection it emitted while unread. An unread
   * on-demand pin may hold `[]`; every OTHER output must be byte-identical
   * whichever on-demand pins are read — the flag skips work, it never
   * changes an answer. Wiring-based rather than selection-based on
   * purpose: a host that cooks each declared output in its own pass (the
   * editor does) would otherwise flip the key every pass and recook the
   * node twice per edit.
   */
  readonly onDemand?: boolean;
}

/** What execute returns: one collection per declared output pin. */
export type NodeOutputs = Record<string, DataCollection>;

/**
 * Arguments passed to a node's execute.
 *
 * There is deliberately no runtime context here — no cell coordinate, no
 * level, no world. A node's outputs must be a pure function of
 * `(params, seed, inputs)`, which is exactly what the executor memoizes
 * on; a node that could read which cell was asking would produce
 * different bytes for the same key, and a world-anchored source would
 * become unreproducible across query windows. Runtime facts reach a node
 * only as params, written by `LevelDef.bind` from the cell context —
 * including the cell-invariant anchors (`ctx.worldSeed`, `ctx.levelSeed`)
 * a world-anchored node needs.
 */
export interface NodeExecuteArgs<P> {
  readonly [raycastScope]?: RaycastScope;
  /**
   * One collection per input pin (empty when unconnected; multi pins
   * concatenate their connections in connection order). Inputs are
   * immutable: a node transforming geometry must clone it first (see
   * `cloneGeometry`) — upstream caches hold these same objects.
   */
  readonly inputs: Record<string, DataCollection>;
  /**
   * Node params. Params may hold `Field` values — resolve them with the
   * fields API (`resolveField`/`evaluateField`) when applying to geometry.
   */
  readonly params: P;
  /** Seed already derived for this node instance (graph seed + node id). */
  readonly seed: number;
  /** Cook-scoped abort signal, when the cook was given one. */
  readonly signal?: AbortSignal;
  /**
   * Soft time budget of the enclosing cook, when one was set. Composite
   * nodes (e.g. subgraphs) forward it to nested cooks so inner work
   * yields on the same policy.
   *
   * A node that reads this and yields on it must declare
   * {@link NodeDef.selfMetered}, or its reported `elapsedMs` silently
   * stops meaning "an uninterrupted block".
   */
  readonly budgetMs?: number;
  /**
   * GPU field resolver of the enclosing cook, when one was passed via
   * `CookOptions.gpu` (already wrapped so its counters land in this
   * cook's `CookStats.gpu`). Nodes that adopt GPU resolution try it for
   * spec'd Field params and fall back to the synchronous CPU evaluation
   * when it returns null; composite nodes (subgraphs) forward it to
   * nested cooks. Absent on CPU-only cooks — behavior and bytes are then
   * exactly the pre-GPU ones.
   */
  readonly gpu?: GpuFieldResolver;
  /**
   * The enclosing cook's tripwire, when one is armed (see
   * `CookOptions.tripwire`); `undefined` otherwise, which is every
   * production cook. A composite node cooking an inner graph FORWARDS it —
   * `cook(inner, { signal, budgetMs, gpu, tripwireSession: tripwire })`,
   * exactly as it forwards the other three — so the body's node outputs
   * are watched by the OUTERMOST cook and are named `thisNode/innerNode`
   * in a report. It goes in `tripwireSession` and not in `tripwire`: the
   * latter is the flag that ARMS a cook, and a nested cook is never its
   * own session. A node that does not cook an inner graph has nothing to
   * do with this.
   */
  readonly tripwire?: Tripwire;
  /**
   * The {@link PinDef.onDemand} output pins of this node that something
   * reads (see there for what "reads" means), present exactly when the def
   * declares at least one on-demand pin and the node is cooked by the
   * executor. ABSENT means BUILD EVERY OUTPUT: a direct `def.execute(...)`
   * call, or any caller that does not know about the flag, gets every pin
   * built, so skipping is never the default. A node tests membership once,
   * where it reads its params, and carries a boolean into its loops.
   */
  readonly readOutputs?: ReadonlySet<string>;
  /**
   * Throws `CookCancelledError` if the cook was aborted. Nodes doing long
   * loops should call it periodically so cancellation stays responsive.
   */
  checkCancelled(): void;
}

/**
 * Declares that a node type can be fused into a device-resident run: a
 * linear chain of such nodes whose intermediate geometry stays on the
 * GPU, with a single readback at the chain's terminal. Purely
 * declarative — core never contains device code; a resolver that
 * implements the optional run methods (see `GpuFieldResolver.planRun`)
 * receives the `kind` string and decides whether it can compile the
 * node's semantics. Unknown kinds simply fail planning and fall back to
 * the per-node path, so third-party nodes may declare kinds a future
 * resolver understands.
 *
 * A resident-capable node must be element-count-preserving on its
 * single geometry input → single geometry output, and its semantics for
 * a given `kind` must match the CPU `execute` exactly (the CPU path
 * remains the bit-exact reference).
 */
export interface ResidentDesc<P = Record<string, unknown>> {
  /**
   * Machine-readable semantic identity of the node's device-resident
   * form (e.g. `"setAttribute"`, `"transformPoints"`). The resolver's
   * planner maps this to an apply kernel.
   */
  readonly kind: string;
  /**
   * Optional param-dependent gate: return false for param combinations
   * whose execute takes a path the resident kind does not model (e.g.
   * setAttribute's string modes). Ineligible nodes cook on the normal
   * per-node path and never join a run. Must be cheap and pure.
   *
   * Returning a non-empty STRING means the same thing as `false` — the
   * node does not fuse — but additionally names the reason, which the
   * executor counts once per cook in `CookStats.gpu.fallbacks` under
   * exactly that key. Use it for the cases an author can act on — a
   * param setting they could change to get the device path — and plain
   * `false` for combinations that are simply not this kind's business.
   * No standard node declares one today.
   */
  eligible?(params: P): boolean | string;
  /**
   * Declares the node a run TERMINAL: it may be the LAST member of a
   * device-resident run and a chain never continues through it. Only
   * terminal nodes may declare output pins beyond the single geometry
   * one (the run executor produces the terminal's whole output map, so
   * a resolver must model every extra pin of the kinds it accepts);
   * every other node still needs exactly one geometry output to fuse.
   *
   * Terminal fusion is opt-in at the device seam as well: a terminal
   * node joins a run only when the cook's resolver lists its `kind` in
   * `GpuFieldResolver.residentTerminals`. Without that it is inert and
   * the node cooks exactly as it always has.
   */
  readonly terminal?: boolean;
}

/**
 * A node type: typed pins, default params, and a pure execute function.
 *
 * Purity contract: execute must treat its inputs as immutable and derive
 * all randomness from `seed`. Same (params, seed, inputs) must produce the
 * same outputs — the executor memoizes on exactly that.
 *
 * `I` and `O` are the input and output pin names as types, both defaulting
 * to `string`. They exist only for the compiler: `Graph.add` carries them
 * onto the {@link NodeHandle} it returns, and `Graph.connect`,
 * `Graph.disconnect` and `Graph.output` then accept exactly those names.
 * A def whose pins are decided at runtime — a subgraph, a def read from
 * data — keeps the defaults and accepts any string, checked at the call.
 */
export interface NodeDef<
  P = Record<string, unknown>,
  I extends string = string,
  O extends string = string,
> {
  /** Node type name (also the auto-id prefix for instances). */
  readonly type: string;
  readonly inputs: readonly PinDef<I>[];
  readonly outputs: readonly PinDef<O>[];
  /** Params a fresh instance starts with (shallow-merged with overrides). */
  readonly defaultParams: P;
  /** Produce one collection per output pin; may be async. */
  execute(args: NodeExecuteArgs<P>): NodeOutputs | Promise<NodeOutputs>;
  /**
   * Declares how the node participates in GPU field resolution, for memo
   * key provenance: when a cook carries a `gpu` resolver, the executor
   * appends the resolver's cache salt to this node's memo key so bytes
   * cooked with and without (or with a different) device never serve
   * each other. `"fields"` (adopting nodes like setAttribute) appends
   * only when a live param holds a Field carrying a serializable spec —
   * params without spec'd fields cook identically either way and keep
   * their cache across the toggle. `"always"` (composite nodes that
   * forward the resolver into an inner cook, i.e. subgraphs) appends
   * whenever a resolver is present — deliberately conservative
   * over-invalidation, since the wrapper cannot see which inner nodes
   * adopt. Omit for nodes that never touch GPU resolution: their memo
   * keys ignore the resolver entirely.
   */
  readonly gpu?: "fields" | "always";
  /**
   * Declares the node fusable into device-resident runs; see
   * {@link ResidentDesc}. Only consulted when a cook's resolver
   * implements the optional run methods; otherwise (and on CPU-only
   * cooks) it is inert and behavior is byte-identical to a build
   * without it. Structural requirements checked by the executor:
   * exactly one non-multi geometry input pin, and exactly one geometry
   * output pin — plus, for a `terminal` node only, any number of
   * non-geometry output pins.
   */
  readonly resident?: ResidentDesc<P>;
  /**
   * Declares that this node type METERS THE COOK'S TIME BUDGET ITSELF:
   * it reads `NodeExecuteArgs.budgetMs` and yields to the event loop
   * inside its own `execute` (directly, or by forwarding the budget into
   * a nested cook that does). Omit it — the default — for every node
   * that runs as one uninterrupted block between the executor's
   * between-nodes yields.
   *
   * WHY IT IS PUBLISHED RATHER THAN INFERRED. The executor's budget
   * check sits AFTER a node returns, so for an ordinary node
   * `NodeDoneInfo.elapsedMs` is an uninterrupted block and a consumer can
   * read it as one. For a node declaring this it is WALL TIME that spans
   * the node's own yields — under a small budget it can exceed the real
   * longest block by two orders of magnitude, because each yield costs
   * the platform's timer latency and the node takes many. A consumer
   * ranking budget settings on `elapsedMs` without knowing which is
   * which inverts its verdict: the budget that makes a graph most
   * launchable reports the worst number. Nothing observable at the seam
   * distinguishes the two — the executor cannot see inside an `execute`
   * — so the node type has to say, and this is where it says it. The
   * alternative is every consumer hardcoding a list of our type names,
   * which is a second model of our scheduler living in their code.
   *
   * The executor forwards the declaration to `NodeDoneInfo.selfMetered`
   * on every report for an instance of this type, and `standardNode`
   * copies it into the registry's `NodeTypeInfo` so a catalog reader
   * knows before cooking anything.
   *
   * Three shipped types declare it: `subgraph`, `forEach` and
   * `repeatUntil`. A device-resident run is the fourth case and is NOT a
   * node type — see `NodeDoneInfo.selfMetered` for how a fused run's
   * terminal reports.
   */
  readonly selfMetered?: boolean;
  /**
   * Declares this node type's part in keeping a streamed cell's work inside
   * its own box. `neighborReach`, which a `World` reads to refuse a level
   * no halo can make exact, traces the box from node to node by it. Omit
   * it, the default, for a node that neither passes such a box on nor
   * chains.
   *
   * `pin` names the pin the box travels on. A `"source"` writes the cell's
   * box on its output of that name. A `"carrier"` hands on, on its output
   * of that name, every box its input of that name was given. Declare
   * neither for a node that may drop the box, or what marks it as one, as a
   * filter or a merge may: the trace stops there.
   *
   * `chained` marks a type whose every answer depends on the answers before
   * it, whatever its params say, so that no halo width makes a cell of it
   * exact. It is the reason given for refusing the node, and it should end
   * with the fix. The one thing that makes such a node exact is the box
   * arriving on its `pin` input, and declaring `chained` promises that the
   * node then places nothing outside it.
   *
   * WHY IT IS DECLARED RATHER THAN LISTED. The runtime cannot see inside an
   * `execute`, and a list of type names there would miss a new chained node
   * in silence, which is a level accepted that comes out wrong at its
   * seams. It is not in the registry's `NodeTypeInfo`.
   *
   * Six shipped types declare it, all behind `pcg-ts/rig`. `rigPorts` is
   * the source; `rigGrow`, `rigAttach` and `rigLink` are chained carriers;
   * `rigReserve` and `rigPrune` only carry. Four rig nodes are left
   * unchained on purpose. `rigReserve`: each box it adds comes from one
   * point or one piece and from nothing beside it, so a cell reserves
   * exactly what the whole region would for the points it holds.
   * `rigPorts`: all it decides comes from its box, a hash of the border and
   * fields read at the border, so the two cells that share a border agree
   * on it without looking at each other. `rigSockets`, which declares
   * nothing here: each point comes from one piece and what is joined to it.
   * `rigPrune` reads the whole structure it is given, up to its roots, as
   * `pathScan` reads a whole path, and `neighborReach` is silent about
   * every whole-input node.
   */
  readonly cellBox?: {
    readonly pin: string;
    readonly role: "source" | "carrier";
    readonly chained?: string;
  };
  /**
   * Optional extra memo-key component, read before each cook of an
   * instance. Use it to fold state living outside params into the cache
   * key (e.g. a wrapped inner graph's edit version): an unchanged string
   * lets the cache be served, a changed one forces a recook.
   */
  memoKey?(): string;
}

/**
 * Identity helper that preserves the param type `P` of a node definition.
 * Its pin names stay `string` on purpose: a third-party def is connected
 * by names the compiler is not asked to check.
 */
export function defineNode<P>(def: NodeDef<P>): NodeDef<P> {
  return def;
}
