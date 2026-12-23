/**
 * Read a cook's declared outputs by name, or say which page asked for one the
 * graph did not produce.
 */
import { type CellOutputs, type Geometry, type InstanceBatch, isDeviceResidentInstances } from "pcg-ts";

/** The batches of the first instances under `name` that the CPU can read. `page` begins the error. */
export function batchesOf(outputs: CellOutputs, name: string, page: string): readonly InstanceBatch[] {
  for (const item of outputs[name] ?? []) {
    if (item.kind === "instances" && !isDeviceResidentInstances(item)) return item.batches;
  }
  throw new Error(`${page}: the graph produced no "${name}"`);
}

/** The first geometry under `name`. `page` begins the error. */
export function geometryOf(outputs: CellOutputs, name: string, page: string): Geometry {
  for (const item of outputs[name] ?? []) if (item.kind === "geometry") return item.geo;
  throw new Error(`${page}: the graph produced no "${name}"`);
}
