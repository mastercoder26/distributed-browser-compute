/**
 * Transport-agnostic coordinator core. It owns the task queue, scheduler invocation, leases,
 * heartbeat-based failure detection, re-execution, result dedupe and k=2 verification.
 * The browser coordinator (src/browser/coordinator.ts) feeds it network events; unit tests
 * drive it with simulated peers.
 */
import type { Ledger } from '../fault/ledger.js';
import { createLedger, doneCount, recordResult, reopenTasksOf, unitIdFor } from '../fault/ledger.js';
import type { Lease, LeaseTable } from '../fault/leases.js';
import { emptyLeases, expireLeases, grantLease, leasesOf, releaseLease, renewLeases, revokePeer } from '../fault/leases.js';
import type { TaskSpec } from '../kernels/jobs.js';
import { workUnits } from '../kernels/types.js';
import type { PeerMessage } from '../protocol/messages.js';
import { POLICIES } from '../scheduler/index.js';
import type { PeerView, PendingUnit } from '../scheduler/types.js';
import { fnv1a } from '../util/hash.js';
import { mulberry32 } from '../util/prng.js';
import { ewma } from '../util/stats.js';
import type { EngineConfig, EngineEvent, EngineTransport, JobReport, ReceiveStats, UnitRecord } from './types.js';

type ResultMessage = Extract<PeerMessage, { type: 'result' }>;

interface QueuedUnit {
  readonly unitId: string;
  readonly taskId: string;
  readonly cost: number;
  readonly attempt: number;
  readonly owner?: string;
}

interface PeerState {
  readonly id: string;
  readonly workers: number;
  readonly alive: boolean;
  readonly suspect: boolean;
  /** Proven faulty by verification: never scheduled again, results ignored. */
  readonly quarantined: boolean;
  readonly lastSeen: number;
  readonly rate: number | undefined;
  readonly rttMs: number;
  readonly unitsCompleted: number;
  readonly computeMs: number;
}

interface Dispatch {
  readonly peerId: string;
  readonly attempt: number;
  readonly sentAt: number;
  readonly encodeMs: number;
}

const encoder = new TextEncoder();

export class JobEngine {
  readonly #config: EngineConfig;
  readonly #transport: EngineTransport;
  readonly #clock: () => number;
  readonly #tasks: ReadonlyMap<string, TaskSpec>;
  #queue: readonly QueuedUnit[];
  #peers: ReadonlyMap<string, PeerState> = new Map();
  #leases: LeaseTable = emptyLeases();
  #ledger: Ledger;
  // Append-only logs: kept as private mutable collections because copy-on-write would make
  // the coordinator's per-result work O(n^2). They never escape without being copied.
  readonly #dispatches = new Map<string, Dispatch>();
  readonly #records: UnitRecord[] = [];
  readonly #events: EngineEvent[] = [];
  readonly #completions: number[] = [];
  #counters = { dispatched: 0, duplicates: 0, reexecutions: 0, leaseExpiries: 0, peersLost: 0, mismatches: 0, quarantinedResults: 0, reopenedTasks: 0 };
  #faulty: ReadonlySet<string> = new Set();
  /** Measured work vs static estimate over accepted results; calibrates scheduling costs. */
  #calibration = { work: 0, estimate: 0 };
  #startedAt: number | undefined;
  #finishedAt: number | undefined;

  constructor(config: EngineConfig, tasks: readonly TaskSpec[], transport: EngineTransport, clock: () => number) {
    this.#config = config;
    this.#transport = transport;
    this.#clock = clock;
    this.#tasks = new Map(tasks.map((t) => [t.id, t]));
    const rand = mulberry32(config.seed);
    const verified = new Set(tasks.filter(() => rand() < config.verifyFraction).map((t) => t.id));
    this.#ledger = createLedger(tasks.map((t) => t.id), (id) => (verified.has(id) ? 2 : 1));
    this.#queue = tasks.flatMap((t) =>
      Array.from({ length: verified.has(t.id) ? 2 : 1 }, (_, r) => ({
        unitId: unitIdFor(t.id, r), taskId: t.id, cost: workUnits(t.params), attempt: 0,
      })),
    );
  }

  get done(): boolean {
    return this.#finishedAt !== undefined;
  }

  get progress(): { readonly tasksDone: number; readonly tasks: number } {
    return { tasksDone: doneCount(this.#ledger), tasks: this.#tasks.size };
  }

  /** Register a connected peer. */
  addPeer(peerId: string, workers: number): void {
    const now = this.#clock();
    this.#setPeer({ id: peerId, workers, alive: true, suspect: false, quarantined: false, lastSeen: now, rate: undefined, rttMs: 0, unitsCompleted: 0, computeMs: 0 });
    if (this.#startedAt !== undefined) this.#schedule();
  }

  /** Begin dispatching. */
  start(): void {
    this.#startedAt = this.#clock();
    this.#schedule();
  }

  /** Transport-level failure (DataChannel closed) or heartbeat timeout. */
  removePeer(peerId: string, reason: string): void {
    const peer = this.#peers.get(peerId);
    if (peer === undefined || !peer.alive) return;
    this.#setPeer({ ...peer, alive: false });
    this.#counters.peersLost++;
    this.#event('peer-lost', { peerId, detail: reason });
    const { table, revoked } = revokePeer(this.#leases, peerId);
    this.#leases = table;
    this.#requeue(revoked);
    this.#schedule();
  }

  /** Any liveness signal from a peer. */
  onHeartbeat(peerId: string, inflight: readonly string[]): void {
    const peer = this.#touch(peerId);
    if (peer === undefined) return;
    if (this.#config.renewOnHeartbeat) {
      this.#leases = renewLeases(this.#leases, peerId, inflight, this.#clock(), this.#config.leaseMs);
    }
  }

  /** RTT sample from a ping/pong exchange. */
  onRtt(peerId: string, rttMs: number): void {
    const peer = this.#touch(peerId);
    if (peer !== undefined) this.#setPeer({ ...peer, rttMs: ewma(peer.rttMs === 0 ? undefined : peer.rttMs, rttMs, this.#config.ewmaAlpha) });
  }

  /** A peer reported that a unit failed to execute. */
  onTaskError(peerId: string, unitId: string, message: string): void {
    this.#touch(peerId);
    this.#event('task-error', { peerId, unitId, detail: message });
    const lease = this.#leases.get(unitId);
    if (lease === undefined || lease.peerId !== peerId) return;
    this.#leases = releaseLease(this.#leases, unitId);
    this.#requeue([lease]);
    this.#schedule();
  }

  /** A result frame arrived. */
  onResult(msg: ResultMessage, rx: ReceiveStats): void {
    if (this.#peers.get(msg.peerId)?.quarantined) {
      this.#counters.quarantinedResults++;
      return;
    }
    const peer = this.#touch(msg.peerId);
    const dispatch = this.#dispatches.get(`${msg.unitId}@${msg.attempt}`);
    const lease = this.#leases.get(msg.unitId);
    if (lease !== undefined && lease.peerId === msg.peerId) this.#leases = releaseLease(this.#leases, msg.unitId);
    const cost = this.#tasks.get(msg.taskId) ? workUnits(this.#tasks.get(msg.taskId)!.params) : 0;
    if (cost > 0) this.#calibration = { work: this.#calibration.work + msg.work, estimate: this.#calibration.estimate + cost };
    if (peer !== undefined) {
      // Peer speed in *measured* work per ms, so it does not depend on which tasks it happened to get.
      const sample = msg.timing.computeMs > 0 ? (msg.work / msg.timing.computeMs) * peer.workers : undefined;
      this.#setPeer({
        ...peer,
        suspect: false,
        unitsCompleted: peer.unitsCompleted + 1,
        computeMs: peer.computeMs + msg.timing.computeMs,
        rate: sample === undefined ? peer.rate : ewma(peer.rate, sample, this.#config.ewmaAlpha),
      });
    }
    const { ledger, outcome } = recordResult(this.#ledger, msg.taskId, { unitId: msg.unitId, peerId: msg.peerId, hash: msg.hash });
    this.#ledger = ledger;
    const accepted = outcome.kind !== 'duplicate' && outcome.kind !== 'unknown-task';
    this.#records.push({
      unitId: msg.unitId, taskId: msg.taskId, peerId: msg.peerId, attempt: msg.attempt, cost,
      sentAt: dispatch?.sentAt ?? rx.recvAt, recvAt: rx.recvAt, coordEncodeMs: dispatch?.encodeMs ?? 0,
      coordDecodeMs: rx.decodeMs, peer: msg.timing, accepted,
    });
    if (!accepted) {
      this.#counters.duplicates++;
      this.#event('duplicate', { peerId: msg.peerId, unitId: msg.unitId });
    } else {
      this.#retireUnit(msg.unitId, msg.peerId);
      this.#applyOutcome(msg, outcome);
    }
    this.#schedule();
  }

  /** Periodic housekeeping: heartbeat timeouts, lease expiry, then scheduling. */
  tick(): void {
    const now = this.#clock();
    for (const p of this.#peers.values()) {
      if (p.alive && now - p.lastSeen > this.#config.peerTimeoutMs) this.removePeer(p.id, 'heartbeat timeout');
    }
    const { table, expired } = expireLeases(this.#leases, now);
    if (expired.length > 0) {
      this.#leases = table;
      this.#counters.leaseExpiries += expired.length;
      for (const l of expired) {
        this.#event('lease-expired', { peerId: l.peerId, unitId: l.unitId });
        const peer = this.#peers.get(l.peerId);
        if (peer !== undefined) this.#setPeer({ ...peer, suspect: true });
      }
      this.#requeue(expired);
    }
    this.#schedule();
  }

  /** Final (or partial, if aborted) job report. */
  report(): JobReport {
    const end = this.#finishedAt ?? this.#clock();
    const peers = [...this.#peers.values()];
    const entries = [...this.#ledger.values()];
    const digestInput = entries.map((e) => e.acceptedHash ?? '--------').join('');
    return {
      complete: this.done,
      makespanMs: end - (this.#startedAt ?? end),
      tasks: this.#tasks.size,
      tasksDone: doneCount(this.#ledger),
      unitsDispatched: this.#counters.dispatched,
      duplicates: this.#counters.duplicates,
      reexecutions: this.#counters.reexecutions,
      leaseExpiries: this.#counters.leaseExpiries,
      peersLost: this.#counters.peersLost,
      verifiedTasks: entries.filter((e) => e.replicas >= 2).length,
      mismatches: this.#counters.mismatches,
      reopenedTasks: this.#counters.reopenedTasks,
      quarantinedResults: this.#counters.quarantinedResults,
      faultyPeers: [...this.#faulty],
      totalWorkers: peers.reduce((a, p) => a + p.workers, 0),
      outputDigest: fnv1a(encoder.encode(digestInput)),
      peers: peers.map((p) => ({
        peerId: p.id, workers: p.workers, unitsCompleted: p.unitsCompleted, computeMs: p.computeMs,
        finalRate: p.rate, finalRttMs: p.rttMs, alive: p.alive,
      })),
      records: [...this.#records],
      events: [...this.#events],
      completions: [...this.#completions],
    };
  }

  #applyOutcome(msg: ResultMessage, outcome: ReturnType<typeof recordResult>['outcome']): void {
    switch (outcome.kind) {
      case 'done':
        this.#completions.push(this.#clock() - (this.#startedAt ?? 0));
        this.#cancelSiblings(msg.taskId);
        for (const p of outcome.faultyPeers) this.#quarantine(p);
        if (doneCount(this.#ledger) === this.#tasks.size) this.#finishedAt = this.#clock();
        break;
      case 'tiebreak':
        this.#counters.mismatches++;
        this.#event('mismatch', { unitId: msg.unitId, detail: `tie-break ${outcome.unitId}` });
        this.#queue = [{ unitId: outcome.unitId, taskId: msg.taskId, cost: workUnits(this.#tasks.get(msg.taskId)!.params), attempt: 0 }, ...this.#queue];
        break;
      case 'unresolved':
        this.#counters.mismatches++;
        this.#event('mismatch', { unitId: msg.unitId, detail: 'unresolved after 3 replicas' });
        if (doneCount(this.#ledger) === this.#tasks.size) this.#finishedAt = this.#clock();
        break;
      default:
        break;
    }
  }

  /**
   * A peer returned a result that lost a majority vote: stop using it, re-run its in-flight
   * units, and re-open every task whose only evidence was that peer's unverified result.
   */
  #quarantine(peerId: string): void {
    const peer = this.#peers.get(peerId);
    if (peer === undefined || peer.quarantined) return;
    this.#faulty = new Set([...this.#faulty, peerId]);
    this.#setPeer({ ...peer, quarantined: true });
    this.#event('quarantined', { peerId });
    const { table, revoked } = revokePeer(this.#leases, peerId);
    this.#leases = table;
    this.#requeue(revoked);
    const { ledger, reopened } = reopenTasksOf(this.#ledger, peerId);
    this.#ledger = ledger;
    this.#counters.reopenedTasks += reopened.length;
    this.#queue = [
      ...reopened.map((r) => ({ unitId: r.unitId, taskId: r.taskId, cost: this.#costOf(r.unitId), attempt: 1 })),
      ...this.#queue,
    ];
  }

  /** A unit has a result: drop any re-queued copy and cancel any other running copy. */
  #retireUnit(unitId: string, byPeer: string): void {
    this.#queue = this.#queue.filter((u) => u.unitId !== unitId);
    const other = this.#leases.get(unitId);
    if (other !== undefined && other.peerId !== byPeer) {
      this.#leases = releaseLease(this.#leases, unitId);
      this.#transport.sendCancel(other.peerId, unitId);
    }
  }

  /** Once a task is accepted, outstanding replicas of it are useless. */
  #cancelSiblings(taskId: string): void {
    this.#queue = this.#queue.filter((u) => u.taskId !== taskId);
    for (const l of this.#leases.values()) {
      if (l.unitId.startsWith(`${taskId}#`)) {
        this.#leases = releaseLease(this.#leases, l.unitId);
        this.#transport.sendCancel(l.peerId, l.unitId);
      }
    }
  }

  #requeue(leases: readonly Lease[]): void {
    const fresh = leases
      .filter((l) => !this.#ledger.get(this.#taskOf(l.unitId))?.done)
      .map((l) => ({ unitId: l.unitId, taskId: this.#taskOf(l.unitId), cost: this.#costOf(l.unitId), attempt: l.attempt + 1 }));
    if (fresh.length === 0) return;
    this.#counters.reexecutions += fresh.length;
    for (const u of fresh) this.#event('requeued', { unitId: u.unitId });
    this.#queue = [...fresh, ...this.#queue];
  }

  #schedule(): void {
    if (this.#startedAt === undefined || this.done) return;
    const live = [...this.#peers.values()].filter((p) => p.alive && !p.suspect && !p.quarantined);
    if (live.length === 0 || this.#queue.length === 0) return;
    const views: PeerView[] = live.map((p) => {
      const held = leasesOf(this.#leases, p.id);
      return {
        id: p.id, workers: p.workers, inflight: held.length,
        inflightCost: held.reduce((a, l) => a + this.#predictedCost(this.#costOf(l.unitId)), 0),
        window: Math.max(1, p.workers * this.#config.windowPerWorker), rate: p.rate, rttMs: p.rttMs,
      };
    });
    const pending: PendingUnit[] = this.#queue.map((u) => ({
      unitId: u.unitId, taskId: u.taskId, cost: this.#predictedCost(u.cost), exclude: this.#siblingPeers(u),
      ...(u.owner !== undefined ? { owner: u.owner } : {}),
    }));
    const out = POLICIES[this.#config.policy]({ pending, peers: views });
    const byId = new Map(this.#queue.map((u) => [u.unitId, u]));
    this.#queue = out.pending.map((p) => ({ ...byId.get(p.unitId)!, ...(p.owner !== undefined ? { owner: p.owner } : {}) }));
    for (const a of out.assignments) this.#dispatch(byId.get(a.unitId)!, a.peerId);
  }

  #dispatch(unit: QueuedUnit, peerId: string): void {
    const task = this.#tasks.get(unit.taskId)!;
    const now = this.#clock();
    this.#leases = grantLease(this.#leases, { unitId: unit.unitId, peerId, attempt: unit.attempt }, now, this.#config.leaseMs);
    this.#counters.dispatched++;
    const stats = this.#transport.sendAssign(peerId, {
      unitId: unit.unitId, taskId: unit.taskId, attempt: unit.attempt, impl: this.#config.impl,
      params: task.params, makeInput: task.makeInput,
    });
    this.#dispatches.set(`${unit.unitId}@${unit.attempt}`, { peerId, attempt: unit.attempt, ...stats });
  }

  /** Peers that hold or produced another replica of the same task (must differ for k=2). */
  #siblingPeers(unit: QueuedUnit): readonly string[] {
    const entry = this.#ledger.get(unit.taskId);
    if (entry === undefined || entry.replicas < 2) return [];
    const prefix = `${unit.taskId}#`;
    const running = [...this.#leases.values()].filter((l) => l.unitId.startsWith(prefix) && l.unitId !== unit.unitId).map((l) => l.peerId);
    const finished = entry.results.map((r) => r.peerId);
    return [...new Set([...running, ...finished])];
  }

  /** Static estimate scaled by observed work per estimated unit (e.g. mean iterations per pixel). */
  #predictedCost(estimate: number): number {
    const { work, estimate: est } = this.#calibration;
    return est > 0 && work > 0 ? (estimate * work) / est : estimate;
  }

  #taskOf(unitId: string): string {
    return unitId.slice(0, unitId.lastIndexOf('#'));
  }

  #costOf(unitId: string): number {
    const task = this.#tasks.get(this.#taskOf(unitId));
    return task === undefined ? 0 : workUnits(task.params);
  }

  #touch(peerId: string): PeerState | undefined {
    const peer = this.#peers.get(peerId);
    if (peer === undefined || !peer.alive) return undefined;
    const updated = { ...peer, lastSeen: this.#clock() };
    this.#setPeer(updated);
    return updated;
  }

  #setPeer(peer: PeerState): void {
    this.#peers = new Map(this.#peers).set(peer.id, peer);
  }

  #event(kind: EngineEvent['kind'], rest: Omit<EngineEvent, 't' | 'kind'>): void {
    this.#events.push({ t: this.#clock() - (this.#startedAt ?? 0), kind, ...rest });
  }
}
