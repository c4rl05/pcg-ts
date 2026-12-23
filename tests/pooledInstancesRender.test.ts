/**
 * `PooledInstances` IN PIXELS: one draw per asset has to give the picture that
 * one mesh per piece gives, in both renderers, through every step a pool goes
 * through. The unit suite in `src/three` covers what is written into a record;
 * this is the only one that runs the shaders which read it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, browserSuiteName, openHarness, probeBrowser } from "./support/instanceChannelHarness.js";
import type { PooledResult, StepResult } from "./support/pooledInstancesPage.js";

const PROBE = probeBrowser();
const TIMEOUT = 180_000;

describe.skipIf("reason" in PROBE)(browserSuiteName("pooled instances draw what separate meshes draw", PROBE), () => {
  let harness: Harness<{ sabotage: boolean }, PooledResult>;
  let clean: PooledResult;
  let sabotaged: PooledResult;
  beforeAll(async () => {
    harness = await openHarness("pooledInstancesPage.ts");
    // Every asset has a second mesh here, and they take turns at being hidden.
    clean = await harness.run({ sabotage: false }).catch((err: unknown) => {
      // What the driver said is on the console, and the number alone says nothing.
      throw new Error(`${String(err)}\n${harness.console.map((l) => l.text).slice(0, 12).join("\n")}`);
    });
    sabotaged = await harness.run({ sabotage: true });
  }, TIMEOUT);
  afterAll(async () => harness?.close());

  const wrong = (steps: readonly StepResult[]): StepResult[] => steps.filter((s) => s.different > s.covered * 0.01 || (s.name !== "empty" && s.covered < 900));

  it("WebGL, two renderers taking turns", () => {
    expect(wrong(clean.webgl["renderers taking turns"]!)).toEqual([]);
  });

  for (const look of ["normals", "shaped", "shadows", "data"]) {
    it(`WebGL, ${look}`, () => {
      expect(clean.webgl[look]).toHaveLength(8);
      expect(wrong(clean.webgl[look]!)).toEqual([]);
    });
    it(`WebGPU, ${look}`, (ctx) => {
      if (clean.skipped !== undefined) ctx.skip(clean.skipped);
      expect(clean.webgpu[look]).toHaveLength(8);
      expect(wrong(clean.webgpu[look]!)).toEqual([]);
    });
    it(`WebGPURenderer on WebGL, ${look}`, () => {
      expect(clean.fallback[look]).toHaveLength(8);
      expect(wrong(clean.fallback[look]!)).toEqual([]);
    });
  }

  it("can tell: against joints a little further on, the pictures differ", () => {
    for (const run of [sabotaged.webgl, sabotaged.webgpu, sabotaged.fallback]) {
      for (const steps of Object.values(run)) expect(steps.find((s) => s.name === "grown")!.different).toBeGreaterThan(1000);
    }
  });

  it("closed the gaps, and the page raised no error", () => {
    const [closed] = clean.webgl.normals!.filter((s) => s.name === "gaps closed");
    expect(closed!.drawn).toBeLessThanOrEqual(closed!.live * 1.25);
    expect(harness.errors).toEqual([]);
  });
});
