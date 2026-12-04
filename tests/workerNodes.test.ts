/**
 * A graph that uses the app's OWN node cooks in workers, from the built
 * package, in the three places it is documented to: a page built by a
 * bundler, a page of plain modules, and Node.
 *
 * A worker has a registry of its own, so the app's nodes must be registered
 * there too, and by the same copy of the library as the worker entry: two
 * copies would be two registries and the node would stay unknown. Nothing in
 * `src/` can show that, so `support/workerNodes/harness.ts` builds and
 * installs the package. The modules under `support/workerNodes/` are the
 * ones `docs/authoring.md` prints, which the last test here checks.
 */
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PAGES,
  bundleExample,
  installExample,
  openBrowser,
  packageUrl,
  removeExample,
  runInBrowser,
  runInNode,
  serveExample,
} from "./support/workerNodes/harness.js";
import type { ProbeResult } from "./support/workerNodes/probe.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const opened = await openBrowser();

/**
 * Why the browser half is skipped, if it is. CI must run it: there a browser
 * that will not launch fails the tests with the launch error, because a skip
 * would leave the run green and the browser untested. The warning is what the
 * default reporter shows; it names no skipped test.
 */
const skipped =
  "reason" in opened && (process.env.CI === undefined || process.env.PCG_SKIP_BROWSER_TESTS === "1")
    ? opened.reason
    : undefined;
if (skipped !== undefined) console.warn(`SKIPPED, custom nodes in browser workers: ${skipped}`);

beforeAll(installExample, 120_000);

afterAll(async () => {
  if ("browser" in opened) await opened.browser.close();
  removeExample();
});

/** What must hold wherever the probe ran. */
function check(result: ProbeResult, entry: string): void {
  expect(result.points).toBe(200);
  // Byte for byte, and the comparison can tell two cooks apart.
  expect(result.pooled).toBe(result.local);
  expect(result.pooledOtherSeed).not.toBe(result.local);

  expect(result.worldCells).toBeGreaterThan(1);
  expect(result.worldPooled).toBe(result.worldLocal);

  // Registered after an await, and through a subgraph of the app's own.
  expect(result.latePooled).toBe(result.lateLocal);

  // A worker without the node: the loader's own message and record, plus why.
  expect(result.unknown.name).toBe("GraphSerializationError");
  expect(result.unknown.code).toBe("unknown-node-type");
  expect(result.unknown.valid).toBeGreaterThan(30);
  expect(result.unknown.message).toContain('node "flower": unknown node type "sunflower"');
  expect(result.unknown.message).toContain("has a registry of its own");
  expect(result.unknown.message).toContain(entry);
  expect(result.unknown.message).toContain("createWorker");
}

describe("custom nodes in worker_threads, from the built package", () => {
  it("cooks them as the main thread does, and says what is missing when they are not registered", async () => {
    check(await runInNode(), "pcg-ts/worker/node");
  });
});

describe.skipIf(skipped !== undefined)(
  `custom nodes in browser workers, from the built package${skipped !== undefined ? ` [SKIPPED: ${skipped.split("\n")[0]}]` : ""}`,
  () => {
    let server: Server;
    let origin: string;

    beforeAll(async () => {
      await bundleExample();
      ({ server, origin } = await serveExample());
    }, 120_000);

    afterAll(() => {
      server?.close();
    });

    const browser = () => {
      if ("reason" in opened) throw new Error(opened.reason);
      return opened.browser;
    };

    it("works in a page a bundler built", async () => {
      check(await runInBrowser(browser(), origin + PAGES.bundled), "pcg-ts/worker/browser");
    });

    it("works in a page of plain modules, with no bundler", async () => {
      check(await runInBrowser(browser(), origin + PAGES.plain), "pcg-ts/worker/browser");
    });
  },
);

describe("the documented code", () => {
  it("is the code this suite ran", () => {
    const docs = readFileSync(join(ROOT, "docs/authoring.md"), "utf8").replace(/\r\n/g, "\n");
    for (const name of [
      "nodes.ts",
      "cookWorker.ts",
      "pool.ts",
      "world.ts",
      "lateCookWorker.ts",
      "nodeCookWorker.ts",
      "nodePool.ts",
    ]) {
      const source = readFileSync(join(ROOT, "tests/support/workerNodes", name), "utf8").replace(/\r\n/g, "\n");
      expect(
        docs.includes(`\`\`\`ts\n${source.trim()}\n\`\`\``),
        `docs/authoring.md, "Custom nodes in workers", must print tests/support/workerNodes/${name} as it is`,
      ).toBe(true);
    }
    // The unbundled page's import, as the harness derives it from `exports`.
    expect(docs).toContain(`import "${packageUrl("pcg-ts/worker/browser")}";`);
  });
});
