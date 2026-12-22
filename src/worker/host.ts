/**
 * The cook worker's brain, transport-agnostic: give it a `post` function
 * and feed it `MainToWorkerMessage`s. The Node (`entryNode`) and browser
 * (`entryBrowser`) entries are thin glue around it, so both environments
 * run exactly this code.
 *
 * Importing this module REGISTERS the shipped vocabulary — the full
 * standard node library, every primitive and the rig nodes — the same side-effect
 * imports the CLI entry performs, and for the same reason: names are
 * resolved inside `deserializeGraph` against a global registry, so a
 * worker that forgot them would reject every graph it was sent. It never
 * imports `three` (a worker cannot touch the render device; its instance
 * outputs are CPU batches by design).
 */
import "../index.js";
import "../primitives/index.js";
import "../rig/index.js";
import { cook, type Graph } from "../graph/index.js";
import type { Diagnostic } from "../diagnostics/index.js";
import { GraphSerializationError, deserializeGraph, type SerializedGraph } from "../nodes/serialize.js";
import { applyParamPatches } from "../runtime/patches.js";
import {
  encodeError,
  encodeOutputs,
  type MainToWorkerMessage,
  type WorkerToMainMessage,
} from "./protocol.js";

interface GraphEntry {
  readonly json: SerializedGraph;
  /** Deserialized lazily on first cook, so a bad graph fails a COOK (with the full library error) rather than a fire-and-forget register. */
  graph?: Graph;
}

/** What to do about a name this worker's registry does not hold; appended to the loader's own message. */
const UNREGISTERED_IN_WORKER =
  "this graph was loaded in a cook worker, which has a registry of its own: it holds the standard nodes, the shipped primitives and the rig nodes, " +
  "and not what your app registered on the main thread. If the name is one of yours, import the module that registers it in the worker too, " +
  'before "pcg-ts/worker/browser" (or "pcg-ts/worker/node"), and start that worker module from CookWorkerPool\'s createWorker; ' +
  'see "Custom nodes in workers" in docs/authoring.md';

/**
 * Load a graph, and when it names a node type or subgraph this worker does
 * not know, say why that happens here. The loader's records keep their code,
 * `didYouMean` and every other field; only the first such record's message
 * grows, and the error's own message stays the records' messages joined.
 */
function loadGraph(json: SerializedGraph): Graph {
  try {
    return deserializeGraph(json);
  } catch (err) {
    if (!(err instanceof GraphSerializationError)) throw err;
    const at = err.diagnostics.findIndex(
      (d) => d.code === "unknown-node-type" || d.code === "unknown-subgraph",
    );
    if (at < 0) throw err;
    const records: Diagnostic[] = [...err.diagnostics];
    records[at] = { ...records[at], message: `${records[at].message}. ${UNREGISTERED_IN_WORKER}` };
    throw new GraphSerializationError(records.map((r) => r.message).join("\n"), records);
  }
}

/**
 * Create the message handler for one worker. `post` sends a message back
 * to the pool; its second argument is the transfer list (already-sliced
 * buffers — see `encodeOutputs`).
 *
 * Cooks are processed strictly in arrival order on a serial chain: the
 * pool sends one cook at a time per worker, and the chain keeps even a
 * misbehaving caller from interleaving two cooks on one graph instance.
 */
export function createCookWorkerHost(
  post: (msg: WorkerToMainMessage, transfer: ArrayBuffer[]) => void,
): (msg: MainToWorkerMessage) => void {
  const graphs = new Map<string, GraphEntry>();
  let chain: Promise<void> = Promise.resolve();
  let sawCook = false;

  async function handleCook(
    msg: Extract<MainToWorkerMessage, { t: "cook" }>,
  ): Promise<void> {
    try {
      const entry = graphs.get(msg.key);
      if (entry === undefined) {
        throw new Error(
          `cook worker: no graph is registered under key "${msg.key}"; the first cook of a key must carry the serialized graph (CookWorkerPool does this automatically — seeing this from the pool is a bug worth reporting)`,
        );
      }
      if (entry.graph === undefined) entry.graph = loadGraph(entry.json);
      const graph = entry.graph;
      applyParamPatches(graph, msg.patches, "cook patches");
      if (msg.seed !== undefined) graph.setSeed(msg.seed);
      const t0 = performance.now();
      // No yield budget: the cook owns this thread, and yielding would
      // only stretch the wall time. Cancellation is the pool's business
      // (an aborted cook's result is dropped on the main side).
      const result = await cook(graph, msg.outputs !== undefined ? { outputs: msg.outputs } : {});
      const t1 = performance.now();
      const { encoded, transfer } = encodeOutputs(result.outputs);
      const encodeMs = performance.now() - t1;
      post(
        {
          t: "ok",
          id: msg.id,
          outputs: encoded,
          stats: {
            cooked: result.stats.cooked,
            cached: result.stats.cached,
            cookMs: t1 - t0,
            encodeMs,
          },
        },
        transfer,
      );
    } catch (err) {
      post({ t: "err", id: msg.id, error: encodeError(err) }, []);
    }
  }

  const handle = (msg: MainToWorkerMessage): void => {
    if (msg.t === "release") {
      graphs.delete(msg.key);
    } else if (msg.t === "resend") {
      // The pool posts one cook at a time, so before `ready` there was at
      // most one: having seen any cook means having seen this one.
      if (!sawCook) handle(msg.cook);
    } else {
      sawCook = true;
      if (msg.graph !== undefined) graphs.set(msg.key, { json: msg.graph });
      chain = chain.then(() => handleCook(msg));
    }
  };
  return handle;
}
