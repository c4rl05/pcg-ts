// Load the internal CPU resolver without adding it to the published API.
import assert from "node:assert/strict";
import { createServer } from "vite";

const server = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const { add, attribute, clamp, component, createPointCloud, evaluateField, length,
    mul, position, valueNoise, vec } = await server.ssrLoadModule("/src/index.ts");
  const { resolveOnAllowingNonFinite } = await server.ssrLoadModule("/src/nodes/util.ts");
  const geo = createPointCloud(65536);
  const p = geo.attrs.point.require("P").writable();
  const weights = geo.attrs.point.add("weight", "f32", 1, 0).writable();
  for (let i = 0; i < weights.length; i++) {
    p.set([i % 256 - 128, 0, (i >> 8) - 128], i * 3);
    weights[i] = (i % 113) / 113;
  }
  const radius = length(position());
  const noise = valueNoise({ seed: 7, frequency: 0.06 });
  const scale = f => clamp(add(mul(f, 1.4), -0.2), 0, 1);
  const cases = {
    "runtime scalar": scale(attribute("weight")),
    "vector length": scale(mul(radius, 0.008)),
    "shared noise": scale(mul(noise, noise)),
    "nested in vector": vec(scale(attribute("weight")), component(position(), 0), 0),
    "vector fallback": scale(attribute("P")),
  };
  const rows = [];
  for (const [name, field] of Object.entries(cases)) {
    const ordinary = () => evaluateField(field, { geo, domain: "point", seed: 7 }).data;
    const planned = () => resolveOnAllowingNonFinite(geo, "point", field, 7, "bench", "field").data;
    assert.deepEqual(planned(), ordinary());
    const times = [[], []];
    const paths = [ordinary, planned];
    global.gc?.();
    for (let i = 0; i < 41; i++) {
      for (const j of i % 2 ? [0, 1] : [1, 0]) {
        const start = performance.now();
        paths[j]();
        if (i >= 10) times[j].push(performance.now() - start);
      }
    }
    const [a, b] = times.map(t => t.sort((x, y) => x - y)[15]);
    rows.push({ name, ordinaryMs: a.toFixed(3), plannedMs: b.toFixed(3),
      savedPct: (100 * (1 - b / a)).toFixed(1) });
  }
  console.table(rows);
} finally {
  await server.close();
}
