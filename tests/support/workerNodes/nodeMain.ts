/**
 * The Node half of `tests/workerNodes.test.ts`, run as its own process. The
 * bare worker is the pool's DEFAULT one, which is the worker an app gets in
 * Node when it passes no `createWorker`.
 */
import { Worker } from "node:worker_threads";
import { runProbe } from "./probe.js";

const result = await runProbe({
  bare: () => new Worker(new URL(import.meta.resolve("pcg-ts/worker/node"))),
  late: () => new Worker(new URL("./nodeLateCookWorker.js", import.meta.url)),
});
process.stdout.write(JSON.stringify(result));
