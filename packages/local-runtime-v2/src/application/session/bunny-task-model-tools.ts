import { CUSTOM_PROVIDER_ID_PREFIX } from '@mavis/config';
import type { LocalMavisSessionAdapter } from '@mavis/agent-tools/desktop';
import type { BunnyTaskModel } from '../../service/bunny/index.js';
import {
  modelConfigForRef,
  normalizeModelThinkingEffortOptions,
  selectableEfforts,
  type LocalRuntimeConfig,
  type ModelProviderModelEntry,
} from '../../service/model-system/index.js';
import type { PeerRuntimeRegistry } from '../../service/peer-runtime/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';

/** The catalog fields the task model commands and temporary dispatch overrides read. */
export type TaskModelCatalogEntry = Pick<
  ModelProviderModelEntry,
  'providerId' | 'modelId' | 'displayName' | 'enabled'
> &
  Partial<Pick<ModelProviderModelEntry, 'effortOptions' | 'thinkingConfig' | 'supportedVariants'>>;

interface TaskModelCandidate {
  readonly name: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly efforts?: readonly string[];
}

interface TaskModelToolOptions {
  readonly bunny: {
    taskModel(): Promise<BunnyTaskModel | undefined>;
    setTaskModel(model: BunnyTaskModel): Promise<BunnyTaskModel | undefined>;
  };
  /** The catalog the Bunny settings page offers; absent or failing, no model can be checked. */
  readonly listModels?: () => Promise<readonly TaskModelCatalogEntry[]>;
  /** Optional SSH peer registry to inspect model availability on connected dev machines. */
  readonly peerRegistry?: PeerRuntimeRegistry;
  /** Live runtime config used to align selectable thinking efforts with dispatch validation. */
  readonly modelConfig?: () => LocalRuntimeConfig | undefined;
  readonly requireCaller: (sessionId: string) => Promise<void>;
  readonly logger: Pick<PluginServiceLogger, 'warn'>;
}

const modelRef = (model: Pick<BunnyTaskModel, 'providerId' | 'modelId'>) =>
  `${model.providerId}/${model.modelId}`;

const describeModel = (
  model: Pick<TaskModelCatalogEntry, 'displayName' | 'providerId' | 'modelId'>,
) => `${model.displayName}（${modelRef(model)}）`;

export function taskModelError(
  code: string,
  message: string,
  candidates?: readonly unknown[],
): Error {
  return Object.assign(new Error(message), {
    status: 409,
    code,
    ...(candidates ? { candidates } : {}),
  });
}

/** Selectable thinking efforts for a task model entry, matching runtime dispatch validation. */
export function taskModelEfforts(
  model: Pick<TaskModelCatalogEntry, 'providerId' | 'modelId' | 'effortOptions' | 'thinkingConfig'>,
  config?: LocalRuntimeConfig,
): readonly string[] | undefined {
  const modelCfg = config ? modelConfigForRef(config, model.providerId, model.modelId) : undefined;
  if (
    modelCfg?.parameterErrors?.effortOptions ||
    modelCfg?.thinking_config?.mode === 'forced_off' ||
    model.thinkingConfig?.mode === 'forced_off'
  ) {
    return undefined;
  }
  const raw =
    (config ? selectableEfforts(config, model, modelCfg) : undefined) ??
    normalizeModelThinkingEffortOptions(model.effortOptions) ??
    (model.thinkingConfig?.mode === 'switchable' ? ['on', 'off'] : undefined);
  const filtered = raw?.filter((effort) => effort !== 'default');
  return filtered?.length ? filtered : undefined;
}

function toTaskModelCandidate(
  entry: TaskModelCatalogEntry,
  config?: LocalRuntimeConfig,
): TaskModelCandidate {
  const efforts = taskModelEfforts(entry, config);
  return {
    name: entry.displayName,
    providerId: entry.providerId,
    modelId: entry.modelId,
    ...(efforts ? { efforts } : {}),
  };
}

export async function readEnabledTaskModelCatalog(
  listModels: (() => Promise<readonly TaskModelCatalogEntry[]>) | undefined,
  logger: Pick<PluginServiceLogger, 'warn'>,
): Promise<readonly TaskModelCatalogEntry[]> {
  try {
    return ((await listModels?.()) ?? []).filter((model) => model.enabled);
  } catch (error) {
    logger.warn({ error }, 'Bunny task model catalog read failed');
    return [];
  }
}

/**
 * Exact match against enabled catalog models by `providerId/modelId`, `displayName`, or `modelId`.
 * Never picks a nearby model on Bunny's behalf; unfound or ambiguous names throw with candidates.
 */
export async function matchTaskModelCatalog(input: {
  readonly model: string;
  readonly listModels?: () => Promise<readonly TaskModelCatalogEntry[]>;
  readonly modelConfig?: () => LocalRuntimeConfig | undefined;
  readonly logger: Pick<PluginServiceLogger, 'warn'>;
  readonly unchangedNotice: string;
}): Promise<TaskModelCatalogEntry> {
  const wanted = input.model.trim();
  const models = await readEnabledTaskModelCatalog(input.listModels, input.logger);
  const config = input.modelConfig?.();
  if (!models.length)
    throw taskModelError(
      'BUNNY_TASK_MODEL_CATALOG_UNAVAILABLE',
      `现在读不到可选模型，无法核对“${wanted}”，${input.unchangedNotice}。`,
    );
  const byRef = models.filter((entry) => modelRef(entry) === wanted);
  const matches = byRef.length
    ? byRef
    : models.filter((entry) => entry.displayName === wanted || entry.modelId === wanted);
  const [match] = matches;
  if (!match)
    throw taskModelError(
      'BUNNY_TASK_MODEL_NOT_FOUND',
      `没找到模型“${wanted}”，${input.unchangedNotice}。可选的模型：${models.map(describeModel).join('、')}`,
      models.map((entry) => toTaskModelCandidate(entry, config)),
    );
  if (matches.length > 1)
    throw taskModelError(
      'BUNNY_TASK_MODEL_AMBIGUOUS',
      `“${wanted}”对应多个模型，${input.unchangedNotice}。请用户选一个：${matches.map(describeModel).join('、')}`,
      matches.map((entry) => toTaskModelCandidate(entry, config)),
    );
  return match;
}

/**
 * Bunny's read and write of the global task model. A name is saved only when it is
 * exactly an enabled catalog model's name, id or provider/model, never the nearest one.
 */
async function readConnectedSshModelSets(peerRegistry: PeerRuntimeRegistry | undefined): Promise<
  ReadonlyArray<{
    readonly host: string;
    readonly runtimeId: string;
    readonly refs: ReadonlySet<string>;
  }>
> {
  if (!peerRegistry) return [];
  try {
    const runtimes = (await peerRegistry.list()).filter((rt) => rt.connected);
    const seenHosts = new Set<string>();
    const uniqueByHost = runtimes.filter((rt) => {
      if (seenHosts.has(rt.host)) return false;
      seenHosts.add(rt.host);
      return true;
    });
    const settled = await Promise.allSettled(
      uniqueByHost.map(async (rt) => {
        const client = await peerRegistry.client(rt.runtimeId);
        const resp = await client.listModels({});
        const refs = new Set<string>(
          (resp.models ?? [])
            .filter((m: any) => m.providerId && m.modelId)
            .map((m: any) => `${m.providerId}/${m.modelId}`),
        );
        return { host: rt.hostDisplayName ?? rt.host, runtimeId: rt.runtimeId, refs };
      }),
    );
    return settled.flatMap((entry) => (entry.status === 'fulfilled' ? [entry.value] : []));
  } catch {
    return [];
  }
}

export function taskModelTools(
  options: TaskModelToolOptions,
): Pick<LocalMavisSessionAdapter, 'listTaskModels' | 'setTaskModel'> {
  const { bunny, listModels, modelConfig, peerRegistry, requireCaller, logger } = options;
  return {
    listTaskModels: async ({ callerSessionId }) => {
      await requireCaller(callerSessionId);
      const [current, models, sshSets] = await Promise.all([
        bunny.taskModel(),
        readEnabledTaskModelCatalog(listModels, logger),
        readConnectedSshModelSets(peerRegistry),
      ]);
      const config = modelConfig?.();
      return {
        ...(current
          ? { current: { providerId: current.providerId, modelId: current.modelId } }
          : {}),
        models: models.map((entry) => {
          const ref = modelRef(entry);
          const missingHosts = sshSets
            .filter((hostModels) => !hostModels.refs.has(ref))
            .map((hostModels) => hostModels.host);
          return {
            ...toTaskModelCandidate(entry, config),
            ...(missingHosts.length ? { sshUnavailableHosts: missingHosts } : {}),
          };
        }),
      };
    },
    setTaskModel: async ({ callerSessionId, model }) => {
      await requireCaller(callerSessionId);
      const match = await matchTaskModelCatalog({
        model,
        listModels,
        modelConfig,
        logger,
        unchangedNotice: '任务模型没有改',
      });
      const { providerId, modelId } = match;
      const saved = await bunny.taskModel();
      // Choosing the saved model again keeps the effort the user set for it.
      if (saved?.providerId !== providerId || saved.modelId !== modelId)
        await bunny.setTaskModel({ providerId, modelId });
      const readBack = await bunny.taskModel();
      if (readBack?.providerId !== providerId || readBack.modelId !== modelId)
        throw taskModelError(
          'BUNNY_TASK_MODEL_READBACK_FAILED',
          `任务模型保存后回读对不上：想存 ${modelRef(match)}，读到 ${readBack ? modelRef(readBack) : '空'}。`,
        );
      const sshSets = await readConnectedSshModelSets(peerRegistry);
      const ref = modelRef(match);
      const sshWarnings = sshSets
        .filter((entry) => !entry.refs.has(ref))
        .map((entry) => ({
          host: entry.host,
          runtime_id: entry.runtimeId,
          message: providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX)
            ? `派往开发机 ${entry.host} 的任务默认使用开发机自己的模型。如需指定 ${ref}，请先在该开发机上配置此模型。`
            : `开发机 ${entry.host} 尚未配置模型 ${ref}，派往该开发机的任务需先在设置中为该开发机配置对应模型 Provider。`,
        }));
      return {
        model: { name: match.displayName, providerId, modelId },
        confirmed: true,
        ...(sshWarnings.length ? { sshWarnings } : {}),
      };
    },
  };
}
