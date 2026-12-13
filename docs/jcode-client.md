# The Jcode client

Jcode is the second agent runtime the Jcode plan admits, behind its own fence in `src/core/jcode/`.
The captain approved that plan on the INA-7 card (2026-12-07); `docs/architecture.md` §14 records the decision.
Only the first step is built: a crewmate's rolling session on a private instance of its own.
The account Jcode signs in, the first mate's seat, the exchange between agents and shipping the binary are later steps of the same plan.

## The dev switch

`INFINITARY_JCODE=1` in an unpackaged checkout admits the backend: `startHomeSessionFactories` then registers its factory (`src/core/session/homeSessionFactories.ts`), and the factory refuses every open without it.
A packaged build never sets it, and the session is reached by no provider row, no routing and no account.

## The runtime version

A dev checkout runs jcode v1.7.0: `INFINITARY_JCODE_BINARY` names its `jcode.exe`, taken from the release asset `jcode-windows-x86_64.tar.gz` and checked against that release's `SHA256SUMS`.
The package stays at `@1jehuang/jcode-sdk` 1.2.0, because npm's latest stable SDK is still 1.2.0 and SDK 1.3.0 for v1.7.0 was never published.
Without the variable, the SDK's own platform package supplies its bundled runtime, v0.94.0.

What this bump does: the runtime that the Windows start and the Linux and macOS launch run is v1.7.0, on a checkout that sets the variable.
What it does not do: v1.7.0's `jcode.exe` still rejects the subcommand the SDK's launch runs on Windows (`jcode api-bridge` prints `error: unrecognized subcommand 'api-bridge'`), so the bump alone does not make item 02 pass there.
The Windows start in `startJcodeInstance` is what passes item 02 on Windows, because it runs the daemon and the standalone bridge itself.

A dev home that v0.94.0 wrote opens under v1.7.0: a session that ran a turn under v0.94.0 is listed by v1.7.0 with its id.
A session created but never run was not listed by v1.7.0 after a restart.
The reverse direction is not checked. Dev only: if a dev home will not open under v1.7.0, delete `userData/dev/jcode`; the app creates it again empty.

## The private instance

`JcodeClient.launch()` starts the instance on Linux and macOS, and `JcodeClient.connect()` only ever dials the instance's own socket in its own home: attaching to a running daemon of the person's would share their own Jcode sessions.

On Windows the runtime has no `api-bridge` subcommand, and the SDK's `launch()` waits for a socket file that a named pipe never creates, so `startJcodeInstance` starts the two programs itself (`jcodeInstance.ts`).
It spawns `jcode.exe --no-update serve` with `JCODE_HOME`, `JCODE_RUNTIME_DIR`, `JCODE_SOCKET` and `JCODE_API_SOCKET` in the instance home and `JCODE_NO_AUTO_UPDATE=1`, waits until the daemon's pipe accepts a dial, then spawns the standalone bridge named by `INFINITARY_JCODE_BRIDGE_BINARY` with the two socket paths, waits for its pipe the same way, and connects.
Readiness dials the SDK's `transportEndpoint(path)`, never `fs.existsSync`.
With the variable unset or naming no file, the open fails naming it and the build command before anything is spawned.
Stopping an instance kills both process trees.
Build the bridge from the jcode checkout at the runtime's tag: `cargo build --release -p jcode-harness-api-server --bin jcode-harness-api-bridge`, with `CARGO_BUILD_RUSTC_WRAPPER=""` set, because the checkout's own `.cargo/config.toml` names a shell script Windows cannot run.
The instance gets its own home under the app's data (`userData/dev/jcode`), 0700, and it inherits no provider login, so it cannot spend an account the app does not account for.
Telemetry is off twice: `JCODE_NO_TELEMETRY=1` in the instance's environment and the home's `no_telemetry` marker.
`JCODE_NO_AUTO_UPDATE=1` is set on every platform (`instanceEnv`): SDK 1.2.0's launch does not set it, and a private home looks out of date to the runtime, which would restart itself mid-session.
Wakes are `external`, so nothing in the instance starts a turn on its own.

The home's `config.toml` turns off the runtime's automatic tool handoff (`[tools] auto_background_timeout_ms = 0`).
Left at its 3-second default, a slow call would move to the background and the model would carry on without its result; the app's own tools answer in the turn they were called from.

## Tools

Each bound tool from `src/core/session/tools.ts` becomes a Jcode custom tool with the same name, description and JSON Schema (`jcodeTools.ts`).
Jcode's own `read`, `bash`, `edit` and `write` stay enabled for a crewmate; its swarm, browser, schedule, memory, todo and search tools stay off, because the app owns those capabilities as typed tools and they would start work outside the task, the worktree and the record.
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
The app's own safe stop refuses the calls the model asks for once it stands, answering them with the blocked words, and cuts the turn when the calls already running have finished.

## The catalogue

The daemon lists every model of every provider it knows, available or not, as bare ids - `claude-opus-5-5`, `openai/gpt-oss-120b`, `accounts/fireworks/models/kimi-k2p5` - and `runtime_info` reports the provider serving the session beside its routes.
Some ids carry a bracket suffix for a variant, such as `claude-opus-4-6[1m]` and `gpt-5.6-pro[web]`, so the app reads an id as one opaque string and never trims it.
The app's own model identity, routing and burn stay on Pi until the account step maps them (`docs/routing.md`, `docs/model-lists.md`).

## Refusals that become a failed turn

The daemon reports a turn's failure in `turn_stopped`'s own words, and the app's session reports them as `turn_failed` for its owner, with no typed cut-off: a provider refusal carries the provider's status and error body, which the one prose classifier reads (`src/shared/authFailure.ts`), and an interrupted turn is the app's own cut, reported to nobody as a failure.

## What is not built

No account, no provider row, no routing, no quota read, no model mapping, and no place for the first mate's seat or the exchange between agents.
Nothing of the app's existing providers, accounts, catalogue or quota reads changes: they stay on Pi.
A fenced crewmate (`SessionSpec.fenced`, an unsafe data reader) keeps none of the coding tools, only the app's own, on a new and a resumed session alike (`jcodeBuiltinTools`).
It also has no read: the app cannot confine Jcode's own read to the working copy the way the Pi and Claude fences confine theirs (`docs/agents-reach.md`), and a confined read of its own is not built.

## The contract suite on Windows

The suite needs `INFINITARY_JCODE_BRIDGE_BINARY` set to a built bridge.
Its world keeps the instance home under the computer's temp folder, because the daemon refuses a `/tmp` path as not absolute and a pipe name has no length limit.
The stub serves each prompt JSON-escaped, so a test that looks for a Windows path in it escapes the path the same way.
