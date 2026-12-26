# Desktop and runtime performance

## Native extension replay and large replies

The desktop extension host requests contiguous text ranges from the worker.
Only text already available in the journal can be grouped. Each range ends
at a message or part change, control event, cursor gap or 16,384 UTF-16 units.
The host still syncs the journal and cursor before notifying listeners.
Other consumers retain individual SSE frames. Extensions should concatenate
message deltas, since their chunk boundaries can change.

Local Node 26.13.1 measurements used the worker routes and native extension
host over loopback. Each run replayed five 4,096-character source excerpts
in 512 chunks each. Two runs per format in reverse order gave these results.

| Replay metric                                           |  Legacy frames |  Native ranges |
| ------------------------------------------------------- | -------------: | -------------: |
| Median elapsed per answer                               |   80.9–82.8 ms | 16.95–17.01 ms |
| Process CPU for the median replay                       | 12.17–12.24 ms |   2.69–3.50 ms |
| HTTP response bytes per replay                          |         73,370 |          9,121 |
| Durable publications per replay                         |             10 |              2 |
| Cumulative host state bytes written across five answers |        779,829 |        159,079 |

The remaining two publications commit text and completion separately.
These results measure write traffic and local HTTP bytes. They do not
measure installed size, provider traffic or live token arrival latency.

Against a3784540, 32 oversized source chunks of 65,536 characters took
31.48 ms before and 5.91 ms after, with CPU falling from 31.54 to 5.97 ms.
For 1,500 eight-character chunks the same test moved from 6.21 to 5.34 ms.
Each figure uses the median elapsed sample of seven after two warmups.
With twelve separate roughly two-million-character inputs, keeping the
bounded prefixes alive after GC retained 48.61 MB of JS heap before and
0.72 MB after. This stress case measures sliced string retention, not RSS.
Run the delta script against each revision using the same fixture.

```sh
nub scripts/benchmark-transport.ts --legacy-stream
nub scripts/benchmark-transport.ts --check
nub --expose-gc scripts/benchmark-deltas.ts --check
```

## Separating browsing from activation

The desktop can serve local history and workspace status before the agent is
ready. A fresh profile leaves the engine idle. A clean local store can wait for
its recorded wakeup. Unknown state requires immediate recovery. Active connectors, worker bots
and external databases keep their normal startup path. An execution request
waits for the same activation even if several callers arrive together.

The first comparison below uses `4cda9bb9` and `19297cd2` on macOS arm64.
Each column reports the median of five launches or a direct byte count.
Browsing includes reading sessions and workspace status. Immediate activation
requests the full engine as soon as the desktop API responds.

| Workload                                                         |   Before |    After |
| ---------------------------------------------------------------- | -------: | -------: |
| Source, fresh immediate activation                               | 2,264 ms | 1,749 ms |
| Packaged, fresh immediate activation                             | 1,574 ms | 1,585 ms |
| Packaged, reopened immediate activation                          | 1,104 ms |   973 ms |
| Packaged, reopened workbench visible during immediate activation |   916 ms | 1,027 ms |
| Packaged, fresh browsing                                         |   995 ms |   914 ms |
| Packaged, reopened browsing                                      | 1,102 ms |   977 ms |
| Packaged, fresh browsing CPU through a one-second dwell          |   2.36 s |   1.87 s |
| Packaged, fresh browsing physical footprint                      |  611 MiB |  487 MiB |
| Packaged, reopened browsing physical footprint                   |  800 MiB |  765 MiB |
| Packaged runtime, distinct files                                 |  160 MiB |  110 MiB |
| Complete unpacked app, distinct files                            |  497 MiB |  447 MiB |
| Six continuation messages, repeated tool output                  | 25,684 B | 12,402 B |
| Six continuation messages, different outputs                     | 25,684 B | 25,676 B |

The previous package already shipped an empty schema. The first pass closed
the source startup gap but left fresh packaged activation essentially flat.
The reopened workbench appeared later in the immediate test even as the
engine finished earlier. Measure both separately. A follow-up overlaps plugin
assembly with extraction and waits for the seed worker to exit before opening
SQL. Source builds reuse a verified schema tied to the installed SDK.

In a second five-pair source run against the same baseline, fresh activation
fell from 1,808 to 1,531 ms and reopened activation from 1,106 to 969 ms.
The fresh workbench appeared at 966 ms versus 765 ms. Baseline variation
between runs was large enough to rule out a general window speedup claim.

The default package removes duplicate database drivers and makes
[two native components optional](releases.md#desktop-runtime-components).
The Electron framework alone still occupies about 198 MiB on this Mac.

Continuation bytes measure serialized message content. Each request keeps a
copy of the most recent repeated output and refers to it locally. A separate
loopback Codex probe measured 54 extra bytes per eligible request for the
scoped cache key. Only provider usage can establish actual cache reads.
These fixtures measure neither inference latency nor internet traffic.

## Earlier storage and streaming work

These are local macOS arm64 comparisons against `5954feb0`. They measure
individual workloads. No live provider, customer data or production traffic
was used.

| Workload                                                  |    Before |    After |
| --------------------------------------------------------- | --------: | -------: |
| Fresh desktop API ready                                   |  1,881 ms | 1,054 ms |
| Fresh full engine ready when requested at once            |  1,916 ms | 2,085 ms |
| Reopened full engine with history                         |  1,233 ms | 1,077 ms |
| Fresh browsing CPU through a one-second dwell             |    5.21 s |   2.84 s |
| Fresh browsing process tree, physical footprint           | 1,129 MiB |  648 MiB |
| Workspace status response body                            |  36,513 B |  2,239 B |
| Prepared runtime, logical file sizes                      |   616 MiB |  269 MiB |
| Prepared runtime, distinct files counting hard links once |   616 MiB |  160 MiB |
| Record a run and update conversation time                 | 10.274 ms | 0.078 ms |
| Ownership heap retained after opening 10,000 runs         |  3.29 MiB | 0.19 MiB |
| Fresh transcript database                                 |  30.73 MB | 17.08 MB |
| Local structured reply processing, 7,000 characters       |  94.34 ms |  0.82 ms |
| CPU to publish a 64 KiB reply in 40-character chunks      | 400.84 ms | 0.275 ms |

## What moves to first use

Fresh browsing defers the database and agent. A request for full status or
execution pays the remaining startup cost. Reopened profiles without a valid
wakeup record still activate the engine. An API snapshot can already be ready
when the workbench first observes it. This makes the observed timestamp an
upper bound. The workbench itself took 1,024 ms before and 1,048 ms after.

The [offline packaging option](releases.md#codex-distribution) restores the
native Codex payload. One first-use download and validation on this Mac took
50 seconds. Reusing the installed binary took under 1 ms. Packaging or copying
a directory can expand hard links. Neither directory size estimates network
transfer. The source tree dropped 59,513,763 tracked bytes from the two former
SDK directories. Existing Git history and installed dependencies remain.

The first ownership import took 27.9 ms versus 6.6 ms to open the old JSON.
Subsequent opens took 0.59 ms versus 6.00 ms. The two legacy copies remain
untouched for recovery, so the migrated fixture initially grew from 4.39 MB
to 6.36 MB. Retain the SQLite database and its identity file together. A
missing or mismatched identity blocks reuse of stale JSON. Treat this upgrade
as one-way when restoring a profile. The transcript migration freed pages
for reuse in place. The file remained 30.73 MB with 16.97 MB in use.

## Reproduce

Build two checkouts with their own frozen dependency graphs. Run the new
scripts from the candidate root with `BASE` set to the older checkout.
Repeat the two storage commands in alternating order five times.
Repeat the two provider commands three times.

```sh
nub scripts/benchmark-desktop-boot.ts --profile both --history --resources --runs 5 "$BASE" .
nub scripts/benchmark-desktop-boot.ts --profile both --history --idle --footprint --runs 5 "$BASE" .
nub scripts/benchmark-continuation.ts "$BASE"
nub scripts/benchmark-continuation.ts . --check
nub --expose-gc scripts/benchmark-history-storage.ts "$BASE"
nub --expose-gc scripts/benchmark-history-storage.ts . --migrate-from "$BASE" --check
nub scripts/benchmark-provider.ts "$BASE"
nub scripts/benchmark-provider.ts . --check
```

The desktop numbers are medians from five launches of each build with the
order reversed each round. Reopen uses 128 completed runs of 1,400 events
each. CPU sums live processes. Physical memory sums vmmap footprint estimates.
Renderer memory, Chromium shared pages and OS caches vary between launches.
For packages, substitute the paths to the two executables for the source
directories. Use `--footprint` only on macOS. Exclude hydration timings from
`--idle` runs because the dwell and memory measurement delay activation.

The storage benchmark seeds 20 runs per owner, times 31 updates, reopens
and checks each binding. It searches 200 eight-message chats with 16 KiB
code replies. The provider benchmark uses a local event stream with the
real client and SDK field extractor. It replaces inference and network I/O.
Each reported provider result is the median of three 31-sample medians.
The local request and event bodies remained 159 and 30,202 bytes respectively.
Opt-in usage evaluation records queue time, request count, serialized request
bytes and time to response headers without saving bodies or credentials.

Run `nub run check:performance` to verify transcript space, exact streamed
output and repeated context size. These checks avoid absolute timing thresholds.

## Semantic handoff review

Three local macOS Electron runs sent one synthetic fact to each agent,
restarted the app and asked a fresh personal chat for both answers using
different vocabulary. All three passed. The median journey was 13.3 s
(range 12.3–15.2 s), including UI, startup and restart. A temporary stdio
relay timed ACP messages with a monotonic clock, starting just before
launching each executable. The relay recorded method names and timings only.
These are independent medians in milliseconds.

| Agent               | Launch to prompt | Prompt to first answer text | Launch to completion |
| ------------------- | ---------------: | --------------------------: | -------------------: |
| Hermes b0e6904a     |            1,325 |                       3,040 |                4,632 |
| OpenClaw 2026.10.35 |            1,237 |                         335 |                1,933 |

The agents used local MLX Qwen2.5-3B-Instruct-4bit. Doolittle used a
temporary Ollama-compatible adapter to the same model and ONNX quantized
all-mpnet-base-v2. The adapter requested plain text for chat. This tests
real providers and local SQL recall with synthetic inputs. It excludes
internet latency, hosted inference and large production histories.

Before local embedding reuse, the same question reached the embedding
endpoint three times (26, 27 and 19 ms of individual model time, partially
overlapping). It reached the endpoint once per timed run after reuse
(20, 24 and 22 ms). This saves two calls per question in this workload.
Do not attribute differences in total journey time to embedding reuse.

## Reopen and handoff benchmarks after lifecycle changes

The same source desktop on macOS used 128 completed runs of 1,400 events
each. Three launches per configuration measured browsing through a one-second
dwell before the first full status request. The process count stayed at five.
The physical footprint is a vmmap estimate. Chromium allocator inspection
produced warnings in both runs. RSS is a separate upper estimate.

| Median                      | Existing store before | Clean reopen after |
| --------------------------- | --------------------: | -----------------: |
| History and workspace ready |              1,141 ms |             781 ms |
| Process tree CPU            |                3.43 s |             1.89 s |
| Physical footprint          |               737 MiB |            450 MiB |
| Summed RSS                  |             1,298 MiB |            851 MiB |

A separate three-pair control used the updated build and alternated launch
order. Removing the benchmark profile's wake record forced immediate recovery.
Requesting the full engine at the first opportunity took 1,066 ms from launch
with forced recovery and 1,435 ms from launch with deferral. Deferral moves
work to the first request. The one-second dwell measurements include time
spent measuring memory and cannot measure first-request latency.

```sh
nub scripts/benchmark-desktop-boot.ts --profile reopened --history --idle --footprint --runs 3 .
nub scripts/benchmark-desktop-boot.ts --profile reopened --history --force-recovery --runs 3 .
nub scripts/benchmark-desktop-boot.ts --profile reopened --history --runs 3 .
```

### Repeated handoffs

The same local setup described above ran two Hermes requests, two OpenClaw
requests, a restart with both launchers removed and a paraphrased question
in a new chat. Each agent returned one relevant fact and one distractor.
Both configurations used deferred startup. Each cell is the median of three
runs. Request times include the wait for the UI to confirm durable storage.

| Measurement             | Fresh processes | Reused connection, fresh sessions |
| ----------------------- | --------------: | --------------------------------: |
| First Hermes request    |        5,342 ms |                          4,836 ms |
| Second Hermes request   |        5,333 ms |                          3,821 ms |
| First OpenClaw request  |        2,817 ms |                          2,320 ms |
| Second OpenClaw request |        1,811 ms |                            813 ms |
| Entire desktop test     |          22.0 s |                            18.0 s |

The first call still launches each agent. Its variation cannot be credited
to reuse. An intermediate run could not reach the composer after restarting
from History. The final three runs explicitly returned to the workspace
before shutdown and checked the new composer before typing. This adds a
navigation step to the final test time. Restarting directly from History
remains a separate case. These small samples do not establish tail latency.

Hermes accounted for about half the final journey. Measure time inside the
agent and its model next. For immediate chat, measure how much of activation
can overlap composing the first message. For larger histories, measure scoped
SQL query plans and tail latency before adding a second index. Returning three
vector matches or twelve keyword candidates bounds data transfer, but the
database may examine many more rows. These runs do not measure storage or
network savings from the lifecycle changes.

## Profiling first dispatch and agent context

Local macOS source builds, three trials per condition. For first dispatch the
test opened the lead composer before the fixture's first full status request,
entered the same message, allowed one second to compose and timed Send until
the offline provider notice appeared. The existing profile lookup starts
after 380 ms of inactivity for queries of at least four characters. Starting
activation on the first ordinary edit reduced the median from 342 to 241 ms
(231–354 and 237–251 ms). This measures dispatch, excluding model generation.
Typing then abandoning a message can now load the lead. Focus, restoration
and command prefixes alone do not request warmup. The automated regression
uses one character to isolate activation from profile lookup.

For the four-handoff test, every launch closed Electron in History with the
branch expanded. Both launchers were removed from the desktop test profile
before reopening. The model and agents match the earlier comparison. The
local adapter requested a concise plain text answer with the named places
from any relevant reports. It supplied no place names. The underlying
model server received the real requests. Request bytes below exclude HTTP
headers, auxiliary calls and responses. They are local traffic.

| Median                    |   Before |  Updated | Updated with text-only Hermes ACP |
| ------------------------- | -------: | -------: | --------------------------------: |
| Second Hermes handoff     | 3,323 ms | 3,317 ms |                          1,314 ms |
| Hermes main model request | 41,320 B | 41,320 B |                           2,558 B |
| Time serving that request | 2,734 ms | 2,635 ms |                            213 ms |
| Second OpenClaw handoff   |   806 ms |   804 ms |                            807 ms |
| Four handoffs and recall  |   18.1 s |   17.5 s |                            14.1 s |

The default journey ranges overlap. The substantial Hermes improvement came
from a separate profile experiment. Hermes b0e6904a accepted the following
in the isolated test home's configuration. This affects all ACP sessions
using that profile. Use a dedicated profile only for work that needs no tools.
Doolittle does not edit the operator's Hermes configuration.

```yaml
platform_toolsets:
  acp: []
```

The live test opens a fresh conversation directly after restart and verifies
its composer is focused and empty. The offline test also reopens History
after inserting a branch reply, then verifies immediate keyboard input goes
to the new chat. The previously hidden History heading and the menu command
share a label. Select the visible command when the panel is retained.

## Desktop size inventory

A fresh runtime staging pass on macOS arm64 measured regular-file lengths
once per inode. The Electron installation and desktop build were measured
separately. These are component sizes before signing, distribution compression
and final packaging. The November unpacked app is from a different commit.

| Component           |   MiB | Main contributors                                                 |
| ------------------- | ----: | ----------------------------------------------------------------- |
| Electron frameworks | 251.8 | Electron binary 198.0, SwiftShader 15.7, resources 12.7, ICU 10.3 |
| Staged runtime      | 110.4 | PGlite WASM and data 15.4, TypeScript 8.7, database seed 4.9      |
| Desktop dist        |  24.4 | TypeScript worker 6.6, editor project context 4.3, Monaco API 2.6 |

The runtime's logical paths total 187.0 MiB. Hard links already save
76.6 MiB. Verify those links after distribution before counting additional
savings. The desktop bundles and traced runtime both include TypeScript
functionality in different processes. Trace the scorer's compiler dependency
first, then measure a chat-only installation with editor and browser assets
delivered on demand. Preserve offline editing for the full install. Removing
the entire traced ElizaOS namespace would leave the largest component intact.

## Memory size and scoped lookup

Run `nub scripts/benchmark-handoff-memory.ts` to exercise the ElizaOS SQL
adapter in a disposable PGlite database. The fixture contains 10,000 reports
across 100 project entities, with 768-dimensional seeded vectors. One exact
match per project competes with out-of-scope exact matches. The script checks
the winning ID, result counts and scope for every call. It measures 21 warm
queries after three warmups, before and after installing the same local
partial index used by the handoff service. Model time is excluded.

| SDK operation         | Before p50 / p95 | After p50 / p95 |
| --------------------- | ---------------: | --------------: |
| Twelve recent reports |   1.22 / 1.31 ms |  0.48 / 0.63 ms |
| Three vector results  |   3.00 / 3.11 ms |  2.12 / 2.31 ms |

Creating the scope index took 5.94 ms and 88 KiB. It applies to local
long-term memories. The embedding relation occupied 80.0 MiB, of which
39.5 MiB was indexes. The memories relation occupied 4.8 MiB including
its existing indexes. These are PostgreSQL relation sizes, excluding WAL,
agent databases and source transcripts. Generating and inserting this batch
with the SDK vector index active took 75.2 s. This includes SQL random
vector generation. It is not a measure of production import throughput.

For large imports, measure generating vectors separately from writing them
and maintaining the SDK index. Test lower-precision storage only with SDK
support and a representative recall set. A second vector store would add
another copy of the most expensive data. The existing [pgvector filtering
guidance](https://github.com/pgvector/pgvector#filtering) describes why an
index on selective filter columns helps scoped queries.

## GPUI and modular desktop experiment

On macOS arm64 the [native prototype](../apps/gpui/README.md) starts a
source-backed ElizaOS host on first submission. Electron remains the full
desktop. Both ran the four reports above against local Hermes b0e6904a,
OpenClaw 2026.10.35, MLX Qwen2.5-3B-Instruct-4bit and a local Ollama
adapter using quantized all-mpnet-base-v2. The adapter asked for concise
place names without supplying the answers. Timings below are medians of
three local runs. Model servers and shared gateways are outside both trees.

| Measurement                                  | Compact Electron |      GPUI |
| -------------------------------------------- | ---------------: | --------: |
| Visible workbench or first frame callback    |           759 ms |    134 ms |
| Before activation, summed physical footprint |        457.9 MiB | 135.6 MiB |
| After restart and successful recall          |        827.8 MiB | 826.6 MiB |
| CPU time in surviving processes after recall |           3.94 s |    2.22 s |
| Surviving processes after recall             |                5 |         4 |

The startup comparison includes different work. Electron loads History and
workspace status and waits one second before the idle sample. GPUI opens
an empty composer and waits 450 ms. Both post-recall samples use a 450 ms
dwell. The native test sends through view handlers and Electron uses
Playwright. GPUI's first frame ranged from 134 to 318 ms. The stripped
executable is about 16.3 MiB, excluding the Node host and source
dependencies. It cannot establish a full installer saving. macOS vmmap
warned about Chromium allocator introspection. Treat footprint sums as
estimates. The post-recall difference is smaller than run-to-run variation.
Profile the loaded host before replacing the desktop for memory savings.

To reproduce, run the native instructions linked above and
`nub scripts/benchmark-desktop-boot.ts --idle --footprint --runs 3`.
For the existing live desktop-branch Playwright test set
`DOOLITTLE_MEASURE_HANDOFF=1` for post-recall sampling. Leave it unset for
timing, since inspecting the process tree adds overhead.

### Agent profiles

Auto uses a user-installed executable named hermes-text or openclaw-text
under ~/.local/bin for short writing tasks or explicit requests without
tools. Each must implement the same ACP entrypoint as the corresponding
agent and select a dedicated profile. Configure the Hermes text home with
the YAML above. The regular agent remains the default for other work and
when the optional executable is absent. Standard always chooses the normal
agent. Explicit Text profile fails closed when missing. External programs
can still run tools. These choices affect routing only. No failed send
is automatically replayed.

| Compact Electron, same four reports         | Standard |   Auto |
| ------------------------------------------- | -------: | -----: |
| Second Hermes reply                         | 3,825 ms | 808 ms |
| Second OpenClaw reply                       |   809 ms | 807 ms |
| Entire journey including restart and recall |   19.7 s | 12.9 s |

Only Hermes had a separate text launcher. Set
`DOOLITTLE_HANDOFF_TEST_PROFILE=full` to force Standard. The timed runs
were sequential and include warm model caches. An earlier baseline trial
timed out waiting for the first saved report while the desktop was being
rebuilt. Its cause is unresolved. Both subsequent sets completed 3/3.
GPUI completed four sends in 6.63 s and the separate restart-to-answer
step in 1.68 s at median. These omit Electron navigation and teardown.

### Editor and external tools

Set `DOOLITTLE_DESKTOP_EDITOR=plain` for the desktop renderer build and
its IDE retention test. The compact renderer ships 4.25 MB of JavaScript
versus 18.20 MB normally. A 5 MB budget checks for accidental Monaco
inclusion. Text editing, saved files, previews and retained drafts remain
available. Syntax services and Monaco workers require the normal build.
This is a build choice. Switching requires rebuilding or reinstalling.
The existing [Codex installer](releases.md#codex-distribution) and
external Lightpanda command remain independent. For HTTP-only operation
set `DOOLITTLE_BROWSER_PROVIDER=basic`. The ElizaOS browser plugin remains
in the shared runtime. No dynamic editor download service was introduced.

### Half-precision storage and retention

Run `nub scripts/benchmark-handoff-memory.ts --precision` to compare
temporary tables with the same 10,000 vectors, scope index and cosine HNSW
index. Run `nub scripts/benchmark-handoff-precision.ts` with the local
embedding endpoint for twelve fixed report and paraphrase pairs.

| Temporary table and indexes |   vector |  halfvec |
| --------------------------- | -------: | -------: |
| Before deletion             | 79.2 MiB | 35.1 MiB |
| After deleting 5,000 rows   | 79.2 MiB | 35.1 MiB |
| After VACUUM FULL           | 39.8 MiB | 17.6 MiB |
| Initial HNSW build          |  10.88 s |  31.54 s |
| Compaction and rebuild      |   4.60 s |  15.19 s |

The scoped top-three sets agreed on 300 of 300 IDs across 100 synthetic
queries. Both formats ranked the intended report first for all twelve
paraphrases. These are small quality checks and a single maintenance trial.
Deletion leaves space for reuse. Compaction recovered space but required a
rewrite. Keep the SDK schema and existing deletion semantics. No automatic
expiry, table rewrite or precision change runs on user data.

### Electron runtime hibernation

The standard Electron build keeps its renderer, Monaco, drafts and window.
After five continuous minutes hidden or minimized, the desktop probes its
local lead process. Set `DOOLITTLE_DESKTOP_HIBERNATE_MS=0` to opt out.
The probe never starts a cold SDK. A ready local PGlite runtime may retire
only with no active requests, workers, runs, terminals, ACP sessions,
pending decisions, messaging connectors or enabled automations. Unknown
tasks and failed checks keep it running. The listener counts requests
during inspection, including ones which finish before the final check.
The desktop stops routing new active work to the retiring process and the
child rechecks before using normal shutdown. A clean exit starts a passive
API. Opening the window alone does not require inference or a database.

For a matched local comparison with isolated fresh profiles, build the
desktop and CLI and run each command separately.

```sh
DOOLITTLE_TEST_HIBERNATE_MS=0 nub scripts/benchmark-desktop-sleep.ts 3
DOOLITTLE_TEST_HIBERNATE_MS=1500 nub scripts/benchmark-desktop-sleep.ts 3
nub scripts/benchmark-desktop-boot.ts --idle --footprint --runs 3
nub scripts/benchmark-deltas.ts
```

The sleep workload activates the SDK, waits one second, hides the window
for 5.5 seconds, measures three more seconds of idle CPU, then shows it
and requests full status. The accelerated timeout changes when the check
runs. Full status includes reactivation but excludes model inference.
Physical memory sums macOS vmmap footprints. Chromium allocator warnings,
variable GPU allocation and the short CPU interval limit precision.
CPU samples exclude the transition and any processes already gone.

| Local measure                                 |      Before |       After |
| --------------------------------------------- | ----------: | ----------: |
| Active desktop median                         |     758 MiB |     748 MiB |
| Hidden desktop median                         |     696 MiB |     579 MiB |
| Hidden lead process median                    |     394 MiB |     100 MiB |
| Idle process CPU time over 3 s                |       40 ms |       10 ms |
| First full status after showing window        |       17 ms |      521 ms |
| Fresh workbench median                        |      831 ms |      829 ms |
| Core ready median                             |    5,577 ms |    5,591 ms |
| Passive browsing median                       |     465 MiB |     441 MiB |
| Journal, 1,500 small deltas                   |     5.53 ms |     1.70 ms |
| Journal, 32 large deltas                      |     6.19 ms |     5.10 ms |
| Runtime top-level JS modules                  | 3,424,189 B | 2,976,771 B |
| Staged runtime, logical bytes                 | 196,108,331 | 195,660,589 |
| Four agent replies, restart and recall median |      11.5 s |      11.6 s |

The final three hidden samples ranged from 477 to 622 MiB. An earlier
three-run build measured 503 MiB at median and 717 ms to reactivate.
The lead process consistently released about 293 MiB. The GPU process
grew during the transition and offset part of that saving. Do not infer
an overall speedup, sustained CPU reduction or power savings from this
short window. The journal benchmark uses its own nine-sample selection. The packaged
runtime reuses the staged Zod dependency. Both traces retained 10,553 SDK
files and emitted 156 conservative diagnostics. These sizes exclude
Electron and do not measure a signed installer or network transfer.

The three-run agent comparison used real Hermes and OpenClaw processes,
isolated homes, automated native approval, MLX Qwen2.5-3B and local
all-mpnet-base-v2 embeddings. An Ollama-compatible test adapter restated
retrieved reports in the prompt for both timing sets. A separate 14.7 s
run removed that prompt adjustment, restarted without the agent launchers,
hibernated the runtime with an unsent draft, verified the passive state
and recovered both places from a paraphrased question. Model servers
ran outside the measured Electron process tree.

### Hidden Chromium GPU memory

The earlier 579 MiB hidden result included transient rendering. On this
Mac, hiding the window left the document reporting visible. The lead
restart sent booting and ready states to the renderer. A trace showed a
spinner, 70 DOM mutation records and a GPU footprint rise from 154 to
365 MiB before it fell to 88 MiB at 8.5 seconds. With sleep disabled,
the hidden page recorded zero mutations. This was a temporary peak.

Desktop IPC now holds those presentation events during hidden retirement.
Transport subscribers still see the restart. Showing or restoring the
window delivers the latest state and refreshes the catalog generation
once. Failed or stopped backends remain observable immediately.

Three local runs per build with the same 1,500 ms test timeout, standard
Electron UI and fresh profiles gave these medians. GPU samples used the
PID identified by Electron every 50 ms for 5.5 seconds after hiding.

| Measure                                          |    Before |     After |
| ------------------------------------------------ | --------: | --------: |
| GPU at hide                                      | 112.5 MiB | 123.4 MiB |
| Peak GPU while hidden                            | 329.9 MiB | 123.4 MiB |
| Peak increase over each run's own starting value | 225.7 MiB |     0 MiB |
| GPU at 5.5 seconds                               | 143.5 MiB |  60.6 MiB |
| Desktop tree at 5.5 seconds                      | 488.4 MiB | 400.6 MiB |
| Full status on return                            |    512 ms |    520 ms |

The largest observed increase after the change was 0.03125 MiB.
Shorter spikes between samples are possible. Use the matched values
above for comparison because the old sequential vmmap reads changed
the timing of the sample.

Run this check on demand with the desktop built on macOS and a Node
runtime supporting node:ffi.

```sh
DOOLITTLE_TEST_HIBERNATE_MS=1500 nub scripts/benchmark-desktop-sleep.ts 3 --check
```

The check requires deferred runtime status, at most 32 MiB of GPU growth
per run and a 100× improvement in per-PID footprint sampling. It compares
five vmmap invocations with 5,000 Darwin proc_pid_rusage calls on the
same GPU process. One verification measured 119.4 versus 119.38 MiB,
657 ms versus 0.78 microseconds per read. This includes launching vmmap
and excludes one-time FFI setup. Only the benchmark uses native sampling.
Ordinary macOS footprint measurements fall back to vmmap when needed.
The dwell and activation steps still take real time.

### Electron main process on macOS

The default tray used the 1,024 × 1,024, 16-bit application PNG. In one
hidden-window vmmap trace, Core Graphics images accounted for 90.9 MiB
of the 173 MiB main process. V8 used about 14 MiB of heap. Changing only
the tray raster size dropped the active footprint to 68.5 MiB. The main
build now produces 18 and 36 pixel versions of the same artwork. Electron
loads them as 1× and 2× menu-bar representations. The Dock icon, renderer
and other platforms' tray paths are unchanged.

The ElizaOS deadline helper also caused a 627 KB protocol chunk to load
on startup. The main build allows tree shaking of that specific SDK entry
when it contains only re-exports. Both consumers keep using the SDK helper.
A follow-up vmmap trace showed 96 KiB of Core Graphics images, with most
remaining dirty memory in two application-specific allocator regions.
The mapping labels do not identify the objects inside them.

Run `nub scripts/benchmark-desktop-main.ts 3 --check` after building the
CLI and desktop on macOS. This on-demand check uses isolated profiles,
reads the main PID's physical footprint, checks both tray image scales
and caps active and hidden memory at 100 MiB. It waits for a clean
retirement receipt and verifies deferred status before requesting a wake.
In the timing runs the app hid after one second active and used a 1.5 s
retirement delay. During investigation, a hide event arrived while
isVisible() still returned true and the retirement timer never started.
The main window now forwards visibility transitions directly.

| Local median, three completed runs per build |    Before |    After |
| -------------------------------------------- | --------: | -------: |
| Main process before activation               | 172.3 MiB | 64.3 MiB |
| Main process active                          | 171.7 MiB | 62.3 MiB |
| Main process hidden                          | 173.3 MiB | 63.8 MiB |
| Active V8 heap used                          |  14.8 MiB | 11.8 MiB |
| Workbench ready                              |    838 ms |   394 ms |
| First full status after wake                 |    536 ms |   543 ms |

These are local Electron 45.4.1 measurements on Apple silicon. Each
completed hidden sample was taken about 5.5 seconds after hiding. One
additional run after the event change missed the 15-second retirement
deadline. Two diagnostic runs and the next two uninstrumented runs
completed. The timeout remains unexplained. The table excludes incomplete
and instrumented runs. Startup timing is sensitive to cache state. The
memory numbers exclude the GPU, renderer and ElizaOS child.

### Dropped window events and whole-app memory

On macOS a native hide can leave `isVisible()` false without delivering a
hide event. In one of four fresh launches this left the runtime ready with
no idle probe or shutdown receipt after 15 seconds. The desktop now checks
native visibility every 30 seconds or one idle interval, whichever is shorter.
A missed hide starts the full idle interval when detected. Focus and normal
window events still take the fast path. The main process rechecks visibility
before probing and committing. Setting the interval to zero via
`DOOLITTLE_DESKTOP_HIBERNATE_MS=0` disables the fallback too.

Run `nub scripts/benchmark-desktop-main.ts 4 --check` on macOS. With a
1.5 second idle interval, 3/4 launches completed before and 4/4 after.
Successful launches reached the first scheduled check at about 5.5 seconds
in both sets. This is a sampling time, not exact retirement latency.
Median full-status wake took 540 ms before and 527 ms after. These small
samples establish no speedup. The scheduled-job Electron test also drops
hide, show and focus notifications deliberately and checks one reconnect.

Physical footprint in MiB, fresh offline profiles with no external agents.
The first column is one instrumented pre-fix run. Remaining columns are
medians of four post-fix runs, calculated independently per row. The script
groups processes outside Electron's metrics as runtime and children. In this
workload that was the managed Node process.

| Process  | Active before | Before first request after fix | Active after | Asleep after |
| -------- | ------------: | -----------------------------: | -----------: | -----------: |
| Runtime  |         392.3 |                          100.3 |        392.6 |         96.8 |
| GPU      |         177.8 |                          276.8 |        140.8 |         59.2 |
| Main     |          63.1 |                           61.7 |         62.6 |         63.5 |
| Renderer |          61.1 |                           59.9 |         61.1 |         61.2 |
| Utility  |           7.4 |                            7.3 |          7.4 |          7.3 |
| Total    |         701.6 |                          506.6 |        665.9 |        288.2 |

The pre-fix total asleep was 290.2 MiB. GPU footprint varies during startup.
The fix recovers missed retirements, with little change in steady runtime
cost. In a separate diagnostic launch, tracing WebAssembly.Memory creation
identified PGlite's 128 MiB allocation growing to 184.4 MiB. Matching that
extent to the three contiguous writable regions in `vmmap -resident` gives
about 149.6 MiB resident. Used JS heap was 76.9 MiB. These measures overlap
the process footprint. Profile database initialization and growth first
before changing database settings. This sample excludes live inference,
large histories and extra workers.

### Desktop database, runtime and GPU allocation

Three matched fresh-profile launches per build on macOS, using the offline
SDK, standard Electron workbench and a 1.5 second idle interval. Run
`nub scripts/benchmark-desktop-main.ts 3 --check` after building the CLI and
desktop with the database seed installed. The original check used a 280 MiB
active runtime budget. The managed runtime tuning below lowers it to 205 MiB. All six runs retired and woke successfully.

| Median physical footprint or elapsed time |    Before |     After |
| ----------------------------------------- | --------: | --------: |
| Whole tree before first full status       | 502.6 MiB | 440.9 MiB |
| Whole tree active                         | 669.0 MiB | 442.0 MiB |
| Managed runtime active                    | 392.7 MiB | 222.4 MiB |
| GPU active                                | 146.9 MiB |  89.9 MiB |
| Whole tree asleep                         | 287.1 MiB | 263.4 MiB |
| Visible workbench                         |    372 ms |    398 ms |
| Full status after wake                    |    558 ms |    548 ms |

GPU reclamation varies between runs. The active GPU ranged from 78 to
179 MiB after tuning. In a separate three-launch comparison, 25 ms samples
from workbench availability until one second after activation showed median
GPU peaks of 299.8 and 241.9 MiB. SDK ready time from launch was 1,102 and
1,122 ms respectively. Add `--gpu-peak` for that sampling window with
node:ffi. This excludes GPU allocations before the workbench became visible.

- The pinned disk seed allocates 128 MiB of shared buffers. Using 16 MiB alone
  brought the active runtime to 276 MiB. A local 20,000-row fixture with 200
  indexed history reads and ten text scans showed similar lookup times at
  4, 8 and 16 MiB, but scans took about 134, 126 and 111 ms respectively
  across two passes. The 16 MiB setting applies once to the exact stock
  config in a managed profile, including existing installs. Custom configs,
  external databases and WAL settings remain untouched. An unseeded SDK
  fallback can pick up tuning on the next activation.
- Embedded Node uses a 4 MiB V8 semi-space. A 2 MiB trial saved only about
  5 MiB more and delayed readiness. A more aggressive size optimization
  trial reached 180 MiB but took 1,353 ms to become ready.
- On macOS Chromium receives a 32 MiB GPU memory estimate for cache sizing.
  This is not a process cap. Accelerated rasterization and compositing stay
  enabled. An explicit launch switch takes precedence.

These are local source builds. The measurements exclude live providers,
additional workers, multi-display workloads and sustained graphics load.

### Assistant and orchestration dependencies

The managed lead links the assistant and execution modules concurrently at
activation. Plugin registration order stays with the SDK assembly. Named
workers and the private knowledge broker skip the lead's execution preload.
The pinned assistant entry is 4,896,006 bytes and the orchestrator is
1,539,730 bytes. The SDK assistant composition supplies the message service
and memory. Task recovery, execution admission and shutdown depend on the
orchestrator. The orchestrator itself imports the assistant. Moving an import
in the client cannot remove either entry from a fully active lead.

The browser plugin now uses the SDK's plugin and browser-service exports.
A lead with another chat route selected defers the Ollama provider and its
UX hooks if the catalog endpoint is unreachable. A successful local embedding
probe still installs the provider at startup. An unavailable embedding slot
still requires restart after recovery. Route selection shares one registration
promise and resumes after the last successful plugin if a later hook fails.

Run `nub scripts/benchmark-desktop-main.ts 3 --check` with the CLI and
desktop built. Medians from three fresh macOS profiles per build, offline
chat and no reachable Ollama, are below. The activation interval is calculated
per launch from workbench visibility to SDK readiness.

| Measure                |    Before |     After |
| ---------------------- | --------: | --------: |
| Active managed runtime | 223.1 MiB | 221.0 MiB |
| Active process tree    | 442.5 MiB | 441.7 MiB |
| Sleeping process tree  | 263.4 MiB | 264.8 MiB |
| Workbench to SDK ready |    704 ms |    687 ms |
| Launch to SDK ready    |  1,056 ms |  1,091 ms |
| Wake to full status    |    567 ms |    503 ms |

Separate diagnostic launches counted unique source URLs and bytes returned
by Node module load hooks at 1.35 seconds into the managed process, after
both fresh activations had completed. The count fell from 1,815 to 1,745
and source from 25.35 to 24.30 MiB. Both required SDK entries loaded once.
An earlier sample taken during a slower activation missed pending imports
and was discarded. These are loaded source bytes, not installed size.
Physical memory and timings varied between launches. The matched runs
show little whole-app change and do not establish an end-to-end speedup.
More aggressive V8 heap limits cost startup latency. Rewriting the upstream
bundles also produced inconsistent savings. Neither experiment shipped.

### Optional ElizaOS service split

Run `nub run sdk:split` after installing dependencies to build the pinned
ElizaOS 2.0.5 sources with [the service patch](../patches/eliza-services.patch).
It fetches the exact Git revision into a temporary sparse checkout. For an
existing local Eliza repository use `nub scripts/build-eliza-services.ts /path/to/eliza`.
Run `nub run cli:build` for a source desktop. The managed activation hook uses
the split files under the original ESM URLs, then unregisters. Registration,
task recovery and service identity stay synchronous where required. The first
inference loads the message pipeline. Route dispatch, durable task execution
and GitHub requests load their respective handlers on demand. Synchronous
reply checks, action-result conversion and intent extraction live in a policy
module. The planner loads on its first call. The evaluator loads when execution
needs model evaluation or outcome coverage. Rollup groups only static imports,
so the implementation modules remain independently loadable. The earlier
split loaded 23 plugin files on activation. The intermediate build with the
planner split loaded 27, and grouping brought that down to four.

A clean install uses published files by default. To revert without reinstalling,
remove only the two generated `doolittle-services-c094a549.js` entries next to
the SDK entrypoints while the app is stopped. Keep hashed chunks for running
workers. The desktop packager traces the extra entries when present, so a
split build adds about 4.6 MiB alongside the original packages before compression.

Run `node tests/integration/eliza-services.mjs` for export parity, concurrent
pipeline admission, a planner tool call with evaluation, and route dispatch.
The test checks the activation file budget, at least 35% fewer plugin bytes
than published, and when the planner and evaluator first load. The local
model returns deterministic responses. No live provider latency is included.

| Median of five fresh processes per build |   Published | Previous split | Planner split |
| ---------------------------------------- | ----------: | -------------: | ------------: |
| Plugin JavaScript at activation          | 6,435,736 B |    4,441,654 B |   4,031,087 B |
| Node import time                         |      400 ms |         384 ms |        383 ms |
| Node heap after GC                       |    50.9 MiB |       51.7 MiB |      49.4 MiB |
| First local tool turn                    |      9.7 ms |         9.3 ms |       15.2 ms |
| Electron runtime ready                   |    1,081 ms |       1,060 ms |      1,043 ms |
| Electron runtime and children            |   221.5 MiB |      210.5 MiB |     221.9 MiB |
| Active Electron process tree             |   441.3 MiB |      427.2 MiB |     436.5 MiB |

The three builds rotated in order for fresh-profile desktop launches. Each
used the startup portion of `scripts/benchmark-desktop-main.ts` and sampled
physical memory one second after activation. Node measurements used separate
fresh processes. The first tool call followed a rejected coding-profile
probe, which loads the message pipeline before the planner.

Independent five-run `nub scripts/benchmark-desktop-main.ts 5 --check` batches
for the previous and new splits measured readiness at 1,101 and 1,093 ms,
wake at 541 and 528 ms, and hidden process trees at 264.5 and 260.7 MiB.
Active runtime memory rose from 207.5 to 219.8 MiB in those batches too.
The earlier startup penalty did not recur, but timing ranges overlap.
The smaller retained JS heap did not produce a whole-app memory saving.
The split remains opt-in pending packaged validation.

### Managed runtime allocation after the planner split

The earlier import comparison collected garbage before measuring Node heap.
The Electron benchmark measures macOS physical footprint one second after
activation, including unused heap pages and temporary native buffers.
The previous split alone produced both 204 and 222 MiB in diagnostic launches.
The difference between plugin builds was not a reliable estimate of retained
plugin memory.

Separate diagnostic launches used V8 heap-space samples, GC events, weak
references to large file reads and the physical footprint of the managed
process. There was no extra child process. In a 225 MiB sample the runtime
still held PGlite's 9,878,433-byte WASM input buffer. A diagnostic major
collection in similar launches reclaimed 13–14 MiB of physical memory. The
tuned sample had released that input buffer and external memory was about
16 MiB instead of 27 MiB. The buffer explains part of the difference.
These overlapping measures cannot attribute all reclaimed pages to PGlite.

Embedded Node now uses V8 memory-saver mode with 40% heap growth and the
existing 4 MiB nursery semi-space. This leaves the maximum heap unchanged.
The active runtime uses normal V8 collection. The settings apply to source and
packaged Electron runtime launches, excluding the browser process, renderer,
standalone CLI and explicit Nub override.

| Fresh desktop median, three launches per build |    Before |     After |
| ---------------------------------------------- | --------: | --------: |
| Managed runtime and children                   | 222.7 MiB | 173.1 MiB |
| Active process tree                            | 441.6 MiB | 389.2 MiB |
| Hibernating process tree                       | 265.0 MiB | 250.5 MiB |
| Runtime ready                                  |  1,232 ms |  1,148 ms |
| Full status after wake                         |    665 ms |    582 ms |

Run `nub scripts/benchmark-desktop-main.ts 3 --check` on macOS with the
same split SDK, fresh profiles and local database seed. The new budget is
205 MiB for the active runtime. GPU allocation and startup timings vary.

A separate startup-only comparison sampled cumulative managed process CPU
one second after readiness. Five launches per configuration gave 219.7 to
172.7 MiB, 1.96 to 2.16 CPU-seconds and 1,170 to 1,194 ms to readiness.
A looser 100% growth setting in three trials used 188.6 MiB and 1.98
CPU-seconds. The 40% choice favors active memory. The timings do not
establish a startup speedup. Long-running inference and packaged builds
were outside these measurements.

### Startup CPU and memory across the desktop

Run `nub scripts/benchmark-desktop-main.ts 5 --startup-only --check`
on macOS for launch-only measurements. Omit `--startup-only` for retirement
and wake. CPU is cumulative user and system time from the same process
snapshot as the footprint sample, one second after SDK readiness. Processes
that already exited are excluded. The runtime bucket contains descendants
absent from Electron's metrics. A replacement process starts its own CPU
counter, so subtracting active CPU from hidden CPU is invalid.

The embedded runtime starts with a 40 MiB old-space setting and one
concurrent marking worker. The existing semi-space, memory saver and 40%
growth policy remain. One diagnostic launch per configuration recorded nine
major collections before and six after in the first 1.65 seconds. A 96 MiB
initial setting reduced collections to three but raised the pre-activation
runtime footprint from about 63 to 84 MiB even after a 2.5 second wait.

| Same renderer, five fresh launches per setting, median |  Previous |     Tuned |
| ------------------------------------------------------ | --------: | --------: |
| Runtime CPU                                            |    2.12 s |    2.04 s |
| Process tree CPU                                       |    3.21 s |    3.15 s |
| Runtime before activation                              |  62.6 MiB |  60.5 MiB |
| Runtime after activation                               | 172.8 MiB | 169.5 MiB |
| Active process tree                                    | 392.0 MiB | 383.5 MiB |
| Workbench visible                                      |    403 ms |    412 ms |
| Runtime ready                                          |  1,153 ms |  1,163 ms |

These interleaved source launches used the same offline profile setup and
local PGlite seed. Host load varied substantially. The CPU difference is
small relative to run-to-run variation and the earlier 1.96 s reference
remains lower. No wall-time speedup was established. A separate main-thread
sample found module compilation and file reads ahead of GC. The next CPU
investigation should trace which imports can wait until the first actual
request for their services. This sample excludes inference and worker load.

With the updated renderer, three full lifecycle runs passed the memory,
retirement and wake checks. Median active memory was 361.0 MiB, including
168.3 MiB for the runtime. Its 2.36 CPU-seconds accounted for about 62%
of the 3.82 CPU-seconds across surviving processes. These separate runs
were slower than the paired experiment (1,490 ms to readiness). Hidden
memory was 247.2 MiB, including about 58 MiB for the deferred backend.
Median wake took 672 ms. GPU memory was largest at workbench presentation
(234.9 MiB), then fell to 61.9 MiB after activation and 57.3 MiB hidden.

Some Retina Electron captures missed regions of Chat and Settings despite
successful interaction and layout checks. Increasing the GPU estimate to
80 MiB produced complete native captures in a spot check but raised the
three-run active GPU median to 131.5 MiB and the tree to 429.6 MiB.
The default stays at 32 MiB. It remains unclear whether the capture
artifacts also appear during normal on-screen use.

### Managed core loading and the first draft

`nub run sdk:core` builds the installed, pinned core without a network
checkout. `nub run sdk:split` includes this step before the assistant and
orchestrator build. Run `nub run cli:build` after changing the loader.
A clean installation still uses the published core until the optional build.
Remove the generated `doolittle-core-c094a549.json` from the SDK core dist
directory with the desktop stopped to disable only the core optimization.

The managed entry installs a temporary Node load hook before the host's
first core import. All public ESM paths share the generated chunks. Loading
the public entries under their canonical URLs before removing the hook lets
later plugins reuse the same constructors. The loader skips absent or
mismatched builds. The package trace includes both original and optimized
entries and the catalog JSON. The generated trace adds 2.77 MB before
compression. The source CLI also shares the SDK's Zod and removes whitespace
from compiled JavaScript. The packaged runtime already did both.

Run `nub tests/integration/eliza-core.mjs` to compare the public exports,
runtime class name, shared public functions, registry IDs and module budget
against the installed core in fresh processes. The isolated comparison saw
391 versus 28 core loads. The separate desktop trace below used the
managed entry and counted unique file URLs returned by Node load hooks in
the first 1.7 seconds. Source size is the sum of the corresponding file
sizes. This is a measure of loader input, not physical disk traffic or
compilation time. Synthetic re-exports are excluded.

| Desktop activation      |       Before |        After |
| ----------------------- | -----------: | -----------: |
| Core files              |          387 |           28 |
| Core source             |  4,157,439 B |  2,766,214 B |
| All files               |        1,752 |        1,395 |
| All source              | 23,142,008 B | 20,179,460 B |
| Resolution observations |        4,349 |        3,432 |

Three interleaved fresh offline launches per managed entry used the same
final renderer, previous plugin splits, local PGlite seed and V8 settings.
Use `nub scripts/benchmark-desktop-main.ts 3 --startup-only --check`.
The new renderer skips usage requests for empty conversations and fetches
the command catalog on slash input. Both sides of the comparison include
these changes.

| Median                | Previous entry | Optimized entry |
| --------------------- | -------------: | --------------: |
| Workbench visible     |         387 ms |          396 ms |
| SDK ready from launch |       1,074 ms |        1,044 ms |
| Runtime CPU           |         1.93 s |          1.87 s |
| Process tree CPU      |         2.98 s |          2.92 s |
| Active runtime        |      168.7 MiB |       167.7 MiB |
| Active process tree   |      384.9 MiB |       382.5 MiB |

Small timing differences overlap normal launch variability. Three separate
complete lifecycle runs measured 168.8 MiB active runtime, 383.6 MiB active
tree, 242.6 MiB hidden tree and 534 ms to full status after showing the
window. These runs exclude live inference and packaged application launches.

Native UI checks covered a first offline turn, theme changes, draft shortcuts,
slash completion, Settings and layout at 1320 and 520 px. Retina captures
still intermittently missed tiles at the 32 MiB GPU estimate. Disabling GPU
compositing increased the active tree to 443.5 MiB and the hidden tree to
329.6 MiB across two launches, so this experiment was discarded. Higher
GPU estimates were used for diagnostic previews only.

### Retina rendering and managed SDK activation

The 32 MiB override left visible tiles unpainted even after layout completed.
A native frame check in the desktop layout journey now measures contrast at
three text labels in the captured workbench. It failed on the old build and
passed with automatic tile sizing and CPU rasterization on macOS. GPU
compositing and WebGL remained enabled. Explicit rasterization switches
still take precedence. In one 120-frame Settings scroll per variant, the
95th percentile frame interval was 9.3 ms before and 8.9 ms after. This
does not cover heavy canvas workloads or additional displays.

The optional `nub run sdk:core` step now also builds the pinned contracts
entries. The packages have separate manifests and fall back independently.
The contracts build adds about 485 kB of JavaScript before compression.
Remove its generated `doolittle-contracts-c094a549.json` from the contracts
dist directory while stopped to disable it. The integration check also
compares public export names, function names and shared identities to the
published contracts. Registry access and update checks now load only when
requested. Agent lifecycle, permission and trajectory services still use
their original SDK modules.

| Managed load trace at 1.7 seconds |   Before |    After |
| --------------------------------- | -------: | -------: |
| Agent files                       |      131 |      119 |
| Contracts files                   |      115 |       48 |
| All files                         |    1,395 |    1,315 |
| Loader input                      | 20.18 MB | 19.72 MB |

Across six fresh Node processes per variant, median host import time was
105.6 vs 105.9 ms and CPU was 143 vs 141 ms. The smaller graph did not
produce a measurable host startup speedup.

Three fresh offline Electron launches per build using
`nub scripts/benchmark-desktop-main.ts 3 --check` produced these medians
on macOS arm64. Memory values are physical footprint in MiB.

| Metric              |   Before |    After |
| ------------------- | -------: | -------: |
| Passive GPU         |    236.5 |    217.3 |
| Active GPU          |     84.7 |     75.4 |
| Active runtime      |    168.0 |    169.3 |
| Active process tree |    381.8 |    378.4 |
| Hidden process tree |    242.1 |    237.0 |
| Workbench           |   382 ms |   399 ms |
| Runtime ready       | 1,058 ms | 1,146 ms |
| Process tree CPU    |   3.03 s |   3.12 s |
| Wake                |   559 ms |   566 ms |

Startup varied with other work on the machine. An interleaved diagnostic
hit 1.05–2.81 seconds across variants during heavy filesystem activity.
Once that activity subsided, three alternating startup-only runs per build
showed 1,059 vs 1,097 ms to readiness and 2.88 vs 2.97 CPU-seconds for
the process tree. Budget for a small startup cost. These local measurements
exclude packaged launches, live inference and external agents.

### Runtime service construction and registration

A sampled startup of the managed desktop process attributed about 9 ms
to application service assembly, 31 ms to SDK service starts and 157 ms
to JS module compilation. The samples contain nested calls and blocking
time. They are separate from the cumulative CPU figures below.

The optional `nub run sdk:core` build now generates a sibling module for
the pinned MCP plugin. The build checks the installed source digest before
moving transport and client imports to first use and Ajv to the synchronous
validation path. Registration still exposes the official plugin and service.
Node caches the canonical module so subsequent marketplace imports reuse it.
Clean installations fall back to the published plugin. The first configured
connection pays the deferred import cost. Run `nub tests/integration/eliza-mcp.mjs`
after the build to verify registration, schema validation and offline tool
discovery over stdio. The gateway also creates its four sibling journals
with one directory sync. Record-level durability is unchanged.

In a 1.7 second managed loader trace the fresh desktop loaded 1,150 files
instead of 1,315, and loader input dropped from 19.72 to 18.84 MB. The
compile-cache experiment added roughly 12 MiB of runtime memory and was
discarded.

Using the same macOS arm64 Electron source checkout, offline profile and
local seed, three interleaved `--startup-only --check` samples per build
gave these medians. Both versions include the Retina rendering fix.

| Startup metric   |    Before |     After |
| ---------------- | --------: | --------: |
| Workbench        |    408 ms |    401 ms |
| Runtime ready    |  1,072 ms |  1,037 ms |
| Managed CPU      |    1.87 s |    1.86 s |
| Process tree CPU |    2.97 s |    2.95 s |
| Active runtime   | 170.9 MiB | 165.2 MiB |
| Active tree      | 382.3 MiB | 381.7 MiB |

Three separate full runs per build with
`nub scripts/benchmark-desktop-main.ts 3 --check` measured the following.

| Lifecycle metric    |    Before |     After |
| ------------------- | --------: | --------: |
| Runtime ready       |  1,065 ms |  1,054 ms |
| Managed CPU         |    1.96 s |    1.91 s |
| Process tree CPU    |    3.06 s |    3.04 s |
| Active runtime      | 170.2 MiB | 166.4 MiB |
| Active tree         | 385.4 MiB | 385.1 MiB |
| Hidden tree         | 239.8 MiB | 239.9 MiB |
| Wake to full status |    546 ms |    572 ms |

The readiness medians returned to the earlier 1,059 ms range. CPU
differences are small relative to run-to-run variation. Wake was slower in
this sample. These measurements exclude packaged builds, live providers
and configured remote MCP servers.

### Activation bundle size and wake latency

The pinned core, assistant and orchestrator builds now shorten internal
identifiers while retaining class and function names. The assistant and
the agent's trajectory code use the same template renderer. That renderer
loads Handlebars synchronously on first template compilation, moving the
parser cost to first use. Run `nub run sdk:split` and `nub run cli:build`
to regenerate both the SDK and managed entry. Published packages remain
the fallback. The focused checks are `nub tests/integration/eliza-core.mjs`
and `nub tests/integration/eliza-services.mjs`. They enforce byte budgets,
exercise rendering and verify that planner and evaluator code still loads
on demand.

A fresh offline macOS arm64 baseline woke in 500 ms across three launches.
It did not reproduce the previous 572 ms median. The comparison below
alternated the previous build and this one in A/B/B/A/A/B order using
`nub scripts/benchmark-desktop-main.ts 1 --check` and fresh profiles.
Wake measures the request for full runtime status immediately after showing
the window. Each median has three samples.

| Metric                    |     Before |      After |
| ------------------------- | ---------: | ---------: |
| Runtime ready             |     986 ms |     958 ms |
| Wake                      |     488 ms |     478 ms |
| Wake range                | 482–498 ms | 472–498 ms |
| Runtime CPU               |     1.84 s |     1.80 s |
| Process tree CPU          |     2.86 s |     2.81 s |
| Runtime before activation |   55.9 MiB |   66.4 MiB |
| Active runtime            |  167.1 MiB |  161.9 MiB |
| Active process tree       |  378.6 MiB |  373.0 MiB |
| Hidden runtime            |   54.6 MiB |   53.4 MiB |
| Hidden GPU                |   49.2 MiB |   53.4 MiB |
| Hidden process tree       |  237.2 MiB |  240.1 MiB |

The passive sample varied from 55.8 to 67.6 MiB on the old build. The
separate initial baseline measured 67.5 MiB. The small wake and CPU
differences overlap normal variability. These runs do not establish a
persistent timing regression or a guaranteed speedup.

Separate instrumented runs recorded loaded JavaScript input. On wake,
the loader saw 447 files and 8.45 MB after the idle gap, down from 491
and 10.16 MB. On cold activation it saw 1,106 files and 16.44 MB, down
from 1,150 and 18.84 MB. Core fell from 2.77 to 2.07 MB. The assistant
and orchestration activation chunks together fell from 4.01 to 3.08 MB.
Two 200 µs interval V8 profiles per build attributed 143 and 146 ms to
ESM compilation before, and 136 and 146 ms after. These profiles exclude
background compiler threads. The file counts measure loader input rather
than physical disk reads. Packaged distribution and live inference were
outside this comparison.

### Drizzle loading and SQL migration checks on wake

Run `nub run sdk:core` after dependency installation. The optional database
build traces the pinned Drizzle ESM graph from its root, PostgreSQL core,
PGlite and node-postgres entries. It stores the original 109 modules in
one indexed file. The temporary activation hook returns byte slices under
their original URLs. Deep imports and later plugins retain the same
constructors. The published modules remain available without the archive.
The two optional artifacts add about 406 KiB before compression.

The pinned SQL migration module computes the same four 32-bit snapshot
accumulators in one traversal. The SDK still creates the snapshot, checks
the migration journal and owns database locking, migrations and recovery.
Run `node tests/integration/eliza-database.mjs` to verify source parity,
driver queries and fingerprints against the installed SDK. A separate
Node microbenchmark on the 49-table snapshot (121,182 UTF-16 code units,
13 calls per implementation) measured 1.87 ms versus 0.24 ms median for
serialization and hashing. This excludes database I/O and snapshot creation.

The desktop runtime now uses a 1 MiB V8 semi-space, with the existing
40% heap growth setting and unchanged heap limit. With the new loader
and a 4 MiB semi-space, the active runtime median rose from 161.1 to
164.5 MiB across three alternating runs per build. Lowering the growth
setting to 35% did not recover the difference in full lifecycle checks.
Precompiling PGlite WASM separately added complexity without a consistent
wake benefit and was dropped.

| Fresh profiles, median of three per build |    Before |     After |
| ----------------------------------------- | --------: | --------: |
| Full status after wake                    |    480 ms |    462 ms |
| Initial runtime ready                     |    987 ms |    961 ms |
| Runtime CPU                               |    1.79 s |    1.75 s |
| Process tree CPU                          |    2.84 s |    2.77 s |
| Passive runtime                           |  66.3 MiB |  60.7 MiB |
| Active runtime                            | 161.3 MiB | 159.9 MiB |
| Active process tree                       | 387.0 MiB | 387.1 MiB |
| Active GPU                                |  94.1 MiB |  94.3 MiB |
| Hidden runtime                            |  53.6 MiB |  59.8 MiB |
| Hidden process tree                       | 238.1 MiB | 243.1 MiB |

The baseline ran interleaved with a 2 MiB semi-space trial on macOS.
That trial measured 462 ms wake, 160.5 MiB active runtime and 61.8 MiB
hidden runtime. Raising initial old space to 48 MiB did not help. The
final 1 MiB configuration ran separately using the same renderer,
offline workload and fresh profiles. The rebuilt main bundle matched
the benchmark configuration byte for byte. Each run verified retirement
and requested full status after showing the window. CPU is cumulative
through the active sample, excluding wake.

Wake samples were 475, 480 and 481 ms before and 461, 462 and 487 ms
after. The medians suggest a modest improvement with overlapping ranges.
The active runtime savings held. Hidden runtime samples ranged from 53.1
to 65.1 MiB before and 59.7 to 60.0 MiB after. The hidden tree median
increased by 5 MiB. These measurements do not establish a whole-app memory
improvement. Long allocation-heavy sessions, packaged distribution and
live inference were outside this comparison.

### PGlite engine loading and the hidden replacement runtime

Hibernation closes the database and retires the managed child. The new
passive child had about 36 MiB of live and uncollected JavaScript objects
in a diagnostic sample. A single collection reduced that to about 25 MiB.
The replacement had not opened PGlite.

After the desktop verifies the hidden replacement, the desktop sends
an idle probe immediately. A passive lead can collect once through a local
Node inspector session. This opens no debugging port. The lead checks
the request generation, worker count, lifecycle and activation state before
collecting. If the inspector is unavailable, normal V8 collection continues.
The check does not run on a visible launch, on every timer tick or at wake.

The optional `nub run sdk:core` build verifies the pinned PGlite 0.4.6
artifact loader and builds a sibling with a direct read for the local
9,878,433-byte engine. The synchronous read can briefly occupy the managed
child's event loop. It does not run in the browser process or renderer.
PGlite retains its combined WebAssembly instantiation and module cache.
Only existing local clusters use this path. Fresh profiles, remote databases
and installations without the optional build retain the published loader. Separate compilation increased active
runtime memory by about 10 MiB and was dropped.

The baseline wake trace showed vector, fuzzystrmatch and pg_trgm archives
decompressing concurrently before engine readiness. Linking all three
took about 4 ms. The driver still loads all three. Run
`node tests/integration/eliza-database.mjs` to exercise vector distance,
edit distance and trigram similarity before and after reopening a disk
cluster. Five fresh Electron Node processes per loader alternated against the
same existing local cluster. Median manager initialization went from
90.43 to 88.09 ms. Through the first query exercising all three extensions
it went from 93.29 to 91.21 ms. This excludes SDK import and migrations.

Run `nub scripts/benchmark-desktop-main.ts 3 --check` for the desktop
lifecycle. The check now measures the replacement separately with a 56 MiB
budget. The baseline used the same workload without the new budget. Each
launch started with a fresh profile, then reopened that database on wake.

| Fresh profiles, median of three per build |    Before |     After |
| ----------------------------------------- | --------: | --------: |
| Full status after wake                    |    529 ms |    486 ms |
| Initial runtime ready                     |   1015 ms |   1061 ms |
| Runtime CPU                               |    1.76 s |    1.88 s |
| Process tree CPU                          |    2.79 s |    3.01 s |
| Passive runtime                           |  60.6 MiB |  60.6 MiB |
| Active runtime                            | 160.4 MiB | 160.2 MiB |
| Active process tree                       | 372.3 MiB | 381.7 MiB |
| Active GPU                                |  79.3 MiB |  88.5 MiB |
| Hidden runtime                            |  60.0 MiB |  47.4 MiB |
| Hidden process tree                       | 243.6 MiB | 233.4 MiB |

The final alternating macOS runs measured wake at 539, 529 and 518 ms before
and 486, 487 and 459 ms after. Host load varied considerably. A separate
three-run baseline at the beginning of the session measured 460 ms median.
These observations support the hidden memory reduction more strongly than
a specific wake speedup. The initial startup and CPU regressions in the
table remained even with the original fresh-profile loader. CPU includes
the first second after readiness and excludes wake. GPU variation accounted
for most of the change in active process-tree memory. Signed packages and
live model requests were not measured.

### Cold startup and WebAssembly compilation

An embedded Node trace with `--trace-wasm-compilation-times` showed V8
optimizing large PostgreSQL functions while PGlite opened the cluster.
The managed desktop now uses a WebAssembly tiering budget of 65 million
instead of the embedded V8 default of 13 million. This keeps optimization
available for repeated work. It affects all WebAssembly in that process,
including agent workers. One diagnostic launch per build recorded 95 and
33 TurboFan compilation events respectively. Compiler threads overlap, so
their elapsed times cannot be added to estimate launch latency.

The optional pinned core build also defers CommonMark construction until
the first assistant text cleanup. The synchronous parser is reused. A
separate loader trace saw 997 files before and 928 after during startup.
Run `nub scripts/build-eliza-core.ts` and `nub tests/integration/eliza-core.mjs`
to rebuild and check first use, reuse, code preservation and SDK exports.

On macOS arm64, each source build ran three fresh offline profiles using
`nub scripts/benchmark-desktop-main.ts 1 --check` in A/B/B/A/A/B order,
then two more per build with `--startup-only` in B/A/A/B order. Both
used the same database seed. CPU is cumulative through one second after
readiness. The last three rows use only the full lifecycle runs.

| Median                 |    Before |     After |
| ---------------------- | --------: | --------: |
| Workbench visible      |    396 ms |    391 ms |
| Cold runtime ready     |    985 ms |    941 ms |
| Runtime CPU            |    1.76 s |    1.52 s |
| Process tree CPU       |    2.80 s |    2.56 s |
| Active runtime         | 160.5 MiB | 158.8 MiB |
| Active process tree    | 382.1 MiB | 379.1 MiB |
| Hidden runtime         |  47.3 MiB |  45.8 MiB |
| Hidden process tree    | 234.8 MiB | 228.6 MiB |
| Full status after wake |    458 ms |    449 ms |

Cold readiness ranged from 975–1,022 ms before and 931–953 ms after.
The earlier 1,061 ms baseline did not recur consistently. Workbench
timings changed direction between samples and wake ranges overlapped
(453–465 ms and 449–461 ms). Treat both as comparable.

Delaying optimization has a cost on repeated queries. A separate embedded
Node check adapted the handoff benchmark to a reopened disk fixture with
1,000 indexed reports, 20 scopes and 768-dimensional vectors. Two processes
per setting each measured 101 calls per operation after three warmups.
Median recent-report lookup moved from 0.56 to 0.53 ms and vector search
from 1.26 to 1.35 ms. Raising the budget to 260 million took vector search
to 1.50 ms, so the desktop uses the lower setting. These measurements
exclude model calls and signed distributions.

### Scoped vector search after startup tuning

The published SQL adapter passed the same embedding to PGlite twice,
once for the similarity expression and once for sorting. The optional
desktop adapter now selects cosine distance once and orders by its alias.
Drizzle converts the returned distances to similarity before the SDK applies
its threshold. This is limited to local `long_term_memories` lookups. The
published adapter remains available for other installs. No schema or
embedding migration is needed. The pinned build adds a 477 KiB JavaScript
file alongside the SDK.

Rebuild with `nub scripts/build-eliza-database.ts`. Run
`node tests/integration/eliza-database.mjs` to compare the published and
desktop adapters on a reopened database. Checks cover one vector binding,
scores, tie order, pagination, thresholds, returned embeddings and isolation
by agent and project. A separate loader trace confirmed that the managed
Electron process actually loaded the generated adapter.

The small benchmark used one reopened, indexed disk database with 1,000
reports across 20 projects, 768 dimensions and three hits per lookup. Each
variant ran in three fresh Electron Node processes with the desktop heap
flags. Each process measured 101 queries after three warmups. Values below
are medians of the per-process percentiles.

| SQL adapter and WebAssembly tiering budget | Vector p50 | Vector p95 |
| ------------------------------------------ | ---------: | ---------: |
| Published, 13 million                      |   1.295 ms |   1.558 ms |
| Published, 65 million                      |   1.439 ms |   1.938 ms |
| Desktop, 65 million                        |   1.050 ms |   1.398 ms |

For a larger comparison run
`nub scripts/benchmark-handoff-memory.ts --desktop`. This switches the
existing 10,000-report fixture to 101 measured calls per adapter and
alternates which adapter goes first, sharing one in-memory cluster.
Both use 768 dimensions, 100 project scopes and the same SDK vector
index. These are separate Node measurements with default runtime flags.

| Scope index | Published p50 / p95 | Desktop p50 / p95 |
| ----------- | ------------------: | ----------------: |
| Absent      |    2.821 / 3.324 ms |  2.336 / 2.678 ms |
| Present     |    1.976 / 2.087 ms |  1.524 / 1.664 ms |

### Whole-app costs after vector search changes

Five fresh offline macOS arm64 profiles per build ran in A/B/B/A/A/B/B/A/A/B
order using `nub scripts/benchmark-desktop-main.ts 1 --check --gpu-peak`.
This comparison covered the database and Exa adapter changes before the
explicit shortcut was connected to the SDK tool executor.
Each launch verified hibernation and requested full runtime status on wake.
CPU covers the surviving processes through one second after activation.
Memory is physical footprint. The GPU sampler ran every 25 ms from the
passive workbench until the active sample.

| Median                 |    Before |     After |
| ---------------------- | --------: | --------: |
| Visible workbench      |    417 ms |    408 ms |
| Local API ready        |    462 ms |    458 ms |
| Cold runtime ready     |  1,066 ms |    980 ms |
| Runtime CPU            |    1.67 s |    1.54 s |
| Process tree CPU       |    2.79 s |    2.58 s |
| Active runtime         | 158.4 MiB | 158.9 MiB |
| Active process tree    | 368.6 MiB | 370.7 MiB |
| Sampled GPU peak       | 224.0 MiB | 224.1 MiB |
| Hidden runtime         |  45.8 MiB |  45.8 MiB |
| Hidden process tree    | 228.5 MiB | 230.4 MiB |
| Full status after wake |    478 ms |    482 ms |

Host load varied. Cold readiness ranges overlapped at 986–1,208 ms before
and 942–1,079 ms after. Wake ranged from 456–513 ms and 448–490 ms.
The startup and CPU results are guardrails. A vector lookup is not on
the fresh-profile launch path. These samples do not establish a new
startup speedup. The earlier 941 ms cold and 449 ms wake medians were
not reproduced in this run.

After wiring the Exa shortcut, a final A/B/B/A/A/B comparison against the
original build used the same command and three new profiles per build.
The final figures below are separate from the earlier five runs.

| Median                 |  Original |     Final |
| ---------------------- | --------: | --------: |
| Visible workbench      |    380 ms |    377 ms |
| Cold runtime ready     |    971 ms |    969 ms |
| Runtime CPU            |    1.56 s |    1.51 s |
| Process tree CPU       |    2.60 s |    2.54 s |
| Active runtime         | 158.5 MiB | 159.1 MiB |
| Active process tree    | 376.9 MiB | 370.9 MiB |
| Hidden runtime         |  45.6 MiB |  45.7 MiB |
| Hidden process tree    | 230.3 MiB | 228.5 MiB |
| Full status after wake |    494 ms |    518 ms |

The final wake median was 24 ms slower. The samples were 494, 460 and
496 ms before and 518, 542 and 483 ms after. The small samples and
overlapping ranges leave the cause unresolved. Active GPU memory varied
from 89.5 to 79.5 MiB at the median and accounted for more than the
difference in the active tree.

The managed runtime accounted for about 60% of startup CPU. Full readiness
followed API readiness by a median 540 ms. A separate instrumented launch
spent 235 ms between starting seed extraction and calling runtime
initialization while imports ran in parallel. Initialization itself used
221 ms wall time and 543 ms of process CPU, including 92 ms wall time
opening the database. The GPU fell to 79.5 MiB active and 49.0 MiB hidden.
After the lead hibernated, Electron accounted for about 183 MiB of the
228.5 MiB tree.

The largest avoidable cost observed was keeping named workers warm.
In a separate disposable desktop profile, create two offline bots and send
one short message to each in succession. Wait for each offline response
before switching. The managed runtime grew from 158 MiB to 290 MiB to
343 MiB. The corresponding whole-app samples were 367, 605 and 693 MiB.
At 10.5 seconds after hiding the window, the runtime still occupied
304 MiB of 620 MiB. At about 130 seconds, status was deferred and the
runtime used 46 MiB of 298 MiB. An earlier short run showed the same
pattern, reaching 681 MiB with both bots. These are offline dispatches,
with no inference or external tools.

The registry normally keeps one quiet named worker for up to two minutes.
At the time of this measurement, even a quiet worker prevented the lead
from hibernating until the worker's own timer expired.

### Exa request sharing

Four simultaneous identical searches in a single runtime used a fixture
transport returning five dated highlights. Calls fell from four to one and
combined JSON request and response bodies from 12,968 to 3,258 bytes.
A subsequent search issued a fresh request. This excludes HTTP headers,
transport overhead, live latency and billing. Independent queries, runtimes
and credentials do not share results.

With a local fixture intercepting the Exa transport, a fresh offline
Electron profile originally returned the model-unavailable message before
making a request. After the shortcut change, the same
`/web site:example.org/docs language reference` turn used one SDK tool call
and displayed the excerpt. Opening Sources verified the expected URL and
publication date. No live Exa account or model was involved.

### Idle named workers and wake

The desktop now checks resident workers when the hidden-window delay expires.
It can retire an idle worker while a different worker is busy. The lead
waits for all workers and pending starts to clear, then runs its own idle
check. If a worker is busy, the host retries within 30 seconds. The default
hide delay remains five minutes. In normal use the two-minute worker timer
can fire first. The change also covers work that ends close to the hide
deadline, when a worker would otherwise keep the lead up for another cycle.

Activity leases, admission, ongoing turns, consultations and automations
veto retirement. The worker checks terminals, ACP sessions, approvals,
input requests, SDK tasks and delegated work. An inconclusive check keeps
the worker alive. Automatic retirement skips explicit execution and broker
cancellation. A request arriving during exit waits for the next generation.

In matched macOS arm64 runs, two disposable offline bots each received one
message through the sidebar. After the second response, the workbench
settled for 3.4 seconds before hiding. The benchmark sets the delay to
1.5 seconds. Each column below is a single run, sampled 10.5 seconds after
hiding. The first run remained awake. The second had already hibernated
by the first sample at 6.5 seconds.

| Two named bots                                    |    Before |     After |
| ------------------------------------------------- | --------: | --------: |
| Hidden runtime and children                       | 298.5 MiB |  46.1 MiB |
| Hidden process tree                               | 627.1 MiB | 365.4 MiB |
| Full status then a follow-up in the selected chat |    159 ms |  1,373 ms |

The follow-up includes a worker restart only after the change. The first
turn remained visible. For regression checks, run
`nub scripts/benchmark-desktop-main.ts 1 --check --named-workers`. This
opt-in variant hides immediately after the two responses, checks the sleep
receipt and 56 MiB runtime budget, then verifies the original session ID and
both turns. With the final pending-activation guard it measured 45.3 MiB
hidden, 468 ms to full lead status and another 855 ms for the named reply.
All replies here are the expected offline provider response.

For a comparison where **both** builds hibernate, run
`nub scripts/benchmark-desktop-main.ts 1 --check --gpu-peak` without named
workers. Five fresh profiles per build ran in A/B/B/A/A/B and B/A/A/B
order. CPU covers startup through one second after readiness.

| Lead-only median       |    Before |     After |
| ---------------------- | --------: | --------: |
| Full status after wake |    556 ms |    484 ms |
| Cold runtime ready     |  1,028 ms |  1,036 ms |
| Runtime CPU            |    1.57 s |    1.62 s |
| Process tree CPU       |    2.67 s |    2.71 s |
| Active runtime         | 159.1 MiB | 153.3 MiB |
| Active process tree    | 374.7 MiB | 365.2 MiB |
| Hidden runtime         |  45.8 MiB |  45.8 MiB |
| Hidden process tree    | 229.3 MiB | 230.1 MiB |

Wake samples ranged from 457–596 ms before and 444–536 ms after. The
median improved 13%, with overlapping ranges and no cold-start or CPU
improvement. Background tool and messaging imports now yield one event-loop
turn to the activating request. Chat still waits for required tools.
The optional split assistant build reuses calendar formatters across
dates, reducing construction from 266 to 28 per import. The month and
weekday maps and both regex sources compared equal across all seven
locales. Regenerate with `nub scripts/build-eliza-services.ts`.

### Named worker reactivation and Chromium memory

At readiness, an offline named worker recorded 738 module loads (12.3 MiB
of source), down from 898 (13.8 MiB). This counts loader events, including
built-ins. A bot with a fixed non-Ollama grant skips the secondary Ollama
text plugin when its server is unreachable. The embedding check still
runs, and a selected Ollama model still gets its text handler. Local skill
paths use the SDK resolver. Skill parsing, serialization and the split
SDK's YAML support now load on first use. The desktop package explicitly
stages these entry points. Rebuild the optional SDK with `nub run sdk:split`.

The embedded Node runtime uses a 2 MiB semi-space to reduce collections
during activation and a 130 million WebAssembly tiering budget to avoid
recompiling infrequently used database routines. The heap limit, worker
retirement policy and hibernation delay are unchanged. On macOS, Chromium
can begin its V8 idle memory checks after six seconds. This applies to
visible renderers too and respects explicit `--js-flags`. There is no
forced garbage collection, page unload or cache eviction.

Run `nub scripts/benchmark-desktop-main.ts 1 --check --gpu-peak --named-workers`.
The benchmark now refreshes the sidebar catalog in place and observes the
follow-up each frame to avoid counting Playwright retry delays. The older
855 ms reply sample used a page reload and a different wait. Compare the
two builds below using the same harness. Both retire two named workers and
the lead, check the sleep receipt, restore the same session and verify the
original turn and the second offline response. The other worker must still
be stopped before the benchmark times its explicit activation over IPC.

| macOS arm64, three fresh profiles per build       |    Before |     After |
| ------------------------------------------------- | --------: | --------: |
| Other worker activation after wake                |    519 ms |    445 ms |
| Lead full status after wake                       |    463 ms |    453 ms |
| Selected chat to visible offline response         |    691 ms |    689 ms |
| Full status plus response, median of per-run sums |  1,154 ms |  1,133 ms |
| Runtime CPU added by both initial chats           |    2.51 s |    2.30 s |
| Runtime with both workers                         | 333.1 MiB | 335.0 MiB |
| Hidden runtime                                    |  45.3 MiB |  44.3 MiB |
| Hidden renderer                                   | 105.5 MiB |  76.9 MiB |
| Hidden GPU                                        | 120.0 MiB | 115.6 MiB |
| Hidden process tree                               | 344.1 MiB | 309.5 MiB |
| Renderer CPU through hidden sample                |    1.12 s |    1.24 s |

The order was B/A/A/B/A/B, with A the original build. The hidden sample
is 10.5 seconds after hide with a 1.5 second retirement delay. Earlier
collection trades renderer CPU for memory. The largest hidden process
is still the GPU. Full wake plus response ranged from 1,100–1,664 ms
before and 1,092–1,319 ms after. The 21 ms median change is within the
variation. These replies exercise offline error handling, without model
inference or network latency.

A separate IPC comparison (A/B/B/A) started one named worker per profile,
then stopped and reactivated it five times, checking readiness each time.
Across ten reactivations per build, excluding the first start in each
profile, the median fell from 455 to 419 ms (8%). This isolates worker
startup from restoring the lead, rendering a response and sending a turn.

For cold starts, four more fresh profiles per build ran just the shared
startup path with `--startup-only` in A/B/B/A/B/A/A/B order. CPU is
cumulative through one second after readiness. The three lifecycle runs
alone measured 994 vs 1,057 ms to ready. The startup-only set measured
972 vs 954 ms. The combined median is near parity, and the slowest new
launch took 1,363 ms versus 1,078 ms before.

| Startup, median of all seven profiles per build |    Before |     After |
| ----------------------------------------------- | --------: | --------: |
| Workbench visible                               |    413 ms |    410 ms |
| Cold runtime ready                              |    988 ms |    980 ms |
| Runtime CPU                                     |    1.55 s |    1.47 s |
| Process tree CPU                                |    2.61 s |    2.51 s |
| Active runtime                                  | 153.9 MiB | 152.6 MiB |
| Active process tree                             | 364.4 MiB | 363.1 MiB |

A separate disk check reopened the same 1,000-report PGlite corpus with
20 scopes and 768-dimensional embeddings in embedded Node (B/A/A/B).
Each process timed 101 queries per kind after three warm-ups. It checked
scope, result counts and the closest match. The median of process medians
went from 0.562 to 0.551 ms for recent reports and from 1.009 to 1.049 ms
for vector search. The latter was 0.04 ms slower in this small sample.
