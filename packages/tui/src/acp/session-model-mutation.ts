import * as acp from '@agentclientprotocol/sdk';

import type { TuiModelSelection } from '../runtime/port.js';
import { ACP_CONFIG_CONTEXT_WINDOW, ACP_CONFIG_THINKING_EFFORT } from './control-state.js';
import {
  resolveExplicitlySelectedCatalogEntry,
  resolveRequestedModelSelection,
} from './model-selection.js';
import {
  bufferPendingModel,
  withRosterModel,
  type ReservedSessionAttachment,
} from './reserved-session.js';
import type { TuiAcpRuntime } from './runtime.js';

export function isThinkingEffortConfigId(configId: string): boolean {
  return (
    configId === ACP_CONFIG_THINKING_EFFORT || configId === 'effort' || configId === 'thought_level'
  );
}

export function isContextWindowConfigId(configId: string): boolean {
  return (
    configId === ACP_CONFIG_CONTEXT_WINDOW ||
    configId === 'context_window' ||
    configId === 'contextLimit'
  );
}

export function parseSetSessionModelParams(raw: unknown): {
  readonly sessionId: string;
  readonly modelId: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw acp.RequestError.invalidParams(
      undefined,
      'session/set_model requires an object payload.',
    );
  }
  const record = raw as Record<string, unknown>;
  const sessionId =
    typeof record.sessionId === 'string'
      ? record.sessionId.trim()
      : typeof record.session_id === 'string'
        ? record.session_id.trim()
        : '';
  const modelId =
    typeof record.modelId === 'string'
      ? record.modelId.trim()
      : typeof record.model_id === 'string'
        ? record.model_id.trim()
        : '';
  if (!sessionId || !modelId) {
    throw acp.RequestError.invalidParams(
      undefined,
      'session/set_model requires non-empty sessionId and modelId strings.',
    );
  }
  return { sessionId, modelId };
}

export async function mutateAcpSessionModel(options: {
  readonly runtime: Pick<TuiAcpRuntime, 'listModels' | 'selectSessionModel'>;
  readonly active: ReservedSessionAttachment;
  readonly rawModelValue: string;
  readonly assertActive: () => void;
}): Promise<void> {
  const { runtime, active, rawModelValue, assertActive } = options;
  assertActive();
  const models = await (active.pending
    ? runtime.listModels()
    : runtime.listModels(active.session.sessionId));
  assertActive();
  let resolved;
  try {
    resolved = resolveRequestedModelSelection(models, rawModelValue);
  } catch (error) {
    throw acp.RequestError.invalidParams(
      undefined,
      error instanceof Error ? error.message : 'Invalid model selection.',
    );
  }
  if (!resolved) {
    throw acp.RequestError.invalidParams(undefined, 'Model selection is not advertised.');
  }
  if (active.pending) {
    bufferPendingModel(active, resolved.selection, resolved.efforts, resolved.contextWindows);
    return;
  }
  if (!(await runtime.selectSessionModel(resolved.selection, active.session.sessionId))) {
    throw acp.RequestError.invalidParams(undefined, 'Runtime rejected the model selection.');
  }
}

export async function mutateAcpSessionThinkingEffort(options: {
  readonly runtime: Pick<TuiAcpRuntime, 'getSession' | 'listModels' | 'selectSessionModel'>;
  readonly active: ReservedSessionAttachment;
  readonly effort: string;
  readonly assertActive: () => void;
}): Promise<void> {
  const { runtime, active, effort, assertActive } = options;
  assertActive();
  const pendingRoster = active.pending ? await runtime.listModels() : undefined;
  const session = pendingRoster
    ? withRosterModel(active.session, pendingRoster)
    : await runtime.getSession(active.session.sessionId);
  assertActive();
  const models = pendingRoster ?? (await runtime.listModels(session.sessionId));
  assertActive();
  const resolved = resolveExplicitlySelectedCatalogEntry(session, models);
  if (resolved.kind !== 'selected') {
    throw acp.RequestError.invalidParams(
      undefined,
      'Select a Session model before changing thinking effort.',
    );
  }
  if (!resolved.entry.efforts.includes(effort)) {
    throw acp.RequestError.invalidParams(
      undefined,
      `Thinking effort is not advertised for the selected model: ${effort}`,
    );
  }
  const effortSelection: TuiModelSelection = {
    providerId: resolved.entry.selection.providerId,
    modelId: resolved.entry.selection.modelId,
    ...(resolved.entry.selection.variant !== undefined
      ? { variant: resolved.entry.selection.variant }
      : {}),
    thinking: { effort },
  };
  if (active.pending) {
    bufferPendingModel(
      active,
      effortSelection,
      resolved.entry.efforts,
      resolved.entry.contextWindows,
    );
    return;
  }
  if (!(await runtime.selectSessionModel(effortSelection, session.sessionId))) {
    throw acp.RequestError.invalidParams(undefined, 'Runtime rejected thinking effort.');
  }
}

export async function mutateAcpSessionContextWindow(options: {
  readonly runtime: Pick<TuiAcpRuntime, 'getSession' | 'listModels' | 'selectSessionModel'>;
  readonly active: ReservedSessionAttachment;
  readonly rawValue: string;
  readonly assertActive: () => void;
}): Promise<void> {
  const { runtime, active, rawValue, assertActive } = options;
  const trimmed = rawValue.trim();
  if (!/^[1-9][0-9]*$/u.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw acp.RequestError.invalidParams(undefined, `Invalid context window value: ${rawValue}`);
  }
  const contextLimit = Number(trimmed);
  assertActive();
  const pendingRoster = active.pending ? await runtime.listModels() : undefined;
  const session = pendingRoster
    ? withRosterModel(active.session, pendingRoster)
    : await runtime.getSession(active.session.sessionId);
  assertActive();
  const models = pendingRoster ?? (await runtime.listModels(session.sessionId));
  assertActive();
  const resolved = resolveExplicitlySelectedCatalogEntry(session, models);
  if (resolved.kind !== 'selected') {
    throw acp.RequestError.invalidParams(
      undefined,
      'Select a Session model before changing context window.',
    );
  }
  if (
    resolved.entry.contextWindows.length <= 1 ||
    !resolved.entry.contextWindows.includes(contextLimit)
  ) {
    throw acp.RequestError.invalidParams(
      undefined,
      `Context window is not advertised for the selected model: ${rawValue}`,
    );
  }
  const windowSelection: TuiModelSelection = {
    providerId: resolved.entry.selection.providerId,
    modelId: resolved.entry.selection.modelId,
    ...(resolved.entry.selection.variant !== undefined
      ? { variant: resolved.entry.selection.variant }
      : {}),
    contextLimit,
  };
  if (active.pending) {
    bufferPendingModel(
      active,
      windowSelection,
      resolved.entry.efforts,
      resolved.entry.contextWindows,
    );
    return;
  }
  if (!(await runtime.selectSessionModel(windowSelection, session.sessionId))) {
    throw acp.RequestError.invalidParams(undefined, 'Runtime rejected context window.');
  }
}
