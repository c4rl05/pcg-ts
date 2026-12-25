# CPU benchmarks

Run these from the repository root after installing development dependencies.
Use the same Node version and machine, keep the machine otherwise idle and run
one command at a time. These commands bundle source directly, so neither
checkout needs a prebuilt dist directory.

```sh
npm run bench:filter:gc -- --rounds 6 --json filter.json
npm run bench:graphs -- --rounds 2 --json graphs.json
```

For a comparison, point `--baseline` at another checkout or an extracted
source tree containing `src/`. Both revisions use this checkout's demos,
fixtures and benchmark code. Use an even number of rounds to balance order.
The default is two rounds with a baseline or one without.

```sh
npm run bench:graphs -- --baseline ../previous --case eiffel-fresh --case eiffel-height --rounds 4 --json eiffel.json
npm run bench:filter:gc -- --baseline ../previous --case filtered --rounds 6 --json filtered.json
```

Use `--case` repeatedly to select workloads. Without it, the graph suite
runs every file in `docs/graphs.json`, every demo mode and the rig edits.
The full comparison takes several minutes. JSON is rewritten after each
completed case. Use a new filename for each experiment.

| Workload | Warmup passes | Measured passes |
| --- | ---: | ---: |
| Individual corpus filenames and `{brick,eiffel,galaxy,lanterns}-fresh` | 10 | 12 |
| `{corpus,brick,eiffel,galaxy,lanterns}-cached` | 120 | 600 |
| `eiffel-seed`, `eiffel-height`, `brick-assetId`, `brick-storeyHeight`, `lanterns-assetId`, `rig-cableRadius`, `rig-tubeSides` | 20 | 80 |
| Fantasynth `grid`, `filtered`, `varying`, `dense` | 60 | 720 |

Each case, revision and round gets a separate Node process. A round runs
the revisions sequentially, reversing their order on the next round.
Fresh passes construct a new graph every time, including warmup. Cached
passes retain the graph and require zero node executions. The cached corpus
holds all graphs in one process and visits each once per pass. Edits alternate
two parameter values on the same graph. The filter changes the graph seed
every cook. The varying case cycles through 10³, 22³ and 46³ grids.
The dense case also requests all the output attribute buffers.

## Reading the results

- Per-process cook times are in milliseconds. The graph suite excludes
  construction and parameter setters from individual times. Filter timing
  includes setting the seed. Wall time and GC cover the entire measured loop.
  The scripts force GC only outside the loop and drain pending GC entries.
- The summary gives the median of each process statistic. Compare the
  individual rounds too, especially if the direction changes. A p95 from
  12 observations is the maximum, so avoid interpreting it as a stable tail.
- For fresh corpus cost, sum the per-graph means within each round, then
  take the median of those sums. This estimates one pass over independently
  warmed graphs. It is different from a single process loading the corpus in
  sequence. Do not sum peak RSS or heap snapshots from separate processes.
- Memory snapshots report heap and ArrayBuffer bytes after forced collection.
  The final result is retained for verification. Peak RSS is in KiB and
  includes startup and warmup. GC totals are observed durations in ms,
  not a measurement of application pause time alone.
- A separate instrumented process counts explicit typed-array constructors
  that allocate backing storage. Counts exclude views, implicit slices,
  JS objects and engine internals. The census averages a complete edit or
  filter cycle. Cached corpus counts are per graph. Timed processes never
  install the counters. The suite compares final output hashes across
  revisions and against the census after measurement.
- The filter benchmark measures the CPU workload only. It does not run
  Fantasynth's renderer or animated modifiers.

Run `node --expose-gc --test scripts/lib/benchmark.test.mjs` for harness tests.
