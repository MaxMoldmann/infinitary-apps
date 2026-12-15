# The Jcode client

Jcode is the second agent runtime the Jcode plan admits, behind its own fence in `src/core/jcode/`.
The captain approved that plan on the INA-7 card (2026-12-07); `docs/architecture.md` §14 records the decision.
Only the first step is built: a crewmate's rolling session on a private instance of its own.
The account Jcode signs in, the first mate's seat, the exchange between agents and shipping the binary are later steps of the same plan.

## The dev switch

`INFINITARY_JCODE=1` in an unpackaged checkout admits the backend: `startHomeSessionFactories` then registers its factory (`src/core/session/homeSessionFactories.ts`), and the factory refuses every open without it.
A packaged build never sets it, and the session is reached by no provider row, no routing and no account.

## The private instance

`launchInstance()` starts the daemon under the home below, and each session dials that instance's own socket with `JcodeClient.connect({ socketPath })`: the person's own running Jcode is never dialled, since attaching to it would share their sessions.
One connection carries one attached session and its custom-tool callbacks, which an attach or create on it clears, so sessions of one task share the daemon but each has a connection of its own.
The instance gets its own home under the app's data (`userData/dev/jcode`), 0700, one home per task owner (`jcodeTaskHome`): a resumed conversation finds the store its token names, and sessions of different tasks never share a daemon, because a daemon fixes its environment at launch and its bash carries that task's commit name and command search path.
The instance inherits no provider login, so it cannot spend an account the app does not account for.
Telemetry is off twice: `JCODE_NO_TELEMETRY=1` in the instance's environment and the home's `no_telemetry` marker.
Wakes are `external`, so nothing in the instance starts a turn on its own.

The home's `config.toml` turns off the runtime's automatic tool handoff (`[tools] auto_background_timeout_ms = 0`).
Left at its 3-second default, a slow call would move to the background and the model would carry on without its result; the app's own tools answer in the turn they were called from.

## Tools

Each bound tool from `src/core/session/tools.ts` becomes a Jcode custom tool with the same name, description and JSON Schema (`jcodeTools.ts`).
Jcode's own `read`, `bash`, `edit` and `write` stay enabled for a crewmate; its swarm, browser, schedule, memory, todo and search tools stay off, because the app owns those capabilities as typed tools and they would start work outside the task, the worktree and the record.
A fenced unsafe data reader is served only its app's own tools: Jcode's `read`, `bash`, `edit` and `write` stay off for it, because they include a shell and a fenced session has none (`docs/agents-reach.md`).
A tool's pictures and structured details do not cross: a Jcode tool result is one text answer.

A custom tool's callback may not outlive **60 seconds** - the SDK's own ceiling (`timeoutMs` 1..60000, default 60000), measured on INA-9 with a call held past it.
A call still running then is reported to the model as the tool error `SDK tool callback timed out`, and the turn carries on; the deadline is not raised, and the app's slower tools must answer inside it.

## The conversation

One session per role session, on one instance (`jcodeSession.ts`): a rolling record keeps its own conversation and a resume token names it, `jcode:<daemon session id>`, read by `crewmateResume`.
A token another backend wrote starts a fresh conversation rather than failing the resume.
A changed served instruction starts a new conversation, as it does on Claude, because Jcode fixes a session's system prompt at creation.

The record is the app's own copy in the Pi session dialect, read by the one reader (`src/core/storage/sessionReader.ts`): its history at each turn's end, and the stream's tool calls, in a file named for the session under the task's sessions folder.
Jcode's own store is never read by the app.

A steer is a soft interrupt with a client id, so a delivered message is known from `soft_interrupt_injected`; the session keeps each steer it sent and hands back, at the turn's end, the ones no such event named, as `takeUndeliveredSteers`.
A stop is the daemon's `cancel`.
The app's own safe stop refuses the app-bound tools the model asks for once it stands, answering them with the blocked words, and cuts the turn when the calls already running have finished.
Jcode's own `read`, `bash`, `edit` and `write` are not refused while the stop stands.

## The catalogue

The daemon lists every model of every provider it knows, available or not, as bare ids - `claude-opus-5-5`, `openai/gpt-oss-120b`, `accounts/fireworks/models/kimi-k2p5` - and `runtime_info` reports the provider serving the session beside its routes.
Some ids carry a bracket suffix for a variant, such as `claude-opus-4-6[1m]` and `gpt-5.6-pro[web]`, so the app reads an id as one opaque string and never trims it.
The app's own model identity, routing and burn stay on Pi until the account step maps them (`docs/routing.md`, `docs/model-lists.md`).

## Refusals that become a failed turn

The daemon reports a turn's failure in `turn_stopped`'s own words, and the app's session reports them as `turn_failed` for its owner, with no typed cut-off: a provider refusal carries the provider's status and error body, which the one prose classifier reads (`src/shared/authFailure.ts`), and an interrupted turn is the app's own cut, reported to nobody as a failure.

## What is not built

No account, no provider row, no routing, no quota read, no model mapping, and no place for the first mate's seat or the exchange between agents.
Nothing of the app's existing providers, accounts, catalogue or quota reads changes: they stay on Pi.
