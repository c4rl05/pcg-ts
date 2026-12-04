// pool.ts: a pool of those workers, on the main thread.
import { CookWorkerPool } from "pcg-ts/worker";

export const pool = new CookWorkerPool({
  createWorker: () => new Worker(new URL("./cookWorker.js", import.meta.url), { type: "module" }),
});
