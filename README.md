# distributed-browser-compute

Distributed batch computing across **real browser peers**: independent Chromium pages discover
each other through a WebSocket signaling server, connect to a coordinator page over real
**WebRTC DataChannels**, and execute WASM kernels (compiled from AssemblyScript) inside pools of
**Web Workers**. Nothing is simulated: the network emulation, scheduler, lease/heartbeat fault
tolerance and k=2 Byzantine verification all run inside the browsers, driven end-to-end by a
Playwright harness.

![dashboard](results/dashboard.png)

> [!WARNING]
> **Honest caveat:** all peers share *one* machine — an Apple M3 Pro (11 CPU cores, 19 GB RAM).
> The coordinator, N peer renderers and their worker threads contend for the same cores, and
> other workloads were running on the machine during the benchmark (load average ~14). Speedup
> numbers therefore measure *this system's* parallel efficiency under contention, not a
> distributed cluster's. Latency/bandwidth experiments use the token-bucket network emulator, so
> their RTT axis is controlled even though the machine is shared.

## Architecture

Star topology: the coordinator page holds one WebRTC DataChannel per worker peer. The signaling
server is used **only** for discovery and SDP/ICE exchange — task input/output bytes never touch
it.

```mermaid
flowchart LR
    subgraph bench["Node bench harness (Playwright)"]
        H[run-all.ts]
    end
    subgraph node["Node process"]
        SS["signaling server (ws)<br/>discovery + SDP/ICE relay only"]
        FS["static file server<br/>dist/ + kernels.wasm"]
    end
    subgraph browsers["Chromium pages (one browser context each)"]
        C["coordinator page<br/>JobEngine: scheduler,<br/>leases, dedupe, k=2 verify"]
        P1["peer-0<br/>worker pool 1..8<br/>WASM kernels"]
        P2["peer-1<br/>worker pool<br/>WASM kernels"]
        Pn["peer-N ..."]
    end
    H -->|launch & drive| browsers
    C <-->|"WebSocket (signaling)"| SS
    P1 <-->|"WebSocket (signaling)"| SS
    P2 <-->|"WebSocket (signaling)"| SS
    C <-.->|"WebRTC DataChannel<br/>binary task frames"| P1
    C <-.->|"WebRTC DataChannel"| P2
    C <-.->|"WebRTC DataChannel"| Pn
    FS --> C
    FS --> P1
```

Module map (`src/`):

| module | role |
|---|---|
| `core/protocol` | frame codec (length-prefixed JSON header + binary payload, fragmentation below the SCTP limit) and hand-written runtime validators for every message type |
| `core/kernels` | kernel types, pure-JS reference kernels, WASM host wrapper, job decomposition (Mandelbrot tiles, matmul blocks, Monte Carlo π) |
| `core/scheduler` | pure scheduling policies: `static` round-robin, `work-stealing`, `ewma` (throughput/latency weighted) |
| `core/fault` | immutable lease table (grant/renew/expire/revoke), result ledger (dedupe + k=2 majority + quarantine) |
| `core/engine` | transport-agnostic coordinator core (`JobEngine`) — unit-tested in Node with simulated peers |
| `core/net` | token-bucket shaper + constant-delay queue (network emulator) |
| `server` | WebSocket signaling server, static file server |
| `browser` | `PeerLink` (RTCPeerConnection + emulated send path + backpressure), worker pool / inline executor, peer runtime, coordinator runtime |
| `bench` | Playwright harness, per-experiment runners, chart builder |
| `assembly/kernels.ts` | AssemblyScript source for the WASM kernels, compiled at `npm run build` |

## Protocol

DataChannel frames are binary: `[u32 LE header length][UTF-8 JSON header][payload]`, fragmented
into ≤ 64 KiB pieces and reassembled in order. Every header is validated at runtime on receipt.

| message | direction | purpose |
|---|---|---|
| `hello` | peer → coord | protocol version, worker count, executor kind |
| `configure` | coord → peer | network-emulation settings + heartbeat interval (acked with `configured`) |
| `assign` | coord → peer | unit id, task id, attempt, impl (`wasm`/`js`), kernel params + input payload |
| `cancel` | coord → peer | drop a queued unit (superseded replica) |
| `result` | peer → coord | FNV-1a output hash, measured work, timing breakdown + output payload |
| `task-error` | peer → coord | kernel exception; unit is re-queued |
| `heartbeat` | peer → coord | every 200 ms, lists in-flight unit ids → renews their leases |
| `ping`/`pong` | coord ↔ peer | RTT measurement feeding the scheduler and the emulated-latency checks |

## Scheduling

The scheduler is a pure function of `(pending units, peer views)` — unit-tested on simulated
peers. Three policies:

- **static round-robin** — unit *i* is owned by peer *i mod N* forever; a peer only ever runs its own queue.
- **work-stealing** — same initial placement, but a peer with free slots and an empty queue steals from the tail of the longest other queue.
- **EWMA-weighted** — shared queue; each unit goes to the peer with the earliest estimated finish time `(inflight cost + unit cost)/rate + RTT`, where `rate` is an EWMA of *measured* work per millisecond (for Mandelbrot, total escape iterations rather than pixels — row cost varies ~100×, so pixel counting would mis-estimate both speed and cost). Windows scale with relative throughput (`window × rate/maxRate`, slow peers can't hoard tail work) **plus** the bandwidth-delay product `RTT × rate / meanCost`, so fast or high-RTT peers pipeline deeper. In the tail (queue no longer fills all windows) a unit waits for its earliest-finish peer rather than being handed to a slower one — preventing slow-peer stragglers.

Window: base `windowPerWorker × workers` (2×1 in the benches).

## Fault tolerance

- **Leases**: every dispatch is leased (`leaseMs`). Expiry re-queues the unit with `attempt+1` and marks the peer *suspect* (excluded until it returns a result). Heartbeats list in-flight units and renew their leases, so slow-but-alive tasks are never re-executed.
- **Heartbeat timeout** (1 s): peer declared dead, its leases revoked and re-queued immediately.
- **Result dedupe** by task id: a late result from the original (or a re-executed copy) is counted as a duplicate, never applied twice.
- **k=2 verification**: a sampled fraction of tasks runs on two distinct peers (exclusions enforced by the scheduler). Matching hashes accept the task; a mismatch schedules a third tie-break replica, the majority wins, and the losing peer is **quarantined**: never scheduled again, its in-flight units re-queued, and every task whose sole evidence was that peer's unverified result is **re-opened and re-executed**. Verified by unit tests and by a live Byzantine-peer bench (below).

## Results (full bench, 2026-12-10, wall 402 s, medians of 2–5 reps)

### (a) Speedup vs peers — compute scales, network-bound kernels don't

| kernel | 1 peer | 4 peers | 8 peers |
|---|---|---|---|
| Mandelbrot WASM | 1 | 3.58 | **4.72** |
| Mandelbrot JS | 1 | 3.23 | **5.54** |
| Matmul WASM-SIMD | 1 | 0.99 | **0.81** |
| Matmul JS | 1 | 1.26 | 1.42 |

Mandelbrot inputs are tiny (parameters only), so compute scales until machine contention bites.
Matmul ships 512 KiB of input per task (32 MB per job): the measured **raw DataChannel ceiling
on this machine is only 27–52 MB/s** (64 KiB messages, one-way echo RTT 0.1 ms), so the
coordinator can't feed peers faster no matter how many join — the WASM-SIMD kernel is *so fast*
(compute:transfer ≈ 1:10) that adding peers is useless, while the slower JS kernel at least
reaches 1.4×. This inversion — the better kernel scaling *worse* — is the honest headline of
panel (a).

### (b) Schedulers on heterogeneous peers (CDP throttling 1/1/1/2/3/4×)

| policy | heterogeneous | homogeneous |
|---|---|---|
| static RR | **2.79 s** | 0.98 s |
| work-stealing | **1.29 s** | 0.96 s |
| EWMA-weighted | **1.29 s** | 0.93 s |

Dynamic policies are **2.2× faster** with heterogeneous peers (work redistributed 102..29 units
fast→slow vs a rigid 64 each) and no worse when homogeneous. Deviation note: CDP
`Emulation.setCPUThrottlingRate` only throttles a page's **main thread**, not Web Workers, so
this experiment uses the main-thread *inline executor* (same WASM, no worker pool).

### (c) Failures: frozen peers mid-run (JS halted via CDP debugger at 30% progress)

| peers hung (of 6) | heartbeat 1 s + renewed leases | lease-only 3 s | no fault tolerance |
|---|---|---|---|
| 0 | 2.26 s | 2.03 s | — |
| 1 | 2.45 s | 3.32 s | **never completes** (510/512 tasks in 10 s) |
| 2 | 2.76 s | 3.36 s | — |
| 3 | 3.38 s | 3.44 s | — |

Hung peers keep their DataChannel open, so detection is purely lease/heartbeat-driven. Lease
renewal works: zero spurious re-executions at k=0. Closing a tab instead (transport failure)
recovers in the same way (2.18 s for 1 kill, detected at the heartbeat timeout).

### (d) Efficiency frontier: chunk size × RTT (4 peers)

Parallel efficiency `T1/(4·T4)` peaks at **0.83–0.85** for 16–64-row chunks at RTT ≤ 20 ms and
collapses to **0.02** for 1-row chunks at RTT 100 ms under work-stealing. The EWMA policy's
latency-aware windows (bandwidth-delay product pipelining) lift exactly those cells: **0.24 vs
0.02** at (1 row, RTT 100) — a 12× improvement — while matching work-stealing elsewhere
(full grid in `metrics.json`). Oversized chunks (256 rows = 4 tasks for 4 peers) lose to load
imbalance (efficiency ≈ 0.45–0.52 everywhere).

### (e) Per-task time breakdown (RTT 20 ms)

Small chunks are dominated by network transit (65% at 1 row) and scheduling idle; large chunks
by compute (63% at 64 rows) or tail imbalance (47% idle at 256 rows). Shares are of the sum of
the four categories; network transit and worker idle overlap by construction — see the exact
formulas in `bench/summary.ts`.

### (f) Worker-pool scaling inside one browser (no network)

| kernel | WASM 1→8 workers | JS 1→8 workers |
|---|---|---|
| Matmul (GMAC/s) | 6.7 → **33.3** (≈67 GFLOP/s) | 0.89 → 5.2 |
| Monte Carlo (Gsamples/s) | 0.57 → 3.6 | 0.23 → 1.5 |
| Mandelbrot (Mpx/s) | 1.7 → 11.3 | 1.5 → 11.0 |

WASM-SIMD matmul is ~6.5× the JS kernel; Monte Carlo ~2.4×; Mandelbrot WASM≈JS (V8's JIT handles
the simple escape loop as well as WASM). All scaling curves bend after ~5 workers — the 11-core
machine also runs the browser's main threads and other agents' workloads.

### Byzantine verification (in `metrics.json`, not a panel)

One of 6 peers corrupted every output byte. With verification sampling fraction `f`:

| f | makespan | correct output? | units dispatched |
|---|---|---|---|
| 0 | 227 ms | **no** (silent corruption) | 1.0× |
| 0.1 | 294 ms | yes — peer caught, quarantined, its other results re-run | 1.2× |
| 0.25 | 319 ms | yes | 1.3× |
| 1.0 | 460 ms | yes | 2.0× |

## Reproduce

```bash
npm install        # pinned deps; Playwright 1.61.1 matches the pre-cached chromium build 1228
npm test           # builds WASM+bundles, runs 67 unit tests + 2 integration tests (~1 min)
npm run bench      # full benchmark (~7 min on M3 Pro) → results/{metrics,chart_data}.json + dashboard.png
npm run bench:quick  # smoke mode (~30 s) → results/quick/
npx tsx bench/rebuild-charts.ts  # re-render dashboard from existing metrics.json
```

The renderer is the shared `scripts/render_dashboard.py` run with `/tmp/projects1-venv/bin/python`.
WASM is built from `assembly/kernels.ts` by `npm run build` (AssemblyScript, SIMD enabled).

Tests: scheduler policies on simulated peers (incl. a discrete-event makespan comparison),
lease expiry/renewal/revocation, ledger dedupe/tie-break/quarantine, token-bucket pacing with
fake timers, frame codec + message validation, WASM-vs-JS bit-exactness in Node, signaling
server relay/validation, the full engine against simulated hung/corrupt peers, plus two
browser-level integration tests (3 real peers over WebRTC with a mid-run kill; the `--quick`
bench pipeline end-to-end).

## Limitations

- **One machine**: peers are renderer processes sharing 11 cores and loopback; results show
  parallel efficiency under contention, not wide-area behavior. Network latency/bandwidth are
  emulated deterministically in the send path (token bucket + delay queue), so the RTT axis of
  panel (d) is exact, but real DataChannel transit underneath is loopback-fast (0.1 ms echo RTT).
- **Loopback WebRTC required granting camera/mic permission** to the contexts: Chromium only
  enumerates non-default-route interfaces (incl. loopback) with media permission, and this
  machine's default route is a VPN tunnel that drops hairpinned UDP.
- CDP CPU throttling does not reach Web Workers, so the heterogeneity panel runs kernels on the
  peers' main threads (same WASM); ping RTT there is inflated by execution blocking, which is
  why the heterogeneous+RTT setting is collected but not charted.
- Mandelbrot's viewport cost is highly skewed (interior rows ≫ edge rows); the scheduler
  compensates by measuring actual iterations, but static-cost policies still see variance.
- No security hardening: the signaling server and protocol validation are suitable for a local
  testbed, not the open internet (no authentication, no rate limiting on signaling).
- Numbers vary run to run: the bench machine is shared with other agents (load average ~14);
  medians of 2–5 repetitions are used throughout and raw repetitions are in `metrics.json`.
