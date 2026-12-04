/**
 * The one thing a serialized graph drops without saying so: live data items
 * bound into a node (`dataInput`'s `items`). A file is right to drop them,
 * because the host binds them again after loading. A worker has no host to
 * do that, so a pooled cook would quietly run on an empty list.
 */
import { type Graph, GraphValidationError, getSubgraphSpec } from "../graph/index.js";
import { getNodeType, hasNodeType } from "../nodes/registry.js";

/** A param's value for one cook, and the node that holds it. */
interface Held {
  readonly value: unknown;
  readonly nodePath: readonly string[];
  readonly type: string;
  readonly param: string;
}

interface Pin {
  readonly node: string;
  readonly pin: string;
}

const slot = (node: string, param: string): string => `${node}\0${param}`;

/**
 * Refuse a graph that has items bound where this cook would read them:
 * upstream of `outputs` (all declared outputs when omitted), in the graph or
 * in a subgraph body. Items that only an unread output depends on are left
 * alone, and so are a body's items that its instance replaces through an
 * exposed param.
 *
 * Decided from the graph's shape, not its data: bound items are refused even
 * when they would change nothing, such as an empty cloud that is only merged.
 */
export function refuseBoundItems(graph: Graph, outputs: readonly string[] | undefined): void {
  const wanted = outputs === undefined ? undefined : new Set(outputs);
  const read = graph._outputs.filter((o) => wanted === undefined || wanted.has(o.name));
  check(graph, read, new Map(), []);
}

function check(
  graph: Graph,
  read: readonly Pin[],
  /** Values the enclosing instance writes into this body's params, by {@link slot}. */
  written: ReadonlyMap<string, Held>,
  path: readonly string[],
): void {
  // Every node the cook runs, with the output pins something reads.
  const pins = new Map<string, Set<string>>();
  const stack = [...read];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const known = pins.get(next.node);
    if (known !== undefined) {
      known.add(next.pin);
      continue;
    }
    pins.set(next.node, new Set([next.pin]));
    for (const c of graph._inTo.get(next.node) ?? []) stack.push({ node: c.from, pin: c.fromPin });
  }

  for (const [id, readPins] of pins) {
    const state = graph.require(id);
    const type = state.def.type;
    const held = (param: string): Held =>
      written.get(slot(id, param)) ?? {
        value: (state.params as Record<string, unknown>)[param],
        nodePath: [...path, id],
        type,
        param,
      };

    const body = getSubgraphSpec(state.def);
    if (body !== undefined) {
      const writes = new Map<string, Held>();
      for (const exposed of body.params) {
        if (exposed.schema.type !== "items") continue;
        for (const t of exposed.targets) writes.set(slot(t.node.id, t.param), held(exposed.name));
      }
      // A loop that carries its outputs into the next round reads them all.
      const carries = body.wrapper === "repeatUntil" || body.wrapper === "applyRules";
      const bodyRead = body.outputs.filter((o) => carries || readPins.has(o.name));
      check(body.graph, bodyRead.map((o) => ({ node: o.node.id, pin: o.pin })), writes, [...path, id]);
      continue;
    }

    // An unregistered type is `serializeGraph`'s to refuse.
    if (!hasNodeType(type)) continue;
    for (const [param, schema] of Object.entries(getNodeType(type).info.params)) {
      if (schema.type === "items") refuseItems(held(param));
    }
  }
}

function refuseItems({ value, nodePath, type, param }: Held): void {
  if (!Array.isArray(value) || value.length === 0) return;
  const message =
    `CookWorkerPool: node "${nodePath.join("/")}" (type "${type}") has ${value.length} data item${value.length === 1 ? "" : "s"} bound to its "${param}" param, ` +
    "and bound items are not sent to a worker: the cook would run as if the list were empty. " +
    "Either cook this graph on the main thread (a World level does when it uses bind instead of bindPatches), " +
    "or send the data as ordinary params, such as point positions in a pointList node";
  throw new GraphValidationError(message, undefined, [
    { code: "not-serializable", severity: "error", message, nodeId: nodePath[0], nodePath, param },
  ]);
}
