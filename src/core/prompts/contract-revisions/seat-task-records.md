# The first mate's own task-record tools

The Jcode exchange step needs both ends of an exchange recorded on the task's own timeline. The first mate could name `note_progress` and `report` in its instructions and its Jcode wake, but both were crewmate-only tools, so the seat's task record received only the lane row and no seat progress or report row.

On the captain's choice from the exchange review, the first mate's tool list gains its own `note_progress` and `report` tools (`src/core/orchestrator/seatRecordTools.ts`). Both take the task id or key as a required `task` parameter, write on that task's timeline as the first mate, and answer with the task's timeline receipt. `note_progress` writes one factual line; `report` writes a report row from the outcome-first report text, and neither changes a card, a wait, the task's lane, its outcome or its feed.

The tool list is two longer (`FIRSTMATE_TOOLS`), and the fixed context grows by about 150 tokens for the two descriptions and their parameters, bringing the fixed part to 21,815, under its 21,820 budget. No existing tool, prompt text, wake or parameter changes.
