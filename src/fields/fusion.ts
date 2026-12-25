import { position } from "./inputs.js";
import { peekFieldSpec } from "./spec.js";
import {
  type ColumnData, type EvalContext, type Field, elementCount, evaluateField, makeField, scalarLiterals,
} from "./types.js";

// Only the constructors register operations. Never parse field keys or
// compile authored JSON, which may also describe bindings and substitutions.
type Operation =
  | { kind: "binary"; op: string; left: Field; right: Field }
  | { kind: "component"; source: Field; index: number };
export const scalarOps = new WeakMap<Field, Operation>();

export interface Selection {
  keep: number[];
  rejected?: number[];
}
type Output = Float32Array | Selection | Uint8Array;
type Kernel = (inputs: ColumnData[], literals: Float32Array, count: number | Grid, out: Output) => number | void;
type Run = (ctx: EvalContext, out: Output) => void;
const plans = new WeakMap<Field, Field>();
const selectors = new WeakMap<Field, Run | null>();
// Folding can produce a new field per seed. Share code across equal shapes,
// without retaining the geometry, literals, or field instances here.
const kernels = new Map<string, Kernel>();
const MAX_KERNELS = 64;
const MAX_NODES = 64;
const NO_LITERALS = new Float32Array(0);
let compilationBlocked = false;

// Pack only after compilation succeeds. Each cached plan owns its values
// while kernels of the same shape share code across fields and seeds.
function packLiterals(values: number[]): Float32Array {
  return values.length ? Float32Array.from(values) : NO_LITERALS;
}

// Operands are compiler-generated local identifiers. Nothing from a field
// name, key, or literal value is ever interpolated into executable source.
function binary(op: string, a: string, b: string): string | undefined {
  switch (op) {
    case "add": return `${a} + ${b}`;
    case "sub": return `${a} - ${b}`;
    case "mul": return `${a} * ${b}`;
    case "div": return `${a} / ${b}`;
    case "min": return `Math.min(${a}, ${b})`;
    case "max": return `Math.max(${a}, ${b})`;
    case "mod": return `${a} - f(${b} * Math.floor(f(${a} / ${b})))`;
    case "rem": return `${a} - f(${b} * Math.trunc(f(${a} / ${b})))`;
    case "lt": return `${a} < ${b} ? 1 : 0`;
    case "le": return `${a} <= ${b} ? 1 : 0`;
    case "gt": return `${a} > ${b} ? 1 : 0`;
    case "ge": return `${a} >= ${b} ? 1 : 0`;
    case "eq": return `${a} === ${b} ? 1 : 0`;
    case "ne": return `${a} !== ${b} ? 1 : 0`;
  }
}

function compile(body: string): Kernel | undefined {
  const cached = kernels.get(body);
  if (cached) return cached;
  let kernel: Kernel;
  try {
    kernel = new Function("inputs", "literals", "count", "out", body) as Kernel;
  } catch (error) {
    // CSP, Trusted Types or a runtime with dynamic compilation disabled.
    // Do not retry (and emit another violation) on subsequent cooks.
    if (!(error instanceof EvalError || error instanceof TypeError)) throw error;
    compilationBlocked = true;
    return undefined;
  }
  if (kernels.size >= MAX_KERNELS) kernels.delete(kernels.keys().next().value!);
  kernels.set(body, kernel);
  return kernel;
}

function emitPlan(root: Field, grid: boolean) {
  const sources = new Map<string, string>();
  const inputs: Field[] = [];
  const literals: number[] = [];
  const locals = new Map<string, string>();
  const setup = ['"use strict";', "const f = Math.fround;"];
  const loop: string[] = [];
  let visited = 0, operations = 0;

  function input(field: Field): string | undefined {
    const fn = peekFieldSpec(field)?.fn;
    if (fn !== "position" && fn !== "attribute" && fn !== "index") return undefined;
    if (!sources.has(field.key)) {
      const name = `c${inputs.length}`;
      setup.push(`const ${name} = inputs[${inputs.length}];`);
      sources.set(field.key, name);
      inputs.push(field);
    }
    return sources.get(field.key);
  }

  function emit(field: Field): string | undefined {
    const hit = locals.get(field.key);
    if (hit) return hit;
    if (++visited > MAX_NODES || field.tupleSize !== 1) return undefined;
    const literal = scalarLiterals.get(field);
    const op = scalarOps.get(field);
    let expression: string | undefined;
    if (literal !== undefined) {
      const name = `k${literals.length}`;
      setup.push(`const ${name} = literals[${literals.length}];`);
      literals.push(literal);
      locals.set(field.key, name);
      return name;
    } else if (op?.kind === "binary") {
      const a = emit(op.left);
      if (!a) return undefined;
      const b = emit(op.right);
      if (!b) return undefined;
      expression = binary(op.op, a, b);
    } else if (op?.kind === "component") {
      const width = op.source.tupleSize;
      if (width === undefined || !Number.isSafeInteger(width) ||
          !Number.isSafeInteger(op.index) || op.index < 0 || op.index >= width) return undefined;
      if (grid) {
        if (op.source !== position()) return undefined;
        operations++;
        return ["px", "py", "pz"][op.index];
      }
      const source = input(op.source);
      if (!source) return undefined;
      expression = `${source}[i * ${width} + ${op.index}]`;
    } else {
      if (grid) return undefined;
      const source = input(field);
      if (!source) return undefined;
      // Raw integer attributes and indices have not passed through an f32 store.
      expression = `${source}[i]`;
    }
    if (!expression) return undefined;
    if (op) operations++;
    const name = `v${locals.size}`;
    loop.push(`const ${name} = ${op ? `f(${expression})` : expression};`);
    locals.set(field.key, name);
    return name;
  }

  const result = emit(root);
  // Require at least two eliminated intermediate columns. The existing
  // scalar kernels already handle a single operation without temporaries.
  if (!result || (!grid && !sources.size) || operations < 3) return undefined;
  return { setup, loop, result, literals, inputs };
}

function build(root: Field, select: boolean): Run | undefined {
  const plan = emitPlan(root, false);
  if (!plan) return undefined;
  const { setup, loop, result, literals, inputs } = plan;
  // The last operation has already rounded to f32. Apply the filter's
  // nonzero rule here so underflow, signed zero and NaN still drop.
  if (select) {
    setup.push("const keep = out.keep, rejected = out.rejected;");
    loop.push(`if (${result} > 0 || ${result} < 0) keep.push(i);`,
      "else if (rejected) rejected.push(i);");
  } else {
    loop.push(`out[i] = ${result};`);
  }
  const kernel = compile([...setup, "for (let i = 0; i < count; i++) {", ...loop, "}"].join("\n"));
  if (!kernel) return undefined;
  const packed = packLiterals(literals);
  return (ctx, out) => {
    const columns = inputs.map(field => evaluateField(field, ctx).data);
    kernel(columns, packed, elementCount(ctx), out);
  };
}

function eligible(field: Field, count: number): boolean {
  return count >= 1024 && !compilationBlocked && scalarOps.get(field)?.kind === "binary";
}

interface Grid {
  countX: number;
  countY: number;
  countZ: number;
  origin: readonly number[];
  spacing: readonly number[];
}
type GridSelector = (grid: Grid, flags: Uint8Array) => number;
const gridSelectors = new WeakMap<Field, GridSelector | null>();

/** Position-only predicates can read the coordinates directly. Round at
 * exactly the store that would have populated the grid's P column. */
export function gridSelector(field: Field, count: number): GridSelector | undefined {
  if (!eligible(field, count)) return undefined;
  const cached = gridSelectors.get(field);
  if (cached !== undefined) return cached ?? undefined;
  const plan = emitPlan(field, true);
  if (!plan) {
    gridSelectors.set(field, null);
    return undefined;
  }
  const { setup, loop, result, literals } = plan;
  const kernel = compile([
    ...setup,
    "const { countX, countY, countZ, origin, spacing } = count;",
    "const [ox, oy, oz] = origin, [sx, sy, sz] = spacing;",
    "let i = 0, kept = 0;",
    "for (let z = 0; z < countZ; z++) {",
    "  const pz = f(oz + z * sz);",
    "  for (let y = 0; y < countY; y++) {",
    "    const py = f(oy + y * sy);",
    "    for (let x = 0; x < countX; x++) {",
    "      const px = f(ox + x * sx);",
    ...loop,
    `      if (${result} > 0 || ${result} < 0) { out[i] = 1; kept++; }`,
    "      i++;",
    "    }",
    "  }",
    "}",
    "return kept;",
  ].join("\n"));
  if (!kernel) return undefined;
  const packed = packLiterals(literals);
  const select: GridSelector = (grid, flags) => kernel([], packed, grid, flags) as number;
  gridSelectors.set(field, select);
  return select;
}

/** Returns false without writing anything when ordinary evaluation is needed. */
export function selectFused(field: Field, ctx: EvalContext, selection: Selection): boolean {
  if (!eligible(field, elementCount(ctx))) return false;
  let run = selectors.get(field);
  if (run === undefined) {
    run = build(field, true) ?? null;
    selectors.set(field, run);
  }
  if (!run) return false;
  run(ctx, selection);
  return true;
}

/** Internal CPU node resolve only. Public field evaluation keeps its
 * per-context cache of intermediate columns, including for custom fields. */
export function fuseScalar(field: Field, count: number): Field {
  if (!eligible(field, count)) return field;
  const cached = plans.get(field);
  if (cached) return cached;
  const run = build(field, false);
  const plan = run ? makeField(field.key, 1, ctx => {
    const data = new Float32Array(elementCount(ctx));
    run(ctx, data);
    return { data, tupleSize: 1 };
  }) : field;
  plans.set(field, plan);
  return plan;
}
