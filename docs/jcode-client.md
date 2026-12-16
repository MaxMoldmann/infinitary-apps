# The Jcode client

Jcode is the second agent runtime the Jcode plan admits, behind its own fence in `src/core/jcode/`.
The captain approved that plan on the INA-7 card (2026-12-07); `docs/architecture.md` §14 records the decision.
Four steps are built: a crewmate's rolling session on a private instance of its own, one OpenRouter account whose home Jcode signs in, both of them on a paired computer that runs work, and the first mate's seat on the same account.
The question's one-shot session, the exchange between agents and shipping the binary are later steps of the same plan.

## The dev switch

`INFINITARY_JCODE=1` in an unpackaged checkout admits the backend: `startHomeSessionFactories` then registers its factory (`src/core/session/homeSessionFactories.ts`), and the factory refuses every open without it.
With the switch on, the account build registers `JcodeAccountBackend` too: Settings then offers OpenRouter on the Jcode path, crewmate routing sends OpenRouter work only to an account that backend holds, and the flagship's seat admits that account on its `jcode-home` binding (`SEAT_BINDINGS.jcode`) and binds the seat to the Jcode backend.
A packaged build never sets the switch, and the session is reached by no provider row, no routing and no account.

## The account

An OpenRouter account connects through Jcode with a pasted API key and gets its own 0700 home under the vault, bound as `{ via: "jcode-home", home }`.
The key is asked for in the app's secret prompt and handed only to the harness's `set_api_key` request; a refused prompt, empty key, non-`api_key` method or refused harness rejects the connect and the vault sweeps the home.
The app never reads or parses a credential file in Jcode's store.
Health and status come only from `jcode auth status --json` run with that home: `available` is connected as an API key, `expired` is a lapsed login to sign in again, `not_configured` is unsigned, and a process or parse failure is unknown rather than a sign-out.
A pasted key has no renewal; signing in again rewrites it through the harness.

`buildProviderViews` replaces Pi's OpenRouter row with this path's `api_key` row while the backend claims OpenRouter, and hides any older Pi OpenRouter account row.
`AccountVault` records the owning backend on the row (`backend: "jcode"`), delegates login, health, sign-in again and removal to it, and `SessionBinder` refuses an account the claiming backend does not hold.
A saved row whose recorded backend is not the provider's current owner stays out of the live rows, so the switch off hides the Jcode account until the backend returns.
Each task bound to an account runs in its own home under that account's store (`tasks/<task>`), with the account's credential and config files linked into it by path; the app never reads their contents.
A conversation resumes from its task's home, while a second task on the same account gets its own daemon, shell and store and runs beside the first.
When that home is long enough that Jcode's Unix socket path would exceed the platform's limit (macOS allows 99 bytes), the daemon runs under a short per-user temporary symlink to the same 0700 home; all state stays in the real home and the binding still names it.

Jcode's `listModels` ids are read per account through the harness and become the account's served models under `openrouter`: each id stays opaque, including bracket suffixes, and the listing rule and model slots place the listed aliases while an id the app cannot place stays reachable by name (`docs/model-lists.md`).
A session that switches to one of those ids names the provider (`openrouter:<id>`), because Jcode otherwise resolves a bare id through every provider it knows and can pick one the account has no credential for.
Burn comes from the turn's `token_usage` events added onto its `turn_end` usage.

## On a computer that runs work

A paired computer that runs work offers its own Jcode OpenRouter sign-in under its own Add account controls when both computers list `jcode-on-computers`.
It uses its own Jcode account home and OpenRouter key, never the home's sign-in.
A home that does not list the change receives no Jcode provider row, account row, allowance row or served models from that computer; its sign-in start is refused with the update notice, placement refuses the Jcode binding with the same notice, an open or reattach answers that a new conversation is needed, and its save waits until a home that lists the change reconnects.
A crewmate routed there binds only an enabled, connected account of that computer that is not signed out, opens through that computer's own Jcode factory in its per-task home linked to that account's store, and reports the Jcode backend in its placed state.
Pending events that carry a Jcode turn's end do not cross a gap to an older home; they stay in order in the outbox until a compatible home reconnects.
Tasks on one account home each use their own daemon and shell, with the account's signed-in credential files linked into their per-task homes.

## The first mate's seat

The seat opens on the binding's Jcode account (`seatSessionSpec`), on a rolling session with the Firstmate prompt and the captain's served instructions.
Jcode's own `read`, `bash`, `edit` and `write` stay off (`builtins: "none"`): the seat's model request carries the app's own bound tools alone.
The seat's `maxOutputTokens` bound reaches Jcode through `JCODE_OPENROUTER_MAX_TOKENS` in the instance's environment, because a Jcode session has no per-session output cap in its API.
Jcode has no model-turn cap of its own, so the session counts the model requests the daemon starts (`connection_phase` `sending request`) and, after the last allowed request's tools have run, cancels inside the tool callback while the daemon still waits on it; the failed turn names the cap (`modelTurnsErrorMessage`), never a cut-off.
A changed contract - prompt, tools, version or served instruction - starts a new conversation under its own id with its own contract stamp, as it does on Claude.

The seat's conversation id is kept in the `firstmate-jcode-session` settings row, beside Pi's session file and Claude's session id; a context recovery or forgetting the seat clears it with the other backends' pointers.
The account-fact pause ladder reads the same vault facts as every other backend, and a turn's failed provider text is read by the one prose auth classifier, as Pi's is.

## The private instance

`launchInstance()` starts the daemon under the home below, and each session dials that instance's own socket with `JcodeClient.connect({ socketPath })`: the person's own running Jcode is never dialled, since attaching to it would share their sessions.
One connection carries one attached session and its custom-tool callbacks, which an attach or create on it clears, so sessions of one task share the daemon but each has a connection of its own.
The instance gets its own home under the app's data (`userData/dev/jcode`), 0700, one home per task owner (`jcodeTaskHome`); a bound account's task home sits under that account's store (`tasks/<task>`), with the store's credential files linked into it by path and never read by the app.
A resumed conversation finds the store its token names, and sessions of different tasks never share a daemon, because a daemon fixes its environment at launch and its bash carries that task's commit name and command search path.
The instance inherits no provider login, so it cannot spend an account the app does not account for.
Telemetry is off twice: `JCODE_NO_TELEMETRY=1` in the instance's environment and the home's `no_telemetry` marker.
Memory extraction is off (`JCODE_MEMORY_ENABLED=0`): left on, Jcode calls the model again when a conversation closes, outside the app's turn, bounds and tool surface.
Wakes are `external`, so nothing in the instance starts a turn on its own.

The home's `config.toml` turns off the runtime's automatic tool handoff (`[tools] auto_background_timeout_ms = 0`).
Left at its 3-second default, a slow call would move to the background and the model would carry on without its result; the app's own tools answer in the turn they were called from.

## Tools

Each bound tool from `src/core/session/tools.ts` becomes a Jcode custom tool with the same name, description and JSON Schema (`jcodeTools.ts`).
Jcode's own `read`, `bash`, `edit` and `write` stay enabled for a crewmate; its swarm, browser, schedule, memory, todo and search tools stay off, because the app owns those capabilities as typed tools and they would start work outside the task, the worktree and the record.
A fenced unsafe data reader and the first mate's seat are served only their app's own tools: Jcode's `read`, `bash`, `edit` and `write` stay off for them, because they include a shell a fenced session does not have (`docs/agents-reach.md`) and the seat's whole surface is its typed tools.
A tool's pictures and structured details do not cross: a Jcode tool result is one text answer.

A custom tool's callback may not outlive **60 seconds** - the SDK's own ceiling (`timeoutMs` 1..60000, default 60000), measured on INA-9 with a call held past it.
A call still running then is reported to the model as the tool error `SDK tool callback timed out`, and the turn carries on; the deadline is not raised, and the app's slower tools must answer inside it.

## The conversation

One session per role session, on one instance (`jcodeSession.ts`): a rolling record keeps its own conversation and a resume token names it, `jcode:<daemon session id>`, read by `crewmateResume`.
A token another backend wrote starts a fresh conversation rather than failing the resume.
A changed contract - prompt, tools, version or served instruction - starts a new conversation, as it does on Claude, because Jcode fixes a session's system prompt and tools at creation.

The record is the app's own copy in the Pi session dialect, read by the one reader (`src/core/storage/sessionReader.ts`): its history at each turn's end, and the stream's tool calls, in a file named for the session under the task's sessions folder.
Jcode's own store is never read by the app.
Each new conversation's record is stamped once with the contract it serves, in the snake_case shape every backend's record uses, with the served instructions' `instructions_sha` beside the prompt and tools shas; a resumed record keeps its stamp when it matches the full contract and renews when any field changes.

A steer is a soft interrupt with a client id, so a delivered message is known from `soft_interrupt_injected`; the session keeps each steer it sent and hands back, at the turn's end, the ones no such event named, as `takeUndeliveredSteers`.
When `turn_done` reports `pending_soft_interrupts`, the session clears the daemon's queue (`cancelSoftInterrupts`) before returning those steers, so the next prompt never receives them twice.
A stop is the daemon's `cancel`.
The app's own safe stop refuses the app-bound tools the model asks for once it stands, answering them with the blocked words, and cuts the turn when the calls already running have finished.
Jcode's own `read`, `bash`, `edit` and `write` are not refused while the stop stands.

## The catalogue

The daemon lists every model of every provider it knows, available or not, as bare ids - `claude-opus-5-5`, `openai/gpt-oss-120b`, `accounts/fireworks/models/kimi-k2p5` - and `runtime_info` reports the provider serving the session beside its routes.
Some ids carry a bracket suffix for a variant, such as `claude-opus-4-6[1m]` and `gpt-5.6-pro[web]`, so the app reads an id as one opaque string and never trims it.
For a Jcode-held OpenRouter account, the account's own `listModels` read feeds model identity, the listing rule, model slots and burn through its served models; a failed or empty read falls back to the shipped OpenRouter catalog; Pi's catalog, routing and burn serve every other provider (`docs/routing.md`, `docs/model-lists.md`).

## Refusals that become a failed turn

The daemon reports a turn's failure in `turn_stopped`'s own words, and the app's session reports them as `turn_failed` for its owner, with no typed cut-off: a provider refusal carries the provider's status and error body, which the one prose classifier reads (`src/shared/authFailure.ts`), and an interrupted turn is the app's own cut, reported to nobody as a failure.

## What is not built

No quota reader for OpenRouter, no question one-shot session, and no exchange between agents.
Every other provider's accounts, catalogue, quota reads and routing stay on Pi.
