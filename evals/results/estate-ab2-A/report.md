# Eval report: estate-ab2-A

Generated 2026-10-25T12:18:46.204Z. Model `claude-sonnet-5`, Claude Code 2.1.310.
Progress: 6/6 slots.

> n = 5 runs per arm. A Wilson interval this wide detects only large effects; pass rates are not significance tests, and the gate is a go/stop rule, not a hypothesis test.

## Solved, per task and arm (Wilson 95%)

| task | A | pooled |
|---|---|---|
| estate-division | 5/5 (57%–100%) | 5/5 |
| **all** | **5/5** 100% (57%–100%) | |

## Paired by task


## Process metrics

| arm | runs | turns mean / median | tool calls | validate calls | validate fail rate | probe graphs | out tokens | wall min | read llms / docs / skills / graphs | caps hit |
|---|---|---|---|---|---|---|---|---|---|---|
| A | 5 | 67.4 / 63.0 | 66.4 | 2.0 | 10% | 0.0 | 60350.0 | 12.6 | 100% / 100% / 80% / 0% | – |

## Effort per arm — median [p25–p75]

| arm | runs | turns | tool calls | wall min | out tokens | validate calls | validate fail rate | probe graphs | read llms / docs / skills / graphs | caps hit | graph produced |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A | 5 | 63 [60–78] | 62 [59–77] | 11.4 [11.4–14.4] | 56594 [56593–65042] | 2 [2–2] | 10% | 0 [0–0] | 100% / 100% / 80% / 0% | – | 100% |

### turns per task (median)

| task | A |
|---|---|
| estate-division | 63/115 |

report.json carries every metric per task, not just turns. Where a budget applies it is printed after the slash: that is the budget the run ACTUALLY had (a task's own `budgets` replace the campaign caps, and the campaign's `taskBudgets` replace those), which is the only number the figure can be read against.

Contaminated after retry (excluded from rates): r1.estate-division.A

## none (one arm of a two-campaign A/B; compared by hand): **STOP**

- gate arms not in the campaign: , stripped; configure gate.baselineArms, gate.strippedArm and gate.strippedRefArm
