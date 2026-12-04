/**
 * What `tests/workerNodes.test.ts` runs, in a browser page and in a Node
 * process alike: the documented modules beside this one, cooked on the main
 * thread and on the pool, plus the two worker modules that show how it goes
 * wrong and how a late registration goes right.
 *
 * It returns plain JSON. Outputs are compared as text holding every column's
 * exact bytes, so `pooled === local` is byte for byte.
 */
import { type CookResult, World, cook, deserializeGraph, diagnosticsOf, serializeGraph } from "pcg-ts";
import { type CookWorkerLike, CookWorkerPool, encodeOutputs } from "pcg-ts/worker";
import { BED } from "./lateNodes.js";
import { pool } from "./pool.js";
import { flowers, graph, world } from "./world.js";

export interface ProbeResult {
  /** Points the main-thread cook produced: an empty cook would make every comparison pass. */
  readonly points: number;
  readonly local: string;
  readonly pooled: string;
  /** The same graph under another seed, on the pool: must differ, or the comparison proves nothing. */
  readonly pooledOtherSeed: string;
  readonly worldCells: number;
  readonly worldLocal: string;
  readonly worldPooled: string;
  readonly lateLocal: string;
  readonly latePooled: string;
  readonly unknown: {
    readonly name: string;
    readonly message: string;
    readonly code: string | undefined;
    readonly valid: number | undefined;
  };
}

export interface ProbeWorkers {
  /** A worker without the app's nodes. */
  bare(): CookWorkerLike;
  /** A worker whose nodes register after an await. */
  late(): CookWorkerLike;
}

type Outputs = CookResult["outputs"];

/** Every column, topology array and tag, typed arrays as their type and bytes. */
function bytesOf(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    ArrayBuffer.isView(v)
      ? `${v.constructor.name}:${Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).join(",")}`
      : v,
  );
}

const outputBytes = (outputs: Outputs): string => bytesOf(encodeOutputs(outputs).encoded);

const worldBytes = (w: World): string =>
  w
    .cells("flowers")
    .map((cell) => `${cell.coord.join(",")} ${outputBytes(cell.outputs)}`)
    .sort()
    .join("\n");

export async function runProbe(workers: ProbeWorkers): Promise<ProbeResult> {
  const serialized = serializeGraph(graph);
  const local = (await cook(graph)).outputs;
  const item = local.points[0];
  const pooled = await pool.cook({ graph: serialized });
  const other = await pool.cook({ graph: serialized, seed: 99 });

  await world.update([0, 0, 0]);
  const unpooled = new World({ seed: 1, levels: [flowers] });
  await unpooled.update([0, 0, 0]);

  const bed = deserializeGraph({
    formatVersion: 1,
    seed: 3,
    nodes: [{ id: "bed", type: "subgraph", params: {}, ref: { name: BED } }],
    connections: [],
    outputs: [{ id: "bed", pin: "out", name: "points" }],
  });
  const latePool = new CookWorkerPool({ workers: 1, createWorker: workers.late });
  const lateLocal = (await cook(bed)).outputs;
  const latePooled = await latePool.cook({ graph: serializeGraph(bed) });

  const barePool = new CookWorkerPool({ workers: 1, createWorker: workers.bare });
  const err = await barePool.cook({ graph: serialized }).then(
    () => new Error("a worker without the node cooked the graph"),
    (e: Error) => e,
  );
  await Promise.all([pool.close(), latePool.close(), barePool.close()]);

  return {
    points: item.kind === "geometry" ? item.geo.pointCount : 0,
    local: outputBytes(local),
    pooled: outputBytes(pooled.outputs),
    pooledOtherSeed: outputBytes(other.outputs),
    worldCells: world.cells("flowers").length,
    worldLocal: worldBytes(unpooled),
    worldPooled: worldBytes(world),
    lateLocal: outputBytes(lateLocal),
    latePooled: outputBytes(latePooled.outputs),
    unknown: {
      name: err.name,
      message: err.message,
      code: diagnosticsOf(err)[0]?.code,
      valid: diagnosticsOf(err)[0]?.valid?.length,
    },
  };
}
