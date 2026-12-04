/** The browser half of `tests/workerNodes.test.ts`: runs the probe, leaves the result on the page. */
import { runProbe } from "./probe.js";

const page = globalThis as { probeResult?: unknown; probeError?: string };
runProbe({
  bare: () => new Worker(new URL("./bareCookWorker.js", import.meta.url), { type: "module" }),
  late: () => new Worker(new URL("./lateCookWorker.js", import.meta.url), { type: "module" }),
}).then(
  (result) => (page.probeResult = result),
  (err: unknown) => (page.probeError = String(err)),
);
