/**
 * A pass-through `GpuFieldResolver` that keeps the per-cook `GpuCookStats`.
 *
 * `World` cooks cells internally and hands back outputs only, so the
 * counters a page wants to show — dispatches, fused nodes, and above all
 * the FALLBACK REASONS — never reach it. The executor does thread one
 * stats object per cook through every resolver call, though, and the
 * object seen here is the one it publishes as `CookStats.gpu`: tapping it
 * is reading the real thing, not reconstructing it.
 *
 * `cacheSalt`, `residentTerminals` and `acceptDerivedSpecs` are forwarded
 * verbatim. The last is load-bearing: the executor reads it to decide memo
 * salting and run eligibility, so a wrapper that dropped it would let
 * device bytes be stored under a CPU key.
 */
import {
  createGpuCookStats,
  type Column,
  type EvalContext,
  type Field,
  type GpuCookStats,
  type GpuFieldResolver,
  type ResidentMemberDesc,
  type ResidentRunContext,
  type ResidentRunInput,
  type ResidentRunResult,
} from "pcg-ts";
import type { GpuFieldEvaluator } from "pcg-ts/gpu";

export class CookStatsTap implements GpuFieldResolver {
  readonly cacheSalt: string;
  readonly residentTerminals: readonly string[] | undefined;
  readonly acceptDerivedSpecs: boolean;
  private readonly base: GpuFieldEvaluator;
  private readonly seen = new Set<GpuCookStats>();

  constructor(base: GpuFieldEvaluator) {
    this.base = base;
    this.cacheSalt = base.cacheSalt;
    this.residentTerminals = base.residentTerminals;
    this.acceptDerivedSpecs = base.acceptDerivedSpecs;
  }

  resolveField(field: Field, ctx: EvalContext, stats?: GpuCookStats): Promise<Column> | null {
    if (stats !== undefined) this.seen.add(stats);
    return this.base.resolveField(field, ctx, stats);
  }

  planRun(members: readonly ResidentMemberDesc[], ctx: ResidentRunContext, stats?: GpuCookStats): object | null {
    if (stats !== undefined) this.seen.add(stats);
    return this.base.planRun(members, ctx, stats);
  }

  executeRun(plan: object, input: ResidentRunInput, stats?: GpuCookStats): Promise<ResidentRunResult> {
    if (stats !== undefined) this.seen.add(stats);
    return this.base.executeRun(plan, input, stats);
  }

  /** Fold the cooks seen since the last call into `into`; call between updates only. */
  drainInto(into: GpuCookStats): void {
    for (const s of this.seen) {
      into.dispatches += s.dispatches;
      into.pipelinesCompiled += s.pipelinesCompiled;
      into.pipelineCacheHits += s.pipelineCacheHits;
      into.residentRuns += s.residentRuns;
      into.fusedNodes += s.fusedNodes;
      into.readbacksSaved += s.readbacksSaved;
      for (const [reason, n] of Object.entries(s.fallbacks)) {
        into.fallbacks[reason] = (into.fallbacks[reason] ?? 0) + n;
      }
    }
    this.seen.clear();
  }
}

export { createGpuCookStats };
