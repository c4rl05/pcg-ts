// npm run build && npm run bench:compact [-- dist [pattern-name]]
// Time the entire gather including validation, new columns and copying.
// Reach the internal helper in a built chunk without adding a public export.
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cpus } from "node:os";

const dist = resolve(process.argv[2] ?? "dist");
const moduleURL = file => pathToFileURL(resolve(dist, file)).href;
const { createPointCloud } = await import(moduleURL("index.js"));
const chunk = readdirSync(dist).find(file =>
  /^chunk-.*\.js$/.test(file) && readFileSync(resolve(dist, file), "utf8").includes("function gatherPoints("));
if (!chunk) throw Error("Build first and check the location of gatherPoints");
const { gatherPoints } = await import(moduleURL(chunk));

const n = 46, count = n ** 3, half = Math.floor(count / 2);
const cloud = createPointCloud(count);
for (const attr of cloud.attrs.point) {
  const data = attr.writable();
  for (let i = 0; i < data.length; i++) data[i] = i + 1;
}
const cases = [];
function pattern(name, indices) {
  if (process.argv[3] && name !== process.argv[3]) return;
  let runs = 0;
  for (let i = 0; i < indices.length; i++) {
    if (!i || indices[i] !== indices[i - 1] + 1) runs++;
  }
  const out = gatherPoints(cloud, indices);
  if (out.pointCount !== indices.length) throw Error(name + " count");
  for (const attr of cloud.attrs.point) {
    const src = attr.data, dst = out.attrs.point.require(attr.name).data, ts = attr.tupleSize;
    for (let j = 0; j < indices.length; j++) {
      for (let k = 0; k < ts; k++) {
        if (dst[j * ts + k] !== src[indices[j] * ts + k]) throw Error(name + " " + attr.name);
      }
    }
  }
  cases.push({ name, indices, runs, times: [] });
}
const map = fn => {
  const indices = [];
  for (let i = 0; i < half; i++) indices.push(fn(i));
  return indices;
};
const grid = [];
for (let i = 0; i < count; i++) {
  const x = 2 * (i % n) + 1 - n, y = 2 * (Math.floor(i / n) % n) + 1 - n;
  if (Math.floor(i / (n * n)) % 2 && x * x + y * y >= 36) grid.push(i);
}
pattern("grid", grid);
pattern("contiguous", map(i => i + 100));
for (const width of [8, 32, 64, 128, 256, 1024]) {
  pattern("blocks " + width, map(i => i + Math.floor(i / width) * width));
}
pattern("reordered blocks", map(i => (Math.floor(half / 512) - Math.floor(i / 512)) * 512 + i % 512));
pattern("cluster then sparse", map(i => i < half / 2 ? i : i * 2));
pattern("alternating", map(i => 2 * i));
pattern("repeated", map(i => i >> 1));
let state = 42;
const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
pattern("random filter", map(i => 2 * i + (random() >>> 31)));
pattern("random order", map(() => random() % count));

if (!cases.length) throw Error("Unknown selection pattern");
let checksum = 0;
for (let round = 0; round < 42; round++) {
  for (let i = 0; i < cases.length; i++) {
    const { indices, times } = cases[(i + round) % cases.length];
    const start = performance.now();
    const out = gatherPoints(cloud, indices);
    const elapsed = performance.now() - start;
    checksum += out.attrs.point.require("seed").get(round);
    if (round >= 11) times.push(elapsed);
  }
}
console.log(process.version, cpus()[0].model, "median ms per gather, checksum", checksum);
console.table(cases.map(({ name, indices, runs, times }) => ({
  name, selected: indices.length, runs, ms: +times.sort((a, b) => a - b)[15].toFixed(4),
})));
