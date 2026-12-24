import { peekFieldSpec } from "./spec.js";
import {
  type ColumnData, type Field, elementCount, evaluateField, makeField, scalarLiterals,
} from "./types.js";

// Only the constructors register operations. Never parse field keys or
// compile authored JSON, which may also describe bindings and substitutions.
type Operation =
  | { kind: "binary"; op: string; left: Field; right: Field }
  | { kind: "component"; source: Field; index: number };
export const scalarOps = new WeakMap<Field, Operation>();

type Kernel = (inputs: ColumnData[], literals: number[], out: Float32Array) => void;
const plans = new WeakMap<Field, Field>();
// Folding can produce a new field per seed. Share code across equal shapes,
// without retaining the geometry, literals, or field instances here.
const kernels = new Map<string, Kernel>();
const MAX_KERNELS = 64;
const MAX_NODES = 64;
let compilationBlocked = false;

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
    kernel = new Function("inputs", "literals", "out", body) as Kernel;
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

function build(root: Field): Field | undefined {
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
    if (literal) {
      const name = `k${literals.length}`;
      setup.push(`const ${name} = literals[${literals.length}];`);
      literals.push(literal.data[0]);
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
      const source = input(op.source);
      if (!source) return undefined;
      expression = `${source}[i * ${width} + ${op.index}]`;
    } else {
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
  if (!result || !sources.size || operations < 3) return undefined;
  const kernel = compile([
    ...setup, "for (let i = 0; i < out.length; i++) {", ...loop, `out[i] = ${result};`, "}",
  ].join("\n"));
  if (!kernel) return undefined;
  return makeField(root.key, 1, ctx => {
    const columns = inputs.map(field => evaluateField(field, ctx).data);
    const out = new Float32Array(elementCount(ctx));
    kernel(columns, literals, out);
    return { data: out, tupleSize: 1 };
  });
}

/** Internal CPU node resolve only. Public field evaluation keeps its
 * per-context cache of intermediate columns, including for custom fields. */
export function fuseScalar(field: Field, count: number): Field {
  if (count < 1024 || compilationBlocked || scalarOps.get(field)?.kind !== "binary") return field;
  const cached = plans.get(field);
  if (cached) return cached;
  const plan = build(field) ?? field;
  plans.set(field, plan);
  return plan;
}
