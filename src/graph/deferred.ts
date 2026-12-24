import type { GeometryItem } from "./data.js";
import type { NodeState } from "./graph.js";

// Internal registration by definition identity. A user node with the same
// type name must still run its own execute function.
export const deferredSources = new WeakMap<object, (
  params: Record<string, unknown>, seed: number, consumer: NodeState,
) => GeometryItem | undefined>();
