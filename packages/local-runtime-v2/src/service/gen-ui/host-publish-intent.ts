import type { AgentHost, AgentHostRunInput } from '@mavis/harness';

import { genUiWidgetStoreFor } from './initialize.js';
import type { GenUiWidgetStore } from './widget-store.js';

type RunInputGenUi = NonNullable<NonNullable<AgentHostRunInput['request']['input']>['genUi']>;
type RunInputGenUiStates = NonNullable<RunInputGenUi['states']>;

async function recordTurnPublishIntent(
  store: GenUiWidgetStore,
  sessionId: string,
  turnId: string,
  publish: RunInputGenUi['publish'],
): Promise<void> {
  if (!publish?.widgetId) return;
  try {
    await store.markPublishIntent(sessionId, {
      widgetId: publish.widgetId,
      ...(publish.contentSha256 ? { contentSha256: publish.contentSha256 } : {}),
      turnId,
    });
  } catch {
    // 发布意图记录失败不阻塞正常轮次执行。
  }
}

function withBatchGenUi(
  batch: AgentHostRunInput['request']['immediateSendBatch'],
  nextGenUi: RunInputGenUi | undefined,
): AgentHostRunInput['request']['immediateSendBatch'] {
  if (!batch || batch.members.length === 0) return batch;
  const lastIndex = batch.members.length - 1;
  return {
    ...batch,
    members: batch.members.map((member, index) => {
      const { genUi: _dropped, ...restInput } = member.input;
      void _dropped;
      return {
        ...member,
        input: index === lastIndex && nextGenUi ? { ...restInput, genUi: nextGenUi } : restInput,
      };
    }),
  };
}

function replaceRunInputGenUi(
  runInput: AgentHostRunInput,
  nextGenUi: RunInputGenUi | undefined,
): AgentHostRunInput {
  const input = runInput.request.input;
  if (!input) return runInput;
  const { genUi: _dropped, ...restInput } = input;
  void _dropped;
  const nextBatch = withBatchGenUi(runInput.request.immediateSendBatch, nextGenUi);
  return {
    ...runInput,
    request: {
      ...runInput.request,
      input: nextGenUi ? { ...restInput, genUi: nextGenUi } : restInput,
      ...(nextBatch ? { immediateSendBatch: nextBatch } : {}),
    },
  };
}

function buildNextGenUi(
  states: RunInputGenUiStates,
  publish: RunInputGenUi['publish'],
): RunInputGenUi | undefined {
  if (states.length === 0 && !publish) return undefined;
  return {
    ...(states.length > 0 ? { states } : {}),
    ...(publish ? { publish } : {}),
  };
}

async function prepareTurnGenUiStates(
  store: GenUiWidgetStore,
  runInput: AgentHostRunInput,
): Promise<{
  readonly nextRunInput: AgentHostRunInput;
  readonly statesToSend: RunInputGenUiStates;
}> {
  const genUi = runInput.request.input?.genUi;
  const states = genUi?.states;
  if (!genUi || !states?.length) return { nextRunInput: runInput, statesToSend: [] };

  let statesToSend: RunInputGenUiStates = states;
  let nextGenUi: RunInputGenUi | undefined = genUi;
  try {
    const lastSent = await store.getLastSentModelStates(runInput.lease.sessionId);
    const filtered = states.filter((state) => lastSent.get(state.widgetId) !== state.stateJson);
    if (filtered.length !== states.length) {
      statesToSend = filtered;
      nextGenUi = buildNextGenUi(filtered, genUi.publish);
    }
  } catch {
    // 读取已发送快照失败时照常透传，不阻塞正常轮次执行。
  }

  const needsSync =
    nextGenUi !== genUi || Boolean(runInput.request.immediateSendBatch?.members.length);
  return {
    nextRunInput: needsSync ? replaceRunInputGenUi(runInput, nextGenUi) : runInput,
    statesToSend,
  };
}

async function confirmSentStates(
  store: GenUiWidgetStore,
  sessionId: string,
  states: RunInputGenUiStates,
): Promise<void> {
  if (states.length === 0) return;
  try {
    await store.markStatesSent(sessionId, states);
  } catch {
    // 标记已发送失败不阻塞已完成轮次返回。
  }
}

/**
 * Wraps an AgentHost so each Turn:
 * 1. Records any GenUI publish intent under that Turn's own `turnId` right as
 *    the Turn begins so queued follow-up publishes never overwrite in-flight deploys.
 * 2. Filters `genUi.states` against `lastSentModelContentJson` at execution time
 *    (keeping both top-level `input.genUi` and `immediateSendBatch` in sync) and
 *    persists `markStatesSent` only after `host.run` finishes with `completed`,
 *    so preflight failures or aborted/cancelled turns never drop unsent changes.
 */
export function withGenUiPublishIntentHost<THost extends AgentHost>(
  host: THost,
  getDataDir: () => string | undefined,
): THost {
  return {
    ...host,
    run: async (runInput) => {
      const dataDir = getDataDir();
      if (!dataDir) return host.run(runInput);
      const store = genUiWidgetStoreFor(dataDir);
      await recordTurnPublishIntent(
        store,
        runInput.lease.sessionId,
        runInput.lease.turnId,
        runInput.request.input?.genUi?.publish,
      );
      const { nextRunInput, statesToSend } = await prepareTurnGenUiStates(store, runInput);
      const outcome = await host.run(nextRunInput);
      if (outcome.status === 'completed') {
        await confirmSentStates(store, runInput.lease.sessionId, statesToSend);
      }
      return outcome;
    },
  };
}
