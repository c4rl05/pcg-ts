# Upgrading from 0.21.0 to 0.22.0

Existing graphs keep format version 1. Start by
running the same graph and seed without changing the graph. Compare output
counts, ordering and attribute values, then measure a fresh cook, an
unchanged cook and a typical edit separately.

Install with `npm install --save-exact pcg-ts@0.22.0`. To test a local build,
substitute the path to `pcg-ts-0.22.0.tgz` for the package specifier. Run
`node node_modules/pcg-ts/examples/filtered-grid.mjs` in the consuming project.
To roll back, restore the project's previous manifest and lockfile and
reinstall from that lockfile.

CPU execution plans, scalar field fusion, compact defaults and geometry reuse
are automatic where eligible. Keep the graph alive between edits. An optional
new helper, `immutableParamArray`, snapshots large flat parameters. Check
consumers that assume typed arrays are always exact-sized, write into cached
outputs or transfer their buffers. The [performance guide](performance.md)
shows how to read only the active elements and keep ownership clear.

# Upgrading from 0.20.0 to 0.21.0

Coming from 0.19.0? Do [0.19.0 to 0.20.0](#upgrading-from-0190-to-0200) first.

Most projects need no change. No node type, param or export was removed, the
format version is still 1, and the graphs shipped in 0.20.0 cook the same. So
do rigs that use none of the new options: 360 blocks of pipes gave identical
output, every column, on both versions.

## Breaks

### 1. TypeScript: `RigGrowParams` and `RigMust`

**Who:** code that writes out a whole `RigGrowParams`, or handles every kind of
`RigMust`. Passing some of the params to `Graph.add` is not affected.

**How it shows:** `joins` is reported missing, or a `switch` over `rule` no
longer covers every case:

```
error TS2366: Function lacks ending return statement and return type does not include 'undefined'.
```

**Fix:** add `joins: []`, which is the default, and a case for `"ahead"`.

### 2. A rig region that reads `index` or `fraction`

An `inside` or `outside` region is a field of `P`. One that read `index` got the
place's number in the whole growth step. It now gets its number in a batch of
places, 256 of them at first.

**Who:** rules with such a region, in steps of more than 256 places.

**How it shows:** there is no error, and other pieces are placed. With
`{ "fn": "sub", "args": [1000, { "fn": "index" }] }` and 3,600 roots, 0.20.0
gave 3,711 pieces and 0.21.0 gives 4,044. With 100 roots both give 211.

**Fix:** write the region from `position`. To choose by number, list the sockets
with `rigSockets`, filter them, and use the `sockets` pin.

### 3. Errors at places a rig never reaches

A region that gives NaN at some place, or two joints that meet, is an error only
if the rig gets to that place. A graph that failed for one its limits kept it
from now cooks. This one was read from the code and not reproduced. A region
that cannot be read at all is still an error at once.

### 4. Graphs with `rigGrow` saved by 0.21.0 do not load in 0.20.0

**Who:** teams or services running both versions. A saved graph lists every
param, so this holds for each `rigGrow`, whether or not it uses `joins`. The
other rig nodes are refused only when a rule has `at` or `ahead`.

**How it shows:** 0.20.0 refuses the graph:

```
node "w": unknown param "joins" for type "rigGrow"; valid params: kit, rules, ...
```

**Fix:** upgrade every reader before you save such a graph. Graphs saved by
0.20.0 load in 0.21.0.

### 5. `pcg agents --check` fails until the block is rewritten

This happens on every upgrade. Run `npx pcg agents --write`, then commit.

# Upgrading from 0.19.0 to 0.20.0

Coming from 0.18.0? Do
[0.18.0 to 0.19.0](#upgrading-from-0180-to-0190) first.

Every break below was reproduced by running the same input on the published
`pcg-ts@0.19.0` and on the 0.20.0 code.

Most projects need no change. All 110 graphs shipped in 0.19.0, each cooked at
three seeds, give the same geometry, decoded attribute values and instances.

No node type, param or export was removed. The 81 node types of 0.19.0 have the
same pins, params and defaults, the 37 shipped primitives have the same content
hashes, and the format version is still 1.

## Start here

1. Run `tsc`: break 1.
2. Search your code for node types of your own whose names start with `rig`:
   break 2.
3. Run `npx pcg agents --write` if your project has the PCG-TS block in
   `AGENTS.md`: break 3.

## Breaks

### 1. TypeScript: `ParamType` and `ParamValue` are wider

There is a new param type, `"json"`, for structured data such as the rules of
`rigGrow`. A `ParamValue` can now also be `null` or a plain object.

**Who:** code that handles every `ParamType`, such as an editor that picks a
widget per param, or that narrows a `ParamValue` or a `ParamSchema`'s
`default`.

**How it shows:**

```
error TS2366: Function lacks ending return statement and return type does not include 'undefined'.
error TS2322: Type '"json"' is not assignable to type 'never'.
error TS2741: Property 'json' is missing in type '{ f32: string; ... }' but required in type 'Record<ParamType, string>'.
error TS18047: 'v' is possibly 'null'.
```

In plain JavaScript there is no error, only a param type your code does not
know. You meet it once `pcg-ts/rig` is imported, and always in
`pcg nodes --json` and `docs/nodes.json`, which now list the seven rig nodes.

**Before**

```ts
function label(v: ParamValue): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return v.toString();
  return `${v.length} items`;
}
```

**After**

```ts
function label(v: ParamValue): string {
  if (Array.isArray(v)) return `${v.length} items`;
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
```

Add a case for `"json"` to a `ParamType` switch or table.

### 2. A custom node type may now share a name with a rig node

**Who:** anyone who registered their own `rigAttach`, `rigGrow`, `rigLink`,
`rigPorts`, `rigPrune`, `rigReserve` or `rigSockets`, and either imports
`pcg-ts/rig` or registers that type in a cook worker. The library's workers now
register the rig nodes themselves, so a worker fails even if your code never
imports `pcg-ts/rig`. On the main thread, without that import, your type still
works.

**How it shows:** in a worker, the cook is rejected:

```
cook worker crashed mid-cook: standardNode "rigGrow": a node type with this name is already registered; the pool keeps running on its remaining workers
```

On the main thread, the import throws:

```
standardNode "rigGrow": a node type with this name is already registered
```

**Before:** `standardNode({ type: "rigGrow", ... })`

**After:** `standardNode({ type: "myRigGrow", ... })`, and the same name in the
saved graphs that use it.

### 3. `pcg agents --check` fails until the block is rewritten

**Who:** projects that run it in CI. This happens on every upgrade.

**How it shows:** exit 1:

```
agents: AGENTS.md carries a PCG-TS agent-rules block that differs from the one PCG-TS 0.20.0 renders (an upgrade, or an edit inside the markers); run "npx pcg agents --write" and commit the result
```

**Fix:** `npx pcg agents --write`, then commit. Tested with the version set to
0.20.0 in a scratch copy.

### 4. Graphs with a rig node do not load in 0.19.0

**Who:** teams or services running both versions.

**How it shows:** `pcg validate` in 0.19.0 exits 3:

```
node "beams": unknown node type "rigGrow"; registered types: applyRules, arcTile, ...
```

**Fix:** upgrade every reader before you save a graph that uses a rig node.
Other graphs are not affected: 0.20.0 saves the 110 graphs of 0.19.0 exactly as
0.19.0 does.

### 5. `pcg render` to PNG skips primitives that have a `linkKind`

**Who:** graphs that write their own string attribute called `linkKind` on
primitives. `rigLink` uses that name for the straight lines that record its
cables, and the PNG renderer now leaves those lines out.

**How it shows:** there is no error. Those lines and faces are missing from the
picture, and the report counts them as not drawn:

```
3 of 3 points, 0 of 0 primitives (0 triangles, 0 segments), 0 of 0 instances as pyramid proxies
```

0.19.0 drew the same path as `1 of 1 primitives (0 triangles, 2 segments)`. SVG
output and cooked data are the same.

**Before:** `"name": "linkKind"`

**After:** any other name, such as `"name": "roadKind"`.

## Not reproduced

- **Box tests.** `boxContact` and `pruneBoxes` now measure lengths with
  `Math.sqrt` in place of `Math.hypot`, so that every browser decides alike. A
  last-bit difference is possible in principle. Random boxes, 12,000 to a cloud
  and turned at many angles, gave identical output for all six seeds tried in
  Node 22.
- **GPU results.** The GPU code did not change, and nothing was cooked on a GPU
  device.
- **Browser workers.** Break 2 was reproduced with Node workers. The browser
  worker loads the same code but was not run.

# Upgrading from 0.18.0 to 0.19.0

Breaks 1 to 11 were reproduced by running the same input on the published
`pcg-ts@0.18.0` and on the 0.19.0 code.

Most graphs need no change. Of the 100 graphs shipped in 0.18.0 (leaving out
the three `pipeline-*-edits.json` files), each cooked at three seeds:

- 98 give the same geometry, decoded attribute values and instances.
- 2, `examples-facade` and `examples-floorplan`, are refused: break 2.

No node type, param or export was removed. The format version is still 1.

## Start here

1. Run `npx pcg validate <graph.json>` on each saved graph. It reports breaks
   1, 2 and 3 and exits 3.
2. Search your graphs for `ref` entries with a `hash`: break 4.
3. Run `tsc`: break 5.
4. Run `npx pcg agents --write` if your project has the PCG-TS block in
   `AGENTS.md`: break 9.

## What changed about boxes

A point's box (`boundsMin`, `boundsMax`) is an extent in the point's own
frame: `world = P + rot * (scale * x)`, and `[0, 0, 0]` is the point itself.
In 0.18.0 `setBounds` described the corners as world units, and no node placed
a box from them.

A graph that still cooks stores the same corner values as before. If your own
code reads the corners as world coordinates, it keeps working until you change
the graph to relative corners. After that, apply the formula above.

## Breaks

### 1. `setBounds` refuses corners written as `position()` plus an offset

**Who:** graphs that put a box at each point by adding `position()` to both
corners.

**How it shows:** `pcg validate` reports `box-corner-counts-position`, and the
cook fails:

```
node "box" failed: setBounds: param "boundsMin" is position() plus an offset on axes x, y and z, and so is the other corner, so the box keeps its size and moves with P there — the world box at P that corners described before bounds became local — and that counts P twice: a box is an extent in its point's OWN frame (world = P + rot * (scale * x); [0, 0, 0] is the point), so the point's transform adds P to both corners again and the box lands at twice P. Drop position() and keep the offset (boundsMin [-4, 0, -3] puts the min corner 4 left of, level with and 3 behind each point), or size the box about the point with "anchor" "center", "baseCenter" or "min" and a "size".
```

**Before**

```json
{ "id": "box", "type": "setBounds", "params": {
  "boundsMin": { "fn": "sub", "args": [{ "fn": "position" }, { "fn": "constant", "value": [2, 1, 2] }] },
  "boundsMax": { "fn": "add", "args": [{ "fn": "position" }, { "fn": "constant", "value": [2, 1, 2] }] } } }
```

**After**

```json
{ "id": "box", "type": "setBounds", "params": { "anchor": "center", "size": [4, 2, 4] } }
```

The stored corners are now `[-2, -1, -2]` and `[2, 1, 2]` on every point.

### 2. `P` can no longer be set from a box corner or centre

**Who:** graphs that move each point to the middle of its box before placing
instances, with `setAttribute` or with a `transformPoints` translate of
`centre - position()`. The 0.18.0 `examples-facade` and `examples-floorplan`
did this.

**How it shows:** `pcg validate` reports `position-from-local-box`, and the
cook fails (the `transformPoints` text differs only in its opening):

```
node "centre" failed: setAttribute: param "value" writes "P" from a box position on axes x, y and z, with no position() term: a box is an extent in its point's OWN frame (world = P + rot * (scale * x); [0, 0, 0] is the point), so its corners and centre (box("lo"), box("center"), attribute("boundsMin"), ...) are offsets FROM P, not world positions, and P would land at the offset as if it were a place. To move each point into its box, use pivotBox with pivot [0.5, 0.5, 0.5]: 0.5 on axes x, y and z is the centre, the point this reads. pivotBox moves P to that point and re-expresses the box about it, so the world box stays where it was. For instances, follow it with setAttribute "scale" = mul(attribute("scale", 3), box("size")) and setBounds [-0.5, -0.5, -0.5]..[0.5, 0.5, 0.5]; a world-space fact about a box is read after pivotBox as position(). If the corners were written as WORLD coordinates (an older graph), first set P to [0, 0, 0], and any rot and scale to their defaults, or pivotBox adds P a second time.
```

**Before**

```json
{ "id": "centre", "type": "setAttribute", "params": {
  "name": "P", "type": "f32", "tupleSize": 3,
  "value": { "fn": "mul", "args": [0.5, { "fn": "add", "args": [
    { "fn": "attribute", "name": "boundsMin", "tupleSize": 3 },
    { "fn": "attribute", "name": "boundsMax", "tupleSize": 3 }] }] } } }
```

**After**

```json
{ "id": "centre", "type": "pivotBox", "params": {} }
```

With only that replacement, both 0.18.0 graphs give every position
bit-identical to 0.18.0.

**Check where your points are first.** The replacement is enough when the
points sit at the origin, as in those two graphs, or when you also made the fix
in break 1. If the corners were written as world coordinates on points that are
somewhere else, `pivotBox` adds `P` a second time and gives no error: in the
test, a point that belonged at x = 10 landed at x = 20. Set `P` to zero first:

```json
{ "id": "zero", "type": "setAttribute", "params": {
  "name": "P", "type": "f32", "tupleSize": 3,
  "value": { "fn": "constant", "value": [0, 0, 0] } } },
{ "id": "centre", "type": "pivotBox", "params": {} }
```

That gives the 0.18.0 positions. If the points are turned or scaled, reset `rot`
and `scale` to their defaults too.

### 3. The CLI refuses the same box written by two `setAttribute` nodes

**Who:** graphs where one `setAttribute` writes `boundsMin` as `position()`
minus an offset and a later one writes `boundsMax` as `position()` plus one.

**How it shows:** `pcg validate`, `pcg cook` and `pcg inspect` exit 3 with
`box-corner-counts-position`. They exited 0 in 0.18.0. `cook()` called from
code still runs and gives the same values, so only the CLI and `diagnoseGraph`
tell you.

**Fix:** replace the two nodes with the `setBounds` from break 1.

### 4. Pinned references to some of your own subgraphs are refused

**Who:** anyone who registers a subgraph containing `setBounds` or
`meshPrimitive` and pins its `hash` in a graph. Both nodes gained params, and
the hash covers them. None of the 37 shipped primitives changed hash.

**How it shows:** the graph does not load:

```
node "r": subgraph "my/setBounds" is pinned to content hash 164d00cb1d1bfd7e, but the registered one hashes f0cb85946ae1d671 — the primitive changed since this graph was written. Re-save the graph to adopt the new version, or remove "hash" from the ref to follow the registry.
```

The graph cannot be re-saved while it does not load, so edit the pin by hand.

**Before:** `"ref": { "name": "my/setBounds", "hash": "164d00cb1d1bfd7e" }`

**After:** `"ref": { "name": "my/setBounds", "hash": "f0cb85946ae1d671" }`, with
the hash the error gives, or no `hash` at all. Both load.

### 5. TypeScript: wider unions and new required fields

**Who:** code that switches over every `WrapperKind` or every `meshPrimitive`
shape, or that declares a whole `SetBoundsParams` or `MeshPrimitiveParams`.
Passing some of the params to `graph.add` still compiles.

**How it shows:**

```
error TS2739: Type '{ boundsMin: number[]; boundsMax: number[]; }' is missing the following properties from type 'SetBoundsParams': anchor, size
error TS2366: Function lacks ending return statement and return type does not include 'undefined'.
```

**Before:** `const p: SetBoundsParams = { boundsMin, boundsMax };`

**After:** `const p: Partial<SetBoundsParams> = { boundsMin, boundsMax };`

Add a case for `"applyRules"` to a `WrapperKind` switch, and for `"cylinder"`
and `"disc"` to a shape switch.

### 6. A custom node type may now share a name with a new node

**Who:** anyone who registered their own `splitBox`, `shellSplit`, `placeBox`,
`offsetBox`, `transformBox`, `pivotBox`, `boxContact`, `boxesToMesh`,
`repeatPoints`, `packBricks`, `brickConnectivity`, `pruneBoxes` or `applyRules`.

**How it shows:**

```
standardNode "splitBox": a node type with this name is already registered
```

**Fix:** rename yours, in the code and in the saved graphs that use it.

### 7. `smoothNormals` and `surfaceSample` accept an empty mesh

**Who:** code that relied on the error to notice a mesh with no triangles.

**How it shows:** there is no error; the output is empty. 0.18.0 failed with
`smoothNormals: input "in" has no 'poly' primitive of 3 or more vertices, ...`
or `surfaceSample: input has no triangles with non-zero area ...`.

**Before:** `try { await cook(graph) } catch { /* no surface */ }`

**After:** test `geo.primitiveCount === 0` on the mesh, or
`geo.pointCount === 0` on the result.

### 8. `primtype` string codes can change after `mergePrimitives`

**Who:** code that reads the raw `data` of the `primtype` column, and anyone
comparing stored `pcg cook --fingerprint` values.

**How it shows:** the decoded strings are the same, but their codes can differ,
because the column's default is now `"poly"` or `"polyline"` rather than `""`
when every input agrees. The fingerprint changed for 2 of the 98 graphs that
still cook: `basics-six-fold` and `basics-smooth-normals`.

**Before:** `primtype.data[i]`

**After:** `primtype.getString(i)`. Record new fingerprints after upgrading.

### 9. `pcg agents --check` fails until the block is rewritten

**Who:** projects that run it in CI. This happens on every upgrade.

**How it shows:** exit 1:

```
agents: AGENTS.md carries a PCG-TS agent-rules block that differs from the one PCG-TS 0.19.0 renders (an upgrade, or an edit inside the markers); run "npx pcg agents --write" and commit the result
```

**Fix:** `npx pcg agents --write`, then commit. Tested with the version set to
0.19.0 in a scratch copy.

### 10. Graphs saved by 0.19.0 may not load in 0.18.0

**Who:** teams or services running both versions.

**How it shows:** saving writes the new params at their defaults, and 0.18.0
refuses them:

```
node "box": unknown param "anchor" for type "setBounds"; valid params: boundsMin, boundsMax
node "m": unknown param "sides" for type "meshPrimitive"; did you mean "size"? valid params: shape, size, center, orientation, subdivisions, flip, normals
```

**Fix:** upgrade every reader before saving graphs with 0.19.0.

### 11. `filterByExpression` has a second output

**Who:** hosts that list a node's output pins and cook or draw every one, and
code that calls `filterByExpression.execute(...)` directly.

**How it shows:** a direct call returns `out` and `rest`; 0.18.0 returned `out`
only. A normal cook returns the same outputs as before.

**Fix:** skip pins whose metadata has `onDemand: true`.

### 12. A worker pool refuses items bound into `dataInput`

**Who:** a level with `bindPatches`, cooked by a `CookWorkerPool`, whose graph
reads items bound into a `dataInput` node.

**How it shows:** `world.update()` rejects, naming the node. In 0.18.0 the cook
ran as if the list were empty, with no error.

**Fix:** cook that level on the main thread (`bind` instead of `bindPatches`), or
send the data as ordinary params, such as positions in a `pointList`.

## Not reproduced

- **Bundled Node apps that use the cook worker pool.** The pool no longer names
  its Node worker file in a form bundlers recognise. A bundler that copied
  `entryNode.js` for a Node build would stop copying it. I had no such bundler
  to test with. If it affects you, pass your own `createWorker` to the pool.
- **GPU results.** The generated WGSL is identical for the 962 corpus field
  expressions that compile, but nothing was cooked on a GPU device.
