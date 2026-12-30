import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import type { BunnyService, BunnyTaskModel } from '../../service/bunny/index.js';
import {
  parseSourceQualifiedModelKey,
  resolveSavedAgentModelReplacement,
  type LocalRuntimeConfig,
} from '../../service/model-system/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import { withBunnyTaskEffort, type BunnyRemoteModelDefaults } from './bunny-model-defaults.js';
import { isTaskModelSaveAllowedError } from './bunny-task-model-check.js';
import {
  matchTaskModelCatalog,
  readEnabledTaskModelCatalog,
  taskModelEfforts,
  taskModelError,
  type TaskModelCatalogEntry,
} from './bunny-task-model-tools.js';

export interface BunnyTaskModelOwners {
  /** Current model config; lets a retired task model fall back on its own provider. */
  readonly modelConfig?: () => LocalRuntimeConfig;
  /** Resolution-only task model check, run before a task is created and before a save. */
  readonly taskModelCheck?: (model: ConversationModelSelection) => Promise<void>;
}

function bunnyTaskSelection(
  model: BunnyTaskModel,
  config: LocalRuntimeConfig | undefined,
  logger: PluginServiceLogger,
) {
  const replacement = config ? resolveSavedAgentModelReplacement(config, model) : undefined;
  if (replacement) {
    logger.warn(
      {
        event: 'bunny_task_model_replaced',
        from: `${model.providerId}/${model.modelId}`,
        to: `${replacement.providerId}/${replacement.modelId}`,
      },
      'Bunny task model is no longer available; using the provider default',
    );
    return { ...replacement };
  }
  const { effort, ...selection } = model;
  return { ...selection, ...(effort ? { thinking: { effort } } : {}) };
}

/** Saving a task model checks what a task would run: a retired official model as its replacement. */
export function withTaskModelCheck(owners: BunnyTaskModelOwners, logger: PluginServiceLogger) {
  const check = owners.taskModelCheck;
  if (!check) return {};
  return {
    validateTaskModel: async (model: BunnyTaskModel) => {
      try {
        await check(bunnyTaskSelection(model, owners.modelConfig?.(), logger));
      } catch (error) {
        // A missing login and an account hold are the user's state, not the model's: saving only
        // writes local config, and the dispatch on it says so then.
        if (isTaskModelSaveAllowedError(error)) return;
        throw error;
      }
    },
  };
}

/**
 * The model a task Bunny dispatches runs on: an explicit per-dispatch selection when named, else
 * the task model the user saved in settings, else Apollo's `agent_config.bunny.default_task_model`
 * while the setting was never written at all, else the Runtime default; with the task default
 * highest effort when none was chosen.
 */
export function bunnyTaskModel(
  bunny: Pick<BunnyService, 'taskModelState'>,
  owners: Pick<BunnyTaskModelOwners, 'modelConfig'>,
  logger: PluginServiceLogger,
  remote: () => BunnyRemoteModelDefaults | undefined,
) {
  return async (agentName: string, named: ConversationModelSelection | undefined) => {
    if (!isBunnyAgentName(agentName)) return named;
    const config = owners.modelConfig?.();
    if (named) {
      return config ? withBunnyTaskEffort(config, named, undefined, logger) : named;
    }
    const { stored, model } = await bunny.taskModelState();
    const selection = model ? bunnyTaskSelection(model, config, logger) : undefined;
    if (!config) return selection;
    // A task model the user saved — or cleared on purpose — is never replaced by a remote default;
    // only a setting that was never written at all may take Apollo's.
    return withBunnyTaskEffort(config, selection, stored ? undefined : remote(), logger);
  };
}

function applyRequestedTaskEffort(input: {
  readonly base: ConversationModelSelection & {
    readonly providerId: string;
    readonly modelId: string;
  };
  readonly effort: string;
  readonly catalogMatch?: TaskModelCatalogEntry;
  readonly config?: LocalRuntimeConfig;
}): ConversationModelSelection {
  const { base, effort, catalogMatch, config } = input;
  const modelKey = `${base.providerId}/${base.modelId}`;
  const efforts = taskModelEfforts(
    catalogMatch ?? { providerId: base.providerId, modelId: base.modelId },
    config,
  );
  if (!efforts?.length) {
    throw taskModelError(
      'MODEL_EFFORT_UNSUPPORTED',
      `模型“${modelKey}”没有可选的推理强度（收到“${effort}”），任务没有派发。请省略 effort。`,
      [],
    );
  }
  if (!efforts.includes(effort)) {
    throw taskModelError(
      'MODEL_EFFORT_UNSUPPORTED',
      `模型“${modelKey}”不支持推理强度“${effort}”，任务没有派发。可选的推理强度：${efforts.join('、')}`,
      efforts,
    );
  }
  const isSwitchEffort =
    (effort === 'on' || effort === 'off') &&
    efforts.length === 2 &&
    efforts.includes('on') &&
    efforts.includes('off');
  if (isSwitchEffort) {
    const on = effort === 'on';
    return {
      ...base,
      reasoning: on,
      variant: on ? 'thinking' : '',
    };
  }
  return {
    ...base,
    thinking: { effort },
  };
}

interface DispatchModelOverridePorts {
  readonly taskModel: (
    agentName: string,
    named: ConversationModelSelection | undefined,
  ) => Promise<ConversationModelSelection | undefined>;
  readonly listModels?: () => Promise<readonly TaskModelCatalogEntry[]>;
  readonly modelConfig?: () => LocalRuntimeConfig | undefined;
  readonly logger: Pick<PluginServiceLogger, 'warn'>;
}

async function resolveDefaultOverrideBase(
  ports: DispatchModelOverridePorts,
  agentName: string,
  wantedEffort: string,
) {
  const config = ports.modelConfig?.();
  const parsed = config ? parseSourceQualifiedModelKey(config.defaultModel) : undefined;
  const fallback: ConversationModelSelection | undefined = parsed
    ? { providerId: parsed.providerId, modelId: parsed.modelId }
    : undefined;
  const candidate = (await ports.taskModel(agentName, undefined)) ?? fallback;
  const providerId = candidate?.providerId;
  const modelId = candidate?.modelId;
  if (!providerId || !modelId) {
    throw taskModelError(
      'BUNNY_TASK_MODEL_CATALOG_UNAVAILABLE',
      `现在读不到当前任务模型，无法应用推理强度“${wantedEffort}”，任务没有派发。`,
    );
  }
  const models = ports.listModels
    ? await readEnabledTaskModelCatalog(ports.listModels, ports.logger)
    : [];
  const catalogMatch = models.find(
    (entry) => entry.providerId === providerId && entry.modelId === modelId,
  );
  return {
    base: {
      providerId,
      modelId,
      ...(candidate.contextLimit !== undefined ? { contextLimit: candidate.contextLimit } : {}),
    },
    catalogMatch,
  };
}

async function resolveOverrideTarget(
  ports: DispatchModelOverridePorts,
  target: {
    readonly agentName: string;
    readonly wantedModel?: string;
    readonly wantedEffort?: string;
  },
) {
  if (target.wantedModel) {
    const catalogMatch = await matchTaskModelCatalog({
      model: target.wantedModel,
      listModels: ports.listModels,
      modelConfig: ports.modelConfig,
      logger: ports.logger,
      unchangedNotice: '任务没有派发',
    });
    return {
      base: { providerId: catalogMatch.providerId, modelId: catalogMatch.modelId },
      catalogMatch,
    };
  }
  return resolveDefaultOverrideBase(ports, target.agentName, target.wantedEffort ?? '');
}

/**
 * Resolves temporary `model` / `effort` parameters passed on `assignment_create` against the
 * enabled model catalog and the model's selectable thinking efforts. Only Bunny dispatches may
 * pass per-task model overrides.
 */
export function bunnyDispatchModelOverride(ports: DispatchModelOverridePorts) {
  return async (
    agentName: string,
    override: {
      readonly model?: string;
      readonly effort?: string;
    },
  ): Promise<ConversationModelSelection | undefined> => {
    if (!isBunnyAgentName(agentName)) {
      throw taskModelError(
        'BUNNY_TASK_MODEL_FORBIDDEN',
        'Only Bunny dispatches support temporary task model overrides.',
      );
    }
    const wantedModel = override.model?.trim();
    const wantedEffort = override.effort?.trim();
    if (!wantedModel && !wantedEffort) return undefined;
    const { base, catalogMatch } = await resolveOverrideTarget(ports, {
      agentName,
      wantedModel,
      wantedEffort,
    });
    if (!wantedEffort) return base;
    return applyRequestedTaskEffort({
      base,
      effort: wantedEffort,
      catalogMatch,
      config: ports.modelConfig?.(),
    });
  };
}
