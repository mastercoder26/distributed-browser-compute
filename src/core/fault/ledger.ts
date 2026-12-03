/**
 * Result ledger: deduplicates results by task/unit id and resolves redundant executions.
 * A task needs `replicas` matching results (1 = no verification, 2 = verified). A k=2
 * mismatch schedules a third tie-break replica; the majority hash wins.
 */

export const MAX_REPLICAS = 3;

export interface UnitResult {
  readonly unitId: string;
  readonly peerId: string;
  readonly hash: string;
}

export interface TaskEntry {
  readonly taskId: string;
  readonly replicas: number;
  readonly results: readonly UnitResult[];
  readonly done: boolean;
  readonly acceptedHash?: string;
  readonly acceptedUnit?: string;
}

export type Ledger = ReadonlyMap<string, TaskEntry>;

export type RecordOutcome =
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'unknown-task' }
  | { readonly kind: 'partial' }
  | { readonly kind: 'done'; readonly hash: string; readonly unitId: string; readonly faultyPeers: readonly string[] }
  | { readonly kind: 'tiebreak'; readonly unitId: string; readonly exclude: readonly string[] }
  | { readonly kind: 'unresolved'; readonly peers: readonly string[] };

/** Create a ledger; `replicasFor` decides per task whether it is verified (2) or not (1). */
export function createLedger(taskIds: readonly string[], replicasFor: (taskId: string) => number): Ledger {
  return new Map(taskIds.map((taskId) => [taskId, { taskId, replicas: replicasFor(taskId), results: [], done: false }]));
}

export const unitIdFor = (taskId: string, replica: number): string => `${taskId}#${replica}`;

function majority(results: readonly UnitResult[]): { hash: string; votes: number } | undefined {
  const votes = new Map<string, number>();
  for (const r of results) votes.set(r.hash, (votes.get(r.hash) ?? 0) + 1);
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
  return best === undefined ? undefined : { hash: best[0], votes: best[1] };
}

/** Record one unit result and report what the engine should do next. Pure. */
export function recordResult(
  ledger: Ledger,
  taskId: string,
  result: UnitResult,
): { readonly ledger: Ledger; readonly outcome: RecordOutcome } {
  const entry = ledger.get(taskId);
  if (entry === undefined) return { ledger, outcome: { kind: 'unknown-task' } };
  if (entry.done || entry.results.some((r) => r.unitId === result.unitId)) {
    return { ledger, outcome: { kind: 'duplicate' } };
  }
  const results = [...entry.results, result];
  const put = (e: TaskEntry): Ledger => new Map(ledger).set(taskId, e);

  if (results.length < entry.replicas) {
    return { ledger: put({ ...entry, results }), outcome: { kind: 'partial' } };
  }
  const needed = entry.replicas === 1 ? 1 : 2;
  const top = majority(results);
  if (top !== undefined && top.votes >= needed) {
    const winner = results.find((r) => r.hash === top.hash)!;
    const faultyPeers = results.filter((r) => r.hash !== top.hash).map((r) => r.peerId);
    return {
      ledger: put({ ...entry, results, done: true, acceptedHash: top.hash, acceptedUnit: winner.unitId }),
      outcome: { kind: 'done', hash: top.hash, unitId: winner.unitId, faultyPeers },
    };
  }
  if (entry.replicas < MAX_REPLICAS) {
    const unitId = unitIdFor(taskId, entry.replicas);
    return {
      ledger: put({ ...entry, results, replicas: entry.replicas + 1 }),
      outcome: { kind: 'tiebreak', unitId, exclude: results.map((r) => r.peerId) },
    };
  }
  return {
    ledger: put({ ...entry, results, done: true }),
    outcome: { kind: 'unresolved', peers: results.map((r) => r.peerId) },
  };
}

/** Number of tasks with an accepted (or unresolved) final result. */
export const doneCount = (ledger: Ledger): number => [...ledger.values()].filter((e) => e.done).length;

/**
 * Re-open every completed task whose accepted result rests solely on `peerId` (an unverified
 * single replica from a peer later proven faulty). Its results from that peer are dropped.
 * Returns the new ledger and the re-opened task ids with the unit id to re-execute.
 */
export function reopenTasksOf(ledger: Ledger, peerId: string): { readonly ledger: Ledger; readonly reopened: readonly { taskId: string; unitId: string }[] } {
  const reopened: { taskId: string; unitId: string }[] = [];
  const next = new Map(ledger);
  for (const e of ledger.values()) {
    const supporters = e.results.filter((r) => r.hash === e.acceptedHash);
    if (!e.done || e.acceptedHash === undefined || supporters.length !== 1 || supporters[0]!.peerId !== peerId) continue;
    const { acceptedHash: _h, acceptedUnit: _u, ...rest } = e;
    next.set(e.taskId, { ...rest, results: e.results.filter((r) => r.peerId !== peerId), done: false });
    reopened.push({ taskId: e.taskId, unitId: supporters[0]!.unitId });
  }
  return reopened.length === 0 ? { ledger, reopened } : { ledger: next, reopened };
}
