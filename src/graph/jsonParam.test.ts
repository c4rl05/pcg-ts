/**
 * The `json` param type: authoring data whose shape the node defines.
 *
 * This layer promises four things about it. It is JSON and nothing looser,
 * so a value `JSON.stringify` would quietly change is refused where it is
 * written, with the path to it. It is never a field. It is copied like any
 * other default, however deep, so no two graphs share one. And it is part of
 * the memo key all the way down: a cache that hashed the outside of an object
 * would serve a rig grown from last edit's rules.
 */
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../diagnostics/index.js";
import { fieldToJson } from "../fields/fieldJson.js";
import { constant } from "../fields/index.js";
import { getNodeType, listNodeTypes, standardNode } from "../nodes/registry.js";
import { resolveExposedParam } from "../nodes/index.js";
import { deserializeGraph, serializeGraph } from "../nodes/serialize.js";
import { makeValueItem } from "./data.js";
import { cook } from "./execute.js";
import { Graph, type NodeHandle } from "./graph.js";
import type { ParamSchema } from "./params.js";
import { liveParamValueError, paramSchemaError, paramValueError } from "./params.js";
import { describeSubgraphParams, subgraphNode } from "./subgraph.js";

const json = (over: Partial<ParamSchema> = {}): ParamSchema => ({
  type: "json",
  default: [],
  description: "Data the node reads whole.",
  ...over,
});

/** Records every value it cooked with, so a cache hit shows as a missing entry. */
const seen: string[] = [];
const RULES: JsonValue = [{ from: { tag: "end" }, place: [{ piece: "a", turns: [0, 90] }] }];
const probe = standardNode<{ data: JsonValue }>({
  type: "__test_jsonProbe",
  description: "Test-only node: emits the text of its json param.",
  inputs: [],
  outputs: [{ name: "out", kind: "value" }],
  params: { data: json({ default: RULES as ParamSchema["default"] }) },
  execute({ params }) {
    seen.push(JSON.stringify(params.data));
    return { out: [makeValueItem(JSON.stringify(params.data))] };
  },
});

/** The params a node loaded from JSON holds, by its id. */
const held = (g: Graph, id: string): Readonly<Record<string, unknown>> =>
  g.getParams({ id } as NodeHandle<Record<string, unknown>>);

/** How many times the probe ran during `run`. */
async function runs(run: () => Promise<unknown>): Promise<number> {
  const before = seen.length;
  await run();
  return seen.length - before;
}

describe("json param values", () => {
  it("accepts every JSON shape, live and serialized", () => {
    const bare = Object.assign(Object.create(null) as object, { a: 1 });
    for (const v of [null, true, 0, -1.5, "", "name", [], {}, [1, "a", null, [true]], { a: { b: [{ c: null }] } }, bare]) {
      expect(paramValueError(json(), v), JSON.stringify(v)).toBeUndefined();
      expect(liveParamValueError(json(), v), JSON.stringify(v)).toBeUndefined();
    }
  });

  it("accepts a serialized field, which is JSON the node parses", () => {
    expect(paramValueError(json(), [{ weight: fieldToJson(constant(2)) }])).toBeUndefined();
    expect(paramValueError(json(), fieldToJson(constant(2)))).toBeUndefined();
  });

  it("refuses what JSON would drop or change, naming the path", () => {
    class Kit {
      readonly name = "k";
    }
    const cases: readonly [unknown, string][] = [
      [undefined, "expected plain JSON: the value is undefined"],
      [{ a: undefined }, "expected plain JSON: a is undefined"],
      [[{ place: [{ weight: NaN }] }], "expected plain JSON: [0].place[0].weight is NaN, and JSON has only finite numbers"],
      [{ "": { "a.b": NaN } }, 'expected plain JSON: [""]["a.b"] is NaN, and JSON has only finite numbers'],
      // A field spec is legal here, so the advice other types add to one does not apply.
      [{ fn: "constant", value: NaN }, "expected plain JSON: value is NaN, and JSON has only finite numbers"],
      [{ max: Infinity }, "expected plain JSON: max is Infinity, and JSON has only finite numbers"],
      [{ rules: [0, () => 1] }, "expected plain JSON: rules[1] is a function"],
      [{ id: 1n }, "expected plain JSON: id is a bigint"],
      [{ id: Symbol("s") }, "expected plain JSON: id is a symbol"],
      [{ kit: new Kit() }, "expected plain JSON: kit is a Kit instance"],
      [new Map([["a", 1]]), "expected plain JSON: the value is a Map instance"],
      [{ at: new Float32Array(3) }, "expected plain JSON: at is a Float32Array instance"],
      [{ when: new Date(0) }, "expected plain JSON: when is a Date instance"],
    ];
    for (const [value, message] of cases) {
      expect(paramValueError(json(), value)).toBe(message);
      expect(liveParamValueError(json(), value)).toBe(message);
    }
    // A hole reads as undefined, and JSON.stringify would write null.
    expect(paramValueError(json(), new Array(2))).toBe("expected plain JSON: [0] is undefined");
  });

  it("refuses a cycle rather than overflowing the stack, and allows one object used twice", () => {
    const rule: Record<string, unknown> = { name: "r" };
    rule.else = { again: [rule] };
    expect(paramValueError(json(), { rules: [rule] })).toBe(
      "expected plain JSON: rules[0].else.again[0] contains itself",
    );
    const box = { size: [1, 1, 1] };
    expect(paramValueError(json(), [box, box])).toBeUndefined();
  });

  it("refuses a live Field at any depth and says what to write there", () => {
    const g = new Graph(1);
    const n = g.add(probe, undefined, "n");
    expect(() => g.setParam(n, "data", [{ weight: constant(2) }] as never)).toThrow(
      /^setParam: node "n" \(type "__test_jsonProbe"\) param "data": expected plain JSON: \[0\]\.weight is a live Field; write its serialized spec there instead/,
    );
    // The whole value as a Field is the ordinary refusal of a non-field param.
    expect(() => g.setParam(n, "data", constant(2) as never)).toThrow(/holds a Field but the param is not field-capable/);
    expect(g.getParams(n).data).toEqual(RULES);
  });
});

describe("json param schemas", () => {
  it("checks the default, and refuses fields and bounds", () => {
    expect(paramSchemaError(json({ default: { a: [1] } }))).toBeUndefined();
    expect(paramSchemaError(json({ default: { a: [1, NaN] } }))).toBe(
      "default must be plain JSON: a[1] is NaN, and JSON has only finite numbers",
    );
    expect(paramSchemaError(json({ acceptsField: true }))).toMatch(/^cannot accept fields/);
    expect(paramSchemaError(json({ min: 0 }))).toMatch(/^cannot declare min\/max/);
    expect(paramSchemaError(json({ max: 1 }))).toMatch(/^cannot declare min\/max/);
  });

  it("copies the default to every depth, away from the author and from the catalog's readers", () => {
    const source = { pieces: [{ id: "a", sockets: [{ at: [0, 0, 0] }] }] };
    const def = standardNode<{ kit: JsonValue }>({
      type: "__test_jsonCopies",
      description: "test",
      inputs: [],
      outputs: [],
      params: { kit: json({ default: source }) },
      execute: () => ({}),
    });
    const fresh = { pieces: [{ id: "a", sockets: [{ at: [0, 0, 0] }] }] };
    source.pieces[0].sockets[0].at[0] = 99;
    source.pieces[0].id = "clobbered";
    expect(def.defaultParams).toEqual({ kit: fresh });
    expect(getNodeType("__test_jsonCopies").info.params.kit.default).toEqual(fresh);

    // A listing is detached: writing into one reaches neither the registry nor a node.
    const listed = listNodeTypes().find((t) => t.type === "__test_jsonCopies")!.params.kit.default as typeof source;
    listed.pieces[0].sockets[0].at[0] = 7;
    expect(getNodeType("__test_jsonCopies").info.params.kit.default).toEqual(fresh);
    const g = new Graph();
    expect(g.getParams(g.add(def, undefined, "x")).kit).toEqual(fresh);
  });
});

describe("json params in the memo key", () => {
  const nested = (weight: number, turn = 90): JsonValue => [
    { from: { tag: "end" }, place: [{ piece: "a", weight, turns: [0, turn] }] },
  ];

  it("recooks on a change at any depth, and on nothing else", async () => {
    const g = new Graph(1);
    const n = g.add(probe, { data: nested(1) }, "n");
    g.output(n, "out", "out");
    expect(await runs(() => cook(g))).toBe(1);
    expect(await runs(() => cook(g))).toBe(0);
    g.setParam(n, "data", nested(2));
    expect(await runs(() => cook(g))).toBe(1);
    g.setParam(n, "data", nested(2, 180));
    expect(await runs(() => cook(g))).toBe(1);
    // An equal value in a new object is the same value, whatever order its keys were typed in.
    g.setParam(n, "data", nested(2, 180));
    expect(await runs(() => cook(g))).toBe(0);
    g.setParam(n, "data", [{ place: [{ turns: [0, 180], weight: 2, piece: "a" }], from: { tag: "end" } }]);
    expect(await runs(() => cook(g))).toBe(0);
  });

  it("tells apart values that print alike", async () => {
    const g = new Graph(1);
    const n = g.add(probe, { data: [1] }, "n");
    g.output(n, "out", "out");
    await cook(g);
    for (const v of [["1"], [[1]], { 0: 1 }, [null], ["null"], [true], [], {}, "", null] as JsonValue[]) {
      g.setParam(n, "data", v);
      expect(await runs(() => cook(g)), JSON.stringify(v)).toBe(1);
    }
  });
});

describe("json params in a saved graph", () => {
  const VALUE: JsonValue = { name: "kit", pieces: [{ at: [0, 0.5, -1], up: null, on: true, w: { fn: "constant", value: 2 } }] };

  it("round trips through text, and a second save is byte-identical", () => {
    const g = new Graph(5);
    g.output(g.add(probe, { data: VALUE }, "n"), "out", "out");
    const text = JSON.stringify(serializeGraph(g));
    const back = deserializeGraph(JSON.parse(text));
    expect(held(back, "n").data).toEqual(VALUE);
    expect(JSON.stringify(serializeGraph(back))).toBe(text);
  });

  it("saves -0 as 0 at any depth, the one zero JSON has", () => {
    const g = new Graph(5);
    g.output(g.add(probe, { data: { a: [{ b: -0 }] } }, "n"), "out", "out");
    const saved = serializeGraph(g).nodes[0].params as { data: { a: { b: number }[] } };
    expect(Object.is(saved.data.a[0].b, 0)).toBe(true);
  });
});

describe("json params exposed by a subgraph", () => {
  function wrapped() {
    const inner = new Graph(1);
    const a = inner.add(probe, undefined, "a");
    const b = inner.add(probe, undefined, "b");
    const data = resolveExposedParam(inner, {
      name: "rules",
      targets: [
        { node: a, param: "data" },
        { node: b, param: "data" },
      ],
      description: "Both nodes' data.",
    });
    return subgraphNode(inner, [], [{ name: "out", node: a, pin: "out" }, { name: "b", node: b, pin: "out" }], [data]);
  }

  it("keeps the type and the default, and writes one value into every target", async () => {
    const def = wrapped();
    const schema = describeSubgraphParams(def)![0].schema;
    expect(schema.type).toBe("json");
    expect(schema.default).toEqual(RULES);
    expect(schema.acceptsField).not.toBe(true);

    const g = new Graph(2);
    const s = g.add(def, undefined, "s");
    g.output(s, "out", "a");
    g.output(s, "b", "b");
    g.setParam(s, "rules", { x: [1] });
    const { outputs } = await cook(g);
    expect([outputs.a[0], outputs.b[0]]).toMatchObject([{ value: '{"x":[1]}' }, { value: '{"x":[1]}' }]);
    g.setParam(s, "rules", { x: [2] });
    expect(await runs(() => cook(g))).toBe(2);
    expect(await runs(() => cook(g))).toBe(0);
  });

  it("round trips the value on the instance", () => {
    const g = new Graph(2);
    g.output(g.add(wrapped(), { rules: { x: [1, { y: null }] } }, "s"), "out", "a");
    const text = JSON.stringify(serializeGraph(g));
    const back = deserializeGraph(JSON.parse(text));
    expect(held(back, "s").rules).toEqual({ x: [1, { y: null }] });
    expect(JSON.stringify(serializeGraph(back))).toBe(text);
  });
});

describe("json params driven by a graph param", () => {
  it("writes one value into every target on load", () => {
    const g = deserializeGraph({
      formatVersion: 1,
      seed: 1,
      params: [{ name: "kit", value: { p: [{ a: 1 }] }, targets: [{ node: "a", param: "data" }, { node: "b", param: "data" }] }],
      nodes: [{ id: "a", type: "__test_jsonProbe" }, { id: "b", type: "__test_jsonProbe" }],
    });
    expect(held(g, "a").data).toEqual({ p: [{ a: 1 }] });
    expect(held(g, "b").data).toEqual({ p: [{ a: 1 }] });
  });

  it("round trips one value driving two nodes", () => {
    const text = JSON.stringify({
      formatVersion: 1,
      seed: 1,
      params: [{ name: "kit", value: { p: [{ a: 1 }] }, targets: [{ node: "a", param: "data" }, { node: "b", param: "data" }] }],
      nodes: [{ id: "a", type: "__test_jsonProbe" }, { id: "b", type: "__test_jsonProbe" }],
    });
    const g = deserializeGraph(JSON.parse(text));
    expect(held(g, "b").data).toEqual({ p: [{ a: 1 }] });
    // The driven values are written back on the nodes, so the reload compares them.
    const back = deserializeGraph(JSON.parse(JSON.stringify(serializeGraph(g))));
    expect(held(back, "b").data).toEqual({ p: [{ a: 1 }] });
  });
});
