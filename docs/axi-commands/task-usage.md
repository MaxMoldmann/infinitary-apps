# Task usage

`infinitary-task-axi usage` reports a task's usage facts for the software-factory hand-off (`src/core/tasks/taskUsageRead.ts`, `src/core/pi/taskUsageTool.ts`).
With no flag it reads the calling task from the task channel, as `report` and `progress` do; `--task <key>` reads one named task instead and exits non-zero naming an unknown key.
`--include-blockers` adds the direct tasks it waited on, so an ending task sums the work it waited for.
`--json` prints a JSON object with `durationSeconds` (the working lane's total in seconds), `elapsedSeconds` (created to closed or to now), `costUsd` (the summed estimate over priced ledger rows, or `null` when none was priced), `tokens` as `{up, cached, written, down, reasoning}` from the ledger's `input`, `cache_read`, `cache_write`, `output` and `reasoning` totals, and `models` (distinct model names); `tasks` lists the keys summed.
A token category no summed row reported is `null`, never `0`.
`--out <path>` writes the same JSON as UTF-8 inside the working copy or temporary folder.
Without `--json` it prints a short readable summary.
The time totals come from `taskTimeFrom`, as the task record's Timeline tab reads them, and the usage totals from the usage ledger's priced rows (`taskUsageTotals` in `src/core/storage/windowUsage.ts`), so the report agrees with the record.
On a computer that runs work the home answers the read through `inf:work:task-usage`.
