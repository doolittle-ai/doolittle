# Architecture

Doolittle owns application composition, clients, transport, workspace access, and
product services. ElizaOS owns the agent runtime, plugin lifecycle, model
inference, credentials, memory, tasks, and coding orchestration. Product adapters
compose those SDK owners rather than implementing a second agent engine.

## Layers and dependency direction

| Layer                    | Owner                                                              | Responsibility                                                                              |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Process and presentation | `apps/cli`, `apps/desktop`                                         | Stdio, process signals, Electron lifecycle, preload, and UI.                                |
| Application composition  | `packages/agent/src/runtime/application`                           | One configuration/service graph per application session and lazy SDK runtime activation.    |
| Product services         | `packages/agent/src/services`, `packages/plugins/doolittle-plugin` | Workspace, conversations, approvals, execution admission, and product projections.          |
| Product contracts        | `packages/contracts`                                               | Serializable records, identity vocabulary, and boundary guards shared by hosts and clients. |
| Engine and integrations  | Official ElizaOS packages                                          | Runtime execution, models, plugins, account stores, SQL, and orchestration.                 |

Shared packages do not import application source. Browser-safe contracts do not
own Node processes, filesystem access, timers, credentials, or runtime service
instances. Adapters receive explicit ports; avoid incomplete application-context
casts and hidden container properties. Extend existing domain contracts rather
than adding a generic utility, event-bus, or dependency-injection framework.

```mermaid
flowchart TD
  CLI[CLI and API process adapters] --> App[ApplicationSession]
  ACP[ACP stdio adapter] --> App
  Desktop[Desktop host and worker entrypoints] --> App
  App --> Graph[One profile service graph]
  App --> SDK[Lazy official SDK runtime lifecycle]
  Contracts[Canonical product contracts] -.-> CLI
  Contracts -.-> ACP
  Contracts -.-> Desktop
  Contracts -.-> Graph
  Graph --> Ports[Workspace, approvals, terminal and session ports]
```

## Application composition and lifecycle

The [application composition entrypoint](../packages/agent/src/runtime/application/index.ts)
owns configuration, service assembly, and runtime activation. CLI, API, worker,
and ACP entrypoints use this boundary instead of assembling independent service
graphs around the same profile.

A session can expose its product services before model activation. Concurrent
activation requests share the same in-flight activation. The initialized runtime
is bound through an explicit service-assembly port, then handed to the existing
SDK lifecycle and product finalization. Activation failure owns teardown through
the complete initialization boundary; a retry must not abandon a live runtime.
Deferred hydration is distinct from core ownership and can be retried without
constructing a second core graph. Disposal retains ownership until shutdown
settles and prevents a late activation from publishing another live context.

ACP stdio lets an editor connect to Doolittle. The
[protocol host](../packages/agent/src/services/acp/host.ts) consumes narrow ports
for workspace, terminal, approvals, session origins, and turn execution. Its
session and terminal maps survive lazy model activation. The services that
accepted an ACP session are the services used by that session's later turns.

The private desktop API serves fresh and cleanly closed local profiles before loading ElizaOS.
The first ordinary composer edit on the lead starts that same application
session with a small status request. This request carries no draft text.
The separate saved-profile lookup still uses the draft after its debounce.
Focus and command prefixes alone do not request warmup.
At shutdown the lead checks SDK tasks and delegation state. After a successful
database close it writes a wakeup record beside the store, tied to its PGlite
control file. The next activation removes the record before opening the store.
Missing or stale records, due work, unknown tasks, large task inventories,
external databases and configured connectors retain eager recovery. While
the app is open, a timer starts ElizaOS five seconds before the earliest
scheduled trigger. ElizaOS still owns dispatch, retries and completion.

The shared engine schedules local Ollama calls across worker threads using
one generation slot and one embedding slot per loopback server. Ollama owns
model residency. Each runtime keeps credentials, input and embedding reuse
private. On hosts without worker locks, dispatch goes directly to the provider.
External ACP agents keep their own provider configuration and scheduling.

ElizaOS's native ACP client handles outbound coding delegation. The desktop
checks the conversation's workspace grant before starting or prompting a
worker. Codex uses the packaged adapter and its workspace sandbox. The runtime
keeps ACP session files and scratch work inside each Doolittle profile.
Bundled Codex sessions use Codex's file-backed MCP credential mode and
keep Codex app and plugin discovery off. Connector approvals are handled by
Doolittle and ElizaOS.

The [shared engine host](../packages/agent/src/runtime/engine/host.ts) starts named
bot worker threads on demand. Each worker has a separate runtime, environment,
and data directory. Threads isolate state, not operating-system authority.
Account selection and host grants remain outside the renderer and worker.
Electron main places lead-process supervision and named-worker supervision
behind the shared [runtime endpoint](../apps/desktop/src/main/runtime-endpoint.ts).
Browsing a stopped worker's history uses a read-only SQLite snapshot after
conversation and run authorization. Dispatch starts the worker. The host
keeps one idle named worker warm for up to two minutes. It checks for live
runs, approvals and terminals before retirement. The lead owns operator
inventory authorization. Quit confirms worker shutdown
while the lead's IPC is still available.

The native UI polls a bounded projection of session titles and run statuses.
Conditional reads revalidate a private copy for the same bot, backend and URL.
The host checks the current conversation and run bindings even when the worker
reports no changes. Gateway queries sample live adapters and recent logs without
appending history. Explicit lifecycle and mutation checkpoints own those writes.

## Canonical product primitives

| Contract                           | Source                                                     | Consumers                                                                  |
| ---------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| Worker-host protocol               | [worker-host.ts](../packages/contracts/src/worker-host.ts) | Desktop host RPC, worker requests, shared-engine transport.                |
| Run evidence                       | [run.ts](../packages/contracts/src/run.ts)                 | Agent run controller, persistence, desktop transport and status admission. |
| Model routes and catalog           | [model-route.ts](../packages/contracts/src/model-route.ts) | Runtime settings, model API, desktop selection, provider adapters.         |
| Execution targets and capabilities | [execution.ts](../packages/contracts/src/execution.ts)     | Terminal backend selection, admission, previews, and execution records.    |

Keep these concepts separate:

- A valid wire envelope is not an authorized operation.
- A runtime run status is not a presentation state.
- A configured model route is not usable authentication or a verified live model.
- A promise deadline is not process cancellation.
- An execution target name is not proof that a backend or capability is available.

### Worker-host protocol

One vocabulary defines operation names, request/response envelopes, UUID request
identity, sequence fields, and capacity/byte limits. Every transport uses the same
structural guards. Transport owners still attest the bot, enforce framing and
byte budgets, reserve pending requests, and match response sequences.

Host authorization remains at the effect boundary. ACK and abandonment retain
receipt ownership and rollback semantics; a late reply cannot establish a new
grant or cross into another bot's pending request. Domain payloads stay untrusted
until their owning operation validates and authorizes them.

### Run evidence

The run controller emits canonical snapshots, status values, local mutation
records, and update events. Desktop records may add routing context such as a bot
ID without redefining the underlying evidence. Persisted receipt guards retain
their explicit shape requirements; a status guard alone is not full validation
of an arbitrary receipt.

The bounded run journal supplies live chat events and replay through the same
cursor. A subscriber waits for new entries on its run and releases that
subscription when the transport closes. Disconnecting a subscriber leaves the
server-owned turn active. Replay reports expired entries so incomplete output
can be surfaced accurately.

SQLite indexes terminal events and run activity on the first open after an
upgrade. Startup reads receipts and recovers unsealed journals. Active streams
and the latest local completion stay available in memory. Older completed
streams load from SQLite when a subscriber asks for replay. Native UI replay
can commit adjacent text deltas together before publishing the individual
events. The renderer can checkpoint a growing assistant reply separately from
its local transcript. Recovery accepts it only for a matching pending reply.

[UI host state](../packages/contracts/src/ui-host.ts) is an explicit projection:
for example, cancellation can appear as stopped and pending approval as attention.
Do not create a second execution state machine in presentation. Completion,
cancellation, mutation, and delivery follow runtime receipts rather than view
visibility, timeout, or a successful request submission.

### Model routes

Product providers, SDK model handlers, account bridges, and bootstrap recipes
are different namespaces. For example, `codex`, `codex-cli`, and `openai-codex`
have different responsibilities. Use the canonical identity mapping instead of
copying string tables across clients and plugins.

Saved provider identifiers remain strings so unknown or removed routes stay
visible as unavailable. Only fresh product defaults use `DEFAULT_MODEL_ROUTE`.
Configured provider defaults and discovered model capabilities come from
`/runtime/models`; renderer labels do not define a second model configuration.
Choosing a provider or model never grants access to an account.

### Execution targets

Configured execution resolves to that target or an explicit unavailable result.
It must not silently turn missing remote/container configuration into local
execution. Explicit local operations have their own admission path.

Backends declare supported capabilities; required owned cancellation is admitted
against the actual backend and SDK mode. An accepted `AbortSignal` argument does
not itself establish that underlying work can be stopped. Operations requiring a
bounded cancellation guarantee must refuse an unsupported backend before launch.

The agent's process adapter retains SDK shell routing and provenance. The
independently published provider transport owns its provider child processes,
output capture, and process-tree termination. These are separate physical
lifecycles; they do not become interchangeable by sharing result fields.
Use public SDK deadline primitives for bounded waits while preserving each
owner's cleanup and unconfirmed-outcome behavior.

## Client and workspace authority

The renderer uses the preload transport; the main process checks route, method,
headers, sender, bot, conversation, and project ownership through the
[API policy](../apps/desktop/src/main/ipc/agent-api-policy.ts). A selected folder
or renderer-supplied workspace is a claim, not a grant. Host-confirmed
[project access](../apps/desktop/src/main/bot-project-access.ts) and request-local
runtime scope carry the authorized execution root.

Drafts, streams, queued messages, editor documents, and terminals retain their
conversation owner across presentation changes. Transport errors preserve
uncertain operation state until an authoritative receipt resolves it.

Desktop lead and named runtimes use the same
[host bridge](../apps/desktop/src/main/bot-process/host-bridge.ts) to resolve
workspaces and admit execution. Each worker supplies its own authorization
and account grant. The bridge binds accepted foreground claims to their
conversation, and removes the exact claim if its receipt is abandoned.

## Workspace responsibilities

The [root workspace index](../README.md#workspaces) links each package's README.
`packages/ui` owns browser presentation. `packages/storage` supplies strict JSON
reads and bounded file I/O used by desktop, CLI, and runtime. Path authorization
and schema validation stay with the calling domain. `packages/characters` and
`packages/skills` supply native data. Optional
skills remain in an explicit catalog outside default discovery.

Keep normal SDK persistence and lifecycle ownership upstream. Product state must
surface corrupt or unreadable data rather than replacing it with fabricated
empty state. The frozen lockfile pins the upstream SDK packages. See
[SDK maintenance](sdk.md), [development](development.md), and [testing](testing.md)
for the relevant workflows.

ElizaOS owns native messages and agent memory through its SQL persistence
adapter. Doolittle's per-runtime SQLite database owns client records such as
projects, conversation metadata, and run receipts. Its searchable transcript is
a read projection of native messages. Imported and forked transcripts are
staged there until the native room is seeded. Runtime reconciliation treats
ElizaOS as the authority once the native room exists.

The SDK's advanced-memory service also owns long-term memories. On upgrade,
Doolittle imports the runtime's legacy SQLite memories into PGlite and records
the migration in the destination. The original rows are retained for recovery.

The local consolidation target is one PGlite database per runtime. The pinned
SDK SQLite adapter requires a different Node version and cannot migrate the
PostgreSQL-backed plugin schemas the runtime uses. Move product records behind
an asynchronous storage boundary before switching their database. The SQLite
transcript index uses FTS5 and the desktop host reads project consent directly
from SQLite. Both need equivalent search and authorization behavior before
retiring that store. Verify existing profiles against staged copies and keep
the legacy database available for rollback until the new reads are verified.

## Reviewed desktop handoffs

Open **Conversation options → Conversation history**, select a personal
transcript, and open **Agent branches**. Select Hermes or OpenClaw and type
the task. **Use recent messages** fills the editor with up to six visible
user and assistant messages. Review the newest 16,000 characters and remove
anything private. The native confirmation names the executable and shows
the text. The original conversation keeps its existing agent.

The desktop looks for a configured Unix executable in `~/.local/bin`,
`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` or `/bin`. It starts
[Hermes](https://hermesagent.com/docs/user-guide/features/acp) or
[OpenClaw](https://docs.openclaw.ai/cli/acp) over ACP only after confirmation.
OpenClaw uses its configured gateway and a unique session key on the main agent.
Each handoff gets a fresh ACP session and temporary working directory.
The desktop can reuse one healthy connection for up to eight handoffs
with a 30-second idle limit. Switching executable, bot, project or source
conversation closes it. Failures, cancellation and permission requests also
retire the connection. Doolittle supplies no
MCP servers, attachments, terminal or filesystem services and declines ACP
permission requests. **Only run trusted installations.** A temporary directory
does not sandbox a process. Agents can use their own accounts, tools, files
and remote services. Cancellation cannot undo work already performed.

One handoff runs at a time with a two-minute timeout. The private local
record under `runtime/agent-branches` is keyed by conversation owner,
project, session and creation time. Up to 20 entries are kept per source.
Use **Remove branch and memory** to delete an entry and its ElizaOS report. These records are separate from
session exports and deletion, and external agents may retain their own copies.
**Continue from here** prepares a new editable handoff. **Add reply to original
draft** appends quoted text for review. Sending that draft adds it to the
original transcript. Cross-bot knowledge sharing still requires separate
promotion and access grants.

ElizaOS coordinates approved desktop handoffs. The desktop holds a single-use
approval for the selected bot, project, external agent and request. The runtime
redeems it over worker-host RPC. Only the desktop can launch the reviewed
command. A runtime failure never triggers a direct retry.

For a short public lookup from the lead, the confirmation shows the Exa query
and the possible charge. After approval, ElizaOS runs its gated WEB_SEARCH
action if Exa is configured. The host accepts only bounded source fields for
that approved query, quotes the evidence as untrusted data in the ACP task,
and keeps the source list and reported cost with the local branch. The
external process receives no API key or reusable search capability.

After successful completion, the runtime scans the reply for credential patterns
and prompt injection. It extracts up to three short statements (600 characters
total). ElizaOS stores each report as semantic long-term memory keyed by a
branch-specific UUID. A separate entity per bot and project keeps personal
chats in their own scope. The runtime imports one old cache entry per turn
and removes it from the cache after a successful write.

On a desktop turn, ElizaOS searches the scoped long-term table by vector
similarity. The database returns up to three matches without the vectors.
On local PGlite the background handoff service creates a partial index on
agent and entity for long-term memories. Shared Postgres schema is untouched.
Word matches from the newest 12 reports and pending imports can fill empty
slots. An empty scope skips embedding. A local Ollama provider or the
configured Eliza Cloud embedding service receives report and query text.
If embeddings are unavailable, the runtime keeps the report and retries
indexing in a runtime service. The service checks one pending report at a
time, backs off for a minute after provider failure and stops polling when
the queue is empty. No new chat or external agent is required. Restart
after enabling a local embedding model that was missing at startup.

The desktop save label confirms storage. It does not guarantee indexing.
Direct replies and planning receive up to three attributed, unverified
reports. Filters are heuristic, so omit sensitive details before sending.
Remove the branch before deleting or moving its source conversation to
erase the report. This leaves prior chat replies and copies held by an
external agent untouched.

For an opt-in live check, set `DOOLITTLE_HANDOFF_TEST_HOME` to a dedicated
test home with configured Hermes and OpenClaw launchers under `.local/bin`,
start the gateways and set `DOOLITTLE_HANDOFF_MODEL` and
`DOOLITTLE_HANDOFF_OLLAMA_PORT` for a local Ollama-compatible chat model. Set
`DOOLITTLE_HANDOFF_EMBEDDING` to the installed embedding model (default
`nomic-embed-text:latest`).
Run `playwright test tests/e2e/desktop-branch.pw.ts` after building CLI and
desktop. The test sends synthetic facts, restarts Electron, opens a new
personal chat and asks for both answers using different vocabulary. Both
agent launchers are removed from the test profile before reopening. Without
the test home the same command exercises a disposable ACP fixture.
