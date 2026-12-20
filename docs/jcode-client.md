# The Jcode client

Jcode is the second agent runtime the Jcode plan admits, behind its own fence in `src/core/jcode/`.
The captain approved that plan on the INA-7 card (2026-12-07); `docs/architecture.md` §14 records the decision.
Seven steps are built and shipped: a crewmate's rolling session, an OpenRouter account whose home Jcode signs in, both of them on a paired computer that runs work, the first mate's seat on the same account, the recorded exchange between the seat and its crewmates, a Claude or Grok sign-in through Jcode beside today's, on this computer only, and the models and allowance those accounts serve.
The per-platform runtime binary ships as an extra resource outside the app archive, and every packaged build admits it.
The question's one-shot session remains out of scope.

## Admission

Every packaged build admits Jcode (`jcodeAdmitted(packaged)` in `src/core/jcode/jcodeInstance.ts`).
`startHomeSessionFactories` registers its factory (`src/core/session/homeSessionFactories.ts`), and the account build registers `JcodeAccountBackend`: Settings offers OpenRouter with a pasted API key, crewmate routing sends OpenRouter work only to an account that backend holds, and the flagship's seat admits that account on its `jcode-home` binding (`SEAT_BINDINGS.jcode`) and binds the seat to the Jcode backend.
A paired computer running a packaged app admits the same backend and factory for its own OpenRouter account homes.
OpenRouter's older Pi sign-in is hidden while the Jcode backend claims OpenRouter: its provider row shows the API-key path, and an account row recorded on Pi stays on disk but out of the live rows.
Claude and Grok rows also offer Jcode's own sign-in ("Signing in with Jcode" below); every other provider's accounts, catalogue, quota reads and routing stay on Pi.

An unpackaged checkout admits the backend only with `INFINITARY_JCODE=1` in its environment (the dev switch); without it the session factory refuses every open and the account build hides the Jcode rows as the Pi OpenRouter path did before.

## Providers

`src/core/jcode/jcodeProviders.ts` is the one table of providers Jcode serves: for each, the app's provider id, Jcode's own id, the auth kind, the prefix a model name carries, the model route and the usage source.
Every place that connects, health-reads, binds or routes a Jcode account reads a row, so a provider is a row and never a branch of its own.

| App id | Jcode id | Auth kind | Prefix | Key answer |
| --- | --- | --- | --- | --- |
| `openrouter` | `openrouter` | API key | `openrouter` | the same |
| `anthropic-claude` | `claude` | OAuth | `claude` | `anthropic-api` |
| `xai` | `grok-build` | device code | `grok-build` | `xai` |

OpenRouter is claimed outright: while the backend is admitted, its provider row shows the key path alone (`claimsProvider`).
Claude and Grok are offered beside today's sign-in (`offersProvider`): their rows keep the Claude client's sign-in and Pi's, and add a Jcode choice (`ProviderView.alsoOn`).
One provider then has two backends at once, and `AccountVault` keeps every account whose recorded backend the provider offers (`backendIdsForProvider`), `SessionBinder` accepts an account of either, and the seat follows the account's own backend (`SEAT_BINDINGS`), so an account recorded before this change keeps the backend and seat it had.

## Signing in with Jcode

The connect step of a Claude or Grok row asks how to connect when Jcode is offered: today's sign-in, **Sign in with Jcode**, or **Use an API key with Jcode**.
The choice reaches `AccountVault.add` as the backend, and a new account records `backend: "jcode"` and binds `{ via: "jcode-home", home }`; an account recorded before it is not moved or re-signed in.
The choice is offered on this computer only: a computer that runs work keeps today's sign-in, and a request that names one with a Jcode choice is refused.

`JcodeAccountBackend` drives both flows as Jcode's own CLI in the account's 0700 home, through the existing prompts and notices of `AuthInteractionBridge` and no new prompt kind:

- **Claude (OAuth).**
  `jcode login -p claude --print-auth-url` prints an address, shown as an `auth_url` notice and opened in the browser; the person pastes the code into a `manual_code` prompt, and `jcode login -p claude --auth-code <code>` finishes it.
- **Grok (device code).**
  `jcode login -p grok-build` prints an address and a one-time code, shown as a `device_code` notice; the same process waits for the person to approve and exits when they have.
- **An API key.**
  The key is asked for in the secret prompt and handed to the harness's `set_api_key` under `anthropic-api` or `xai`.

The child runs with a cleared environment: the search path, a private `HOME` (and `USERPROFILE`) set to the account's home, `JCODE_HOME` and `JCODE_NO_TELEMETRY=1`, and nothing else of the host's (`jcodeChildEnv`).
Because `HOME` is the account's home, a login another client keeps for the person is out of reach.
The app never runs `jcode auth import`, never brings another client's login in and never reads a Jcode credential file.
Aborting the sign-in stops the child (SIGTERM, then SIGKILL after two seconds); any failure or cancel lets the vault sweep the new account's home, once now and again when the child has exited (`settled`).
A sign-in counts only when `jcode auth status --json` then reads the provider as available.
Jcode's CLI output formats are those measured on v0.94.0 and are untested against a live sign-in; the live check belongs to the plan's probing part.

Health and status come only from `jcode auth status --json`: for a provider with a key answer, the account's Jcode ids are read together and the available one wins, so `claude` reads as OAuth and `anthropic-api` or `xai` as an API key.
Logout deletes only the account's own home, which holds the only copy of its Jcode login.
The identity is whatever that CLI's status names (`email`, `plan`, `organization`), never read from a file.
`AccountVault` uses it to refuse connecting one Claude subscription twice, across backends and between two Jcode accounts, on a new account and on a sign-in again: a sign-in again that lands on another account's subscription signs the re-signed login out (a Jcode home is cleared) and the row signs in afresh; a new account whose identity matches another is signed out of its home and refused, unless both name different organizations; a CLI that names nobody leaves nothing to compare, so nothing is refused.

The seat answer is first mate and crewmates: a Jcode Claude or Grok account seats the first mate on its Jcode home like an OpenRouter one, and every older account keeps its own seat.
A Jcode session names its model with the prefix of the provider the account signed in under (`claude:<id>` or `grok-build:<id>` for a subscription, `anthropic-api:<id>` or `xai:<id>` for a key), because Jcode otherwise resolves a bare id through every provider it knows.
The Claude client's and Pi's model and quota readers skip these accounts; "Serving Claude and Grok" says what reads them.
The daemon of an account home starts with `HOME` set to that home, so a provider login file Jcode reads from `$HOME` (Grok's) is the account's own; each session's bash gets the person's `HOME` back from the wrapper.
A row whose own client is missing still offers the Jcode choices, since they need no other client.

## Serving Claude and Grok

A Jcode account's models and allowance come from Jcode itself, per provider row, and never fall through to the Claude client's folder, the Keychain or Pi.

**Models.**
`jcodeCatalogReader` serves each Jcode account the ids Jcode lists for its provider (`ServedModels` readers for `anthropic-claude`, `xai` and `openrouter` ask the account's backend first, `byBackend` in `src/core/models/accountStore.ts`).
`jcodeModelIds` is the per-provider route filter over `listModels` and `getRuntimeInfo`: a row's `routes` (`jcodeProviders.ts`) names the `api_method` values and provider names that place an id with that provider, so a Claude account takes the ids on `claude-oauth` and `claude-api` routes and an OpenRouter account those on `openrouter` routes.
A route's `@<login>` suffix (`claude-oauth@claude-1`) is dropped before the match, and every id stays opaque, bracket suffixes included (`claude-opus-4-6[1m]`).
Grok Build's ids are on no route and not in `listModels` (measured on the pinned runtime), so a row marked `listsByCli` reads them from `jcode model list --provider grok-build --json` in the account's home, keeping the routes that report `available`.
The runtime's route names for a signed-in Grok login were not seen; the filter also matches its provider names, so a read that finds nothing is a failed read, and a Jcode Claude or Grok account has no shipped list to fall back on.
A session names `claude:<id>` or `grok-build:<id>` in `setModel` (an API key's `anthropic-api:` or `xai:`), as "Signing in with Jcode" says.

**Output cap.**
A Jcode session has no per-request output bound in its API, so the daemon takes one at launch, from the dial of the provider the session's model names: `JCODE_OPENROUTER_MAX_TOKENS` for OpenRouter and `JCODE_ANTHROPIC_MAX_TOKENS` for Claude (`outputCapEnv` on the row).
Jcode has no such dial for Grok Build, so its requests keep Jcode's own cap.
A daemon an account operation starts first sets every dial to the seat's default; the shared daemon fixes them at launch.

**Allowance.**
`JcodeAccountBackend.usageOf` runs `jcode usage --json` in the account's home on the existing sensor schedule and `jcodeUsageOutcome` (`src/core/jcode/jcodeUsage.ts`) maps the provider's report to the sensor's row (`docs/quota.md`, "Read through Jcode").
The command runs in Jcode's own home, so the app keeps no copy of an OpenRouter key.

**Not advertised.**
A Jcode session serves no faster tier and no native web search: the runtime refuses a service tier on Grok Build (probed on the pinned runtime), and the app's own routed `web_search` serves every Jcode crewmate.

**Seat and resume.**
The seat follows the account's backend (`SEAT_BINDINGS.jcode` on `jcode-home`), so a Jcode Claude or Grok account seats the first mate as OpenRouter does.
A crewmate or a pinned-model conversation resumes on its recorded account's home, and a model the account no longer lists stays reachable by name.

## Shipping the runtime

The Jcode runtime is a native executable per platform and chip, published as GitHub release assets at the version `package.json`'s `config.jcodeRelease` pins (`v1.11.4`, commit `6ea8aeb723647a85784b708c9cda1089d63a9f4a`; read by `scripts/ensure-bundled-jcode.ts`): `jcode-macos-aarch64.tar.gz`, `jcode-macos-x86_64.tar.gz`, `jcode-linux-aarch64.tar.gz`, `jcode-linux-x86_64.tar.gz`, `jcode-windows-aarch64.exe` and `jcode-windows-x86_64.exe`; the binary reports `jcode v1.11.4 (6ea8aeb72)`).
The Linux x86_64 archive holds a shell launcher and its `jcode-linux-x86_64.bin` payload; the other archives hold one executable.
The JavaScript client stays pinned to `@1jehuang/jcode-sdk@1.2.0`, whose optional platform packages stop at `jcode v0.94.0` and are not the shipped runtime.
`scripts/ensure-bundled-jcode.ts` runs in `postinstall` and in the packaging scripts; it downloads each target's release asset, checks it against the SHA-256 published in the release's `SHA256SUMS`, keeps the archive in the user's cache folder (`~/Library/Caches/infinitary/bundled-jcode` on macOS; `INFINITARY_BUNDLED_JCODE_CACHE` overrides it), unpacks the release archive into `vendor/jcode/<platform>-<arch>/` with the launcher named `jcode` (or `jcode.exe`) and any sibling payload beside it under its release file name, and writes a `.infinitary-source` stamp naming the release tag, asset, checksum and unpacked file names in that folder; a tree whose stamp lacks that list or whose files are missing is unpacked again.
A Mac checkout vendors both chips, because the app ships universal; Linux and Windows vendor the host chip, which is the architecture their package jobs build.

`electron-builder.yml` keeps the npm platform packages out of `app.asar` (`files: !node_modules/@1jehuang/jcode-*/**`) and ships `vendor/jcode` through `extraResources` to `Contents/Resources/jcode`; on Windows and Linux the same inherited rule puts it in the app's `resources/jcode`.
The universal Mac merge takes each chip's binary as-is (`mac.x64ArchFiles` names `jcode/darwin-arm64` and `jcode/darwin-x64`).
The runtime is signed by the same code that signs the app: the release signing hook (`scripts/sign-release-mac.mjs`) and the local packaging hook (`scripts/local-codesign.mjs`) walk the bundle deepest-first, so the copied binaries are signed with the app's own identity.
No release builder signs them in place of the app's signing material.

`NOTICE` carries Jcode's MIT license in prose, and `LICENSE` names the bundled runtime; Jcode's license text ships beside the app's other licenses as `licenses/jcode-LICENSE.md` (`extraResources` copies the SDK package's byte-identical copy, because `files` drops `.md` files from the archive).
The shipped binary's upstream, release, commit and the JavaScript SDK's package are named in `NOTICE`.
`scripts/check-bundled-jcode.sh` runs from `scripts/verify-app.sh` on every Mac build: it checks both chips' Mach-O slices under `Contents/Resources/jcode/darwin-<arch>/jcode`, runs the host binary under an empty environment and requires a `jcode v` answer, requires the license file, and refuses the platform packages under `app.asar.unpacked`.

`jcodeBinary()` (`src/core/jcode/jcodeInstance.ts`) chooses the executable:

- **Packaged**: `Contents/Resources/jcode/<platform>-<arch>/jcode[.exe]`, built from `host.app.packaged` and `host.app.resourcesDir`.
  A packaged build returns that path even when the file is missing, so a damaged bundle fails its spawn instead of falling back to a `jcode` on the search path; it ignores `INFINITARY_JCODE_BINARY`.
- **Unpackaged checkout**: `INFINITARY_JCODE_BINARY` when it names an absolute path, else `vendor/jcode/<platform>-<arch>/jcode[.exe]` when that is executable, else the SDK's `bundledJcodeBinary()` from the installed platform package.

The same location travels to the helper process as `jcodeBinaryLocation`, so work run for a paired computer resolves that computer's bundled copy rather than the SDK's package.

The shipped payload adds about 173 MiB on the Apple silicon slice and 183 MiB on the Intel slice (181 MB and 192 MB); a universal Mac app carries both.
**Windows ships the runtime untested**: `win32-x64` is vendored from the release's `jcode-windows-x86_64.exe` (which upstream publishes unsigned) and resolved as `jcode.exe`, and no Windows machine has run it in this change.
The packaged app's measured size change is in this change's report.

## The account

An OpenRouter account connects through Jcode with a pasted API key and gets its own 0700 home under the vault, bound as `{ via: "jcode-home", home }`.
The key is asked for in the app's secret prompt and handed only to the harness's `set_api_key` request; a refused prompt, empty key, non-`api_key` method or refused harness rejects the connect and the vault sweeps the home.
The app never reads or parses a credential file in Jcode's store.
Health and status come only from `jcode auth status --json` run with that home: `available` is connected as an API key, `expired` is a lapsed login to sign in again, `not_configured` is unsigned, and a process or parse failure is unknown rather than a sign-out.
A pasted key has no renewal; signing in again rewrites it through the harness.

`buildProviderViews` replaces Pi's OpenRouter row with this path's `api_key` row while the backend claims OpenRouter, and hides any older Pi OpenRouter account row.
`AccountVault` records the owning backend on the row (`backend: "jcode"`), delegates login, health, sign-in again and removal to it, and `SessionBinder` refuses an account the claiming backend does not hold.
A saved row whose recorded backend is not the provider's current owner stays out of the live rows, so an unpackaged checkout without the dev switch hides the Jcode account and shows the older Pi OpenRouter rows until the backend returns.
The seat and its crewmates on one account share that account's single home and daemon, so Jcode's swarm and file-touch state see them all; the app still never reads a credential file's contents.
A conversation resumes from that home, while the seat and crewmates on the same account share its daemon, each with its own connection, conversation and per-session shell environment.
When that home is long enough that Jcode's Unix socket path would exceed the platform's limit (macOS allows 99 bytes), the daemon runs under a short per-user temporary symlink to the same 0700 home; all state stays in the real home and the binding still names it.

Jcode's `listModels` ids are read per account through the harness and become the account's served models under `openrouter`: each id stays opaque, including bracket suffixes, and the listing rule and model slots place the listed aliases while an id the app cannot place stays reachable by name (`docs/model-lists.md`).
A session that switches to one of those ids names the provider (`openrouter:<id>`), because Jcode otherwise resolves a bare id through every provider it knows and can pick one the account has no credential for.
Burn comes from the turn's `token_usage` events added onto its `turn_end` usage.

## On a computer that runs work

A paired computer that runs work offers its own Jcode OpenRouter sign-in under its own Add account controls when both computers list `jcode-on-computers`.
It uses its own Jcode account home and OpenRouter key, never the home's sign-in.
A home that does not list the change receives no Jcode provider row, account row, allowance row or served models from that computer; its sign-in start is refused with the update notice, placement refuses the Jcode binding with the same notice, an open or reattach answers that a new conversation is needed, and its save waits until a home that lists the change reconnects.
A crewmate routed there binds only an enabled, connected account of that computer that is not signed out, opens through that computer's own Jcode factory on that account's home, and reports the Jcode backend in its placed state.
Pending events that carry a Jcode turn's end do not cross a gap to an older home; they stay in order in the outbox until a compatible home reconnects.
The seat and the crewmates on one account home share its daemon, and each Jcode session's bash gets its own task's shell environment: from the per-session wrapper on macOS and Linux, and from the app's Git Bash tool on Windows.

## The first mate's seat

The seat opens on the binding's Jcode account (`seatSessionSpec`), on a rolling session with the Firstmate prompt and the captain's served instructions.
The seat holds the first mate's own `note_progress` and `report` tools (`seatRecordTools.ts`), which write a progress line or a report row as the first mate on the task named by their `task` parameter; the exchange rule uses them to record both ends on the task's own record.
Jcode's own `read`, `bash`, `edit` and `write` stay off (`builtins: "none"`): the seat's model request carries the app's own bound tools plus Jcode's one messaging tool, `swarm`, because the harness has no client request for a direct message (`JCODE_SEAT_EXCHANGE_RULE` in the seat's prompt).
The seat's `maxOutputTokens` bound reaches Jcode through `JCODE_OPENROUTER_MAX_TOKENS` in the instance's environment, because a Jcode session has no per-session output cap in its API; the shared daemon takes that cap at launch, with the seat's bound as its default when a crewmate starts the home first.
Jcode has no model-turn cap of its own, so the session counts the model requests the daemon starts (`connection_phase` `sending request`) and, after the last allowed request's tools have run, cancels inside the tool callback while the daemon still waits on it; the failed turn names the cap (`modelTurnsErrorMessage`), never a cut-off.
A changed contract - prompt, tools, version or served instruction - starts a new conversation under its own id with its own contract stamp, as it does on Claude.

The seat's conversation id is kept in the `firstmate-jcode-session` settings row, beside Pi's session file and Claude's session id; a context recovery or forgetting the seat clears it with the other backends' pointers.
The account-fact pause ladder reads the same vault facts as every other backend, and a turn's failed provider text is read by the one prose auth classifier, as Pi's is.
The seat's Jcode session and each crewmate's native session are reached by retention only (`docs/task-retention.md`): the words-from-outside sweep replaces due fenced passages in each home's `sessions/<session id>.json` and `.bak` copies and in `session-metadata-v1.sqlite3`'s `recent_sessions` titles while the daemon is idle (`src/core/jcode/jcodeStore.ts`), and the Settings purge deletes the task's and seat's native session files and metadata rows.

## The private instance

`launchInstance()` starts the daemon under the home below, and each session dials that instance's own socket with `JcodeClient.connect({ socketPath })`: the person's own running Jcode is never dialled, since attaching to it would share their sessions.
One connection carries one attached session and its custom-tool callbacks, which an attach or create on it clears, so the seat and its crewmates share the daemon while each session has a connection of its own.
The instance gets one home: under the app's data at `userData/dev/jcode`, 0700, for an unpackaged checkout's dev switch, or a bound account's home under that account's store (the packaged path); the seat and its crewmates on that home share it, and no per-task home is made.
A daemon fixes its environment at launch, so each session's shell environment - its task's commit name, AXI channel and command search path - is written to the home's private `session-env/<session id>.env` and sourced by a `/bin/bash` wrapper on the daemon's search path (`writeJcodeSessionEnv`, `prepareJcodeHome`); one task's shell never leaks into another's.
The wrapper covers Jcode's `bash` tool on macOS and Linux.
On Windows Jcode's own `bash` runs `cmd.exe` and never reads the wrapper, so a coding session there replaces it with the app's Git Bash custom tool (`jcodeBashTool.ts`, under the same `bash` name): it runs each command from the session's working folder in that session's own task shell environment.
Jcode's custom-tool callback deadline is 60 seconds, so that tool stops a command after 55 seconds and answers exit 124; it is synchronous and has no background mode.
A computer without Git for Windows gets the app's refusal telling the crewmate to install Git for Windows.
A fenced reader and the seat still get no shell tool.
The daemon's environment turns swarm on (`JCODE_SWARM_ENABLED=1`) with a stable id derived from the home (`JCODE_SWARM_ID`), so messaging and Jcode's file-touch notices act between the seat and its crewmates.
The daemon inherits none of the person's own `JCODE_HOME`, `JCODE_RUNTIME_DIR` or provider API keys (`withoutHostLogins`), so only the account home's sign-ins serve a session.
The instance inherits no provider login, so it cannot spend an account the app does not account for.
Telemetry is off twice: `JCODE_NO_TELEMETRY=1` in the instance's environment and the home's `no_telemetry` marker.
Memory extraction is off (`JCODE_MEMORY_ENABLED=0`): left on, Jcode calls the model again when a conversation closes, outside the app's turn, bounds and tool surface.
Wakes are `external`, so nothing in the instance turns a Jcode message into a model turn on its own: Jcode emits a typed `wake_requested` (reason `communication_delivery`), the session passes it to its owner as `crewmate_announcement`, and the host records the typed `crewmate-announcement` wake on the recipient's own lane and as a steered event on the task's record (`announcementWakes.ts`).

The home's `config.toml` turns off the runtime's automatic tool handoff (`[tools] auto_background_timeout_ms = 0`).
Left at its 3-second default, a slow call would move to the background and the model would carry on without its result; the app's own tools answer in the turn they were called from.

## Tools

Each bound tool from `src/core/session/tools.ts` becomes a Jcode custom tool with the same name, description and JSON Schema (`jcodeTools.ts`).
Jcode's own `read`, `bash`, `edit` and `write` stay enabled for a crewmate, and `swarm` joins them for the seat's exchange (on Windows the app's Git Bash tool stands in for Jcode's `bash` while `read`, `edit` and `write` stay Jcode's); its browser, schedule, memory, todo and search tools stay off, because the app owns those capabilities as typed tools and they would start work outside the task, the worktree and the record.
A fenced unsafe data reader gets none of Jcode's tools, `swarm` included, only the app's bound tools (`docs/agents-reach.md`); the seat gets its typed tools plus `swarm` alone, Jcode's coding tools staying off.
Both ends of an exchange are instructed to record it: a Jcode crewmate's backend note (`crewmateBackendNote` for Jcode) and the seat's backend rule tell them to use `swarm` action `message` with delivery `wake`, to note the message and answer through `note_progress` and `report`, and that Jcode's file-touch notices are another agent's account for coordination, never the captain's consent or a host fact.
Jcode's file-touch notices need no separate switch: they follow the shared swarm and shared daemon, and they stay soft-interrupt context in the recipient's model turn with no host fact or consent derived from them.
A tool's pictures and structured details do not cross: a Jcode tool result is one text answer.

A custom tool's callback may not outlive **60 seconds** - the SDK's own ceiling (`timeoutMs` 1..60000, default 60000), measured on INA-9 with a call held past it.
A call still running then is reported to the model as the tool error `SDK tool callback timed out`, and the turn carries on; the deadline is not raised, and the app's slower tools must answer inside it.

## The conversation

One session per role session, on one instance (`jcodeSession.ts`): a rolling record keeps its own conversation and a resume token names it, `jcode:<daemon session id>`, read by `crewmateResume`.
A token another backend wrote starts a fresh conversation rather than failing the resume.
A changed contract - prompt, tools, version or served instruction - starts a new conversation, as it does on Claude, because Jcode fixes a session's system prompt and tools at creation.

The record is the app's own copy in the Pi session dialect, read by the one reader (`src/core/storage/sessionReader.ts`): its history at each turn's end, and the stream's tool calls, in a file named for the session under the task's sessions folder.
Jcode's own store is never read for credentials or conversation content except by the retention pass (`src/core/jcode/jcodeStore.ts`, `docs/task-retention.md`).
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
A Claude or Grok account signed in through Jcode has no such read yet: the Claude client's and Pi's readers skip it and no shipped list stands in for it.

## Refusals that become a failed turn

The daemon reports a turn's failure in `turn_stopped`'s own words, and the app's session reports them as `turn_failed` for its owner, with no typed cut-off: a provider refusal carries the provider's status and error body, which the one prose classifier reads (`src/shared/authFailure.ts`), and an interrupted turn is the app's own cut, reported to nobody as a failure.

## What is not built

No Grok usage windows (Jcode reports none), no live check yet of Grok's route names or of a Claude or Grok account's served list against a signed-in Grok login, no Jcode choice on a computer that runs work, no question one-shot session, and no exchange across two accounts or computers.
Every other provider's accounts, catalogue, quota reads and routing stay on Pi.
