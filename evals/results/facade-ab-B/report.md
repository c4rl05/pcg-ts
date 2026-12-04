# Eval report: facade-ab-B

Generated 2026-10-25T15:07:00.661Z. Model `claude-sonnet-5`, Claude Code 2.1.310.
Progress: 6/6 slots.

> n = 5 runs per arm. A Wilson interval this wide detects only large effects; pass rates are not significance tests, and the gate is a go/stop rule, not a hypothesis test.

## Solved, per task and arm (Wilson 95%)

| task | B | pooled |
|---|---|---|
| facade-windows | 5/5 (57%–100%) | 5/5 |
| **all** | **5/5** 100% (57%–100%) | |

## Paired by task


## Process metrics

| arm | runs | turns mean / median | tool calls | validate calls | validate fail rate | probe graphs | out tokens | wall min | read llms / docs / skills / graphs | caps hit |
|---|---|---|---|---|---|---|---|---|---|---|
| B | 5 | 58.8 / 54.0 | 57.8 | 2.6 | 15% | 0.0 | 65906.0 | 13.6 | 100% / 100% / 100% / 0% | – |

## Effort per arm — median [p25–p75]

| arm | runs | turns | tool calls | wall min | out tokens | validate calls | validate fail rate | probe graphs | read llms / docs / skills / graphs | caps hit | graph produced |
|---|---|---|---|---|---|---|---|---|---|---|---|
| B | 5 | 54 [48–63] | 53 [47–62] | 14.4 [12.6–15.0] | 64693 [60231–74454] | 2 [2–3] | 15% | 0 [0–0] | 100% / 100% / 100% / 0% | – | 100% |

### turns per task (median)

| task | B |
|---|---|
| facade-windows | 54/120 |

report.json carries every metric per task, not just turns. Where a budget applies it is printed after the slash: that is the budget the run ACTUALLY had (a task's own `budgets` replace the campaign caps, and the campaign's `taskBudgets` replace those), which is the only number the figure can be read against.

Contaminated after retry (excluded from rates): r2.facade-windows.B

## none (one arm of a two-campaign A/B; compared by hand): **STOP**

- gate arms not in the campaign: , stripped; configure gate.baselineArms, gate.strippedArm and gate.strippedRefArm
