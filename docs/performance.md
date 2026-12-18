# Desktop and runtime performance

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
execution pays the remaining startup cost. Reopened profiles with an existing
SQL store still activate the engine. An API snapshot can already be ready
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
nub scripts/benchmark-desktop-boot.ts --idle --footprint --runs 5 "$BASE" .
nub --expose-gc scripts/benchmark-history-storage.ts "$BASE"
nub --expose-gc scripts/benchmark-history-storage.ts . --migrate-from "$BASE" --check
nub scripts/benchmark-provider.ts "$BASE"
nub scripts/benchmark-provider.ts . --check
```

The desktop numbers are medians from five launches of each build with the
order reversed each round. Reopen uses 128 completed runs of 1,400 events
each. CPU sums live processes. Physical memory sums vmmap footprint estimates.
Renderer memory, Chromium shared pages and OS caches vary between launches.

The storage benchmark seeds 20 runs per owner, times 31 updates, reopens
and checks each binding. It searches 200 eight-message chats with 16 KiB
code replies. The provider benchmark uses a local event stream with the
real client and SDK field extractor. It replaces inference and network I/O.
Each reported provider result is the median of three 31-sample medians.
The local request and event bodies remained 159 and 30,202 bytes respectively.
Opt-in usage evaluation records queue time, request count, serialized request
bytes and time to response headers without saving bodies or credentials.

Run `nub run check:performance` to verify transcript space and exact streamed
output on the current checkout. These checks avoid absolute timing thresholds.
