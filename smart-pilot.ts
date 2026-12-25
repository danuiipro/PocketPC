export type PilotCandidate = Readonly<{ id: string; bytes: number }>;

export type PilotSnapshot = Readonly<{
  testerId: string;
  atMs: number;
  byteBudget: number;
  eligible: readonly PilotCandidate[];
  selected: readonly string[];
  recency: readonly string[];
}>;

type NeedObservation = Readonly<{
  needId: string;
  testerId: string;
  atMs: number;
  cohort: 'natural' | 'scripted';
}> & (
  { status: 'eligible'; candidateId: string } |
  { status: 'ineligible' | 'unconfirmed' | 'network' }
);

export type SmartPilotInput = Readonly<{
  repeatWindowMs: number;
  snapshots: readonly PilotSnapshot[];
  observations: readonly NeedObservation[];
}>;

function newCohort() {
  return {
    observed: 0,
    scored: 0,
    repeat: 0,
    ineligible: 0,
    unconfirmed: 0,
    network: 0,
    missingSnapshot: 0,
    absentFromSnapshot: 0,
    paired: { both: 0, selectedOnly: 0, recencyOnly: 0, neither: 0 },
    // Each scored observation contributes its frozen snapshot's footprint.
    // These are simulated bytes counted over observations, not transfer totals.
    scoredSnapshotBytes: { budget: 0, selected: 0, recency: 0 },
  };
}

function requireNonnegativeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(label + ' must be a nonnegative safe integer.');
}

function requireId(value: string) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('Expected an opaque pilot ID.');
}

function selectionSummary(selected: readonly string[], eligible: Map<string, number>, budget: number) {
  const ids = new Set<string>();
  let bytes = 0;
  for (const id of selected) {
    const size = eligible.get(id);
    if (size === undefined || ids.has(id)) throw new Error('Selection must contain unique eligible candidate IDs.');
    if (size > budget - bytes) throw new RangeError('Selection exceeds the shared byte budget.');
    ids.add(id);
    bytes += size;
  }
  return { ids, bytes };
}

function prepareSnapshot(snapshot: PilotSnapshot) {
  requireId(snapshot.testerId);
  requireNonnegativeInteger(snapshot.atMs, 'Snapshot time');
  requireNonnegativeInteger(snapshot.byteBudget, 'Byte budget');
  const eligible = new Map<string, number>();
  for (const entry of snapshot.eligible) {
    requireId(entry.id);
    requireNonnegativeInteger(entry.bytes, 'Candidate bytes');
    if (eligible.has(entry.id)) throw new Error('Snapshot contains a duplicate candidate ID.');
    eligible.set(entry.id, entry.bytes);
  }
  return {
    atMs: snapshot.atMs,
    byteBudget: snapshot.byteBudget,
    eligible,
    selected: selectionSummary(snapshot.selected, eligible, snapshot.byteBudget),
    recency: selectionSummary(snapshot.recency, eligible, snapshot.byteBudget),
  };
}

function addBytes(total: number, bytes: number) {
  const next = total + bytes;
  requireNonnegativeInteger(next, 'Aggregate bytes');
  return next;
}

/** Pure preview over supplied metadata. No observations are collected here. */
export function evaluateSmartPilot(input: SmartPilotInput) {
  requireNonnegativeInteger(input.repeatWindowMs, 'Repeat window');
  const snapshots = new Map<string, ReturnType<typeof prepareSnapshot>[]>();
  for (const snapshot of input.snapshots) {
    const prepared = prepareSnapshot(snapshot);
    const group = snapshots.get(snapshot.testerId);
    if (group) group.push(prepared);
    else snapshots.set(snapshot.testerId, [prepared]);
  }
  for (const group of snapshots.values()) {
    group.sort((a, b) => a.atMs - b.atMs);
    if (group.some((entry, index) => entry.atMs === group[index - 1]?.atMs))
      throw new Error('A tester cannot have two snapshots at the same time.');
  }

  const needIds = new Set<string>();
  for (const need of input.observations) {
    requireId(need.needId);
    requireId(need.testerId);
    requireNonnegativeInteger(need.atMs, 'Observation time');
    if (needIds.has(need.needId)) throw new Error('Observation IDs must be unique.');
    needIds.add(need.needId);
  }

  const natural = newCohort();
  const scripted = newCohort();
  const priorNeeds = {
    natural: new Map<string, Map<string, number>>(),
    scripted: new Map<string, Map<string, number>>(),
  };
  const cursors = new Map<string, number>();
  const ordered = [...input.observations].sort((a, b) =>
    a.atMs - b.atMs || (a.needId < b.needId ? -1 : a.needId > b.needId ? 1 : 0));
  for (const need of ordered) {
    if (need.cohort !== 'natural' && need.cohort !== 'scripted') throw new TypeError('Unknown observation cohort.');
    const result = need.cohort === 'natural' ? natural : scripted;
    result.observed++;
    if (need.status === 'ineligible' || need.status === 'unconfirmed' || need.status === 'network') {
      result[need.status]++;
      continue;
    }
    if (need.status !== 'eligible') throw new TypeError('Unknown observation status.');
    requireId(need.candidateId);

    const cohortHistory = priorNeeds[need.cohort];
    let history = cohortHistory.get(need.testerId);
    if (!history) {
      history = new Map();
      cohortHistory.set(need.testerId, history);
    }
    const first = history.get(need.candidateId);
    // Compare against the last kept need, not the last click. The upper
    // boundary is excluded, so another need exactly one window later counts.
    if (first !== undefined && need.atMs - first < input.repeatWindowMs) {
      result.repeat++;
      continue;
    }
    history.set(need.candidateId, need.atMs);

    const group = snapshots.get(need.testerId);
    let cursor = cursors.get(need.testerId) ?? -1;
    while (group?.[cursor + 1] && group[cursor + 1].atMs <= need.atMs) cursor++;
    cursors.set(need.testerId, cursor);
    const snapshot = group?.[cursor];
    if (!snapshot) {
      result.missingSnapshot++;
      continue;
    }
    if (!snapshot.eligible.has(need.candidateId)) {
      result.absentFromSnapshot++;
      continue;
    }

    result.scored++;
    const selected = snapshot.selected.ids.has(need.candidateId);
    const recency = snapshot.recency.ids.has(need.candidateId);
    if (selected && recency) result.paired.both++;
    else if (selected) result.paired.selectedOnly++;
    else if (recency) result.paired.recencyOnly++;
    else result.paired.neither++;
    const bytes = result.scoredSnapshotBytes;
    bytes.budget = addBytes(bytes.budget, snapshot.byteBudget);
    bytes.selected = addBytes(bytes.selected, snapshot.selected.bytes);
    bytes.recency = addBytes(bytes.recency, snapshot.recency.bytes);
  }
  return { repeatWindowMs: input.repeatWindowMs, natural, scripted };
}

/** Explicit, aggregate-only JSON export. The caller decides if and where to save it. */
export function exportSmartPilotReport(input: SmartPilotInput): string {
  return JSON.stringify(evaluateSmartPilot(input), null, 2);
}
