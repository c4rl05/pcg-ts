import { expect, it } from "vitest";
import { prepareFacetDepth } from "../demos/eiffel/summit.js";
import { landingSteps, spiralIndex, spiralSlots } from "../demos/eiffel/stairs.js";

it("matches the original plane distances on facets, edges and repeated rings", () => {
  const rings = [[0, 3], [1, 3], [1, 3], [3, 2], [4, 0]] as const;
  for (const sides of [3, 8, 32]) {
    const depthAt = prepareFacetDepth(rings, sides);
    const c = Math.cos(Math.PI / sides);
    for (const y of [-1, 0, 1, 1.25, 3, 4, 5]) {
      for (const radius of [0, 3 * c - 1e-12, 3 * c, 3 * c + 1e-12, 3]) {
        for (const angle of [0, Math.PI / sides, 2.3]) {
          const x = radius * Math.cos(angle), z = radius * Math.sin(angle);
          let expected = Math.min(y, 4 - y);
          for (let k = 0; k < sides; k++) {
            const t = (2 * Math.PI * (k + 0.5)) / sides;
            const out = x * Math.cos(t) + z * Math.sin(t);
            for (let j = 1; j < rings.length; j++) {
              const [y0, r0] = rings[j - 1]!, [y1, r1] = rings[j]!;
              const dy = y1 - y0, dr = (r1 - r0) * c;
              const length = Math.hypot(dy, dr);
              if (length) expected = Math.min(expected, (dr * (y - y0) - dy * (out - r0 * c)) / length);
            }
          }
          expect(depthAt([x, y, z])).toBe(expected);
        }
      }
    }
  }
});

it("keeps the prepared planes local to each cupola", () => {
  const rings: [number, number][] = [[0, 1], [10, 1]];
  const first = prepareFacetDepth(rings, 4);
  rings[0][1] = rings[1][1] = 3;
  const second = prepareFacetDepth(rings, 8);
  expect(first([2, 5, 0])).toBeLessThan(0);
  expect(second([2, 5, 0])).toBeGreaterThan(0);
});

it("matches a linear step scan at rail endpoints, on landings and inside the boundary tolerance", () => {
  for (const n of [1, 7, 48, 173]) {
    for (const landings of [undefined, { every: 1, span: 2 }, { every: 6, span: 3, headClear: 8 }]) {
      const index = spiralIndex(n, landings);
      const after = landingSteps(n, landings);
      const starts = Array.from({ length: n }, (_, i) =>
        i + (landings?.span ?? 0) * after.filter(k => k < i + 1).length);
      expect(index.slots).toBe(spiralSlots(n, landings));
      expect(starts.map((_, i) => index.slotOf(i + 1))).toEqual(starts);
      for (let slot = -1; slot <= index.slots + 1; slot++) {
        for (const delta of [-1e-8, 0, 1e-10, 1e-9, 2e-9, 0.5]) {
          const u = slot + delta;
          expect(index.climbed(u)).toBe(starts.filter(s => s < u - 1e-9).length);
        }
      }
    }
  }
});
