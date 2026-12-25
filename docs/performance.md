# Efficient graphs and geometry

Start with a readable graph. Give intermediate fields names, connect the
standard nodes and declare the outputs the application uses. The CPU
executor can then choose a strategy based on the graph, input sizes and
requested outputs. There is no compilation step for callers.

Run the [filtered grid example](../examples/filtered-grid.mjs) with
`node node_modules/pcg-ts/examples/filtered-grid.mjs` after installation.
It prints point counts and node execution statistics for three cooks.
The second cook should reuse the first result. The third changes the
radius and keeps fewer points.

## Build once and edit the graph

Keep the graph and its node handles for the lifetime of a scene. A UI
slider can replace just its predicate, as in the example:

```js
graph.setParam(outside, "predicate", ge(radiusSquared, radius * radius));
const { outputs, stats } = await cook(graph);
```

Use `setGraphParam` for a declared graph parameter. Use `setSeed` when
you actually want to reroll the graph. A new seed can invalidate much more
work than editing one parameter. Use the public graph methods so the
executor can detect changes. When supplying edited external geometry,
create a new data item for the new revision. Never change the contents
of an item still held by the graph.

| Write naturally | What the CPU can do automatically |
| --- | --- |
| Compose arithmetic and comparisons with field helpers | Combine supported scalar operations into a single loop and evaluate other parts separately. |
| Connect a grid to a position filter and request the survivors | Evaluate eligible predicates on grid coordinates and write only surviving points in grid order. |
| Cook the same graph again | Reuse its execution plan and cached results where dependencies still match. |
| Change a sweep radius or jitter seed | Reuse eligible preparation for the same input revision after repeated use. |
| Leave optional attributes at their defaults | Keep eligible columns compact until a dense consumer needs them. |

Expose the full grid or rejected points if the application needs them.
Extra outputs, small inputs, custom fields, mutation checks and restrictive
content security policies can change which optimisations apply. Keep
validation and security settings appropriate for your application. The
ordinary evaluator handles expressions that cannot fuse.

For large static lists, the optional `immutableParamArray` helper copies a
flat array of numbers, strings or booleans and freezes the copy. Create it
once per edit so repeated CPU cooks can reuse its signature. Ordinary arrays
still work. For example, given a `pointList` handle named `path`:

```js
import { immutableParamArray } from "pcg-ts";
graph.setParam(path, "positions", immutableParamArray([0, 0, 0, 1, 2, 3]));
```

The executor cannot optimise application code that runs before nodes
are added. Move fixed calculations outside loops. For repeated lookups
over ordered data, prepare one index per input and rebuild it when the
input changes. The Eiffel demo does this for cupola planes and stair slots.

## Consume only what you need

Treat cooked geometry as read-only. For a few values use `attr.get(i, k)`
or reuse a scratch array with `attr.getTuple(i, scratch)`. Reading
`attr.data` can expand a uniform column. For a full pass, read each needed
column once and walk the active rows in order. A position column may have
spare capacity beyond `geo.pointCount * positions.tupleSize`.

```js
const positions = geo.attrs.point.require("P");
const xyz = positions.data;
const stride = positions.tupleSize;
for (let i = 0; i < geo.pointCount; i++) {
  const start = i * stride;
  writeInstance(i, xyz[start], xyz[start + 1], xyz[start + 2]);
}
```

Here `writeInstance` is your renderer's callback. If it retains, modifies
or transfers the data, give it an owned copy of the active range:

```js
const owned = xyz.slice(0, geo.pointCount * stride);
```

A subarray still shares its backing buffer. Transferring that buffer can
detach data needed by the cache. For repeated uploads, reuse a destination
buffer owned by the application when the previous upload has finished.
If the pipeline reorders or filters points, carry an explicit ID column
when you need identity across edits.

## Verify in the consuming application

Compare fixed seeds and check point order, attribute values and output
counts first. Measure graph construction, first cook, unchanged cook,
typical edits and rendering separately. Inspect `stats.cooked` and
`stats.cached` to understand reuse. Test representative sizes and measure
memory after several edits. Small scenes may spend most of their time in
application code or rendering. The [benchmark guide](https://github.com/C4RL05/pcg-ts/blob/main/scripts/benchmarks.md)
describes the isolated CPU measurements.
