/**
 * Param schemas — the machine-readable description of one node param —
 * and the two pure validators that act on one: is the schema itself
 * well-formed, and is a value legal under it.
 *
 * These live in the graph layer because params are a graph-layer concept:
 * `Graph` stores them, the executor hashes them into memo keys, and
 * subgraph nodes expose them. The node REGISTRY that authors schemas and
 * serves them to agents lives one layer up (`src/nodes`), and imports
 * these types from here — which is what lets a subgraph node carry a
 * resolved schema without the graph layer importing the registry (a
 * layering cycle).
 *
 * Both validators return the message TAIL of the first violation instead
 * of throwing, so each caller prefixes it with whatever names the
 * offender in its own vocabulary (`standardNode "x": param "y" ...`,
 * `node "n" param "p": ...`, `exposed param "count": ...`) and raises its
 * own error type.
 */
import { canonicalOneOf } from "../diagnostics/canonical.js";
import type { JsonValue } from "../diagnostics/index.js";
import { isField } from "../fields/index.js";
import type { DataItem } from "./data.js";

/**
 * Value kinds a node param can declare in its schema. `items` is a list
 * of runtime-injected {@link DataItem}s (bound via `graph.setParam`, e.g.
 * by the World per cell): its default is always `[]` and serialized
 * graphs carry an empty list — live items are never part of the JSON.
 * `stringList` is an ordered list of strings that is authoring data
 * (e.g. the value list of a string `setAttribute`): unlike `items`, its
 * contents serialize with the graph. `numberList` is its numeric sibling,
 * for a list of numbers that is authoring data too — the weights beside
 * those values. It exists because the alternative was spelling numbers as
 * digit strings (`["4","2","1","2"]`), which asks every reader of the
 * machine-readable schema to learn a convention the type could simply
 * state.
 *
 * `json` is authoring data with a shape of its own: an object or a list the
 * NODE defines, validates and documents (`rigGrow.rules`). This layer checks
 * only that it is JSON. It is the last resort, for data no other type can
 * state: nothing generic can draw a widget for it, bound it or read a name
 * inside it, and it never holds a live `Field` (a field written inside one
 * is its serialized spec, which the node parses).
 */
export type ParamType =
  | "f32"
  | "i32"
  | "u32"
  | "bool"
  | "string"
  | "vec3"
  | "vec4"
  | "enum"
  | "items"
  | "stringList"
  | "numberList"
  | "json";

/** Plain (non-field) values a param can hold. */
export type ParamValue =
  | number
  | boolean
  | string
  | readonly number[]
  | readonly string[]
  | readonly DataItem[]
  | JsonValue;

/**
 * Machine-readable schema of one node param. Descriptions are agent-facing
 * documentation: they state what the param does, its units, and its valid
 * range, so a graph can be authored from `listNodeTypes()` alone.
 */
export interface ParamSchema {
  readonly type: ParamType;
  /** Value a fresh node instance starts with. Must match `type`. */
  readonly default: ParamValue;
  /** What the param does: semantics, units, valid ranges, interactions. */
  readonly description: string;
  /** Valid values, for `enum` params only. */
  readonly enum?: readonly string[];
  /**
   * Whether the param also accepts a `Field`, resolved per element on the
   * geometry it applies to. Serialized graphs carry field values as
   * declarative specs (see fieldJson.ts).
   */
  readonly acceptsField?: boolean;
  /** Inclusive lower bound (componentwise for vec types). */
  readonly min?: number;
  /** Inclusive upper bound (componentwise for vec types). */
  readonly max?: number;
  /**
   * Whether ±Infinity is a MEANINGFUL plain value for this param, not a
   * broken one — an axis of a box that should not be bounded is the case
   * this exists for (`filterByBounds.boundsMin`, whose own description
   * says to write `-Infinity` there). `f32`, `vec3` and `vec4` only. NaN
   * is never admitted, and a declared `min`/`max` still binds, so a
   * bounded param admits only the infinity its bounds leave room for.
   *
   * A LIVE-graph permission only. JSON has no infinity literal —
   * `JSON.stringify(Infinity)` is `null` — so {@link paramValueError},
   * which is the serialization rule, ignores this flag and keeps refusing
   * the value: a graph that saved one would fail to load. Which is why
   * the gap and the feature are the same gap, and why the two checks are
   * two functions.
   */
  readonly acceptsInfinite?: boolean;
  /**
   * Enum words this param USED to take, each with the word that replaced it
   * and why (`enum` params only). A retired word is still REFUSED — a
   * rename never silently re-reads an old graph under a new meaning — but
   * the refusal names the replacement and the reason, so the fix is in the
   * message rather than in a changelog.
   */
  readonly renamed?: Readonly<Record<string, { readonly to: string; readonly why: string }>>;
}

/** The replacement of a retired enum word, or undefined when `value` is not one. */
export function renamedEnumWord(schema: ParamSchema, value: unknown): { readonly to: string; readonly why: string } | undefined {
  if (schema.renamed === undefined || typeof value !== "string" || !Object.hasOwn(schema.renamed, value)) return undefined;
  return schema.renamed[value];
}

/** One node param a graph-scoped param writes into. */
export interface GraphParamTarget {
  readonly node: string;
  readonly param: string;
}

/**
 * One graph-scoped param: a value declared once on the graph, read by name
 * from any node's field expression and — when it declares `targets` —
 * written into named node params outright.
 *
 * WITHOUT TARGETS it is an inline `param` spec node hoisted out of one
 * expression so several can share it, and it carries that node's keys minus
 * `fn`. It reaches only what an expression can reach, which is a number:
 * every field-capable param in the registry is `f32`, `vec3` or `vec4`.
 *
 * WITH TARGETS it reaches the other half of the format — `i32`, `bool`,
 * `string`, `enum`, `stringList`, and non-field vectors — because the value
 * is WRITTEN into the param rather than substituted into an expression. The
 * schema is then DERIVED from the targets' registered schemas and carried
 * in {@link GraphParam.schema}, exactly as a subgraph's exposed param
 * derives its own, and by the same resolver: a declaration can never claim
 * a type or a capability the params it drives do not have.
 *
 * It holds a LITERAL and never an expression, either way: a value that can
 * compute is a node, and a param referring to another param would need a
 * topological order and cycle detection for no caller that has asked.
 */
export interface GraphParam {
  /** Read by `{"fn":"param","name":…}`. Dot-free, and never `$`-prefixed. */
  readonly name: string;
  /**
   * The value. A finite number or a numeric tuple when targetless; anything
   * the targets' merged schema admits when not.
   */
  readonly value: ParamValue;
  /**
   * Node params this writes into, in write order. Absent or empty means the
   * expressions that read the name are its only readers.
   */
  readonly targets?: readonly GraphParamTarget[];
  /**
   * The schema merged from {@link GraphParam.targets}, resolved ABOVE this
   * layer because param schemas live in the node registry and the graph
   * layer may not import it — the same split `ExposedParam` makes. Absent
   * for a targetless param, whose type comes from the value's own shape.
   */
  readonly schema?: ParamSchema;
  readonly min?: number;
  readonly max?: number;
  /** What turning it does, in the graph rather than in a panel beside it. */
  readonly description?: string;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Why `param` is not a legal graph-scoped param, or undefined.
 *
 * The name rules are the two the addressing depends on. A `.` would make
 * `"$name"` ambiguous against the node forms a knob key splits from the
 * right (`<node>.<param>` and `<node>.<param>.<fieldParam>`), and a leading
 * `$` would let `$$x` exist — the sigil appears exactly once or the address
 * stops being readable.
 */
export function graphParamError(param: GraphParam, who: string): string | undefined {
  const { name, value } = param;
  if (typeof name !== "string" || name === "") {
    return `${who}: a graph param needs a non-empty string name, got ${JSON.stringify(name)}`;
  }
  if (name.includes(".")) {
    return `${who}: graph param name ${JSON.stringify(name)} contains a "."; a knob addresses a graph param as "$<name>" and a node param as "<node>.<param>", so a dot in the name would make the address ambiguous`;
  }
  if (name.startsWith("$")) {
    return `${who}: graph param name ${JSON.stringify(name)} starts with "$"; that sigil is the address's own ("$${name.slice(1)}"), so the name carries it exactly once and never itself`;
  }
  // A TARGETED param is judged by the schema its targets merged into,
  // because that schema is the whole point: it is how a declaration reaches
  // an `i32` or an `enum`, and the numeric rules below would refuse both.
  // `liveParamValueError` rather than `paramValueError` for the reason
  // `setParam` uses it — this is a live graph, not a serialization.
  if (param.schema !== undefined) {
    const bad = liveParamValueError(param.schema, value);
    return bad === undefined ? undefined : `${who}: graph param "${name}" ${bad}`;
  }
  // Targets declared but not yet resolved: the value is judged when the
  // schema is, and judging it here on the NUMERIC rules would refuse the
  // very values targets exist to carry — a `"xy"` bound for an enum, a
  // `true` for a bool. The reader calls this before the nodes exist and
  // again after resolution, which is the pass that has the schema.
  if (param.targets !== undefined && param.targets.length > 0) return undefined;
  if (!isFiniteNumber(value)) {
    if (!Array.isArray(value) || value.length === 0 || !value.every(isFiniteNumber)) {
      return `${who}: graph param "${name}" must hold a finite number or a non-empty array of finite numbers, got ${JSON.stringify(value)}. A param that drives a non-numeric node param declares "targets" and takes its type from them`;
    }
    // A width the param vocabulary cannot name has no schema, and a
    // declaration nothing can describe is one nothing can address: it would
    // bind into the expressions silently and then be missing from every
    // knob listing. The grammar takes any run of numbers INSIDE a spec, so
    // this is stricter than an inline value — deliberately, because a
    // declaration is a promise that the value is turnable.
    if (value.length !== 3 && value.length !== 4) {
      return `${who}: graph param "${name}" holds ${value.length} number${value.length === 1 ? "" : "s"}, which the param vocabulary cannot name — declare a single number, a vec3 or a vec4, since a declared param has to be describable to be addressable`;
    }
  }
  const { min, max } = param;
  if (min !== undefined && max !== undefined && min > max) {
    return `${who}: graph param "${name}" declares min ${min} above max ${max}, a range no value satisfies`;
  }
  // The GRAPH enforces its own declared range, because nothing else can.
  // An inline `param` declares its bounds INSIDE the spec, so the grammar
  // refuses there on every rebuild; a hoisted one has no spec of its own,
  // and a knob free to write past its declared max would make the range a
  // decoration rather than a rule. Componentwise for a tuple, the way a
  // vec param's bounds already read.
  const components = typeof value === "number" ? [value] : (value as readonly number[]);
  for (const component of components) {
    if ((min !== undefined && component < min) || (max !== undefined && component > max)) {
      return `${who}: graph param "${name}" is ${JSON.stringify(value)}, outside its declared range ${min ?? "-∞"}..${max ?? "∞"}`;
    }
  }
  return undefined;
}

/**
 * The declared values as the binding record `fieldFromJson` takes, so a
 * `{"fn":"param","name":…}` reference resolves to the graph's value when
 * the field is BUILT — the only moment a value can reach `Field.key`, and
 * therefore the only moment it can reach a memo key.
 */
export function graphParamBindings(
  params: readonly GraphParam[],
): Readonly<Record<string, number | readonly number[]>> {
  // Null-prototype: a param name is any dot-free non-empty string, which
  // includes `__proto__`, and on a plain object that key is a setter.
  const out = Object.create(null) as Record<string, number | readonly number[]>;
  for (const param of params) {
    const v = param.value;
    // Only what a field expression can hold. A targeted param may carry a
    // string, a bool or an enum — those reach their node params by being
    // WRITTEN, and an expression naming one stays unbound, which
    // `fieldFromJson` reports against the name the author actually typed.
    if (typeof v === "number" || (Array.isArray(v) && v.every((x) => typeof x === "number"))) {
      out[param.name] = v as number | readonly number[];
    }
  }
  return out;
}

function checkNumberVector(v: unknown, size: number): v is readonly number[] {
  return Array.isArray(v) && v.length === size && v.every(isFiniteNumber);
}

/**
 * @internal First way `schema` is not a well-formed param schema, as a
 * message tail ("must have a non-empty description"), or `undefined` when
 * it is well-formed. Checks the default against the declared type, the
 * enum list, and the bounds.
 */
export function paramSchemaError(schema: ParamSchema): string | undefined {
  if (typeof schema.description !== "string" || schema.description.trim() === "") {
    return "must have a non-empty description";
  }
  const d = schema.default;
  if (schema.enum !== undefined && schema.type !== "enum") {
    return `declares an enum list but has type "${schema.type}" (use type "enum")`;
  }
  if (schema.renamed !== undefined) {
    if (schema.type !== "enum") return `declares renamed enum words but has type "${schema.type}"`;
    for (const [old, r] of Object.entries(schema.renamed)) {
      if ((schema.enum ?? []).includes(old)) return `declares "${old}" both valid and renamed`;
      if (!(schema.enum ?? []).includes(r.to)) return `renames "${old}" to "${r.to}", which is not in its enum list`;
      if (typeof r.why !== "string" || r.why.trim() === "") return `renames "${old}" with no reason`;
    }
  }
  switch (schema.type) {
    case "f32":
      if (!isFiniteNumber(d)) return "default must be a finite number";
      break;
    case "i32":
      if (!isFiniteNumber(d) || !Number.isInteger(d)) return "default must be an integer";
      break;
    case "u32":
      if (!isFiniteNumber(d) || !Number.isInteger(d) || d < 0) {
        return "default must be a non-negative integer";
      }
      break;
    case "bool":
      if (typeof d !== "boolean") return "default must be a boolean";
      break;
    case "string":
      if (typeof d !== "string") return "default must be a string";
      break;
    case "enum": {
      const values = schema.enum;
      if (!Array.isArray(values) || values.length === 0 || !values.every((v) => typeof v === "string")) {
        return "must declare a non-empty `enum` list of strings";
      }
      if (typeof d !== "string" || !(values as string[]).includes(d)) {
        return `default must be one of: ${(values as string[]).join(", ")}`;
      }
      if (schema.acceptsField === true) {
        return "cannot accept fields — an enum names a branch the node takes once per cook, not a per-element value";
      }
      break;
    }
    case "vec3":
      if (!checkNumberVector(d, 3)) return "default must be an array of 3 finite numbers";
      break;
    case "vec4":
      if (!checkNumberVector(d, 4)) return "default must be an array of 4 finite numbers";
      break;
    case "items":
      if (!Array.isArray(d) || d.length !== 0) {
        return "default must be an empty array ([]) — DataItems are injected at runtime and are never part of a schema default";
      }
      if (schema.acceptsField === true) {
        return "cannot accept fields — item lists carry runtime DataItems, not per-element values";
      }
      if (schema.min !== undefined || schema.max !== undefined) {
        return "cannot declare min/max — item lists have no numeric bounds";
      }
      break;
    case "numberList":
      if (!Array.isArray(d) || !d.every((v) => typeof v === "number" && Number.isFinite(v))) {
        return "default must be an array of finite numbers ([] for an empty list)";
      }
      // A numberList MAY declare acceptsField — the one list type that may.
      // Its field form resolves per element to a TUPLE, one component per
      // list entry, which is how a per-cell list of sizes is spelled
      // (`splitBox.sizes`: `vec(a, b, c)`). The width is the NODE's to
      // check, because only the node knows how long its list must be.
      break;
    case "stringList":
      if (!Array.isArray(d) || !d.every((v) => typeof v === "string")) {
        return "default must be an array of strings ([] for an empty list)";
      }
      if (schema.acceptsField === true) {
        return "cannot accept fields — string lists are authoring data, not per-element values";
      }
      if (schema.min !== undefined || schema.max !== undefined) {
        return "cannot declare min/max — string lists have no numeric bounds";
      }
      break;
    case "json": {
      const bad = jsonError(d, "");
      if (bad !== undefined) return `default must be plain JSON: ${bad}`;
      if (schema.acceptsField === true) {
        return "cannot accept fields: a json param is authoring data the node reads whole, and a field inside it is written as its serialized spec";
      }
      if (schema.min !== undefined || schema.max !== undefined) {
        return "cannot declare min/max: a json param has no numeric bounds";
      }
      break;
    }
    default:
      return `has unknown type "${(schema as { type: string }).type}"`;
  }
  if (
    schema.acceptsInfinite === true &&
    schema.type !== "f32" &&
    schema.type !== "vec3" &&
    schema.type !== "vec4"
  ) {
    return `declares acceptsInfinite but has type "${schema.type}"; only f32, vec3 and vec4 have an infinity that means anything (an integer type has none, and no other type is a number)`;
  }
  for (const bound of ["min", "max"] as const) {
    const b = schema[bound];
    if (b === undefined) continue;
    if (!isFiniteNumber(b)) return `${bound} must be a finite number`;
    const components = typeof d === "number" ? [d] : Array.isArray(d) ? d.filter(isFiniteNumber) : undefined;
    if (components) {
      for (const c of components) {
        if (bound === "min" && c < b) return `default ${c} is below min ${b}`;
        if (bound === "max" && c > b) return `default ${c} is above max ${b}`;
      }
    }
  }
  return undefined;
}

/**
 * @internal THE SCHEMA'S OWN COPY of an enum value, for a string that
 * came from somewhere else — `JSON.parse`, a concatenation, a host's
 * computation. {@link canonicalOneOf} states why the identity matters at
 * all; the note in `src/noise/worley.ts` states what went wrong without
 * it.
 *
 * Anything that is not a recognised enum string — a misspelling, a
 * non-string, a param of another type — is handed back UNTOUCHED, so the
 * caller's own refusal and its did-you-mean suggestion still fire exactly
 * as before. Canonicalizing is never a validation step.
 */
export function canonicalEnumValue(schema: ParamSchema, value: unknown): unknown {
  if (schema.type !== "enum" || schema.enum === undefined) return value;
  return canonicalOneOf(schema.enum, value) ?? value;
}

/**
 * @internal First way a plain (non-field) `value` violates `schema`, as a
 * message tail ("expected an integer, got 1.5"), or `undefined` when it is
 * legal. Field values are the caller's business — see
 * {@link ParamSchema.acceptsField}.
 */
export function paramValueError(schema: ParamSchema, value: unknown): string | undefined {
  const bad = valueError(schema, value, false);
  // The advice rides the REFUSAL rather than replacing it: the shape error
  // is still the fact, and this is what to do about it.
  if (bad !== undefined && schema.acceptsField !== true && schema.type !== "json" && looksLikeFieldSpec(value)) {
    return bad + fieldSpecAdvice(schema);
  }
  return bad;
}

/**
 * The body of {@link paramValueError}, with the one axis the two callers
 * disagree on: whether ±Infinity counts as a number. See
 * {@link ParamSchema.acceptsInfinite} for why serialization always says no.
 */
/**
 * Is this value an author reaching for a field expression?
 *
 * A plain object carrying a string `fn` is the field grammar's own shape,
 * and nothing else a param may hold looks like it. Recognizing it is what
 * lets the refusal below say something useful instead of quoting the spec
 * back as a malformed number.
 */
function looksLikeFieldSpec(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { fn?: unknown }).fn === "string"
  );
}

/**
 * The sentence a field spec at a non-field param earns, which the bare
 * "expected an integer" does not give.
 *
 * The author has just learned that an expression can stand for a value,
 * tried it one param over, and been told only that the shape is wrong.
 * What they cannot know from that is WHY, and the why has two cases which
 * the first version of this message collapsed into one — and got wrong:
 *
 *   - Types that can NEVER carry a field. A field resolves per element,
 *     and only `f32`, `vec3`, `vec4` and `numberList` (as a tuple, one
 *     component per entry) read one, so an `i32`, an `enum`,
 *     a `bool` or a `string` is not "not yet" field-capable but
 *     structurally never. The route out is a graph param with `targets`,
 *     which WRITES the value instead of substituting it.
 *   - A type that CAN, on a param that does not. `transformPoints.
 *     translate` is a field-capable `vec3` and `pointLine.start` is not,
 *     so "a vec3 param is never field-capable" was a falsehood printed on
 *     the rig panel's very first knob — and self-contradicting, since the
 *     same sentence listed vec3 among the types that do read a field.
 */
const NEVER_FIELD_CAPABLE = ["i32", "u32", "bool", "string", "enum", "items", "stringList", "json"] as const;

/**
 * "a" or "an" for a type name, spoken rather than spelled: "an f32" and
 * "an i32" because the letters are read aloud, "a u32" because that one is
 * not. A character-class rule got `An string` and `An numberList`, which is
 * why this is a list.
 */
function articleFor(type: ParamType): "a" | "an" {
  return type === "f32" || type === "i32" || type === "enum" || type === "items" ? "an" : "a";
}

function fieldSpecAdvice(schema: ParamSchema): string {
  const article = articleFor(schema.type);
  const Article = article === "an" ? "An" : "A";
  const named = `${article} ${schema.type}`;
  if ((NEVER_FIELD_CAPABLE as readonly string[]).includes(schema.type)) {
    return `. ${Article} ${schema.type} param is never field-capable — a field resolves per element, and only f32, vec3, vec4 and numberList params read one — so no expression can live here. To drive it from one place, declare a graph param with "targets" naming this node and param: its value is WRITTEN into the slot rather than substituted into an expression, which is how a declaration reaches ${named}`;
  }
  return `. ${schema.type} params CAN be field-capable, but this one does not declare it — the capability is per param, not per type, so a sibling of the same type may well accept the expression you are writing. Either move it to a param whose schema says acceptsField, or declare a graph param with "targets" naming this node and param, whose value is WRITTEN into the slot rather than substituted into an expression`;
}

function valueError(schema: ParamSchema, value: unknown, allowInfinite: boolean): string | undefined {
  const okNumber = (v: unknown): v is number =>
    typeof v === "number" && (allowInfinite ? !Number.isNaN(v) : Number.isFinite(v));
  const finite = allowInfinite ? "" : " finite";
  const numberError = (label: string): string | undefined =>
    !okNumber(value) ? `expected ${label}, got ${JSON.stringify(value)}` : undefined;
  const boundsError = (nums: readonly number[]): string | undefined => {
    for (const v of nums) {
      if (schema.min !== undefined && v < schema.min) {
        return `${v} is below the minimum ${schema.min}`;
      }
      if (schema.max !== undefined && v > schema.max) {
        return `${v} is above the maximum ${schema.max}`;
      }
    }
    return undefined;
  };
  switch (schema.type) {
    case "f32":
      return numberError(`a${finite} number`) ?? boundsError([value as number]);
    case "i32": {
      const bad = numberError("an integer");
      if (bad !== undefined) return bad;
      const v = value as number;
      if (!Number.isInteger(v)) return `expected an integer, got ${v}`;
      return boundsError([v]);
    }
    case "u32": {
      const bad = numberError("a non-negative integer");
      if (bad !== undefined) return bad;
      const v = value as number;
      if (!Number.isInteger(v) || v < 0) return `expected a non-negative integer, got ${v}`;
      return boundsError([v]);
    }
    case "bool":
      return typeof value !== "boolean"
        ? `expected a boolean, got ${JSON.stringify(value)}`
        : undefined;
    case "string":
      return typeof value !== "string"
        ? `expected a string, got ${JSON.stringify(value)}`
        : undefined;
    case "enum": {
      const valid = schema.enum ?? [];
      if (typeof value !== "string" || !valid.includes(value)) {
        const was = renamedEnumWord(schema, value);
        const list = `one of ${valid.map((v) => `"${v}"`).join(", ")}`;
        if (was !== undefined) return `"${value}" was renamed "${was.to}" — ${was.why}; write "${was.to}" (expected ${list})`;
        return `expected ${list}, got ${JSON.stringify(value)}`;
      }
      return undefined;
    }
    case "vec3":
    case "vec4": {
      const size = schema.type === "vec3" ? 3 : 4;
      if (!Array.isArray(value) || value.length !== size || !value.every(okNumber)) {
        return `expected an array of ${size}${finite} numbers, got ${JSON.stringify(value)}`;
      }
      return boundsError(value as number[]);
    }
    case "items":
      return !Array.isArray(value) || value.length !== 0
        ? `item lists are not serialized — live DataItems are injected at runtime (bind them with graph.setParam after deserializing); expected an empty array [], got ${JSON.stringify(value)}`
        : undefined;
    case "stringList":
      // Unlike `items`, string lists are authoring data: their contents
      // serialize with the graph.
      return !Array.isArray(value) || !value.every((v) => typeof v === "string")
        ? `expected an array of strings, got ${JSON.stringify(value)}`
        : undefined;
    case "numberList":
      // Finite, because a list that serializes must survive JSON, and
      // `JSON.stringify(Infinity)` is `null`. Same rule the numeric
      // scalars keep.
      return !Array.isArray(value) ||
        !value.every((v) => typeof v === "number" && Number.isFinite(v))
        ? `expected an array of finite numbers, got ${JSON.stringify(value)}`
        : undefined;
    case "json": {
      const bad = jsonError(value, "");
      return bad === undefined ? undefined : `expected plain JSON: ${bad}`;
    }
  }
  return undefined;
}

/** `path` with one more key: bare where it can be, quoted where a bare one would be lost or misread. */
function keyPath(path: string, key: string): string {
  if (!/^[\w$-]+$/.test(key)) return `${path}[${JSON.stringify(key)}]`;
  return path === "" ? key : `${path}.${key}`;
}

/**
 * The first thing in `value` JSON cannot carry, as "<path> is <what>", or
 * undefined. Stricter than `JSON.stringify`, which drops an undefined or a
 * function and turns NaN into null without a word.
 */
function jsonError(value: unknown, path: string, within: readonly object[] = []): string | undefined {
  const at = path === "" ? "the value" : path;
  switch (typeof value) {
    case "string":
    case "boolean":
      return undefined;
    case "number":
      return Number.isFinite(value) ? undefined : `${at} is ${value}, and JSON has only finite numbers`;
    case "object":
      break;
    default:
      return `${at} is ${typeof value === "undefined" ? "undefined" : `a ${typeof value}`}`;
  }
  if (value === null) return undefined;
  if (within.includes(value)) return `${at} contains itself`;
  const chain = [...within, value];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = jsonError(value[i], `${path}[${i}]`, chain);
      if (bad !== undefined) return bad;
    }
    return undefined;
  }
  if (isField(value)) {
    return `${at} is a live Field; write its serialized spec there instead (fieldToJson(field))`;
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) {
    return `${at} is a ${value.constructor?.name ?? "class"} instance`;
  }
  for (const [k, v] of Object.entries(value)) {
    const bad = jsonError(v, keyPath(path, k), chain);
    if (bad !== undefined) return bad;
  }
  return undefined;
}

/**
 * @internal First way a plain (non-field) `value` violates `schema` on a
 * LIVE graph — `Graph.add`, `Graph.setParam`, an exposed param resolved
 * into a subgraph body — as a message tail, or `undefined` when it is
 * legal.
 *
 * The rules of {@link paramValueError}, minus the ones that are about the
 * JSON rather than about the cook, plus the one the JSON cannot express:
 *
 * - an `items` param holds live {@link DataItem}s, injected per cook by a
 *   level's `bind` or by a host; "must be an empty array" is a statement
 *   about the serialized form, not about the graph;
 * - a field-capable NUMERIC param takes any constant a Field could
 *   evaluate to — `FieldLike` in `src/fields` is `number | number[] |
 *   Field` — so a scalar on a `vec3` broadcasts across the tuple and a
 *   tuple on an `f32` is a constant column (`setAttribute.value` with
 *   `tupleSize: 3`, whose arity another param decides). Arity is checked
 *   by the NODE against the domain it lands on, exactly as it must be for
 *   a real field; the component rules and the bounds still apply here;
 * - `acceptsInfinite` admits ±Infinity, which JSON has no literal for.
 *
 * One function rather than a rule per caller, so what `setParam` accepts
 * and what an exposed param accepts cannot drift apart.
 */
export function liveParamValueError(schema: ParamSchema, value: unknown): string | undefined {
  const t = schema.type;
  if (t === "items") return undefined;
  const allowInfinite = schema.acceptsInfinite === true;
  if (schema.acceptsField === true) {
    const vec = t === "vec3" || t === "vec4";
    const scalar = t === "f32" || t === "i32" || t === "u32";
    const components =
      vec && typeof value === "number"
        ? [value]
        : scalar && Array.isArray(value) && value.length > 0
          ? (value as readonly unknown[])
          : undefined;
    if (components !== undefined) {
      const element: ParamSchema = { ...schema, type: vec ? "f32" : t, default: 0 };
      for (const c of components) {
        const bad = valueError(element, c, allowInfinite);
        if (bad !== undefined) return bad;
      }
      return undefined;
    }
  }
  return valueError(schema, value, allowInfinite);
}
