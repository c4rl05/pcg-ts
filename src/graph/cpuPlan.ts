import { isField } from "../fields/index.js";
import type { Graph, NodeCache, NodeState, OutputDecl } from "./graph.js";
import { isImmutableParamArray, isSettled } from "./paramValue.js";

// Keep only the most recent output selection. Graph.version also changes
// on seed and parameter edits, which do not affect traversal or wiring.
interface CpuPlan {
  decls: readonly OutputDecl[];
  order: string[];
  steps?: Map<string, CpuStep>;
}
const plans = new WeakMap<Graph, CpuPlan>();

export function invalidatePlan(graph: Graph): void {
  plans.delete(graph);
}

export function invalidateParams(graph: Graph, id: string): void {
  // Drop snapshots immediately, including on a wrapper's quiet restore.
  plans.get(graph)?.steps?.delete(id);
}

export function cpuPlan(
  graph: Graph,
  decls: readonly OutputDecl[],
  traverse: (graph: Graph, decls: readonly OutputDecl[]) => string[],
): CpuPlan {
  const plan = plans.get(graph);
  if (plan && (plan.decls === decls ||
      (plan.decls.length === decls.length && decls.every((d, i) => d === plan.decls[i])))) {
    plan.steps ??= new Map();
    return plan;
  }
  // One-shot graphs pay only for retaining the order they already built.
  const fresh = { decls, order: traverse(graph, decls) };
  plans.set(graph, fresh);
  return fresh;
}

// Cache entries are replaced, never updated in place. Keep a token, not
// the entry itself: old cache entries can own large geometry buffers.
const tokens = new WeakMap<NodeCache, number>();
let nextToken = 0;
function token(cache: NodeCache | undefined): number | undefined {
  if (!cache || cache.volatile) return undefined;
  let value = tokens.get(cache);
  if (value === undefined) tokens.set(cache, value = ++nextToken);
  return value;
}

interface ArrayCheck {
  source: readonly unknown[];
  snapshot: readonly unknown[];
  numeric: boolean;
}

// Keep numeric arrays on a monomorphic loop even when a pointList also
// has string columns. Object.is distinguishes signed zero and accepts NaN.
function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

function unchanged({ source, snapshot, numeric }: ArrayCheck): boolean {
  if (numeric) return sameNumbers(source as number[], snapshot as number[]);
  if (source.length !== snapshot.length) return false;
  for (let i = 0; i < source.length; i++) if (!Object.is(source[i], snapshot[i])) return false;
  return true;
}

function immutable(value: object): boolean {
  return isField(value) || isSettled(value) || isImmutableParamArray(value);
}

function parameterChecks(params: NodeState["params"]): ArrayCheck[] | undefined {
  const checks: ArrayCheck[] = [];
  for (const value of Object.values(params)) {
    if (value === null || typeof value !== "object" || immutable(value)) continue;
    // Nested objects, items, typed arrays, sparse arrays, maps and sets
    // still need the full structural validation and hashing path.
    if (!Array.isArray(value)) return undefined;
    let numeric = true;
    for (const item of value) {
      if (typeof item === "number") continue;
      if (typeof item !== "string" && typeof item !== "boolean") return undefined;
      numeric = false;
    }
    checks.push({ source: value, snapshot: value.slice(), numeric });
  }
  return checks;
}

export class CpuStep {
  private readonly parents: NodeState[];
  private readonly upstream: number[] = [];
  private revision?: number;
  private seed?: number;
  private extra?: string;
  private checks?: ArrayCheck[];
  private signature?: string;

  constructor(graph: Graph, id: string) {
    this.parents = (graph._inTo.get(id) ?? []).map(edge => graph.require(edge.from));
  }

  parameters(node: NodeState, hash: (obj: object, path: string) => string): string {
    if (this.signature !== undefined && this.checks?.every(unchanged)) return this.signature;
    // Invalidate BEFORE hashing or running a node: either can fail, and
    // the previous cache must not be associated with new parameters.
    this.revision = undefined;
    this.signature = undefined;
    const signature = hash(node.params, "params");
    this.checks = parameterChecks(node.params);
    if (this.checks) this.signature = signature;
    return signature;
  }

  /** Check dependencies first so a miss need not walk large arrays twice. */
  canReuse(cache: NodeCache, seed: number): boolean {
    return this.matches(cache, seed, "") && this.checks?.every(unchanged) === true;
  }

  matches(cache: NodeCache, seed: number, extra: string): boolean {
    if (this.revision === undefined || this.seed !== seed || this.extra !== extra ||
        this.revision !== tokens.get(cache)) return false;
    for (let i = 0; i < this.parents.length; i++) {
      const parent = this.parents[i].cache;
      if (!parent || parent.volatile || tokens.get(parent) !== this.upstream[i]) return false;
    }
    return true;
  }

  remember(cache: NodeCache, seed: number, extra: string): void {
    this.revision = undefined;
    if (this.signature === undefined) return;
    for (let i = 0; i < this.parents.length; i++) {
      const parent = token(this.parents[i].cache);
      if (parent === undefined) return;
      this.upstream[i] = parent;
    }
    this.seed = seed;
    this.extra = extra;
    this.revision = token(cache);
  }
}

export function reuseCpuHit(graph: Graph, plan: CpuPlan, id: string): boolean {
  if (plans.get(graph) !== plan) return false;
  const step = plan.steps?.get(id);
  if (!step) return false;
  const node = graph.require(id);
  if (node.def.memoKey || !node.cache || node.cache.volatile || !step.canReuse(node.cache, graph.seed)) {
    return false;
  }
  node.dirty = false;
  return true;
}

export function cpuStep(graph: Graph, plan: CpuPlan, id: string): CpuStep | undefined {
  // A progress callback or an edit during an await can retire this plan.
  if (!plan.steps || plans.get(graph) !== plan) return undefined;
  let step = plan.steps.get(id);
  if (!step) plan.steps.set(id, step = new CpuStep(graph, id));
  return step;
}
