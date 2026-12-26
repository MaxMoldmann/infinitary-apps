# The Jcode client

Jcode is the second agent runtime the Jcode plan admits, behind its own fence in `src/core/jcode/`.
The captain approved that plan on the INA-7 card (2026-12-07); `docs/architecture.md` §14 records the decision.
Seven steps are built, and a checkout runs them by default: a crewmate's rolling session, an OpenRouter account whose home Jcode signs in, both of them on a paired computer that runs work, the first mate's seat on the same account, the recorded exchange between the seat and its crewmates, a Claude or Grok sign-in through Jcode, on this computer only, and the models and allowance those accounts serve.
The runtime is the person's local install; no packaged build carries or admits it, and a checkout that sets `INFINITARY_JCODE=0` runs as the app ran before Jcode joined it.
The question's one-shot session remains out of scope.

## Admission

Every unpackaged checkout admits Jcode unless it sets `INFINITARY_JCODE=0` (`jcodeAdmitted(packaged, env)` in `src/core/jcode/jcodeInstance.ts`); a packaged build never runs it.
`startHomeSessionFactories` registers its factory (`src/core/session/homeSessionFactories.ts`), and the account build registers `JcodeAccountBackend`: Settings offers OpenRouter with a pasted API key and Claude or Grok with Jcode's own sign-in ("Signing in with Jcode" below), crewmate routing sends a served provider's work only to an account that backend holds, and the flagship's seat admits such an account on its `jcode-home` binding (`SEAT_BINDINGS.jcode`) and binds the seat to the Jcode backend.
Each of those three providers is claimed outright while the backend is admitted: the claim owns the provider over the backend its catalog entry names (`owningBackendOf`), so the vault, the provider rows and session routing all name Jcode, the row shows its own way in, and an account row recorded on Pi or on the Claude client stays on disk but out of the live rows.
Every other provider's accounts, catalogue, quota reads and routing stay on Pi.

`INFINITARY_JCODE=0` in a checkout's environment is the one way back: the session factory refuses every open, and the account build claims nothing and hides the Jcode rows as the Pi OpenRouter path was hidden before, so the Pi sign-ins and the Claude client's rows are live again.
Every hermetic e2e start takes that same value (`hermeticEnv`, `tests/e2e/launch.ts`), since no runner holds a Jcode binary: a journey runs the Pi and Claude-client paths with stand-ins, and a spec that tests the runtime names the switch with its own stub binary.

## A failed turn

A crewmate's Jcode turn that its provider fails (a refused login, a model id the provider does not know, a broken request) is a failed turn like any other: the account's ladder holds it and a retry goes again on the same account, a sign-in failure is the person's to fix, and its refusal is told once per account and words.
Nothing moves a failed turn to another sign-in while the runtime is admitted, and no other backend serves a provider Jcode claims, so the older Pi or Claude client account stays on disk and out of the live rows.
A Jcode session that cannot open fails the same way.
The first mate keeps its own Jcode account, and a restart of the app opens fresh on Jcode.

## Providers

`src/core/jcode/jcodeProviders.ts` is the one table of providers Jcode serves:
for each,
the app's provider id,
Jcode's own id,
the auth kind,
the prefix a model name carries,
the model route and the usage source.
Every place that connects, health-reads, binds or routes a Jcode account reads a row, so a provider is a row and never a branch of its own.

| App id | Jcode id | Auth kind | Prefix | Key answer |
| --- | --- | --- | --- | --- |
| `openrouter` | `openrouter` | API key | `openrouter` | the same |
| `anthropic-claude` | `claude` | OAuth | `claude` | `anthropic-api` |
| `xai` | `grok-build` | device code | `grok-build` | `xai` |

Every row of that table is claimed outright (`claimsProvider`, `jcodeServes`): while the backend is admitted, each of those providers' rows shows Jcode's own way in, and the accounts they hold, the first mate's among them, are the live ones.
An account recorded before it is not moved or signed in again: it stays on disk, out of the live rows, and is live again under `INFINITARY_JCODE=0`.

## Signing in with Jcode

The connect step of a Claude or Grok row is Jcode's own sign-in: **Sign in with Jcode**, or **Use an API key with Jcode** where the provider has one.
The row's backend reaches `AccountVault.add`, and the new account records `backend: "jcode"` and binds `{ via: "jcode-home", home }`.
Jcode's sign-in is offered on this computer only: a computer that runs work keeps today's sign-in, and a request that names one with a Jcode choice is refused.

`JcodeAccountBackend` drives both flows as Jcode's own CLI in the account's 0700 home, through the existing prompts and notices of `AuthInteractionBridge` and no new prompt kind:

- **Claude (OAuth).**
  `jcode login -p claude --print-auth-url` prints an address,
  shown as an `auth_url` notice and opened in the browser;
  the person pastes the code into a `manual_code` prompt,
  and `jcode login -p claude --auth-code <code>` finishes it.
- **Grok (device code).**
  `jcode login -p grok-build` prints an address and a one-time code, shown as a `device_code` notice; the same process waits for the person to approve and exits when they have.
- **An API key.**
  The key is asked for in the secret prompt and handed to the harness's `set_api_key` under `anthropic-api` or `xai`.

The child runs with a cleared environment:
the search path,
a private `HOME` (and `USERPROFILE`) set to the account's home,
`JCODE_HOME` and `JCODE_NO_TELEMETRY=1`,
and nothing else of the host's (`jcodeChildEnv`).
Because `HOME` is the account's home, a login another client keeps for the person is out of reach.
The app never runs `jcode auth import`, never brings another client's login in and never reads a Jcode credential file.
Aborting the sign-in stops the child (SIGTERM,
then SIGKILL after two seconds);
any failure or cancel lets the vault sweep the new account's home,
once now and again when the child has exited (`settled`).
A sign-in counts only when `jcode auth status --json` then reads the provider as available.
Jcode's CLI output formats are those measured on v0.94.0 and are untested against a live sign-in; the live check belongs to the plan's probing part.

Health and status come only from `jcode auth status --json`:
for a provider with a key answer,
the account's Jcode ids are read together and the available one wins,
so `claude` reads as OAuth and `anthropic-api` or `xai` as an API key.
Logout deletes only the account's own home, which holds the only copy of its Jcode login.
The identity is whatever that CLI's status names (`email`, `plan`, `organization`), never read from a file.
`AccountVault` uses it to refuse connecting one Claude subscription twice,
across backends and between two Jcode accounts,
on a new account and on a sign-in again:
a sign-in again that lands on another account's subscription signs the re-signed login out (a Jcode home is cleared) and the row signs in afresh;
a new account whose identity matches another is signed out of its home and refused,
unless both name different organizations;
a CLI that names nobody leaves nothing to compare,
so nothing is refused.

The seat answer is first mate and crewmates: a Jcode Claude or Grok account seats the first mate on its Jcode home like an OpenRouter one, and every older account keeps its own seat.
A Jcode session names its model with the prefix of the provider the account signed in under (`claude:<id>` or `grok-build:<id>` for a subscription,
`anthropic-api:<id>` or `xai:<id>` for a key),
because Jcode otherwise resolves a bare id through every provider it knows.
The Claude client's and Pi's model and quota readers skip these accounts; "Serving Claude and Grok" says what reads them.
The daemon of an account home starts with `HOME` set to that home, so a provider login file Jcode reads from `$HOME` (Grok's) is the account's own; each session's bash gets the person's `HOME` back from the wrapper.
A row whose own client is missing still offers Jcode's sign-in, since it needs no other client, and while Jcode claims the provider that row is Jcode's own.

## Serving Claude and Grok

A Jcode account's models and allowance come from Jcode itself, per provider row, and never fall through to the Claude client's folder, the Keychain or Pi.

**Models.**
`jcodeCatalogReader` serves each Jcode account the ids Jcode lists for its provider (`ServedModels` readers for `anthropic-claude`,
`xai` and `openrouter` ask the account's backend first,
`byBackend` in `src/core/models/accountStore.ts`).
`jcodeModelIds` is the per-provider route filter over `listModels` and `getRuntimeInfo`:
a row's `routes` (`jcodeProviders.ts`) names the `api_method` values and provider names that place an id with that provider,
so a Claude account takes the ids on `claude-oauth` and `claude-api` routes and an OpenRouter account those on `openrouter` routes.
A route's `@<login>` suffix (`claude-oauth@claude-1`) is dropped before the match, and every id stays opaque, bracket suffixes included (`claude-opus-4-6[1m]`).
A row marked `listsByCli` is instead read from `jcode model list --provider <id> --json` in the account's home, keeping the routes that report `available`, and no daemon starts for the read.
Grok Build's row is marked because its ids are on no route and not in `listModels` (measured on the pinned runtime).
OpenRouter's is marked because a daemon started for one read answers `listModels` before the catalog has downloaded,
and stopping it loses the download,
leaving only Jcode's built-in Claude and GPT ids.
The command waits for the download and saves it in the home.
A saved catalog is served unchanged for 24 hours and downloaded again by the first read after that (measured on Jcode 1.11.7); a read that cannot download then answers with the built-in ids.
The runtime's route names for a signed-in Grok login were not seen;
the filter also matches its provider names,
so a read that finds nothing is a failed read,
and a Jcode Claude or Grok account has no shipped list to fall back on.
A session names `claude:<id>` or `grok-build:<id>` in `setModel` (an API key's `anthropic-api:` or `xai:`), as "Signing in with Jcode" says.

**Output cap.**
A Jcode session has no per-request output bound in its API,
so the daemon takes one at launch,
from the dial of the provider the session's model names:
`JCODE_OPENROUTER_MAX_TOKENS` for OpenRouter and `JCODE_ANTHROPIC_MAX_TOKENS` for Claude (`outputCapEnv` on the row).
Jcode has no such dial for Grok Build, so its requests keep Jcode's own cap.
A daemon an account operation starts first sets every dial to the seat's default; the shared daemon fixes them at launch.

**Allowance.**
`JcodeAccountBackend.usageOf` runs `jcode usage --json` in the account's home on the existing sensor schedule and `jcodeUsageOutcome` (`src/core/jcode/jcodeUsage.ts`) maps the provider's report to the sensor's row (`docs/quota.md`,
"Read through Jcode").
The command runs in Jcode's own home, so the app keeps no copy of an OpenRouter key.

**Not advertised.**
A Jcode session serves no faster tier and no native web search:
the runtime refuses a service tier on Grok Build (probed on the pinned runtime),
and the app's own routed `web_search` serves every Jcode crewmate.

**Seat and resume.**
The seat follows the account's backend (`SEAT_BINDINGS.jcode` on `jcode-home`), so a Jcode Claude or Grok account seats the first mate as OpenRouter does.
A crewmate or a pinned-model conversation resumes on its recorded account's home, and a model the account no longer lists stays reachable by name.

## The runtime's location

The runtime is a local install,
found by `jcodeBinary()` (`src/core/jcode/jcodeInstance.ts`):
`INFINITARY_JCODE_BINARY` when it names an absolute path,
else `vendor/jcode/<platform>-<arch>/jcode[.exe]` when that is executable,
else the installed `jcode` on the login PATH.
The SDK's bundled platform packages are not installed (`ignoredOptionalDependencies` in `pnpm-workspace.yaml`), so a checkout never runs an older bundled Jcode.
The seat copies an absolute `INFINITARY_JCODE_BINARY` from the process environment when its own environment omits it.
There is no fallback to the SDK's platform package; a start with neither source does not launch.
The Electron build carries no copy of it:
`electron-builder.yml` keeps the SDK's npm platform packages out of `app.asar` (`files: !node_modules/@1jehuang/jcode-*/**`),
and a packaged app never runs Jcode.
The same location travels to the helper process as `jcodeBinaryLocation`, so work run for a paired computer resolves that computer's own copy.

## The account

An OpenRouter account connects through Jcode with a pasted API key and gets its own 0700 home under the vault, bound as `{ via: "jcode-home", home }`.
The key is asked for in the app's secret prompt and handed only to the harness's `set_api_key` request;
a refused prompt,
empty key,
non-`api_key` method or refused harness rejects the connect and the vault sweeps the home.
The app never reads or parses a credential file in Jcode's store.
Health and status come only from `jcode auth status --json` run with that home:
`available` is connected as an API key,
`expired` is a lapsed login to sign in again,
`not_configured` is unsigned,
and a process or parse failure is unknown rather than a sign-out.
A pasted key has no renewal; signing in again rewrites it through the harness.

`buildProviderViews` gives a claimed provider this path's row while the backend claims it, whatever the catalog's own backend for that provider is, and hides any older account row of another backend.
`AccountVault` records the owning backend on the row (`backend: "jcode"`), delegates login, health, sign-in again and removal to it, and `SessionBinder` refuses an account the claiming backend does not hold.
A saved row whose recorded backend is not the provider's current owner stays out of the live rows, so a checkout that sets `INFINITARY_JCODE=0` hides every Jcode account and shows the older Pi sign-ins and the Claude client's rows until the backend returns.
The seat and its crewmates on one account share that account's single home and daemon, so Jcode's swarm and file-touch state see them all; the app still never reads a credential file's contents.
A conversation resumes from that home, while the seat and crewmates on the same account share its daemon, each with its own connection, conversation and per-session shell environment.
When that home is long enough that Jcode's Unix socket path would exceed the platform's limit (macOS allows 99 bytes),
the daemon runs under a short per-user temporary symlink to the same 0700 home;
all state stays in the real home and the binding still names it.

The ids `jcode model list` prints for an OpenRouter account become its served models under `openrouter`:
each id stays opaque,
including bracket suffixes,
and the listing rule and model slots place the listed aliases while an id the app cannot place stays reachable by name (`docs/model-lists.md`).
A session that switches to one of those ids names the provider (`openrouter:<id>`),
because Jcode otherwise resolves a bare id through every provider it knows and can pick one the account has no credential for.
Burn comes from the turn's `token_usage` events added onto its `turn_end` usage.

### Keys saved before Jcode

Jcode reads only its own store, so each start copies what is saved for a provider Jcode claims (`src/core/pi/keyCarryOver.ts`).
Each gets a Jcode account beside the saved row, with the row's name and settings.
The saved row stays, so `INFINITARY_JCODE=0` runs on them as before.
A key saved again under that switch reaches the same Jcode account, and a Jcode account the person removed stays removed.
An OpenRouter key is saved through the harness's `set_api_key`; a Grok or Claude key goes on standard input to `jcode login --no-validate`, since the harness refuses those (v1.11.7).
A Claude sign-in in an account's own folder is copied once through `jcode auth import` (v1.11.7), renewed by Claude's client first when expired.
The terminal's own `~/.claude` login is never copied.
Once either copy rotates its refresh token, the other may need signing in again.
Jcode's import takes no Grok sign-in, so that one is signed in through Jcode once.

## On a computer that runs work

A paired computer that runs work offers its own Jcode OpenRouter sign-in under its own Add account controls when both computers list `jcode-on-computers`.
It uses its own Jcode account home and OpenRouter key, never the home's sign-in.
A home that does not list the change receives no Jcode provider row,
account row,
allowance row or served models from that computer;
its sign-in start is refused with the update notice,
placement refuses the Jcode binding with the same notice,
an open or reattach answers that a new conversation is needed,
and its save waits until a home that lists the change reconnects.
A crewmate routed there binds only an enabled,
connected account of that computer that is not signed out,
opens through that computer's own Jcode factory on that account's home,
and reports the Jcode backend in its placed state.
Pending events that carry a Jcode turn's end do not cross a gap to an older home; they stay in order in the outbox until a compatible home reconnects.
The seat and the crewmates on one account home share its daemon,
and each Jcode session's bash gets its own task's shell environment:
from the per-session wrapper on macOS and Linux,
and from the app's Git Bash tool on Windows.

## The first mate's seat

The seat opens on the binding's Jcode account (`seatSessionSpec`), on a rolling session with the Firstmate prompt and the captain's served instructions.
The seat holds the first mate's own `note_progress` and `report` tools (`seatRecordTools.ts`),
which write a progress line or a report row as the first mate on the task named by their `task` parameter;
the exchange rule uses them to record both ends on the task's own record.
Jcode's own `read`,
`bash`,
`edit` and `write` stay off (`builtins: "none"`):
the seat's model request carries the app's own bound tools plus Jcode's one messaging tool,
`swarm`,
because the harness has no client request for a direct message (`JCODE_SEAT_EXCHANGE_RULE` in the seat's prompt).
The seat's `maxOutputTokens` bound reaches Jcode through `JCODE_OPENROUTER_MAX_TOKENS` in the instance's environment,
because a Jcode session has no per-session output cap in its API;
the shared daemon takes that cap at launch,
with the seat's bound as its default when a crewmate starts the home first.
Jcode has no model-turn cap of its own,
so the session counts the model requests the daemon starts (`connection_phase` `sending request`) and,
after the last allowed request's tools have run,
cancels inside the tool callback while the daemon still waits on it;
the failed turn names the cap (`modelTurnsErrorMessage`),
never a cut-off.
A changed contract - prompt, tools, version or served instruction - starts a new conversation under its own id with its own contract stamp, as it does on Claude.

The seat's conversation id is kept in the `firstmate-jcode-session` settings row,
beside Pi's session file and Claude's session id;
a context recovery or forgetting the seat clears it with the other backends' pointers.
The account-fact pause ladder reads the same vault facts as every other backend, and a turn's failed provider text is read by the one prose auth classifier, as Pi's is.
The seat's Jcode session and each crewmate's native session are reached by retention only (`docs/task-retention.md`):
the words-from-outside sweep replaces due fenced passages in each home's `sessions/<session id>.json` and `.bak` copies and in `session-metadata-v1.sqlite3`'s `recent_sessions` titles while the daemon is idle (`src/core/jcode/jcodeStore.ts`),
and the Settings purge deletes the task's and seat's native session files and metadata rows.

## The private instance

`launchInstance()` starts the daemon under the home below, and each session dials that instance's own socket with `JcodeClient.connect({ socketPath })`: the person's own running Jcode is never dialled, since attaching to it would share their sessions.
One connection carries one attached session and its custom-tool callbacks, which an attach or create on it clears, so the seat and its crewmates share the daemon while each session has a connection of its own.
The instance gets one home: under the app's data at `userData/dev/jcode`, 0700, for a session with no account, or a bound account's home under that account's store; the seat and its crewmates on that home share it, and no per-task home is made.
A daemon fixes its environment at launch, so each session's shell environment - its task's commit name, AXI channel and command search path - is written to the home's private `session-env/<session id>.env` and sourced by a `/bin/bash` wrapper on the daemon's search path (`writeJcodeSessionEnv`, `prepareJcodeHome`); one task's shell never leaks into another's.
The wrapper covers Jcode's `bash` tool on macOS and Linux.
The daemon starts that shell, not the app, so the wrapper also names its process group to the task's channel (`infinitary-crew-shell`), which is what lets the load line admit the command's heavy runs; a nested `bash` does not name itself again.
On Windows Jcode's own `bash` runs `cmd.exe` and never reads the wrapper,
so a coding session there replaces it with the app's Git Bash custom tool (`jcodeBashTool.ts`,
under the same `bash` name):
it runs each command from the session's working folder in that session's own task shell environment.
The app starts that shell itself and records it as the task's (`processRoots`), as it does a Pi crewmate's.
Jcode's custom-tool callback deadline is 60 seconds, so that tool stops a command after 55 seconds and answers exit 124; it is synchronous and has no background mode.
A computer without Git for Windows gets the app's refusal telling the crewmate to install Git for Windows.
A fenced reader and the seat still get no shell tool.
The daemon's environment turns swarm on (`JCODE_SWARM_ENABLED=1`) with a stable id derived from the home (`JCODE_SWARM_ID`),
so messaging and Jcode's file-touch notices act between the seat and its crewmates.
The daemon inherits none of the person's own `JCODE_HOME`, `JCODE_RUNTIME_DIR` or provider API keys (`withoutHostLogins`), so only the account home's sign-ins serve a session.
The instance inherits no provider login, so it cannot spend an account the app does not account for.
Telemetry is off twice: `JCODE_NO_TELEMETRY=1` in the instance's environment and the home's `no_telemetry` marker.
Memory extraction is off (`JCODE_MEMORY_ENABLED=0`): left on, Jcode calls the model again when a conversation closes, outside the app's turn, bounds and tool surface.
Wakes are `external`,
so nothing in the instance turns a Jcode message into a model turn on its own:
Jcode emits a typed `wake_requested` (reason `communication_delivery`),
the session passes it to its owner as `crewmate_announcement`,
and the host records the typed `crewmate-announcement` wake on the recipient's own lane and as a steered event on the task's record (`announcementWakes.ts`).

The home's `config.toml` turns off the runtime's automatic tool handoff (`[tools] auto_background_timeout_ms = 0`).
Left at its 3-second default, a slow call would move to the background and the model would carry on without its result; the app's own tools answer in the turn they were called from.

## Tools

Each bound tool from `src/core/session/tools.ts` becomes a Jcode custom tool with the same name, description and JSON Schema (`jcodeTools.ts`).
Jcode's own `read`,
`bash`,
`edit` and `write` stay enabled for a crewmate,
and `swarm` joins them for the seat's exchange (on Windows the app's Git Bash tool stands in for Jcode's `bash` while `read`,
`edit` and `write` stay Jcode's);
its browser,
schedule,
memory,
todo and search tools stay off,
because the app owns those capabilities as typed tools and they would start work outside the task,
the worktree and the record.
A fenced unsafe data reader gets none of Jcode's tools,
`swarm` included,
only the app's bound tools (`docs/agents-reach.md`);
the seat gets its typed tools plus `swarm` alone,
Jcode's coding tools staying off.
Both ends of an exchange are instructed to record it:
a Jcode crewmate's backend note (`crewmateBackendNote` for Jcode) and the seat's backend rule tell them to use `swarm` action `message` with delivery `wake`,
to note the message and answer through `note_progress` and `report`,
and that Jcode's file-touch notices are another agent's account for coordination,
never the captain's consent or a host fact.
Jcode's file-touch notices need no separate switch:
they follow the shared swarm and shared daemon,
and they stay soft-interrupt context in the recipient's model turn with no host fact or consent derived from them.
A tool's pictures and structured details do not cross: a Jcode tool result is one text answer.

A custom tool's callback may not outlive **60 seconds** - the SDK's own ceiling (`timeoutMs` 1..60000, default 60000), measured on INA-9 with a call held past it.
A call still running then is reported to the model as the tool error `SDK tool callback timed out`,
and the turn carries on;
the deadline is not raised,
and the app's slower tools must answer inside it.

## The conversation

One session per role session, on one instance (`jcodeSession.ts`): a rolling record keeps its own conversation and a resume token names it, `jcode:<daemon session id>`, read by `crewmateResume`.
A token another backend wrote starts a fresh conversation rather than failing the resume.
A changed contract - prompt, tools, version or served instruction - starts a new conversation, as it does on Claude, because Jcode fixes a session's system prompt and tools at creation.

The record is the app's own copy in the Pi session dialect,
read by the one reader (`src/core/storage/sessionReader.ts`):
its history at each turn's end,
and the stream's tool calls,
in a file named for the session under the task's sessions folder.
Jcode's own store is never read for credentials or conversation content except by the retention pass (`src/core/jcode/jcodeStore.ts`, `docs/task-retention.md`).
Each new conversation's record is stamped once with the contract it serves,
in the snake_case shape every backend's record uses,
with the served instructions' `instructions_sha` beside the prompt and tools shas;
a resumed record keeps its stamp when it matches the full contract and renews when any field changes.

A steer is a soft interrupt with a client id,
so a delivered message is known from `soft_interrupt_injected`;
the session keeps each steer it sent and hands back,
at the turn's end,
the ones no such event named,
as `takeUndeliveredSteers`.
When `turn_done` reports `pending_soft_interrupts`, the session clears the daemon's queue (`cancelSoftInterrupts`) before returning those steers, so the next prompt never receives them twice.
A stop is the daemon's `cancel`.
The app's own safe stop refuses the app-bound tools the model asks for once it stands, answering them with the blocked words, and cuts the turn when the calls already running have finished.
Jcode's own `read`, `bash`, `edit` and `write` are not refused while the stop stands.

## The catalogue

The daemon lists every model of every provider it knows,
available or not,
as bare ids - `claude-opus-5-5`,
`openai/gpt-oss-120b`,
`accounts/fireworks/models/kimi-k2p5` - and `runtime_info` reports the provider serving the session beside its routes.
Some ids carry a bracket suffix for a variant, such as `claude-opus-4-6[1m]` and `gpt-5.6-pro[web]`, so the app reads an id as one opaque string and never trims it.
For a Jcode-held OpenRouter account,
the account's own model list read feeds model identity,
the listing rule,
model slots and burn through its served models;
a failed or empty read falls back to the shipped OpenRouter catalog;
Pi's catalog,
routing and burn serve every other provider (`docs/routing.md`,
`docs/model-lists.md`).
A Claude or Grok account signed in through Jcode has no such read yet: the Claude client's and Pi's readers skip it and no shipped list stands in for it.

## Refusals that become a failed turn

The daemon reports a turn's failure in `turn_stopped`'s own words,
and the app's session reports them as `turn_failed` for its owner,
with no typed cut-off:
a provider refusal carries the provider's status and error body,
which the one prose classifier reads (`src/shared/authFailure.ts`),
and an interrupted turn is the app's own cut,
reported to nobody as a failure.

## What is not built

No Grok usage windows (Jcode reports none),
no live check yet of Grok's route names or of a Claude or Grok account's served list against a signed-in Grok login,
no Jcode choice on a computer that runs work,
no question one-shot session,
and no exchange across two accounts or computers.
Every other provider's accounts, catalogue, quota reads and routing stay on Pi.
