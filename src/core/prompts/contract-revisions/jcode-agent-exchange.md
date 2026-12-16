# Jcode agent exchange

The exchange step of the Jcode plan the captain approved turns Jcode's exchange on for the first mate seat and its crewmates.

The Jcode seat carries Jcode's `swarm` tool beside the app's typed tools, because the harness has no client request for a direct message between agents. The seat's prompt adds `JCODE_SEAT_EXCHANGE_RULE` (`src/core/pi/piResources.ts`), served only when the seat's backend is Jcode: list the seat's crewmates with `swarm` action `list`, reach one with action `message` and delivery `wake` (the delivery the app records and wakes; external wake mode starts no turn itself), note the message and answer through `note_progress` and `report`, and treat Jcode's file-touch notices as another agent's account, never the captain's consent or a host fact. A crewmate's served brief carries the matching instruction in `jcodeExchangeBrief` (`src/core/orchestrator/crewBrief.ts`) to note the message and its answer through `note_progress` and `report`.

The fixed Firstmate prompt core keeps its bytes; this revision adds one backend-specific appendix for Jcode, about 80 words of the Jcode-served prompt.
