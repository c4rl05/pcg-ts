/**
 * The witness list in `registerAll.ts` against the files that register a
 * standard node. A module missing from it breaks nothing here, where modules
 * run in import order; it breaks the BUILT package, and only when the chunks
 * happen to fall in the wrong order, which any new entry can cause.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ensureStandardNodesRegistered } from "./registerAll.js";

const SRC = fileURLToPath(new URL("..", import.meta.url));

it("every module that exports a standard node has a witness", () => {
  const witnesses = readFileSync(`${SRC}/nodes/registerAll.ts`, "utf8");
  const defining = ["nodes", "spawn", "runtime"].flatMap((dir) =>
    readdirSync(`${SRC}/${dir}`)
      .filter((f) => f.endsWith(".ts") && !/\.(test|testsupport)\.ts$/.test(f))
      .filter((f) => /^export const \w+ = standardNode[<(]/m.test(readFileSync(`${SRC}/${dir}/${f}`, "utf8")))
      .map((f) => (dir === "nodes" ? `./${f}` : `../${dir}/${f}`)),
  );
  // Guard the scan: an empty list passes.
  expect(defining.length).toBeGreaterThan(30);
  const missing = defining.filter((f) => !witnesses.includes(`from "${f.replace(/\.ts$/, ".js")}"`));
  expect(missing, "add one exported node of each to MODULE_WITNESSES in src/nodes/registerAll.ts").toEqual([]);
  expect(() => ensureStandardNodesRegistered()).not.toThrow();
});
