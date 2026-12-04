# Eval report: building-calibration

Generated 2026-10-28T04:06:31.365Z. Model `claude-sonnet-5`, Claude Code 2.1.312.
Progress: 3/3 slots.

> n = 3 runs per arm. A Wilson interval this wide detects only large effects; pass rates are not significance tests, and the gate is a go/stop rule, not a hypothesis test.

## Solved, per task and arm (Wilson 95%)

| task | A | pooled |
|---|---|---|
| building-plan | 3/3 (44%–100%) | 3/3 |
| **all** | **3/3** 100% (44%–100%) | |

## Paired by task


## Process metrics

| arm | runs | turns mean / median | tool calls | validate calls | validate fail rate | probe graphs | out tokens | wall min | read llms / docs / skills / graphs | caps hit |
|---|---|---|---|---|---|---|---|---|---|---|
| A | 3 | 57.0 / 55.0 | 56.0 | 2.7 | 13% | 0.0 | 88032.0 | 17.0 | 100% / 100% / 100% / 0% | – |

## Effort per arm — median [p25–p75]

| arm | runs | turns | tool calls | wall min | out tokens | validate calls | validate fail rate | probe graphs | read llms / docs / skills / graphs | caps hit | graph produced |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A | 3 | 55 [45–71] | 54 [44–70] | 16.4 [15.0–19.6] | 85329 [79303–99464] | 3 [2–3] | 13% | 0 [0–0] | 100% / 100% / 100% / 0% | – | 100% |

### turns per task (median)

| task | A |
|---|---|
| building-plan | 55/120 |

report.json carries every metric per task, not just turns. Where a budget applies it is printed after the slash: that is the budget the run ACTUALLY had (a task's own `budgets` replace the campaign caps, and the campaign's `taskBudgets` replace those), which is the only number the figure can be read against.

## none (single-arm calibration; read by hand): **STOP**

- gate arms not in the campaign: , stripped; configure gate.baselineArms, gate.strippedArm and gate.strippedRefArm
