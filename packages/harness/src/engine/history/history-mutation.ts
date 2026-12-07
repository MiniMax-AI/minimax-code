import type {
  HarnessForkBoundaryInput,
  HarnessForkBoundaryInspection,
  HarnessForkInput,
  HarnessRewindInput,
  HistoryForkOutcome,
  HistoryMutationOutcome,
  HistoryMutationReader,
  HistoryMutationSource,
  HistoryProjection,
  HistoryProjectionReport,
  HistoryProjectionResult,
  HistoryPublication,
  HistoryRewindPlan,
  IndexedHistoryMutationSource,
  StagedHistoryRewind,
} from '../contracts.js';
import {
  forkBoundary,
  planFork,
  planIndexedFork,
  selectForkPrefix,
  selectIndexedForkPrefix,
  type PlannedFork,
  type SelectedForkPrefix,
} from './fork-plan.js';
import {
  containsHistoryMessage,
  hasActiveIndexedMethod,
  toIndexedMutationSource,
} from './history-records.js';
import {
  decodeRewindOperationData,
  encodeRewindOperationData,
  planIndexedRewind,
  planRewind,
  type RewindOperationData,
} from './rewind-plan.js';

/** plan → projections → stage → publish; a staged operation resumes at projections. */
export async function rewindHistory(input: HarnessRewindInput): Promise<HistoryMutationOutcome> {
  const resumed = await input.history.resumeRewind?.({
    sessionId: input.sessionId,
    operationId: input.operationId,
  });
  if (resumed) return resumeRewind(input, resumed);

  if (
    hasActiveIndexedMethod(input.history.readIndexed, input.history.read) &&
    hasActiveIndexedMethod(input.history.stageIndexedRewind, input.history.stageRewind)
  ) {
    const source = await readIndexedBoundarySource(
      input.history,
      input.sessionId,
      input.fromUserMessageIdInclusive,
      input.fromUserMessageIdInclusive,
    );
    const plan = await planIndexedRewind(input, source);
    const projections = await runRewindProjections(input, plan, plan.generation);
    const staged = await input.history.stageIndexedRewind({
      sessionId: input.sessionId,
      operationId: input.operationId,
      expectedRevision: plan.sourceRevision,
      sourceGeneration: plan.sourceGeneration,
      generation: plan.generation,
      active: plan.active,
      snapshots: plan.snapshots.map(({ generation }) => ({ generation })),
      operationData: encodeRewindOperationData(plan),
      ...(source.lineageToken ? { lineageToken: source.lineageToken } : {}),
    });
    return rewindOutcome(plan, plan.generation, await staged.publish(), projections);
  }

  const source = await readBoundarySource(
    input.history,
    input.sessionId,
    input.fromUserMessageIdInclusive,
    input.fromUserMessageIdInclusive,
  );
  const plan = planRewind(input, source);
  const projections = await runRewindProjections(input, plan, plan.generation);
  const staged = await input.history.stageRewind({
    sessionId: input.sessionId,
    operationId: input.operationId,
    expectedRevision: plan.sourceRevision,
    sourceGeneration: plan.sourceGeneration,
    generation: plan.generation,
    active: plan.active,
    snapshots: plan.snapshots,
    operationData: encodeRewindOperationData(plan),
  });
  return rewindOutcome(plan, plan.generation, await staged.publish(), projections);
}

async function resumeRewind(
  input: HarnessRewindInput,
  staged: StagedHistoryRewind,
): Promise<HistoryMutationOutcome> {
  const data = decodeRewindOperationData(staged.operationData, input);
  const projections = await runRewindProjections(input, data, staged.generation);
  const publication = await staged.publish({ allowRevisionChange: true });
  return rewindOutcome(data, staged.generation, publication, projections);
}

function rewindOutcome(
  data: RewindOperationData,
  generation: number,
  publication: HistoryPublication,
  projections: readonly HistoryProjectionResult[],
): HistoryMutationOutcome {
  return {
    generation,
    historyRevision: publication.revision,
    deletedMessageIds: data.deletedMessageIds,
    affectedTurnIds: data.affectedTurnIds,
    partiallyRetainedTurnIds: data.partiallyRetainedTurnIds,
    projections,
  };
}

function runRewindProjections(
  input: HarnessRewindInput,
  data: RewindOperationData,
  generation: number,
): Promise<HistoryProjectionResult[]> {
  const plan: HistoryRewindPlan = {
    sessionId: input.sessionId,
    operationId: input.operationId,
    rewindTurnDiff: data.rewindTurnDiff,
    generation,
    deletedMessageIds: data.deletedMessageIds,
    affectedTurnIds: data.affectedTurnIds,
    fullyDeletedTurnIds: data.fullyDeletedTurnIds,
    partiallyRetainedTurnIds: data.partiallyRetainedTurnIds,
  };
  return runProjections(input.projections, (projection) =>
    projection.rewind?.bind(projection, plan),
  );
}

export async function forkHistory(input: HarnessForkInput): Promise<HistoryForkOutcome> {
  if (
    hasActiveIndexedMethod(input.history.readIndexed, input.history.read) &&
    hasActiveIndexedMethod(input.history.stageIndexedFork, input.history.stageFork)
  ) {
    const selected = await readIndexedForkPrefix(input);
    const plan = planIndexedFork(input, selected);
    const projections = await runForkProjections(input, plan);
    const staged = await input.history.stageIndexedFork({
      sourceSessionId: input.sourceSessionId,
      targetSessionId: input.targetSessionId,
      operationId: input.operationId,
      generation: plan.generation,
      active: plan.active,
      snapshots: plan.snapshots.map(({ generation }) => ({ generation })),
      ...(selected.source.lineageToken ? { lineageToken: selected.source.lineageToken } : {}),
    });
    const publication = await staged.publish();
    return forkOutcome(plan, publication, projections);
  }

  const plan = planFork(input, await readForkPrefix(input));
  const projections = await runForkProjections(input, plan);
  const staged = await input.history.stageFork({
    sourceSessionId: input.sourceSessionId,
    targetSessionId: input.targetSessionId,
    operationId: input.operationId,
    generation: plan.generation,
    active: plan.active,
    snapshots: plan.snapshots,
  });
  const publication = await staged.publish();
  return forkOutcome(plan, publication, projections);
}

function runForkProjections(
  input: HarnessForkInput,
  plan: Pick<PlannedFork<unknown>, 'generation' | 'retainedTurnIds'>,
): Promise<HistoryProjectionResult[]> {
  const forkPlan = {
    sourceSessionId: input.sourceSessionId,
    targetSessionId: input.targetSessionId,
    operationId: input.operationId,
    generation: plan.generation,
    retainedTurnIds: plan.retainedTurnIds,
  };
  return runProjections(input.projections, (projection) =>
    projection.fork?.bind(projection, forkPlan),
  );
}

function forkOutcome(
  plan: Pick<PlannedFork<unknown>, 'generation' | 'retainedTurnIds'>,
  publication: HistoryPublication,
  projections: readonly HistoryProjectionResult[],
): HistoryForkOutcome {
  return {
    generation: plan.generation,
    historyRevision: publication.revision,
    retainedTurnIds: plan.retainedTurnIds,
    projections,
  };
}

export async function inspectHistoryForkBoundary(
  input: HarnessForkBoundaryInput,
): Promise<HarnessForkBoundaryInspection> {
  if (hasActiveIndexedMethod(input.history.readIndexed, input.history.read)) {
    await readIndexedForkPrefix(input);
    return { settled: true };
  }
  await readForkPrefix(input);
  return { settled: true };
}

async function readForkPrefix(
  input: HarnessForkBoundaryInput,
): Promise<SelectedForkPrefix<HistoryMutationSource>> {
  const source = await readBoundarySource(
    input.history,
    input.sourceSessionId,
    forkBoundary(input),
    input.beforeUserMessageId,
  );
  return selectForkPrefix(input, source);
}

async function readIndexedForkPrefix(
  input: HarnessForkBoundaryInput,
): Promise<SelectedForkPrefix<IndexedHistoryMutationSource>> {
  const source = await readIndexedBoundarySource(
    input.history,
    input.sourceSessionId,
    forkBoundary(input),
    input.beforeUserMessageId,
  );
  return selectIndexedForkPrefix(input, source);
}

/** A missing user boundary may still be persisted by a running Turn; the Host decides. */
async function readBoundarySource(
  history: HistoryMutationReader,
  sessionId: string,
  boundary: string | undefined,
  waitForUserMessageId: string | undefined,
): Promise<HistoryMutationSource> {
  const initial = await history.read(sessionId);
  if (!boundary || containsHistoryMessage(initial, boundary) || !waitForUserMessageId) {
    return initial;
  }
  const waited = await history.waitForUserMessage?.({
    sessionId,
    userMessageId: waitForUserMessageId,
  });
  return waited ?? initial;
}

async function readIndexedBoundarySource(
  history: HistoryMutationReader,
  sessionId: string,
  boundary: string | undefined,
  waitForUserMessageId: string | undefined,
): Promise<IndexedHistoryMutationSource> {
  if (!history.readIndexed) throw new Error('Indexed history reader is unavailable');
  const initial = await history.readIndexed(sessionId);
  if (!boundary || containsHistoryMessage(initial, boundary) || !waitForUserMessageId) {
    return initial;
  }
  if (history.waitForUserMessageIndexed) {
    const waited = await history.waitForUserMessageIndexed({
      sessionId,
      userMessageId: waitForUserMessageId,
    });
    return waited ?? initial;
  }
  const waited = await history.waitForUserMessage?.({
    sessionId,
    userMessageId: waitForUserMessageId,
  });
  return waited ? toIndexedMutationSource(waited) : initial;
}

/** Runs each projection in order; a throw is isolated into its result. */
async function runProjections(
  projections: readonly HistoryProjection[] | undefined,
  select: (projection: HistoryProjection) => (() => Promise<HistoryProjectionReport>) | undefined,
): Promise<HistoryProjectionResult[]> {
  const results: HistoryProjectionResult[] = [];
  for (const projection of projections ?? []) {
    const run = select(projection);
    if (!run) continue;
    try {
      results.push({ name: projection.name, ...(await run()) });
    } catch (error) {
      results.push({ name: projection.name, status: 'failed', error });
    }
  }
  return results;
}
