import type * as acp from '@agentclientprotocol/sdk';

import { formatContextWindow } from '../application/context-window.js';
import {
  formatTuiPermissionMode,
  MINIMAX_CODE_PERMISSION_MODES,
  type TuiPermissionMode,
} from '../application/permission-mode.js';
import type { TuiModel, TuiSession, TuiSessionUsage } from '../runtime/port.js';
import {
  buildAcpModelCatalogEntries,
  resolveExplicitlySelectedCatalogEntry,
  resolveSelectedCatalogEntry,
  type AcpModelCatalogEntry,
  type AcpModelCatalogMeta,
} from './model-selection.js';
import type { TuiAcpRuntime } from './runtime.js';

export const ACP_MODE_DEFAULT = 'default';
export const ACP_MODE_PLAN = 'plan';
export const ACP_CONFIG_PERMISSION_MODE = 'permissionMode';
export const ACP_CONFIG_MODEL = 'model';
export const ACP_CONFIG_THINKING_EFFORT = 'thinkingEffort';
export const ACP_CONFIG_CONTEXT_WINDOW = 'contextWindow';

export interface TuiAcpModelInfo {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
  readonly _meta?: { readonly 'minimax-code/model': AcpModelCatalogMeta };
}

export interface TuiAcpSessionModelState {
  readonly currentModelId: string;
  readonly availableModels: TuiAcpModelInfo[];
}

export interface TuiAcpSessionControlState {
  readonly modes: acp.SessionModeState;
  readonly models?: TuiAcpSessionModelState;
  readonly configOptions: acp.SessionConfigOption[];
}

export interface TuiAcpSessionControlStateOptions {
  /**
   * False while session/new has only reserved the ID: the Runtime has no such Session yet, so
   * models come from the global roster and the reserved Session carries any buffered choice.
   */
  readonly persisted?: boolean;
}

export async function getTuiAcpSessionControlState(
  runtime: TuiAcpRuntime,
  session: TuiSession,
  options: TuiAcpSessionControlStateOptions = {},
): Promise<TuiAcpSessionControlState> {
  const persisted = options.persisted ?? true;
  const [planCapabilities, permissionMode, models] = await Promise.all([
    runtime.getPlanModeCapabilities().catch(() => ({ entryEnabled: false })),
    runtime.getPermissionMode().catch(() => undefined),
    (persisted ? runtime.listModels(session.sessionId) : runtime.listModels()).catch(
      () => [] as TuiModel[],
    ),
  ]);
  const entries = buildAcpModelCatalogEntries(models);
  const modelsCatalog = sessionModelsState(session, models, entries);
  return {
    modes: modeState(session, planCapabilities.entryEnabled),
    ...(modelsCatalog ? { models: modelsCatalog } : {}),
    configOptions: configOptions(session, permissionMode, models, entries),
  };
}

export function modeState(session: TuiSession, planEntryEnabled = true): acp.SessionModeState {
  return {
    currentModeId: session.interactionMode === 'plan' ? ACP_MODE_PLAN : ACP_MODE_DEFAULT,
    availableModes: [
      {
        id: ACP_MODE_DEFAULT,
        name: 'Default',
        description: 'Work normally with the configured tools and permission policy.',
      },
      ...(planEntryEnabled || session.interactionMode === 'plan'
        ? [
            {
              id: ACP_MODE_PLAN,
              name: 'Plan',
              description: 'Research and prepare an implementation plan before making changes.',
            },
          ]
        : []),
    ],
  };
}

export function sessionModelsState(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[] = buildAcpModelCatalogEntries(models),
): TuiAcpSessionModelState | undefined {
  const resolved = resolveSelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  return {
    currentModelId: resolved.entry.id,
    availableModels: entries.map((entry) => ({
      modelId: entry.id,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      _meta: entry.meta,
    })),
  };
}

export function configOptions(
  session: TuiSession,
  permissionMode: TuiPermissionMode | undefined,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[] = buildAcpModelCatalogEntries(models),
): acp.SessionConfigOption[] {
  const options: acp.SessionConfigOption[] = [];
  const permissionOption = permissionModeOption(permissionMode);
  if (permissionOption) options.push(permissionOption);
  const modelOption = sessionModelOption(session, models, entries);
  if (modelOption) options.push(modelOption);
  const effortOption = thinkingEffortOption(session, models, entries);
  if (effortOption) options.push(effortOption);
  const windowOption = contextWindowOption(session, models, entries);
  if (windowOption) options.push(windowOption);
  return options;
}

export function usageUpdate(
  snapshot: Awaited<ReturnType<TuiAcpRuntime['getContextSnapshot']>>,
  usage: TuiSessionUsage,
): acp.UsageUpdate | undefined {
  const context = snapshot.contextUsage;
  if (!context || context.contextWindowTokens <= 0) return undefined;
  const costUsd = usage.summary?.costUsd;
  return {
    used: context.usedTokens,
    size: context.contextWindowTokens,
    ...(costUsd === undefined
      ? {}
      : {
          cost: {
            amount: costUsd,
            currency: 'USD',
          },
        }),
  };
}

function permissionModeOption(
  permissionMode: TuiPermissionMode | undefined,
): acp.SessionConfigOption | undefined {
  const current = MINIMAX_CODE_PERMISSION_MODES.find((mode) => mode === permissionMode);
  if (!current) return undefined;
  return {
    type: 'select',
    id: ACP_CONFIG_PERMISSION_MODE,
    name: 'Permission mode',
    description: 'Controls how MiniMax Code handles tool permission requests in this process.',
    category: '_permission',
    currentValue: current,
    options: MINIMAX_CODE_PERMISSION_MODES.map((mode) => ({
      value: mode,
      name: formatTuiPermissionMode(mode),
    })),
    _meta: { 'minimax-code/scope': 'process' },
  };
}

function sessionModelOption(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption | undefined {
  const resolved = resolveSelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  return {
    type: 'select',
    id: ACP_CONFIG_MODEL,
    name: 'Model',
    description: 'Selects the model used by subsequent turns in this Session.',
    category: 'model',
    currentValue: resolved.entry.id,
    options: entries.map((entry) => ({
      value: entry.id,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      _meta: entry.meta,
    })),
  };
}

function thinkingEffortOption(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption | undefined {
  const resolved = resolveExplicitlySelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  const { entry } = resolved;
  const efforts = entry.efforts;
  if (efforts.length === 0) return undefined;
  const persistedEffort = session.model?.thinking?.effort?.trim();
  const rosterEffort = entry.model.selected ? entry.model.thinking?.effort?.trim() : undefined;
  const current =
    (persistedEffort && efforts.includes(persistedEffort) ? persistedEffort : undefined) ??
    (rosterEffort && efforts.includes(rosterEffort) ? rosterEffort : undefined) ??
    entry.defaultEffort;
  if (!current) return undefined;
  return {
    type: 'select',
    id: ACP_CONFIG_THINKING_EFFORT,
    name: 'Thinking effort',
    description: 'Controls the reasoning effort for the selected model in this Session.',
    category: 'thought_level',
    currentValue: current,
    options: efforts.map((effort) => ({ value: effort, name: labelEffort(effort) })),
  };
}

function contextWindowOption(
  session: TuiSession,
  models: readonly TuiModel[],
  entries: readonly AcpModelCatalogEntry[],
): acp.SessionConfigOption | undefined {
  const resolved = resolveExplicitlySelectedCatalogEntry(session, models, entries);
  if (resolved.kind !== 'selected') return undefined;
  const { entry } = resolved;
  const windows = entry.contextWindows;
  if (windows.length <= 1) return undefined;
  const persistedLimit = session.model?.contextLimit;
  const rosterLimit = entry.model.selected ? entry.model.contextLimit : undefined;
  const current = persistedLimit ?? rosterLimit ?? entry.model.contextLimit;
  if (current === undefined || !windows.includes(current)) return undefined;
  const hints = entry.model.contextWindowOptionHints;
  return {
    type: 'select',
    id: ACP_CONFIG_CONTEXT_WINDOW,
    name: 'Context window',
    description: 'Sets the context window for the selected model in this Session.',
    category: 'model_config',
    currentValue: String(current),
    options: windows.map((tokens) => ({
      value: String(tokens),
      name: formatContextWindow(tokens),
      ...(hints?.[String(tokens)] === 'higher_usage'
        ? { description: 'Higher usage with this context window.' }
        : {}),
    })),
  };
}

function labelEffort(value: string): string {
  return value.length > 0 ? `${value.slice(0, 1).toUpperCase()}${value.slice(1)}` : value;
}
