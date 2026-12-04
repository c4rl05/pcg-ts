// pool.ts, in Node.
import { Worker } from "node:worker_threads";
import { CookWorkerPool } from "pcg-ts/worker";

export const pool = new CookWorkerPool({
  createWorker: () => new Worker(new URL("./cookWorker.js", import.meta.url)),
});
